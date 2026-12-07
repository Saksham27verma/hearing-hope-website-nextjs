// The daily improvement pipeline, in three phases called from GitHub Actions:
//   plan   -> shortlist evidence-backed candidates (existing pages first)
//   apply  -> after the SEO plugin audited a candidate: draft the change with the
//             existing generator, apply the publishing policy, then publish + verify
//             (+ roll back on failure) or hand it to the existing review queue
//   report -> one concise message, only when something went live, a PR is ready,
//             or the owner's input is needed
// Dry runs read everything and write nothing.
import type { ZodType } from "zod";
import { SEO_PIPELINE } from "@/config/seo-pipeline";
import { promptFor } from "@/lib/generation/prompts";
import { buildSystemPrompt } from "@/lib/generation/prompts/shared";
import { outputSchemas } from "@/lib/generation/schemas";
import type { LlmProvider } from "@/lib/generation/types";
import { aggregatePageStats, buildCandidates, type Candidate } from "./candidates";
import { capRemaining, decidePublication, relevantFacts, type ApprovedFact, type PolicyDecision, type ProposedChange } from "./policy";
import type { ImprovementStore, RunRow } from "./store";
import { measureChangedPages, outcomeLines } from "./tracking";
import type { Expectation, SystemPagePatch, Verification } from "./live";

export type Findings = { verdict: "improve" | "no_change"; summary: string; issues?: Array<{ title: string; detail?: string; severity?: string }>; recommendation?: string; plugin?: Record<string, unknown> };

export type LiveOps = {
  updateContentPage(pageId: string, patch: SystemPagePatch): Promise<{ ok: boolean; error?: string; before?: SystemPagePatch }>;
  publishDraft(pageId: string): Promise<{ ok: boolean; error?: string }>;
  createDraft(candidate: Candidate, ticketId: string, page: Record<string, unknown>): Promise<string>;
  archivePage(pageId: string, slug: string): Promise<{ ok: boolean; error?: string }>;
  updateSitePageMeta(pageId: string, path: string, url: string, meta: { meta_title: string; meta_description: string }): Promise<{ ok: boolean; error?: string; before?: { meta_title: string; meta_description: string } }>;
  markTicket(ticketId: string, status: "published" | "dismissed"): Promise<void>;
  verify(url: string, expect: Expectation): Promise<Verification>;
};

export type PipelineDeps = { store: ImprovementStore; provider: LlmProvider; facts: ApprovedFact[]; now: Date; siteUrl: string; autoPublishEnabled: boolean; live?: LiveOps; notify?: (message: ImprovementReport) => Promise<void> };

const today = (now: Date) => now.toISOString().slice(0, 10);

export async function planDailyImprovement(deps: PipelineDeps) {
  const since = new Date(deps.now.getTime() - (2 * SEO_PIPELINE.windowDays + 3) * 864e5).toISOString().slice(0, 10);
  const [rows, tickets, contentPages, ledger] = await Promise.all([deps.store.gscRows(since), deps.store.tickets(), deps.store.contentPages(), deps.store.ledger()]);
  const pages = aggregatePageStats(rows, deps.now);
  const { eligible, skipped, total } = buildCandidates({ now: deps.now, siteUrl: deps.siteUrl, pages, tickets, contentPages, ledger: ledger.rows });
  const remaining = capRemaining(ledger.rows, deps.now);
  return {
    runDate: today(deps.now),
    autoPublishEnabled: deps.autoPublishEnabled,
    weeklyCap: SEO_PIPELINE.weeklyAutoChangeCap,
    capRemaining: remaining,
    ledgerAvailable: ledger.available,
    approvedFacts: deps.facts.length,
    evidence: { gscRows: rows.length, pagesWithImpressions: pages.length, backlogTickets: tickets.length },
    candidatesConsidered: total,
    shortlist: eligible.slice(0, SEO_PIPELINE.maxAuditsPerDay),
    nextInLine: eligible.slice(SEO_PIPELINE.maxAuditsPerDay, SEO_PIPELINE.maxAuditsPerDay + 3).map((candidate) => ({ url: candidate.url, changeType: candidate.changeType, score: Math.round(candidate.score) })),
    skipped: skipped.slice(0, 10),
  };
}

