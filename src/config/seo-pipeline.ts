// Daily SEO improvement pipeline: every limit the pipeline enforces lives here,
// so the publishing rules can be read (and changed) in one place.
export const SEO_PIPELINE = {
  /** Automatic content publishes plus page updates, across all targets, in any rolling 7 days. */
  weeklyAutoChangeCap: 3,
  /** At most one task acted on per day. */
  tasksPerDay: 1,
  /** Candidates the plugin may audit before the day is declared a no-op. */
  maxAuditsPerDay: 2,
  /** A URL or topic touched (published, sent to review, PR opened) is left alone this long, so its 28-day effect can be measured. */
  cooldownDays: 28,
  /** A candidate the plugin judged not worth changing is not re-audited for this long. */
  skipCooldownDays: 7,
  /** Search Console window used for evidence and for before/after tracking. */
  windowDays: 28,
  /** Evidence floor: a candidate needs at least this many impressions in the window (technical regressions excepted). */
  minImpressions: 100,
  lowCtr: { minImpressions: 300, maxPosition: 10, ctrShareOfExpected: 0.6 },
  strikingDistance: { minImpressions: 200, minPosition: 8, maxPosition: 20 },
  /** Seconds to keep re-fetching a page after publishing before the update is rolled back. */
  verifyTimeoutSeconds: 90,
  /** Branch prefix for code-fix PRs; the pipeline never touches any other branch. */
  prBranchPrefix: "seo-auto/",
} as const;

/** Approximate organic CTR by rounded position (positions 1-10), used only to spot under-performing snippets. */
export const EXPECTED_CTR_BY_POSITION = [0.28, 0.16, 0.11, 0.08, 0.065, 0.05, 0.04, 0.035, 0.03, 0.025] as const;

/**
 * Hub pages whose rendered meta title/description come from `site_pages` (checked in each page's generateMetadata).
 * The homepage is not here: its title is set in src/app/layout.tsx, so homepage changes are code PRs.
 */
export const SITE_PAGE_PATHS: Record<string, "about" | "clinics" | "services" | "hearing-aids" | "pricing" | "blog"> = {
  "/about": "about",
  "/clinics": "clinics",
  "/services": "services",
  "/hearing-aids": "hearing-aids",
  "/pricing": "pricing",
  "/blog": "blog",
};
