import type { Recipient } from "./index";
import { siteLink } from "./templates";
export type DigestItem = { id: string; type: string; title: string; createdAt: string; link: string };
export function dailyDigest(recipient: Recipient, items: DigestItem[], now = new Date()) { if (!items.length) return null; const rows = items.map((item) => `<li><a href="${siteLink(item.link)}">${item.title}</a> — ${item.type}, ${Math.floor((now.getTime() - new Date(item.createdAt).getTime()) / 864e5)} days old</li>`).join(""); return { subject: `Hearing Hope review digest — ${items.length} item${items.length === 1 ? "" : "s"}`, html: `<h1>Review digest</h1><ul>${rows}</ul>`, recipient }; }
export function staleDraftEscalation(items: DigestItem[], now = new Date()) { const stale = items.filter((item) => now.getTime() - new Date(item.createdAt).getTime() > 7 * 864e5); return stale.length ? { count: stale.length, oldest: stale.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] } : null; }

/** The daily SEO pipeline's one message, in the digest's email format. */
export function improvementDigest(report: { subject: string; headline: string; lines: string[]; link: string }) {
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const rows = report.lines.filter((line) => line !== "").map((line) => `<li>${escape(line)}</li>`).join("");
  return { subject: `Hearing Hope ${report.subject}`, html: `<h1>${escape(report.headline)}</h1><ul>${rows}</ul><p><a href="${siteLink(report.link)}">${escape(siteLink(report.link))}</a></p>` };
}
