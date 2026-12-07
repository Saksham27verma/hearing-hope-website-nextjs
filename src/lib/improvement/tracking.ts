// 28-day before/after measurement for pages the pipeline changed. Pure.
import { SEO_PIPELINE } from "@/config/seo-pipeline";
import { normalizePath } from "./policy";

export type ChangedPage = { url: string; pathKey: string; changeType: string; publishedAt: string };
export type Outcome = {
  url: string;
  changeType: string;
  publishedAt: string;
  daysMeasured: number;
  complete: boolean;
  before: { clicks: number; impressions: number; bookings: number };
  after: { clicks: number; impressions: number; bookings: number };
  /** AI-search citations are observations from the probe job, not a measured result of the change. */
  aiCitationObservations: { before: number; after: number; engines: string[] };
};

const day = (value: Date) => value.toISOString().slice(0, 10);

export function measureChangedPages(pages: ChangedPage[], data: { gsc: Array<{ date: string; page_url: string; clicks: number; impressions: number }>; bookings: Array<{ created_at: string; page_path: string }>; citations: Array<{ date: string; engine: string; our_urls_cited: string[] }> }, now: Date): Outcome[] {
  const window = SEO_PIPELINE.windowDays;
  const newestGsc = data.gsc.reduce((max, row) => (row.date > max ? row.date : max), "");
  return pages.map((page) => {
    const start = new Date(`${page.publishedAt.slice(0, 10)}T00:00:00Z`);
    const beforeStart = day(new Date(start.getTime() - window * 864e5));
    const beforeEnd = day(new Date(start.getTime() - 864e5));
    const afterStart = day(start);
    const afterEnd = day(new Date(start.getTime() + (window - 1) * 864e5));
    // Search Console lags ~2 days, so the after-window only counts days it has data for.
    const lastDataDay = newestGsc && newestGsc < day(now) ? newestGsc : day(now);
    const measuredEnd = afterEnd < lastDataDay ? afterEnd : lastDataDay;
    const daysMeasured = Math.max(0, Math.round((new Date(`${measuredEnd}T00:00:00Z`).getTime() - start.getTime()) / 864e5) + 1);
    const sum = (from: string, to: string) => data.gsc.filter((row) => normalizePath(row.page_url) === page.pathKey && row.date >= from && row.date <= to).reduce((acc, row) => ({ clicks: acc.clicks + row.clicks, impressions: acc.impressions + row.impressions }), { clicks: 0, impressions: 0 });
    const bookings = (from: string, to: string) => data.bookings.filter((row) => row.page_path === page.pathKey && row.created_at.slice(0, 10) >= from && row.created_at.slice(0, 10) <= to).length;
    const cited = (from: string, to: string) => data.citations.filter((row) => row.date >= from && row.date <= to && row.our_urls_cited.some((url) => normalizePath(url) === page.pathKey));
    const citedAfter = cited(afterStart, day(now));
    // Compare like with like: the before-window is trimmed to as many days as the after-window has.
    const comparableBeforeStart = day(new Date(start.getTime() - Math.max(daysMeasured, 1) * 864e5));
    return {
      url: page.url,
      changeType: page.changeType,
      publishedAt: page.publishedAt,
      daysMeasured: Math.min(daysMeasured, window),
      complete: daysMeasured >= window,
      before: { ...sum(daysMeasured >= window ? beforeStart : comparableBeforeStart, beforeEnd), bookings: bookings(daysMeasured >= window ? beforeStart : comparableBeforeStart, beforeEnd) },
      after: { ...sum(afterStart, measuredEnd), bookings: bookings(afterStart, measuredEnd) },
      aiCitationObservations: { before: cited(beforeStart, beforeEnd).length, after: citedAfter.length, engines: [...new Set(citedAfter.map((row) => row.engine))] },
    };
  });
}

export function outcomeLines(outcomes: Outcome[]) {
  return outcomes.map((row) => {
    const delta = (a: number, b: number) => `${b}${b >= a ? ` (+${b - a})` : ` (${b - a})`}`;
    const status = row.complete ? "28 days" : `${row.daysMeasured}/28 days so far`;
    return `${row.url} — ${row.changeType}, ${status}: clicks ${row.before.clicks}→${delta(row.before.clicks, row.after.clicks)}, impressions ${row.before.impressions}→${delta(row.before.impressions, row.after.impressions)}, booking forms ${row.before.bookings}→${row.after.bookings}`;
  });
}
