// The publishing rules of the daily improvement pipeline. Pure functions only:
// every decision here can be unit-tested and printed for the owner to read.
import { SEO_PIPELINE } from "@/config/seo-pipeline";
import { findReviewerMarkers } from "@/lib/automation/reviewer-markers";

export type ApprovedFact = { id: string; fact: string; urls?: string[]; topics?: string[]; source?: string; approvedOn: string };
export type TargetKind = "content_page" | "site_page" | "code";
export type ChangeType = "meta_rewrite" | "add_faq" | "refresh" | "new_page" | "code_fix";

export type ProposedChange = {
  targetKind: TargetKind;
  /** content_pages.page_type, or the site_pages id for hub pages. */
  pageType: string;
  changeType: ChangeType;
  /** Public text before and after the change, keyed by field. */
  before: Record<string, string>;
  after: Record<string, string>;
};

export type PolicyDecision = {
  decision: "auto_publish" | "review" | "no_change";
  reasons: string[];
  sensitive: { clinical: string[]; price: string[]; offer: string[] };
  groundedBy: string[];
};

const CLINICAL = /\b(diagnos\w*|treat(?:s|ed|ing|ment|ments)?|cure[sd]?|symptoms?|disease|disorders?|infections?|tinnitus|vertigo|hearing loss|deafness|sensorineural|conductive|otitis|surgery|surgical|implants?|cochlear|medication|medicines?|drugs?|prescri\w*|therap(?:y|ies|ist)|audiograms?|decibels?|\d+\s?db|bera|oae|tympanometr\w*|audiometr\w*|side effects?|prevent\w*|restore\w*|clinically|proven|guarantee\w*|safe(?:ly)?|risks?|doctors? recommend\w*)\b/gi;
const PRICE = /(₹|\brs\.?\s?\d|\binr\b|\bprices?\b|\bpriced\b|\bcosts?\b|\bemi\b|\bcheap\w*|\baffordable\b|\bbudget\b|\blakhs?\b|\d+\s?%)/gi;
const OFFER = /\b(free|offers?|deals?|discount\w*|sale|trials?|warrant(?:y|ies)|cashback|coupons?|limited[- ]time|save|savings|complimentary|no[- ]cost)\b/gi;

/** Page types and hub pages the pipeline may publish without a human. Everything else always goes to review. */
export const AUTO_PUBLISHABLE_PAGE_TYPES = new Set(["clinic", "landing", "blog"]);
export const AUTO_PUBLISHABLE_SITE_PAGES = new Set(["about", "clinics", "services", "hearing-aids", "blog"]);

function matches(pattern: RegExp, text: string) {
  return [...new Set((text.match(pattern) ?? []).map((value) => value.toLowerCase().trim()))];
}

export function detectSensitive(text: string) {
  return { clinical: matches(CLINICAL, text), price: matches(PRICE, text), offer: matches(OFFER, text) };
}

const NUMBER = /\d+(?:[.,]\d+)*/g;
function numbersIn(text: string) {
  return new Set((text.match(NUMBER) ?? []).map((value) => value.replace(/,/g, "")));
}

export function normalizePath(url: string) {
  let path = url;
  try {
    path = new URL(url, "https://placeholder.invalid").pathname;
  } catch {
    // keep the raw value
  }
  path = path.toLowerCase().replace(/\/+$/, "");
  return path || "/";
}

const STOPWORDS = new Set(["a", "an", "the", "for", "in", "of", "to", "and", "or", "near", "me", "best", "is", "what", "how", "do", "does", "i", "my", "with", "on", "at", "by"]);
/** Order-insensitive topic identity: "hearing aids price in delhi" and "delhi hearing aid price" are the same topic. */
export function topicKey(text: string) {
  return [...new Set(text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((word) => word && !STOPWORDS.has(word)).map((word) => word.replace(/s$/, "")))].sort().join(" ");
}

export function relevantFacts(facts: ApprovedFact[], path: string, topic: string) {
  const topicWords = new Set(topic.split(" ").filter(Boolean));
  return facts.filter((fact) => (fact.urls ?? []).some((url) => normalizePath(url) === path) || (fact.topics ?? []).some((value) => {
    const words = topicKey(value).split(" ").filter(Boolean);
    return words.length > 0 && words.every((word) => topicWords.has(word));
  }));
}

/**
 * Decides whether a proposed change may go live without a human.
 * `entities` are names the site must not assert without evidence (brands, clinics, localities).
 */
