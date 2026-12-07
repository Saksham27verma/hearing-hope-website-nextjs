import { describe, expect, it } from "vitest";
import { aggregatePageStats, buildCandidates, type Candidate } from "./candidates";
import { capRemaining, decidePublication, detectSensitive, topicKey, type ApprovedFact, type LedgerEntry } from "./policy";
import { applyDailyImprovement, planDailyImprovement, reportDailyImprovement, type LiveOps, type PipelineDeps } from "./pipeline";
import type { ImprovementStore, RunRow } from "./store";
import { checkHtml } from "./live";
import { measureChangedPages } from "./tracking";
import { loadApprovedFacts } from "./facts";

const now = new Date("2026-12-07T03:00:00Z");
const fact: ApprovedFact = { id: "clinics-four-delhi-ncr", fact: "Hearing Hope has 4 clinics across Delhi NCR.", urls: ["/clinics"], approvedOn: "2026-12-01" };
const ctx = (changes: Partial<Parameters<typeof decidePublication>[1]> = {}) => ({ facts: [fact], path: "/clinics", topic: "clinic hearing", entities: ["Rohini", "Signia"], autoPublishEnabled: true, capRemaining: 3, ...changes });
const meta = (after: Record<string, string>) => ({ targetKind: "site_page" as const, pageType: "clinics", changeType: "meta_rewrite" as const, before: { meta_title: "Clinics | Hearing Hope", meta_description: "Visit one of our 4 clinics." }, after });

describe("publishing policy", () => {
  it("auto-publishes a non-clinical meta change grounded in an approved fact", () => {
    expect(decidePublication(meta({ meta_title: "Hearing clinics in Delhi NCR", meta_description: "Find one of 4 Hearing Hope clinics across Delhi NCR and book your hearing test." }), ctx()).decision).toBe("auto_publish");
  });
  it("sends clinical, price and offer wording to review", () => {
    for (const text of ["Treat tinnitus at our clinics", "Hearing aid prices from ₹20,000", "Free hearing test this week"]) {
      const decision = decidePublication(meta({ meta_title: "Clinics", meta_description: text }), ctx());
      expect(decision.decision).toBe("review");
    }
    expect(detectSensitive("Affordable BTE devices with 2 year warranty")).toMatchObject({ price: ["affordable"], offer: ["warranty"] });
  });
  it("needs the switch, cap room, an approved fact and only known numbers and names", () => {
    const good = meta({ meta_title: "Hearing clinics in Delhi NCR", meta_description: "Find one of 4 Hearing Hope clinics across Delhi NCR." });
    expect(decidePublication(good, ctx({ autoPublishEnabled: false })).reasons.join(" ")).toContain("switched off");
    expect(decidePublication(good, ctx({ capRemaining: 0 })).reasons.join(" ")).toContain("weekly cap");
    expect(decidePublication(good, ctx({ facts: [] })).reasons.join(" ")).toContain("No approved fact");
    expect(decidePublication(meta({ meta_title: "Hearing clinics", meta_description: "Visit our 6 clinics in Rohini." }), ctx()).reasons.join(" ")).toMatch(/Numbers not found.*6[\s\S]*Names not found.*Rohini/);
  });
  it("always reviews clinical page types and pricing hub pages", () => {
    const change = { ...meta({ meta_title: "New title", meta_description: "New description of 4 clinics" }), targetKind: "content_page" as const, pageType: "test" };
    expect(decidePublication(change, ctx()).decision).toBe("review");
    expect(decidePublication({ ...meta({ meta_title: "Plans", meta_description: "Our 4 clinics" }), pageType: "pricing" }, ctx()).decision).toBe("review");
  });
  it("recognises an unchanged proposal", () => {
    expect(decidePublication(meta({ meta_title: "Clinics | Hearing Hope" }), ctx()).decision).toBe("no_change");
  });
  it("caps automatic changes at three in any rolling seven days", () => {
    const published = (days: number, dryRun = false): LedgerEntry => ({ status: "published", dryRun, pathKey: `/p${days}`, topicKey: "", createdAt: new Date(now.getTime() - days * 864e5).toISOString(), publishedAt: new Date(now.getTime() - days * 864e5).toISOString() });
    expect(capRemaining([published(1), published(2), published(8), published(1, true)], now)).toBe(1);
    expect(capRemaining([published(1), published(2), published(3)], now)).toBe(0);
  });
  it("keeps the committed approved-facts file valid", () => {
    expect(Array.isArray(loadApprovedFacts())).toBe(true);
    expect(() => loadApprovedFacts({ facts: [{ id: "Bad Id", fact: "x", approvedOn: "today" }] })).toThrow(/approved-facts/);
  });
});