export type ApplyResult = {
  outcome: "skipped" | "no_change" | "would_publish" | "would_review" | "published" | "in_review" | "rolled_back" | "code_task" | "failed";
  candidate: Candidate;
  findings: Findings;
  runId?: string;
  ticketId?: string;
  decision?: PolicyDecision;
  change?: { before: Record<string, string>; after: Record<string, string> };
  verification?: Verification;
  rollback?: string;
  error?: string;
};

function textOf(value: unknown) {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function faqText(items: Array<{ question: string; answer: string }>) {
  return items.map((item) => `${item.question}\n${item.answer}`).join("\n\n");
}

async function generate(deps: PipelineDeps, candidate: Candidate, findings: Findings, live: Record<string, unknown> | null) {
  const type = candidate.changeType as "meta_rewrite" | "add_faq" | "new_page" | "refresh";
  const facts = relevantFacts(deps.facts, candidate.pathKey, candidate.topicKey);
  const context = JSON.stringify({
    ticket: { reason: candidate.reason, evidence: candidate.evidence, targetKeywords: candidate.evidence.top_query ? [candidate.evidence.top_query] : [], url: candidate.url },
    seoAudit: { summary: findings.summary, issues: findings.issues ?? [], recommendation: findings.recommendation ?? "" },
    approvedFacts: facts.map((fact) => ({ id: fact.id, fact: fact.fact })),
    existingPage: live,
    publishedSlugs: type === "new_page" || type === "refresh" ? await deps.store.publishedLinks() : undefined,
  }, null, 2);
  const systemPrompt = `${buildSystemPrompt()}\n- Factual statements may come only from approvedFacts or from existingPage. If a statement needs anything else, leave it out.\n- Keep the page's existing intent; improve how well the title, description and answers match the searcher's query in ticket.evidence.top_query.`;
  const prompt = promptFor(type, context);
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await deps.provider.generateJson({ systemPrompt, userPrompt: `${prompt.userPrompt}${lastError ? `\n\nValidation errors from the prior response: ${lastError}` : ""}`, schema: outputSchemas[type] as ZodType<unknown> });
      return { type, data: response.data as Record<string, unknown>, promptVersion: prompt.version };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Generation failed.";
      if (error instanceof Error && error.name === "LlmUnavailableError") break;
    }
  }
  throw new Error(`The generator could not produce a valid draft: ${lastError}`);
}

type Option = { change: ProposedChange; patch: Record<string, unknown>; expect: Expectation; proposal: unknown };

function optionsFor(candidate: Candidate, generated: { type: string; data: Record<string, unknown> }, live: Record<string, unknown> | null): Option[] {
  const beforeText: Record<string, string> = Object.fromEntries(Object.entries(live ?? {}).filter(([key]) => !["id", "status", "slug", "page_type"].includes(key)).map(([key, value]) => [key, textOf(value)]));
  const base = { targetKind: candidate.targetKind, pageType: candidate.pageType, changeType: candidate.changeType };
  if (generated.type === "meta_rewrite") {
    const variants = (generated.data.variants ?? []) as Array<{ meta_title: string; meta_description: string; rationale: string }>;
    return variants.map((variant) => ({ change: { ...base, before: beforeText, after: { meta_title: variant.meta_title, meta_description: variant.meta_description } }, patch: { meta_title: variant.meta_title, meta_description: variant.meta_description }, expect: { title: variant.meta_title, description: variant.meta_description }, proposal: variant }));
  }
  if (generated.type === "add_faq") {
    const existing = Array.isArray(live?.faq_items) ? (live?.faq_items as Array<{ question: string; answer: string }>) : [];
    const known = new Set(existing.map((item) => item.question.trim().toLowerCase()));
    const added = ((generated.data.faq_items ?? []) as Array<{ question: string; answer: string }>).filter((item) => !known.has(item.question.trim().toLowerCase()));
    return [{ change: { ...base, before: beforeText, after: { faq_added: faqText(added) } }, patch: { faq_items: [...existing, ...added] }, expect: { contains: added.slice(0, 2).map((item) => item.question) }, proposal: { faq_items: added } }];
  }
  const page = generated.data as Record<string, string>;
  const after = { title: page.title, meta_title: page.meta_title, meta_description: page.meta_description, answer_summary: page.answer_summary, body_markdown: page.body_markdown, faq_items: faqText((page.faq_items ?? []) as unknown as Array<{ question: string; answer: string }>) };
  return [{ change: { ...base, pageType: page.page_type ?? candidate.pageType, before: beforeText, after }, patch: { title: page.title, meta_title: page.meta_title, meta_description: page.meta_description, answer_summary: page.answer_summary, body_markdown: page.body_markdown, faq_items: page.faq_items, sources: page.sources, internal_links: page.internal_links }, expect: { title: page.meta_title, contains: [page.answer_summary] }, proposal: page }];
}

