// Going live, checking the public page, and undoing a change. Content pages
// go through the automation publish path in review.ts; hub-page metadata goes
// through the site CMS table the admin editor writes, with the same side effects.
import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { runPublishSideEffects } from "@/lib/automation/publish-effects";
import { publishSystemDraft, publishSystemPageUpdate, type SystemPagePatch } from "@/lib/automation/review";
import { publishAutomationEvent } from "@/lib/automation/events";
import { invalidateSiteCms } from "@/lib/site-cms";
import { revalidateContentSeo } from "@/lib/content-revalidate";
import { SEO_PIPELINE } from "@/config/seo-pipeline";

export async function updateSitePageMeta(db: SupabaseClient, pageId: string, path: string, url: string, meta: { meta_title: string; meta_description: string }) {
  const { data: current, error } = await db.from("site_pages").select("id,meta_title,meta_description").eq("id", pageId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  const before = { meta_title: String(current?.meta_title ?? ""), meta_description: String(current?.meta_description ?? "") };
  const saved = current
    ? await db.from("site_pages").update(meta).eq("id", pageId)
    : await db.from("site_pages").insert({ id: pageId, ...meta });
  if (saved.error) return { ok: false as const, error: saved.error.message };
  const sideEffects = await runPublishSideEffects({ slug: pageId, url, pageType: "site_page" }, { revalidate: () => { invalidateSiteCms(); revalidatePath(path); } });
  await publishAutomationEvent("page.updated", { sitePageId: pageId, path });
  return { ok: true as const, before, sideEffects };
}

export async function archiveSystemPage(db: SupabaseClient, pageId: string, slug: string) {
  const { error } = await db.from("content_pages").update({ status: "archived" }).eq("id", pageId);
  if (error) return { ok: false as const, error: error.message };
  revalidateContentSeo(slug);
  await publishAutomationEvent("page.archived", { pageId });
  return { ok: true as const };
}

export { publishSystemDraft, publishSystemPageUpdate, type SystemPagePatch };

export type Expectation = { title?: string; description?: string; contains?: string[] };
export type Verification = { ok: boolean; status: number | null; attempts: number; checks: Record<string, boolean>; canonical?: string; canonicalIsSelf?: boolean; error?: string };

const decode = (value: string) => value.replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const squash = (value: string) => decode(value).replace(/\s+/g, " ").trim().toLowerCase();

export function checkHtml(html: string, url: string, expect: Expectation) {
  const head = html.slice(0, html.indexOf("</head>") > 0 ? html.indexOf("</head>") : 50_000);
  const title = squash(head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const description = squash(head.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i)?.[1] ?? "");
  const robots = squash(head.match(/<meta[^>]+name="robots"[^>]+content="([^"]*)"/i)?.[1] ?? "");
  const canonical = head.match(/<link[^>]+rel="canonical"[^>]+href="([^"]*)"/i)?.[1] ?? "";
  const body = squash(html);
  // The canonical is recorded but not required: until the self-canonical fix ships, most pages point at the homepage.
  const checks: Record<string, boolean> = { indexable: !robots.includes("noindex") };
  if (expect.title) checks.title = title.includes(squash(expect.title));
  if (expect.description) checks.description = description === squash(expect.description);
  for (const [index, text] of (expect.contains ?? []).entries()) checks[`contains_${index + 1}`] = body.includes(squash(text).slice(0, 80));
  return { checks, canonical, canonicalIsSelf: canonical.replace(/\/$/, "") === url.replace(/\/$/, "") };
}

/** Re-fetches the public URL until it shows the change, or the timeout passes. */
export async function verifyPublicPage(url: string, expect: Expectation, options: { fetcher?: typeof fetch; timeoutSeconds?: number; intervalMs?: number } = {}): Promise<Verification> {
  const fetcher = options.fetcher ?? fetch;
  const deadline = Date.now() + (options.timeoutSeconds ?? SEO_PIPELINE.verifyTimeoutSeconds) * 1000;
  let attempts = 0;
  let last: Verification = { ok: false, status: null, attempts: 0, checks: {} };
  do {
    attempts += 1;
    try {
      const response = await fetcher(url, { headers: { "user-agent": "HearingHopeVerifier/1.0", "cache-control": "no-cache" }, redirect: "follow", cache: "no-store" });
      const html = await response.text();
      const { checks, canonical, canonicalIsSelf } = checkHtml(html, url, expect);
      last = { ok: response.status === 200 && Object.values(checks).every(Boolean), status: response.status, attempts, checks, canonical, canonicalIsSelf };
      if (last.ok) return last;
    } catch (error) {
      last = { ok: false, status: null, attempts, checks: {}, error: error instanceof Error ? error.message : "fetch failed" };
    }
    if (Date.now() + (options.intervalMs ?? 10_000) > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 10_000));
  } while (Date.now() < deadline);
  return last;
}