const gsc = (path: string, query: string, impressions: number, clicks: number, position: number, date = "2026-12-01") => ({ date, page_url: `https://www.hearinghope.in${path}`, query, clicks, impressions, position });
const baseInput = { now, siteUrl: "https://www.hearinghope.in", tickets: [], contentPages: [], ledger: [] as LedgerEntry[] };

describe("candidate selection", () => {
  it("prefers existing pages, maps URLs to the CMS or code, and requires evidence", () => {
    const pages = aggregatePageStats([gsc("/clinics", "hearing clinic delhi", 900, 5, 4), gsc("/services/bera-test", "bera test", 600, 3, 6), gsc("/about", "hearing hope", 40, 0, 3)], now);
    const tickets = [{ id: "t1", type: "new_page", status: "open", priorityScore: 5_000, targetPageId: null, suggestedSlug: "hearing-aid-cost-india", suggestedPageType: "guide", targetKeywords: ["hearing aid cost india"], evidence: { query: { query: "hearing aid cost india", impressions: 800 } } }];
    const { eligible } = buildCandidates({ ...baseInput, pages, tickets });
    expect(eligible.map((candidate) => [candidate.pathKey, candidate.changeType, candidate.targetKind])).toEqual([["/clinics", "meta_rewrite", "site_page"], ["/services/bera-test", "code_fix", "code"], ["/hearing-aid-cost-india", "new_page", "content_page"]]);
  });
  it("skips URLs and topics handled in the last 28 days and pages already waiting for review", () => {
    const pages = aggregatePageStats([gsc("/clinics", "hearing clinic delhi", 900, 5, 4), gsc("/about", "delhi hearing clinic", 900, 5, 4)], now);
    const ledger: LedgerEntry[] = [{ status: "published", dryRun: false, pathKey: "/clinics", topicKey: "", createdAt: "2026-11-20T00:00:00Z", publishedAt: "2026-11-20T00:00:00Z" }];
    const result = buildCandidates({ ...baseInput, pages, ledger });
    expect(result.eligible.map((candidate) => candidate.pathKey)).toEqual(["/about"]);
    const sameTopic = buildCandidates({ ...baseInput, pages, ledger: [{ ...ledger[0], pathKey: "/elsewhere", topicKey: topicKey("hearing clinics delhi") }] });
    expect(sameTopic.eligible).toHaveLength(0);
    const waiting = buildCandidates({ ...baseInput, pages, tickets: [{ id: "w", type: "meta_rewrite", status: "draft_ready", priorityScore: 1, targetPageId: null, suggestedSlug: "", suggestedPageType: "", targetKeywords: [], evidence: { _dedupeTarget: "clinics" } }, { id: "w2", type: "meta_rewrite", status: "in_review", priorityScore: 1, targetPageId: null, suggestedSlug: "", suggestedPageType: "", targetKeywords: [], evidence: { _dedupeTarget: "about" } }] });
    expect(waiting.eligible).toHaveLength(0);
  });
});

class MemoryStore implements ImprovementStore {
  runs: RunRow[] = []; review: Array<{ ticketId: string; proposal: unknown }> = [];
  constructor(private rows = [gsc("/clinics", "hearing clinic delhi", 900, 5, 4)], private live: Record<string, unknown> = { id: "clinics", meta_title: "Clinics | Hearing Hope", meta_description: "Visit one of our 4 clinics." }) {}
  async gscRows() { return this.rows; }
  async tickets() { return []; }
  async contentPages() { return []; }
  async ledger() { return { available: true, rows: this.runs.map((row, index) => ({ id: String(index), status: row.status, dryRun: row.dry_run, pathKey: row.path_key, topicKey: row.topic_key, url: row.url, changeType: row.change_type, prUrl: row.pr_url, createdAt: now.toISOString(), publishedAt: row.published_at })) }; }
  async entities() { return ["Rohini"]; }
  async livePage() { return this.live; }
  async publishedLinks() { return []; }
  async ensureTicket() { return "ticket-1"; }
  async sendToReview(ticketId: string, proposal: unknown) { this.review.push({ ticketId, proposal }); }
  async recordRun(row: RunRow) { this.runs.push(row); return `run-${this.runs.length}`; }
  async updateRun() {}
  async bookings() { return []; }
  async aiCitations() { return []; }
}