export function decidePublication(change: ProposedChange, context: { facts: ApprovedFact[]; path: string; topic: string; entities: string[]; autoPublishEnabled: boolean; capRemaining: number }): PolicyDecision {
  const reasons: string[] = [];
  const changedFields = Object.keys(change.after).filter((key) => (change.after[key] ?? "").trim() !== (change.before[key] ?? "").trim());
  const emptySensitive = { clinical: [], price: [], offer: [] };
  if (change.changeType !== "code_fix" && !changedFields.length) return { decision: "no_change", reasons: ["The proposal is identical to the live page."], sensitive: emptySensitive, groundedBy: [] };

  const newText = changedFields.map((key) => change.after[key]).join("\n");
  const beforeText = Object.values(change.before).join("\n");
  const sensitive = detectSensitive(newText);
  const facts = relevantFacts(context.facts, context.path, context.topic);
  const factText = facts.map((fact) => fact.fact).join("\n");

  if (change.targetKind === "code") reasons.push("Code changes always go through a pull request.");
  if (!context.autoPublishEnabled) reasons.push("Live publishing is switched off (SEO_AUTOPUBLISH_ENABLED is not \"true\").");
  if (context.capRemaining <= 0) reasons.push(`The weekly cap of ${SEO_PIPELINE.weeklyAutoChangeCap} automatic changes is used up.`);
  if (change.targetKind === "content_page" && !AUTO_PUBLISHABLE_PAGE_TYPES.has(change.pageType)) reasons.push(`"${change.pageType}" pages are clinical or product pages and need a reviewer.`);
  if (change.targetKind === "site_page" && !AUTO_PUBLISHABLE_SITE_PAGES.has(change.pageType)) reasons.push(`The ${change.pageType} hub page needs a reviewer.`);
  if (sensitive.clinical.length) reasons.push(`Clinical wording: ${sensitive.clinical.join(", ")}.`);
  if (sensitive.price.length) reasons.push(`Price wording: ${sensitive.price.join(", ")}.`);
  if (sensitive.offer.length) reasons.push(`Offer wording: ${sensitive.offer.join(", ")}.`);
  const markers = findReviewerMarkers(change.after);
  if (markers.length) reasons.push(`Reviewer notes left in the draft: ${markers.map((marker) => marker.text).join(", ")}.`);
  if (!facts.length) reasons.push("No approved fact covers this page or topic.");

  const known = numbersIn(`${beforeText}\n${factText}`);
  const novelNumbers = [...numbersIn(newText)].filter((value) => !known.has(value));
  if (novelNumbers.length) reasons.push(`Numbers not found in approved facts or the live page: ${novelNumbers.join(", ")}.`);
  const lowerNew = newText.toLowerCase();
  const lowerKnown = `${beforeText}\n${factText}`.toLowerCase();
  const novelEntities = context.entities.filter((name) => name.length > 2 && lowerNew.includes(name.toLowerCase()) && !lowerKnown.includes(name.toLowerCase()));
  if (novelEntities.length) reasons.push(`Names not found in approved facts or the live page: ${novelEntities.join(", ")}.`);

  return { decision: reasons.length ? "review" : "auto_publish", reasons: reasons.length ? reasons : ["Non-clinical, no prices or offers, every number and name is in an approved fact or already live."], sensitive, groundedBy: facts.map((fact) => fact.id) };
}

export type LedgerEntry = { status: string; dryRun: boolean; pathKey: string; topicKey: string; createdAt: string; publishedAt: string | null };

export function capRemaining(ledger: LedgerEntry[], now: Date) {
  const since = now.getTime() - 7 * 864e5;
  const used = ledger.filter((row) => !row.dryRun && row.status === "published" && row.publishedAt && new Date(row.publishedAt).getTime() >= since).length;
  return Math.max(0, SEO_PIPELINE.weeklyAutoChangeCap - used);
}

/** Why a URL/topic is not eligible today, or null when it is. */
export function dedupeBlock(candidate: { pathKey: string; topicKey: string }, ledger: LedgerEntry[], now: Date) {
  for (const row of ledger) {
    if (row.dryRun || row.status === "failed") continue;
    const age = (now.getTime() - new Date(row.createdAt).getTime()) / 864e5;
    const window = row.status === "skipped" ? SEO_PIPELINE.skipCooldownDays : SEO_PIPELINE.cooldownDays;
    if (age > window) continue;
    if (row.pathKey && row.pathKey === candidate.pathKey) return `URL ${row.pathKey} was handled ${Math.floor(age)} days ago (${row.status}).`;
    if (row.topicKey && candidate.topicKey && row.topicKey === candidate.topicKey) return `Topic "${row.topicKey}" was handled ${Math.floor(age)} days ago (${row.status}).`;
  }
  return null;
}
