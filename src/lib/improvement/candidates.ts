// Turns Search Console evidence and the existing ticket backlog into a ranked
// list of improvement candidates. Pure: the store supplies the rows.
import { EXPECTED_CTR_BY_POSITION, SEO_PIPELINE, SITE_PAGE_PATHS } from "@/config/seo-pipeline";
import { dedupeBlock, normalizePath, topicKey, type ChangeType, type LedgerEntry, type TargetKind } from "./policy";

export type PageStats = { pathKey: string; url: string; clicks: number; impressions: number; position: number; previousPosition: number | null; topQuery: string; topQueryImpressions: number };
export type BacklogTicket = { id: string; type: string; status: string; priorityScore: number; targetPageId: string | null; suggestedSlug: string; suggestedPageType: string; targetKeywords: string[]; evidence: Record<string, unknown> };
export type ContentPageRef = { id: string; slug: string; pageType: string; status: string };

export type Candidate = {
  key: string;
  source: "search_console" | "backlog";
  tier: 0 | 1; // 0 = existing page, 1 = new page
  score: number;
  changeType: ChangeType;
  targetKind: TargetKind;
  pathKey: string;
  url: string;
  topicKey: string;
  pageType: string;
  targetId: string | null;
  ticketId: string | null;
  reason: string;
  evidence: Record<string, unknown>;
};

export type CandidateInput = { now: Date; siteUrl: string; pages: PageStats[]; tickets: BacklogTicket[]; contentPages: ContentPageRef[]; ledger: LedgerEntry[] };

const WAITING = new Set(["brief_ready", "draft_ready", "in_review", "changes_requested", "generating"]);
const ACTIONABLE = new Set(["open"]);

function expectedCtr(position: number) {
  const index = Math.min(Math.max(Math.round(position), 1), 10) - 1;
  return EXPECTED_CTR_BY_POSITION[index];
}

