import type { SupabaseClient } from "@supabase/supabase-js";
import { publishAutomationEvent } from "@/lib/automation/events";
import { runPublishSideEffects } from "@/lib/automation/publish-effects";
import { findReviewerMarkers, reviewerMarkerError } from "@/lib/automation/reviewer-markers";
import { site } from "@/lib/site";

type Db = SupabaseClient;

async function reviewerForUser(supabase: Db, userId: string) {
  const { data, error } = await supabase
    .from("team_members")
    .select("id, is_reviewer")
    .eq("auth_user_id", userId)
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message, status: 500 };
  if (!data?.is_reviewer) {
    return { ok: false as const, error: "Only a reviewer can take this action.", status: 403 };
  }
  return { ok: true as const, reviewerId: String(data.id) };
}

async function syncTicket(supabase: Db, pageId: string, status: string, resolved: boolean) {
  const patch: Record<string, unknown> = { status };
  if (resolved) patch.resolved_at = new Date().toISOString();
  await supabase.from("content_tickets").update(patch).eq("generated_page_id", pageId);
}

export async function approvePageAsReviewer(supabase: Db, userId: string, pageId: string, effects: { publish?: typeof runPublishSideEffects } = {}) {
  const reviewer = await reviewerForUser(supabase, userId);
  if (!reviewer.ok) return reviewer;
  const { data: page, error } = await supabase
    .from("content_pages")
    .select("id, status, slug, page_type, title, meta_title, meta_description, answer_summary, body_markdown, faq_items")
    .eq("id", pageId)
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message, status: 500 };
  if (!page) return { ok: false as const, error: "Page not found.", status: 404 };
  if (!["draft", "in_review", "changes_requested"].includes(String(page.status))) {
    return { ok: false as const, error: "This page is not waiting for review.", status: 400 };
  }
  const markers = findReviewerMarkers(page);
  if (markers.length) return { ok: false as const, error: reviewerMarkerError(markers), status: 400 };

  const reviewedAt = new Date().toISOString();
  const approved = await supabase
    .from("content_pages")
    .update({ status: "approved", reviewed_by_id: reviewer.reviewerId, reviewed_at: reviewedAt })
    .eq("id", pageId)
    .select("id")
    .single();
  if (approved.error) return { ok: false as const, error: approved.error.message, status: 400 };

  const published = await supabase.from("content_pages").update({ status: "published" }).eq("id", pageId).select("*").single();
  if (published.error) return { ok: false as const, error: published.error.message, status: 400 };
  await syncTicket(supabase, pageId, "published", true);
  await finishPublish(published.data, "page.published", effects.publish);
  return { ok: true as const, page: published.data };
}

async function finishPublish(page: Record<string, unknown>, event: "page.published" | "page.updated", publish: typeof runPublishSideEffects = runPublishSideEffects) {
  const sideEffects = await publish({ slug: String(page.slug), url: `${site.url}/${page.slug}`, pageType: String(page.page_type) });
  await publishAutomationEvent(event, { pageId: page.id, slug: page.slug, pageType: page.page_type });
  return sideEffects;
}

// Fields the daily improvement pipeline may change on a live page. Reviewer fields are deliberately absent.
const SYSTEM_EDITABLE = ["title", "meta_title", "meta_description", "answer_summary", "body_markdown", "faq_items", "sources", "internal_links", "json_ld"] as const;
export type SystemPagePatch = Partial<Record<(typeof SYSTEM_EDITABLE)[number], unknown>>;

/**
 * The automated counterpart of Approve, used only by the daily improvement pipeline for changes
 * its publishing policy cleared. It never sets reviewed_by_id/reviewed_at, so the page does not
 * claim a human review it did not get. Returns the previous field values for rollback.
 */
export async function publishSystemPageUpdate(supabase: Db, pageId: string, patch: SystemPagePatch, effects: { publish?: typeof runPublishSideEffects } = {}) {
  const fields = SYSTEM_EDITABLE.filter((key) => patch[key] !== undefined);
  const { data: current, error } = await supabase.from("content_pages").select(["id", "slug", "page_type", "status", ...fields].join(",")).eq("id", pageId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!current) return { ok: false as const, error: "Page not found." };
  const row = current as unknown as Record<string, unknown>;
  if (row.status !== "published") return { ok: false as const, error: "Only a live page can be updated by the pipeline." };
  const markers = findReviewerMarkers(patch as Record<string, unknown>);
  if (markers.length) return { ok: false as const, error: reviewerMarkerError(markers) };
  const update = Object.fromEntries(fields.map((key) => [key, patch[key]]));
  const updated = await supabase.from("content_pages").update(update).eq("id", pageId).select("*").single();
  if (updated.error) return { ok: false as const, error: updated.error.message };
  const before = Object.fromEntries(fields.map((key) => [key, row[key]])) as SystemPagePatch;
  const sideEffects = await finishPublish(updated.data, "page.updated", effects.publish);
  return { ok: true as const, page: updated.data, before, sideEffects };
}

/** Publishes a pipeline-written draft as a new page, with the same side effects as Approve but no reviewer. */
export async function publishSystemDraft(supabase: Db, pageId: string, effects: { publish?: typeof runPublishSideEffects } = {}) {
  const { data: page, error } = await supabase.from("content_pages").select("id, status, page_type, title, meta_title, meta_description, answer_summary, body_markdown, faq_items").eq("id", pageId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!page || page.status !== "draft") return { ok: false as const, error: "Only a draft can be published by the pipeline." };
  const markers = findReviewerMarkers(page);
  if (markers.length) return { ok: false as const, error: reviewerMarkerError(markers) };
  const published = await supabase.from("content_pages").update({ status: "published" }).eq("id", pageId).select("*").single();
  if (published.error) return { ok: false as const, error: published.error.message };
  await syncTicket(supabase, pageId, "published", true);
  const sideEffects = await finishPublish(published.data, "page.published", effects.publish);
  return { ok: true as const, page: published.data, sideEffects };
}

export async function requestPageChanges(supabase: Db, userId: string, pageId: string, notes: string) {
  const reviewer = await reviewerForUser(supabase, userId);
  if (!reviewer.ok) return reviewer;
  const trimmed = notes.trim();
  if (!trimmed) return { ok: false as const, error: "Add a note describing the changes.", status: 400 };
  const { data, error } = await supabase
    .from("content_pages")
    .update({ status: "changes_requested", review_notes: trimmed })
    .eq("id", pageId)
    .select("*")
    .single();
  if (error) return { ok: false as const, error: error.message, status: 400 };
  await syncTicket(supabase, pageId, "changes_requested", false);
  return { ok: true as const, page: data };
}

export async function dismissPage(supabase: Db, userId: string, pageId: string) {
  const reviewer = await reviewerForUser(supabase, userId);
  if (!reviewer.ok) return reviewer;
  const { data, error } = await supabase.from("content_pages").update({ status: "archived" }).eq("id", pageId).select("*").single();
  if (error) return { ok: false as const, error: error.message, status: 400 };
  await syncTicket(supabase, pageId, "dismissed", true);
  await publishAutomationEvent("page.archived", { pageId });
  return { ok: true as const, page: data };
}