function runRow(deps: PipelineDeps, candidate: Candidate, findings: Findings, status: RunRow["status"], extra: Partial<RunRow> = {}): RunRow {
  return { run_date: today(deps.now), dry_run: false, status, change_type: candidate.changeType, target_kind: candidate.targetKind, target_id: candidate.targetId, ticket_id: candidate.ticketId, url: candidate.url, path_key: candidate.pathKey, topic_key: candidate.topicKey, evidence: candidate.evidence, findings: findings as unknown as Record<string, unknown>, decision: {}, change: {}, verification: {}, pr_url: "", published_at: null, ...extra };
}

export async function applyDailyImprovement(deps: PipelineDeps, input: { dryRun: boolean; candidate: Candidate; findings: Findings }): Promise<ApplyResult> {
  const { candidate, findings, dryRun } = input;
  if (findings.verdict === "no_change") {
    const runId = dryRun ? undefined : await deps.store.recordRun(runRow(deps, candidate, findings, "skipped"));
    return { outcome: "skipped", candidate, findings, runId };
  }
  if (candidate.targetKind === "code") {
    if (dryRun) return { outcome: "code_task", candidate, findings };
    const ticketId = await deps.store.ensureTicket(candidate);
    const runId = await deps.store.recordRun(runRow(deps, candidate, findings, "code_pending", { ticket_id: ticketId }));
    return { outcome: "code_task", candidate, findings, runId, ticketId };
  }

  const live = await deps.store.livePage(candidate);
  let generated;
  try {
    generated = await generate(deps, candidate, findings, live);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Generation failed.";
    // An unavailable LLM is not worth the owner's attention; the candidate stays eligible tomorrow.
    return { outcome: "failed", candidate, findings, error: message };
  }
  const ledger = await deps.store.ledger();
  const entities = await deps.store.entities();
  const policyContext = { facts: deps.facts, path: candidate.pathKey, topic: candidate.topicKey, entities, autoPublishEnabled: deps.autoPublishEnabled, capRemaining: capRemaining(ledger.rows, deps.now) };
  const options = optionsFor(candidate, generated, live).map((option) => ({ ...option, decision: decidePublication(option.change, policyContext) }));
  const chosen = options.find((option) => option.decision.decision === "auto_publish") ?? options.find((option) => option.decision.decision === "review") ?? options[0];
  if (!chosen) return { outcome: "no_change", candidate, findings, error: "The generator proposed nothing new." };
  const changed = Object.fromEntries(Object.entries(chosen.change.after).filter(([key, value]) => value !== (chosen.change.before[key] ?? "")));
  const base = { candidate, findings, decision: chosen.decision, change: { before: Object.fromEntries(Object.keys(changed).map((key) => [key, chosen.change.before[key] ?? ""])), after: changed } };

  if (chosen.decision.decision === "no_change") {
    const runId = dryRun ? undefined : await deps.store.recordRun(runRow(deps, candidate, findings, "skipped", { decision: chosen.decision as unknown as Record<string, unknown> }));
    return { ...base, outcome: "no_change", runId };
  }
  if (dryRun) return { ...base, outcome: chosen.decision.decision === "auto_publish" ? "would_publish" : "would_review" };
  if (!deps.live) throw new Error("Live operations are not configured.");

  const ticketId = await deps.store.ensureTicket(candidate);
  const proposal = { proposal: chosen.proposal, alternatives: options.filter((option) => option !== chosen).map((option) => option.proposal), policy: chosen.decision, seo_audit: findings, url: candidate.url, source: "daily-improvement" };
  if (chosen.decision.decision === "review") {
    if (candidate.changeType === "new_page") await deps.live.createDraft(candidate, ticketId, chosen.patch);
    await deps.store.sendToReview(ticketId, proposal);
    const runId = await deps.store.recordRun(runRow(deps, candidate, findings, "in_review", { ticket_id: ticketId, decision: chosen.decision as unknown as Record<string, unknown>, change: base.change }));
    return { ...base, outcome: "in_review", runId, ticketId };
  }

  // auto_publish
  let rollback: () => Promise<{ ok: boolean; error?: string }>;
  let publishError: string | undefined;
  let restore: Record<string, unknown> = {};
  if (candidate.targetKind === "site_page" && candidate.targetId) {
    const result = await deps.live.updateSitePageMeta(candidate.targetId, candidate.pathKey, candidate.url, chosen.patch as { meta_title: string; meta_description: string });
    publishError = result.ok ? undefined : result.error;
    const before = result.before ?? { meta_title: "", meta_description: "" };
    restore = { kind: "site_page", id: candidate.targetId, fields: before };
    rollback = () => deps.live!.updateSitePageMeta(candidate.targetId!, candidate.pathKey, candidate.url, before);
  } else if (candidate.changeType === "new_page") {
    const pageId = await deps.live.createDraft(candidate, ticketId, chosen.patch);
    const result = await deps.live.publishDraft(pageId);
    publishError = result.ok ? undefined : result.error;
    restore = { kind: "new_page", id: pageId, slug: candidate.pathKey.replace(/^\//, "") };
    rollback = () => deps.live!.archivePage(pageId, candidate.pathKey.replace(/^\//, ""));
  } else {
    const result = await deps.live.updateContentPage(candidate.targetId!, chosen.patch as SystemPagePatch);
    publishError = result.ok ? undefined : result.error;
    const before = result.before ?? {};
    restore = { kind: "content_page", id: candidate.targetId, fields: before };
    rollback = () => deps.live!.updateContentPage(candidate.targetId!, before);
  }
  if (publishError) {
    const runId = await deps.store.recordRun(runRow(deps, candidate, findings, "failed", { ticket_id: ticketId, decision: chosen.decision as unknown as Record<string, unknown>, change: base.change }));
    return { ...base, outcome: "failed", runId, ticketId, error: publishError };
  }
  const publishedAt = new Date().toISOString();
  const verification = await deps.live.verify(candidate.url, chosen.expect);
  if (!verification.ok) {
    const undone = await rollback();
    const runId = await deps.store.recordRun(runRow(deps, candidate, findings, "rolled_back", { ticket_id: ticketId, decision: chosen.decision as unknown as Record<string, unknown>, change: { ...base.change, restore }, verification: verification as unknown as Record<string, unknown> }));
    return { ...base, outcome: "rolled_back", runId, ticketId, verification, rollback: undone.ok ? "Restored the previous version automatically." : `Automatic rollback failed: ${undone.error}` };
  }
  await deps.live.markTicket(ticketId, "published");
  const runId = await deps.store.recordRun(runRow(deps, candidate, findings, "published", { ticket_id: ticketId, decision: chosen.decision as unknown as Record<string, unknown>, change: { ...base.change, restore }, verification: verification as unknown as Record<string, unknown>, published_at: publishedAt }));
  return { ...base, outcome: "published", runId, ticketId, verification, rollback: rollbackInstructions(candidate) };
}

export function rollbackInstructions(candidate: Candidate) {
  if (candidate.targetKind === "site_page") return `Admin → Site CMS → ${candidate.pageType} page: paste the "before" meta title and description from this report and save. Or POST /api/jobs/daily-improvement/rollback with this run's id.`;
  if (candidate.changeType === "new_page") return "Admin → Automation → Queue: archive the page. Or POST /api/jobs/daily-improvement/rollback with this run's id.";
  return "POST /api/jobs/daily-improvement/rollback with this run's id; it restores the saved \"before\" fields through the same publish path. The before values are also in this report.";
}

/** Undoes a published run through the same publish path, from the "restore" snapshot saved with it. */
export async function rollbackRun(live: LiveOps, run: { url: string; path_key: string; change: Record<string, unknown> }) {
  const restore = (run.change?.restore ?? {}) as { kind?: string; id?: string; slug?: string; fields?: Record<string, unknown> };
  if (restore.kind === "site_page" && restore.id) return live.updateSitePageMeta(restore.id, run.path_key, run.url, restore.fields as { meta_title: string; meta_description: string });
  if (restore.kind === "new_page" && restore.id) return live.archivePage(restore.id, restore.slug ?? "");
  if (restore.kind === "content_page" && restore.id) return live.updateContentPage(restore.id, (restore.fields ?? {}) as SystemPagePatch);
  return { ok: false, error: "This run has no restore snapshot (it was not published)." };
}

export type ImprovementReport = { subject: string; headline: string; lines: string[]; link: string };
export type PrInfo = { url?: string; branch?: string; checks?: string; checksPassed?: boolean; error?: string; summary?: string; diffstat?: string; changedLines?: string[] };

/** The one message the owner gets, or null when there is nothing worth their time. */
export async function reportDailyImprovement(deps: PipelineDeps, input: { dryRun: boolean; result: ApplyResult | null; pr?: PrInfo }) {
  const { result, pr } = input;
  if (!result) return { sent: false, report: null };
  if (result.runId && !input.dryRun && result.outcome === "code_task") {
    await deps.store.updateRun(result.runId, { status: pr?.url ? "pr_opened" : "pr_failed", pr_url: pr?.url ?? "", verification: { checks: pr?.checks ?? "", passed: pr?.checksPassed ?? false, error: pr?.error ?? "" }, change: { summary: pr?.summary ?? "", files: pr?.diffstat ?? "", lines: pr?.changedLines ?? [], branch: pr?.branch ?? "" } });
  }
  // A dry run previews the message the live run would send for the same outcome.
  const preview = result.outcome === "would_publish" ? { ...result, outcome: "published" as const, rollback: rollbackInstructions(result.candidate), verification: { ok: true, status: null, attempts: 0, checks: { not_run_in_dry_run: true } } } : result.outcome === "would_review" ? { ...result, outcome: "in_review" as const } : result;
  const report = composeReport(preview, pr);
  if (!report) return { sent: false, report: null };
  const tracking = await trackingLines(deps.store, deps.now);
  if (tracking.length) report.lines.push("", "Changed pages, 28-day tracking (Search Console):", ...tracking.slice(0, 3));
  if (input.dryRun || !deps.notify) return { sent: false, report };
  await deps.notify(report);
  return { sent: true, report };
}

function composeReport(result: ApplyResult, pr?: PrInfo): ImprovementReport | null {
  const c = result.candidate;
  const evidence = Object.entries(c.evidence).filter(([key]) => !key.startsWith("_")).slice(0, 7).map(([key, value]) => `${key.replaceAll("_", " ")}: ${typeof value === "object" ? JSON.stringify(value) : value}`).join("; ");
  const changeLines = result.change ? Object.keys(result.change.after).map((key) => `${key}: "${(result.change!.before[key] ?? "").slice(0, 160)}" → "${result.change!.after[key].slice(0, 160)}"`) : [];
  const common = [`URL: ${c.url}`, `Why: ${c.reason}`, `Evidence (${SEO_PIPELINE.windowDays} days): ${evidence}`, `SEO audit (claude-seo plugin): ${result.findings.summary}`];
  if (result.outcome === "published") return { subject: `SEO: updated ${c.pathKey}`, headline: `Went live: ${c.changeType.replaceAll("_", " ")} on ${c.url}`, lines: [...common, ...changeLines, `Checked the public page: ${Object.entries(result.verification?.checks ?? {}).map(([key, ok]) => `${key} ${ok ? "ok" : "FAILED"}`).join(", ")}`, `Rollback: ${result.rollback}`], link: c.url };
  if (result.outcome === "rolled_back") return { subject: `SEO: change on ${c.pathKey} rolled back`, headline: `Needs your input: the change on ${c.url} did not show up correctly and was undone`, lines: [...common, ...changeLines, `Verification: ${JSON.stringify(result.verification?.checks ?? {})} (HTTP ${result.verification?.status ?? "none"})`, result.rollback ?? ""], link: "/admin/automation/tickets" };
  if (result.outcome === "in_review") return { subject: `SEO: review needed for ${c.pathKey}`, headline: `Needs your input: a ${c.changeType.replaceAll("_", " ")} for ${c.url} is in the review queue`, lines: [...common, ...changeLines, `Why it was not published automatically: ${result.decision?.reasons.join(" ")}`], link: result.ticketId ? `/admin/automation/tickets?ticket=${result.ticketId}` : "/admin/automation/queue" };
  if (result.outcome === "code_task" && pr && (pr.url || pr.checksPassed)) {
    // What changed comes first: the Telegram message keeps only the first lines.
    const changed = [`What changed: ${pr.summary || "see the PR"}`, ...(pr.changedLines ?? []).slice(0, 6).map((line) => `  ${line}`), ...(pr.diffstat ? [`Files: ${pr.diffstat}`] : [])];
    const merge = pr.url ? `To accept it: open ${pr.url}, check the change, then press "Merge pull request" (Vercel deploys main). To reject it: "Close pull request".` : "Dry run: the branch was not pushed and no PR was opened.";
    return { subject: `SEO: please review and merge the fix for ${c.pathKey}`, headline: pr.url ? `Needs your OK: a code fix for ${c.url} is ready to merge into main (not merged yet)` : `Would open a PR for ${c.url} and ask you to merge it`, lines: [...changed, merge, ...common, `Checks: ${pr.checks ?? "passed"}`, "Rollback: close the PR unmerged; after merging, revert the merge commit (git revert -m 1 <merge sha>) and push."], link: pr.url || c.url };
  }
  if (result.outcome === "code_task" && pr && !pr.url) return { subject: `SEO: code fix for ${c.pathKey} needs you`, headline: `Needs your input: the automatic fix for ${c.url} ${pr.checks === "not run" ? "could not be made" : "did not pass checks"}, so no PR was opened`, lines: [...common, `Checks: ${pr.checks ?? ""}`, (pr.error ?? "").slice(0, 300)], link: "/admin/automation/tickets" };
  if (result.outcome === "failed" && result.runId) return { subject: `SEO: publish failed for ${c.pathKey}`, headline: `Needs your input: publishing to ${c.url} failed`, lines: [...common, result.error ?? ""], link: "/admin/automation/tickets" };
  return null;
}

/** 28-day before/after lines for pages the pipeline changed, plus AI-search observations kept apart from them. */
export async function trackingLines(store: ImprovementStore, now: Date) {
  const ledger = await store.ledger();
  const published = ledger.rows.filter((row) => !row.dryRun && row.status === "published" && row.publishedAt);
  if (!published.length) return [];
  const since = new Date(Math.min(...published.map((row) => new Date(row.publishedAt!).getTime())) - (SEO_PIPELINE.windowDays + 1) * 864e5).toISOString().slice(0, 10);
  const [gsc, bookings, citations] = await Promise.all([store.gscRows(since), store.bookings(since), store.aiCitations(since)]);
  const outcomes = measureChangedPages(published.map((row) => ({ url: row.url, pathKey: row.pathKey, changeType: row.changeType, publishedAt: row.publishedAt! })), { gsc, bookings, citations }, now);
  const lines = outcomeLines(outcomes);
  const observed = outcomes.filter((row) => row.aiCitationObservations.after > 0);
  if (observed.length) lines.push(`AI-search observations (not a measured gain): ${observed.map((row) => `${row.url} cited in ${row.aiCitationObservations.after} probe answer(s) since the change (${row.aiCitationObservations.engines.join(", ")})`).join("; ")}`);
  return lines;
}