const provider = (variants: Array<{ meta_title: string; meta_description: string }>) => ({ name: "gemini" as const, generateJson: async () => ({ data: { variants: variants.map((variant) => ({ ...variant, rationale: "matches the query" })) } as never, usage: { inputTokens: 0, outputTokens: 0 } }) });
const safeVariant = { meta_title: "Hearing clinics in Delhi NCR", meta_description: "Find one of 4 Hearing Hope clinics across Delhi NCR and book your hearing test." };

function liveOps(verifyOk: boolean) {
  const calls: string[] = [];
  const ops: LiveOps = {
    updateContentPage: async () => ({ ok: true }), publishDraft: async () => ({ ok: true }), createDraft: async () => "page", archivePage: async () => ({ ok: true }),
    updateSitePageMeta: async (_id, _path, _url, value) => { calls.push(`meta:${value.meta_title}`); return { ok: true, before: { meta_title: "Clinics | Hearing Hope", meta_description: "Visit one of our 4 clinics." } }; },
    markTicket: async (_id, status) => { calls.push(`ticket:${status}`); },
    verify: async () => ({ ok: verifyOk, status: 200, attempts: 1, checks: { title: verifyOk } }),
  };
  return { ops, calls };
}

function deps(store: MemoryStore, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return { store, provider: provider([safeVariant]), facts: [fact], now, siteUrl: "https://www.hearinghope.in", autoPublishEnabled: true, ...overrides };
}

describe("daily pipeline", () => {
  it("dry run plans, drafts and decides but writes nothing", async () => {
    const store = new MemoryStore(); const { ops, calls } = liveOps(true);
    const plan = await planDailyImprovement(deps(store));
    expect(plan.shortlist[0]).toMatchObject({ pathKey: "/clinics", changeType: "meta_rewrite" });
    const result = await applyDailyImprovement(deps(store, { live: ops }), { dryRun: true, candidate: plan.shortlist[0], findings: { verdict: "improve", summary: "Title does not match the query." } });
    expect(result.outcome).toBe("would_publish");
    expect(store.runs).toHaveLength(0); expect(calls).toHaveLength(0);
    const sent: unknown[] = [];
    const report = await reportDailyImprovement(deps(store, { notify: async (message) => { sent.push(message); } }), { dryRun: true, result: { ...result, outcome: "published" } });
    expect(report.report?.headline).toContain("Went live"); expect(sent).toHaveLength(0);
  });
  it("publishes, verifies the public page and records the run", async () => {
    const store = new MemoryStore(); const { ops, calls } = liveOps(true);
    const candidate = (await planDailyImprovement(deps(store))).shortlist[0];
    const result = await applyDailyImprovement(deps(store, { live: ops }), { dryRun: false, candidate, findings: { verdict: "improve", summary: "x" } });
    expect(result.outcome).toBe("published"); expect(calls).toEqual([`meta:${safeVariant.meta_title}`, "ticket:published"]);
    expect(store.runs[0]).toMatchObject({ status: "published", path_key: "/clinics" });
    expect((store.runs[0].change as { restore: unknown }).restore).toMatchObject({ kind: "site_page", fields: { meta_title: "Clinics | Hearing Hope" } });
  });
  it("rolls back when the public page does not show the change", async () => {
    const store = new MemoryStore(); const { ops, calls } = liveOps(false);
    const candidate = (await planDailyImprovement(deps(store))).shortlist[0];
    const result = await applyDailyImprovement(deps(store, { live: ops }), { dryRun: false, candidate, findings: { verdict: "improve", summary: "x" } });
    expect(result.outcome).toBe("rolled_back"); expect(calls).toEqual([`meta:${safeVariant.meta_title}`, "meta:Clinics | Hearing Hope"]);
  });
  it("routes price wording to the existing review queue instead of publishing", async () => {
    const store = new MemoryStore(); const { ops, calls } = liveOps(true);
    const candidate = (await planDailyImprovement(deps(store))).shortlist[0];
    const result = await applyDailyImprovement(deps(store, { live: ops, provider: provider([{ meta_title: "Hearing clinics", meta_description: "Hearing aid prices from ₹20,000 at our 4 clinics" }]) }), { dryRun: false, candidate, findings: { verdict: "improve", summary: "x" } });
    expect(result.outcome).toBe("in_review"); expect(store.review).toHaveLength(1); expect(calls).toHaveLength(0);
  });
  it("records a plugin no-change verdict and sends nothing", async () => {
    const store = new MemoryStore();
    const candidate = (await planDailyImprovement(deps(store))).shortlist[0];
    const result = await applyDailyImprovement(deps(store), { dryRun: false, candidate, findings: { verdict: "no_change", summary: "Fine as is." } });
    expect(result.outcome).toBe("skipped");
    expect((await reportDailyImprovement(deps(store), { dryRun: false, result })).report).toBeNull();
    expect((await planDailyImprovement(deps(store))).shortlist).toHaveLength(0);
  });
  it("opens nothing for code tasks itself and reports only a ready PR or a failed one", async () => {
    const candidate: Candidate = { key: "meta:/services/bera-test", source: "search_console", tier: 0, score: 10, changeType: "code_fix", targetKind: "code", pathKey: "/services/bera-test", url: "https://www.hearinghope.in/services/bera-test", topicKey: "bera test", pageType: "code", targetId: null, ticketId: null, reason: "Low CTR", evidence: {} };
    const store = new MemoryStore();
    const result = await applyDailyImprovement(deps(store), { dryRun: false, candidate, findings: { verdict: "improve", summary: "x" } });
    expect(result.outcome).toBe("code_task");
    const ready = (await reportDailyImprovement(deps(store), { dryRun: true, result, pr: { url: "https://github.com/x/y/pull/9", checks: "all passed", checksPassed: true, summary: "Gave the home page its own title.", changedLines: ['added: title: "Hearing Aid Centre"'], diffstat: "src/app/(site)/page.tsx (1 file changed)" } })).report;
    expect(ready?.headline).toContain("ready to merge into main");
    expect(ready?.lines[0]).toBe("What changed: Gave the home page its own title.");
    expect(ready?.lines.join("\n")).toContain("Merge pull request");
    expect((await reportDailyImprovement(deps(store), { dryRun: true, result, pr: { checks: "all passed", checksPassed: true, url: "", summary: "x" } })).report?.headline).toContain("Would open a PR");
    expect((await reportDailyImprovement(deps(store), { dryRun: true, result, pr: { checks: "build FAILED", error: "Checks failed" } })).report?.headline).toContain("Needs your input");
  });
});

