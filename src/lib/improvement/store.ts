import type { SupabaseClient } from "@supabase/supabase-js";
import { createServiceSupabaseClient } from "@/lib/supabase/service";
import { selectAll } from "@/lib/supabase/select-all";
import { SEO_PIPELINE } from "@/config/seo-pipeline";
import { SupabaseDecisionStore } from "@/lib/decisions/store";
import { reviewerFor } from "@/lib/decisions/engine";
import type { DecisionCandidate } from "@/lib/decisions/types";
import { SupabaseGenerationStore } from "@/lib/generation/store";
import { normalizePath, type LedgerEntry } from "./policy";
import type { BacklogTicket, Candidate, ContentPageRef } from "./candidates";

export type RunRow = {
  id?: string;
  run_date: string;
  dry_run: boolean;
  status: "skipped" | "published" | "in_review" | "pr_opened" | "pr_failed" | "rolled_back" | "failed" | "code_pending";
  change_type: string;
  target_kind: string;
  target_id: string | null;
  ticket_id: string | null;
  url: string;
  path_key: string;
  topic_key: string;
  evidence: Record<string, unknown>;
  findings: Record<string, unknown>;
  decision: Record<string, unknown>;
  change: Record<string, unknown>;
  verification: Record<string, unknown>;
  pr_url: string;
  published_at: string | null;
};

export interface ImprovementStore {
  gscRows(sinceDate: string): Promise<Array<{ date: string; page_url: string; query: string; clicks: number; impressions: number; position: number }>>;
  tickets(): Promise<BacklogTicket[]>;
  contentPages(): Promise<ContentPageRef[]>;
  ledger(): Promise<{ available: boolean; rows: Array<LedgerEntry & { id: string; url: string; changeType: string; prUrl: string }> }>;
  entities(): Promise<string[]>;
  livePage(candidate: Candidate): Promise<Record<string, unknown> | null>;
  publishedLinks(): Promise<Array<{ slug: string; title: string }>>;
  ensureTicket(candidate: Candidate): Promise<string>;
  sendToReview(ticketId: string, proposal: unknown): Promise<void>;
  recordRun(row: RunRow): Promise<string>;
  updateRun(id: string, patch: Partial<RunRow>): Promise<void>;
  bookings(sinceDate: string): Promise<Array<{ created_at: string; page_path: string }>>;
  aiCitations(sinceDate: string): Promise<Array<{ date: string; engine: string; question: string; our_urls_cited: string[] }>>;
}

const TICKET_STATUSES = ["open", "brief_ready", "draft_ready", "in_review", "changes_requested", "generating"];

export class SupabaseImprovementStore implements ImprovementStore {
  constructor(private readonly db: SupabaseClient = createServiceSupabaseClient()) {}

  async gscRows(sinceDate: string) {
    const { data, error } = await selectAll((from, to) => this.db.from("signals_search_console").select("date,page_url,query,clicks,impressions,position").gte("date", sinceDate).order("id").range(from, to));
    if (error) throw new Error(error.message);
    return (data ?? []).map((row) => ({ date: String(row.date), page_url: String(row.page_url), query: String(row.query), clicks: Number(row.clicks), impressions: Number(row.impressions), position: Number(row.position) }));
  }

  async tickets() {
    const { data, error } = await selectAll((from, to) => this.db.from("content_tickets").select("id,type,status,priority_score,target_page_id,suggested_slug,suggested_page_type,target_keywords,evidence").in("status", TICKET_STATUSES).order("id").range(from, to));
    if (error) throw new Error(error.message);
    return (data ?? []).map((row) => ({ id: String(row.id), type: String(row.type), status: String(row.status), priorityScore: Number(row.priority_score ?? 0), targetPageId: row.target_page_id ? String(row.target_page_id) : null, suggestedSlug: String(row.suggested_slug ?? ""), suggestedPageType: String(row.suggested_page_type ?? ""), targetKeywords: Array.isArray(row.target_keywords) ? row.target_keywords.map(String) : [], evidence: (row.evidence ?? {}) as Record<string, unknown> }));
  }

  async contentPages() {
    const { data, error } = await selectAll((from, to) => this.db.from("content_pages").select("id,slug,page_type,status").order("id").range(from, to));
    if (error) throw new Error(error.message);
    return (data ?? []).map((row) => ({ id: String(row.id), slug: String(row.slug), pageType: String(row.page_type), status: String(row.status) }));
  }

