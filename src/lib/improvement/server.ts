import { createServiceSupabaseClient } from "@/lib/supabase/service";
import { getConfiguredLlmProvider } from "@/lib/generation/providers";
import { SupabaseGenerationStore } from "@/lib/generation/store";
import { site } from "@/lib/site";
import { sendImprovementReport, SupabaseNotificationJobStore } from "@/lib/notifications/jobs";
import { loadApprovedFacts } from "./facts";
import { archiveSystemPage, publishSystemDraft, publishSystemPageUpdate, updateSitePageMeta, verifyPublicPage } from "./live";
import type { LiveOps, PipelineDeps } from "./pipeline";
import { SupabaseImprovementStore } from "./store";

/** Publishing is off unless this is exactly "true". */
export function autoPublishEnabled() {
  return process.env.SEO_AUTOPUBLISH_ENABLED === "true";
}

export function productionDeps(): PipelineDeps {
  const db = createServiceSupabaseClient();
  const generation = new SupabaseGenerationStore(db);
  const live: LiveOps = {
    updateContentPage: (pageId, patch) => publishSystemPageUpdate(db, pageId, patch),
    publishDraft: (pageId) => publishSystemDraft(db, pageId),
    createDraft: async (candidate, ticketId, page) => {
      const ticket = { id: ticketId, priorityScore: Math.round(candidate.score) } as Parameters<typeof generation.createDraft>[0];
      const pageId = await generation.createDraft(ticket, { slug: String(page.slug ?? candidate.pathKey.replace(/^\//, "")), pageType: String(page.page_type ?? candidate.pageType), title: String(page.title ?? ""), metaTitle: String(page.meta_title ?? ""), metaDescription: String(page.meta_description ?? ""), answerSummary: String(page.answer_summary ?? ""), bodyMarkdown: String(page.body_markdown ?? ""), faqItems: page.faq_items ?? [], sources: page.sources ?? [], internalLinks: page.internal_links ?? [], jsonLd: {}, generationMeta: { source: "ai", trigger_ticket_id: ticketId, pipeline: "daily-improvement", generated_at: new Date().toISOString() } });
      await generation.updateTicket(ticketId, { generated_page_id: pageId });
      return pageId;
    },
    archivePage: (pageId, slug) => archiveSystemPage(db, pageId, slug),
    updateSitePageMeta: (pageId, path, url, meta) => updateSitePageMeta(db, pageId, path, url, meta),
    markTicket: async (ticketId, status) => generation.updateTicket(ticketId, { status, resolved_at: new Date().toISOString() }),
    verify: (url, expect) => verifyPublicPage(url, expect),
  };
  return {
    store: new SupabaseImprovementStore(db),
    provider: getConfiguredLlmProvider(),
    facts: loadApprovedFacts(),
    now: new Date(),
    siteUrl: process.env.SITE_URL || site.url,
    autoPublishEnabled: autoPublishEnabled(),
    live,
    notify: async (report) => { await sendImprovementReport(new SupabaseNotificationJobStore(), report); },
  };
}