describe("verification and tracking", () => {
  it("checks title, description and indexability on the public HTML", () => {
    const html = `<html><head><title>Hearing clinics in Delhi NCR | Hearing Hope</title><meta name="description" content="Find one of 4 clinics &amp; more"/><meta name="robots" content="index, follow"/><link rel="canonical" href="https://www.hearinghope.in"/></head><body></body></html>`;
    const result = checkHtml(html, "https://www.hearinghope.in/clinics", { title: "Hearing clinics in Delhi NCR", description: "Find one of 4 clinics & more" });
    expect(result.checks).toEqual({ indexable: true, title: true, description: true });
    expect(result.canonicalIsSelf).toBe(false);
  });
  it("compares 28 days before and after, counting booking forms and AI citations separately", () => {
    const rows = [gsc("/clinics", "q", 100, 2, 4, "2026-10-20"), gsc("/clinics", "q", 120, 6, 4, "2026-11-10"), gsc("/other", "q", 1, 0, 9, "2026-12-04")];
    const [outcome] = measureChangedPages([{ url: "https://www.hearinghope.in/clinics", pathKey: "/clinics", changeType: "meta_rewrite", publishedAt: "2026-11-05T05:00:00Z" }], { gsc: rows.map((row) => ({ ...row, date: row.date })), bookings: [{ created_at: "2026-11-12T10:00:00Z", page_path: "/clinics" }], citations: [{ date: "2026-11-20", engine: "gemini", our_urls_cited: ["https://www.hearinghope.in/clinics"] }] }, new Date("2026-12-07T00:00:00Z"));
    expect(outcome).toMatchObject({ complete: true, before: { clicks: 2, impressions: 100, bookings: 0 }, after: { clicks: 6, impressions: 120, bookings: 1 }, aiCitationObservations: { after: 1, engines: ["gemini"] } });
  });
});