  async ledger() {
    const since = new Date(Date.now() - LEDGER_LOOKBACK_DAYS * 864e5).toISOString();
    const { data, error } = await this.db.from("improvement_runs").select("id,status,dry_run,path_key,topic_key,url,change_type,pr_url,created_at,published_at").gte("created_at", since).order("created_at", { ascending: false }).limit(1000);
    // Before the migration is applied the table does not exist; a dry run still works and says so.
    if (error && /improvement_runs|relation|schema cache/i.test(error.message)) return { available: false, rows: [] };
    if (error) throw new Error(error.message);
    return { available: true, rows: (data ?? []).map((row) => ({ id: String(row.id), status: String(row.status), dryRun: Boolean(row.dry_run), pathKey: String(row.path_key ?? ""), topicKey: String(row.topic_key ?? ""), url: String(row.url ?? ""), changeType: String(row.change_type ?? ""), prUrl: String(row.pr_url ?? ""), createdAt: String(row.created_at), publishedAt: row.published_at ? String(row.published_at) : null })) };
  }

  async entities() {
    const [brands, clinics] = await Promise.all([this.db.from("brands").select("name"), this.db.from("clinics").select("name,city,locality")]);
    const names = new Set<string>();
    for (const row of brands.data ?? []) if (row.name) names.add(String(row.name));
    for (const row of clinics.data ?? []) for (const value of [row.name, row.city, row.locality]) if (value) names.add(String(value));
    return [...names];
  }

  async livePage(candidate: Candidate) {
    if (candidate.targetKind === "content_page" && candidate.targetId) {
      const { data, error } = await this.db.from("content_pages").select("id,slug,page_type,status,title,meta_title,meta_description,answer_summary,body_markdown,faq_items,sources,internal_links,json_ld").eq("id", candidate.targetId).maybeSingle();
      if (error) throw new Error(error.message);
      return data;
    }
    if (candidate.targetKind === "site_page" && candidate.targetId) {
      const { data, error } = await this.db.from("site_pages").select("id,meta_title,meta_description").eq("id", candidate.targetId).maybeSingle();
      if (error) throw new Error(error.message);
      return data ?? { id: candidate.targetId, meta_title: "", meta_description: "" };
    }
    return null;
  }

  async publishedLinks() {
    return new SupabaseGenerationStore(this.db).publishedLinks();
  }

  /** Puts the candidate into the existing ticket queue (deduplicated by type + target) and returns its id. */
  async ensureTicket(candidate: Candidate) {
    if (candidate.ticketId) return candidate.ticketId;
    const decisions = new SupabaseDecisionStore();
    const type = candidate.changeType === "code_fix" ? "technical_issue" : candidate.changeType === "add_faq" ? "add_faq" : "meta_rewrite";
    const decision: DecisionCandidate = { type, target: candidate.targetId ?? candidate.pathKey, priorityScore: candidate.score, reason: candidate.reason, evidence: { ...candidate.evidence, url: candidate.url, source: "daily-improvement" }, targetPageId: candidate.targetKind === "content_page" ? candidate.targetId ?? undefined : undefined, targetKeywords: candidate.evidence.top_query ? [String(candidate.evidence.top_query)] : [] };
    const existing = (await decisions.listOpen()).find((ticket) => ticket.type === type && ticket.target === decision.target);
    const reviewers = await decisions.reviewers();
    const saved = await decisions.save(decision, reviewerFor(decision, reviewers), existing);
    return saved.id;
  }

  /** The same hand-off the generator uses for proposals: the ticket shows up in the review queue and the reviewer digest. */
  async sendToReview(ticketId: string, proposal: unknown) {
    const generation = new SupabaseGenerationStore(this.db);
    await generation.updateTicket(ticketId, { status: "draft_ready", pasted_response: proposal, last_error: "" });
  }

  async recordRun(row: RunRow) {
    const { data, error } = await this.db.from("improvement_runs").insert(row).select("id").single();
    if (error) throw new Error(error.message);
    return String(data.id);
  }

  async updateRun(id: string, patch: Partial<RunRow>) {
    const { error } = await this.db.from("improvement_runs").update(patch).eq("id", id);
    if (error) throw new Error(error.message);
  }

  async bookings(sinceDate: string) {
    const { data, error } = await selectAll((from, to) => this.db.from("form_leads").select("created_at,page_path").gte("created_at", sinceDate).order("id").range(from, to));
    if (error) throw new Error(error.message);
    return (data ?? []).map((row) => ({ created_at: String(row.created_at), page_path: normalizePath(String(row.page_path ?? "")) }));
  }

  async aiCitations(sinceDate: string) {
    const { data, error } = await selectAll((from, to) => this.db.from("signals_ai_visibility").select("date,engine,question,our_urls_cited").gte("date", sinceDate).order("id").range(from, to));
    if (error) throw new Error(error.message);
    return (data ?? []).map((row) => ({ date: String(row.date), engine: String(row.engine), question: String(row.question), our_urls_cited: Array.isArray(row.our_urls_cited) ? row.our_urls_cited.map(String) : [] }));
  }
}

export const LEDGER_LOOKBACK_DAYS = SEO_PIPELINE.cooldownDays * 2;