export function targetForPath(pathKey: string, contentPages: ContentPageRef[]): { kind: TargetKind; id: string | null; pageType: string } {
  const sitePage = SITE_PAGE_PATHS[pathKey];
  if (sitePage) return { kind: "site_page", id: sitePage, pageType: sitePage };
  const slug = pathKey.replace(/^\//, "");
  const page = contentPages.find((row) => row.status === "published" && row.slug === slug);
  if (page) return { kind: "content_page", id: page.id, pageType: page.pageType };
  return { kind: "code", id: null, pageType: "code" };
}

function round(value: number, digits = 3) {
  return Number(value.toFixed(digits));
}

export function buildCandidates(input: CandidateInput) {
  const t = SEO_PIPELINE;
  const site = input.siteUrl.replace(/\/$/, "");
  const candidates: Candidate[] = [];
  const statsByPath = new Map(input.pages.map((page) => [page.pathKey, page]));
  const waitingTargets = new Set(input.tickets.filter((ticket) => WAITING.has(ticket.status)).flatMap((ticket) => [ticket.targetPageId, ticket.suggestedSlug ? `/${ticket.suggestedSlug}` : null, String(ticket.evidence._dedupeTarget ?? "")]).filter(Boolean) as string[]);

  for (const page of input.pages) {
    if (page.impressions < t.minImpressions) continue;
    const target = targetForPath(page.pathKey, input.contentPages);
    const ctr = page.impressions ? page.clicks / page.impressions : 0;
    const evidence = { window_days: t.windowDays, clicks: page.clicks, impressions: page.impressions, ctr: round(ctr), position: round(page.position, 1), previous_position: page.previousPosition === null ? null : round(page.previousPosition, 1), top_query: page.topQuery, top_query_impressions: page.topQueryImpressions };
    // Search Console reports http/non-www variants too; always act on the canonical address.
    const base = { source: "search_console" as const, tier: 0 as const, targetKind: target.kind, pathKey: page.pathKey, url: `${site}${page.pathKey === "/" ? "/" : page.pathKey}`, topicKey: topicKey(page.topQuery), pageType: target.pageType, targetId: target.id, ticketId: null };

    const expected = expectedCtr(page.position);
    if (page.impressions >= t.lowCtr.minImpressions && page.position <= t.lowCtr.maxPosition && ctr < expected * t.lowCtr.ctrShareOfExpected) {
      const missedClicks = page.impressions * (expected - ctr);
      candidates.push({ ...base, key: `meta:${page.pathKey}`, changeType: target.kind === "code" ? "code_fix" : "meta_rewrite", score: target.kind === "code" ? missedClicks * 0.8 : missedClicks, reason: `Ranks at ${round(page.position, 1)} but gets ${(ctr * 100).toFixed(1)}% CTR against ~${(expected * 100).toFixed(0)}% expected; about ${Math.round(missedClicks)} clicks a month are being left on the table.`, evidence: { ...evidence, expected_ctr: expected, estimated_missed_clicks: Math.round(missedClicks) } });
      continue;
    }
    if (target.kind === "content_page" && page.impressions >= t.strikingDistance.minImpressions && page.position >= t.strikingDistance.minPosition && page.position <= t.strikingDistance.maxPosition) {
      const gain = page.impressions * (expectedCtr(5) - ctr) * 0.5;
      candidates.push({ ...base, key: `faq:${page.pathKey}`, changeType: "add_faq", score: gain, reason: `Sits at position ${round(page.position, 1)} for "${page.topQuery}"; answering the question more directly could move it onto page one.`, evidence: { ...evidence, estimated_gain_clicks: Math.round(gain) } });
    }
  }

  for (const ticket of input.tickets) {
    if (!ACTIONABLE.has(ticket.status)) continue;
    if (ticket.type === "technical_issue") {
      const url = String(ticket.evidence.url ?? ticket.evidence._dedupeTarget ?? "");
      if (!url) continue;
      const pathKey = normalizePath(url);
      candidates.push({ key: `ticket:${ticket.id}`, source: "backlog", tier: 0, score: Math.max(ticket.priorityScore, 1), changeType: "code_fix", targetKind: "code", pathKey, url: `${site}${pathKey === "/" ? "" : pathKey}`, topicKey: "", pageType: "code", targetId: null, ticketId: ticket.id, reason: "Core Web Vitals regression recorded by the PageSpeed sync.", evidence: ticket.evidence });
      continue;
    }
    if (["meta_rewrite", "refresh", "add_faq"].includes(ticket.type) && ticket.targetPageId) {
      const page = input.contentPages.find((row) => row.id === ticket.targetPageId && row.status === "published");
      if (!page) continue;
      const pathKey = `/${page.slug}`;
      const stats = statsByPath.get(pathKey);
      if (!stats || stats.impressions < t.minImpressions) continue;
      candidates.push({ key: `ticket:${ticket.id}`, source: "backlog", tier: 0, score: ticket.priorityScore, changeType: ticket.type as ChangeType, targetKind: "content_page", pathKey, url: `${site}${pathKey}`, topicKey: topicKey(ticket.targetKeywords[0] ?? stats.topQuery), pageType: page.pageType, targetId: page.id, ticketId: ticket.id, reason: `Backlog ticket: ${ticket.type}.`, evidence: { ...ticket.evidence, impressions: stats.impressions, clicks: stats.clicks, position: round(stats.position, 1) } });
      continue;
    }
    if (ticket.type === "new_page" && ticket.suggestedSlug) {
      const query = (ticket.evidence.query ?? {}) as { query?: string; impressions?: number; position?: number };
      const impressions = Number(query.impressions ?? 0);
      if (impressions < t.minImpressions) continue; // staff/competitor tickets without search evidence stay with the reviewer
      const pathKey = `/${ticket.suggestedSlug}`;
      candidates.push({ key: `ticket:${ticket.id}`, source: "backlog", tier: 1, score: ticket.priorityScore * 0.25, changeType: "new_page", targetKind: "content_page", pathKey, url: `${site}${pathKey}`, topicKey: topicKey(String(query.query ?? ticket.targetKeywords[0] ?? ticket.suggestedSlug)), pageType: ticket.suggestedPageType || "guide", targetId: null, ticketId: ticket.id, reason: `Searchers asked "${query.query ?? ticket.targetKeywords[0]}" ${impressions} times with no strong page to land on.`, evidence: ticket.evidence });
    }
  }

  const ranked = candidates.sort((a, b) => a.tier - b.tier || b.score - a.score);
  const eligible: Candidate[] = [];
  const skipped: Array<{ key: string; url: string; why: string }> = [];
  const seenPaths = new Set<string>();
  const seenTopics = new Set<string>();
  for (const candidate of ranked) {
    const blocked = dedupeBlock(candidate, input.ledger, input.now)
      ?? (seenPaths.has(candidate.pathKey) ? "Same URL as a higher-ranked candidate today." : null)
      ?? (candidate.topicKey && seenTopics.has(candidate.topicKey) ? "Same topic as a higher-ranked candidate today." : null)
      ?? ((candidate.targetId && waitingTargets.has(candidate.targetId)) || waitingTargets.has(candidate.pathKey) ? "A draft for this page is already waiting in the review queue." : null);
    if (blocked) {
      skipped.push({ key: candidate.key, url: candidate.url, why: blocked });
      continue;
    }
    seenPaths.add(candidate.pathKey);
    if (candidate.topicKey) seenTopics.add(candidate.topicKey);
    eligible.push(candidate);
  }
  return { eligible, skipped, total: candidates.length };
}

/** Aggregates raw Search Console rows (one per date/page/query/country/device) into per-URL stats for the current and previous windows. */
export function aggregatePageStats(rows: Array<{ date: string; page_url: string; query: string; clicks: number; impressions: number; position: number }>, now: Date): PageStats[] {
  const days = SEO_PIPELINE.windowDays;
  // Search Console data lags ~2 days; anchor the windows on the newest row so a late sync does not shrink the window.
  const newest = rows.reduce((max, row) => (row.date > max ? row.date : max), "");
  const end = newest ? new Date(`${newest}T00:00:00Z`) : now;
  const start = new Date(end.getTime() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const previousStart = new Date(end.getTime() - (2 * days - 1) * 864e5).toISOString().slice(0, 10);
  type Acc = { url: string; clicks: number; impressions: number; positionWeight: number; prevImpressions: number; prevPositionWeight: number; queries: Map<string, number> };
  const byPath = new Map<string, Acc>();
  for (const row of rows) {
    if (row.date < previousStart) continue;
    const pathKey = normalizePath(row.page_url);
    const acc = byPath.get(pathKey) ?? { url: row.page_url.split("#")[0], clicks: 0, impressions: 0, positionWeight: 0, prevImpressions: 0, prevPositionWeight: 0, queries: new Map() };
    if (row.date >= start) {
      acc.clicks += Number(row.clicks);
      acc.impressions += Number(row.impressions);
      acc.positionWeight += Number(row.position) * Number(row.impressions);
      acc.queries.set(row.query, (acc.queries.get(row.query) ?? 0) + Number(row.impressions));
    } else {
      acc.prevImpressions += Number(row.impressions);
      acc.prevPositionWeight += Number(row.position) * Number(row.impressions);
    }
    byPath.set(pathKey, acc);
  }
  return [...byPath.entries()].filter(([, acc]) => acc.impressions > 0).map(([pathKey, acc]) => {
    const [topQuery, topQueryImpressions] = [...acc.queries.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    return { pathKey, url: acc.url, clicks: acc.clicks, impressions: acc.impressions, position: acc.positionWeight / acc.impressions, previousPosition: acc.prevImpressions ? acc.prevPositionWeight / acc.prevImpressions : null, topQuery, topQueryImpressions };
  });
}
