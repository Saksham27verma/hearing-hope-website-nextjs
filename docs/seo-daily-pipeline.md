# Daily SEO improvement pipeline

One GitHub Actions run a day (`.github/workflows/daily-seo-improvement.yml`, 08:22 IST) picks **at most one** evidence-backed task, prioritising existing pages, and either does nothing, publishes a low-risk change, puts it in the existing review queue, or opens a PR. It reuses the existing pieces: Search Console sync data, the `content_tickets` queue, the Gemini generator's prompts and schemas, the Approve publish path (`src/lib/automation/review.ts`), the site CMS (`site_pages`), `runPublishSideEffects`, and the notification/digest module.

```
plan (site)  ->  audit (claude-seo plugin, pinned)  ->  apply (site)  ->  [code: worktree + checks + PR]  ->  report (site)
```

## Switches (all off by default)

| Switch | Where | Effect |
| --- | --- | --- |
| `SEO_PIPELINE_LIVE` = `true` | GitHub repository variable | Scheduled runs stop being dry runs. Until then every scheduled run is a dry run. Manual runs default to dry run too. |
| `SEO_AUTOPUBLISH_ENABLED` = `true` | Vercel env | The site may publish changes the policy cleared. Without it, every content change goes to review, even in a live run. |
| `AUTOMATION_ENABLED` = `false` | Vercel env | Existing kill switch; the pipeline endpoints do nothing. |

A dry run reads production data and calls the generator (one Gemini request, counted in `llm_usage`). It writes no ticket, ledger row, page or CMS row. It pushes no branch, opens no PR and sends no message.

## Publishing rules (`src/lib/improvement/policy.ts`)

A change goes live automatically **only if every one** of these holds:

1. `SEO_AUTOPUBLISH_ENABLED` is `"true"` and the run is not a dry run.
2. Fewer than **3** automatic publishes or page updates in the last 7 days, all targets combined (`improvement_runs` with status `published`).
3. The target is a CMS page:
   - a `content_pages` page of type `clinic`, `landing` or `blog`, or
   - the meta title/description of the `about`, `clinics`, `services`, `hearing-aids` or `blog` hub page.

   `test`, `condition`, `product`, `guide` and `comparison` pages, the pricing page and anything rendered from code are never auto-published.
4. The new text has **no clinical wording**: diagnose, treat, cure, symptom, disease, infection, tinnitus, vertigo, hearing loss, deafness, sensorineural, conductive, otitis, surgery, implant, cochlear, medication, prescription, therapy, audiogram, decibel/dB, BERA, OAE, tympanometry, audiometry, side effect, prevent, restore, clinically, proven, guarantee, safe, risk, "doctor recommended".
5. **No price wording**: ₹, Rs, INR, price, priced, cost, EMI, cheap, affordable, budget, lakh, or any percentage.
6. **No offer wording**: free, offer, deal, discount, sale, trial, warranty, cashback, coupon, limited time, save, complimentary, no cost.
7. No `[REVIEWER: …]` notes.
8. At least one **approved fact** in `config/approved-facts.json` covers the page (by URL) or its topic.
9. Every **number** in the new text already appears in an approved fact or on the live page.
10. Every **brand, clinic, city or locality name** in the new text already appears in an approved fact or on the live page.

If any rule fails, the change goes to the **existing review queue**. The ticket becomes `draft_ready` with the proposal, the alternatives, the audit and the failed rules attached, so it appears in the reviewer digest. If the proposal equals the live page, nothing happens.

**Approving facts.** Add entries to `config/approved-facts.json` in a commit; that commit is the approval. Example:

```json
{ "id": "clinics-delhi-ncr", "fact": "Hearing Hope has clinics in Rohini and other parts of Delhi NCR.", "urls": ["/clinics"], "topics": ["hearing clinic delhi"], "source": "owner", "approvedOn": "2026-12-08" }
```

Clinical, price and offer wording still goes to review even when it is in an approved fact.

## Task selection (`src/lib/improvement/candidates.ts`)

- **Evidence.** At least 100 Search Console impressions in the last 28 days, or a recorded Core Web Vitals regression.
- **Existing pages first.**
  - **Low CTR.** Position ≤ 10, ≥ 300 impressions, and CTR below 60% of the typical CTR for that position. CMS pages get a meta rewrite; code pages get a code PR.
  - **Striking distance.** Content pages at position 8–20 with ≥ 200 impressions get added FAQ.
  - **Backlog tickets.** Open `technical_issue`, `meta_rewrite`, `refresh` and `add_faq` tickets on live pages.
- **New pages last.** Only backlog `new_page` tickets with real search demand (≥ 100 impressions) qualify. The 517 open tickets created from competitor crawls carry no search evidence, so they are left alone.
- **Dedupe.**
  - A URL or topic handled in the last 28 days is skipped (7 days after a "no change" verdict).
  - Search Console's `http://`, non-`www` and `#fragment` variants count as the same URL.
  - "hearing clinics delhi" and "delhi hearing clinic" count as the same topic.
  - A page that already has a draft waiting in the review queue is skipped.
- **Audit.** The plugin audits up to 2 candidates. The first with an "improve" verdict is acted on; if neither has one, the day is a no-op.

## After a publish

1. The public URL is re-fetched for up to 90 seconds. It must return HTTP 200, stay indexable, and show the new title, description or FAQ text.
2. If it doesn't, the previous values are restored through the same path, and the run is recorded as `rolled_back` with a "needs your input" report.
3. The run row keeps a `restore` snapshot. Manual rollback: `POST /api/jobs/daily-improvement/rollback` with `{ "dryRun": false, "runId": "…" }` and the `CRON_SECRET` bearer.

## Code fixes

- Claude works in a **separate git worktree** off `main`, on branch `seo-auto/<date>-<path>`.
- It may not touch `.github/`, migrations, `package*.json`, `.env*`, `config/approved-facts.json` or the pipeline scripts.
- Checks: eslint on the changed files (`main` already has unrelated lint errors), `tsc --noEmit`, `npm test`, `npm run build`.
- If all checks pass, a PR is opened with the evidence, affected URL, audit, checks and rollback steps. **The pipeline never merges and never enables auto-merge.**
- The PR and the message that announces it start with **what changed**: Claude's plain summary of the edit, then the added and removed lines. The message asks you to merge it into `main` (press **Merge pull request**; Vercel deploys) or close it.

## Reports

The pipeline sends a message only when **something went live**, **a PR is ready**, or **your input is needed** (review queue, rollback, failed checks, publish failure). It goes to the stale-draft escalation recipients (`OWNER_EMAIL` or admins, plus Telegram) using the digest's email format. Each message includes the evidence, the affected URL, before → after text and rollback steps. On every other day nothing is sent.

**Tracking.** For every published change, the weekly report and each pipeline report show, per changed URL:

- Search Console clicks and impressions for the 28 days before vs after, trimmed to like-for-like days while the 28 days are still filling.
- Booking form submissions from `form_leads.page_path`. GTM click events are not readable server-side.
- AI-search citations from the visibility probes. These are listed separately as **observations**, not gains.

## Pins

| Item | Version | Pin |
| --- | --- | --- |
| Claude Code | `2.1.331` | `CLAUDE_CODE_VERSION` |
| claude-seo | `2.7.1` | commit `b209a0976b2bf5b1363c537c2505a53c2680316f`, verified after checkout |

Bump either in a reviewed commit.

## Setup checklist (nothing here publishes)

1. Apply `supabase/migrations/20261207120000_daily_improvement_runs.sql`. It is additive: one new table.
2. Run `npx -y @anthropic-ai/claude-code@2.1.331 setup-token` and store the token as the GitHub secret `CLAUDE_CODE_OAUTH_TOKEN`. It uses your Claude subscription (no API key) and is valid for a year; revoke it at claude.ai/settings/claude-code. `SITE_URL` and `CRON_SECRET` already exist.
3. Merge the branch. GitHub only runs scheduled or manual workflows that are on `main`.
4. Run the workflow manually with `dry_run` checked and read the run summary and artifact.
5. In the repository's Settings → Actions → General, tick **Allow GitHub Actions to create and approve pull requests** (otherwise `gh pr create` is refused). The workflow never approves or merges.
6. When happy, set `SEO_PIPELINE_LIVE=true`. Live runs then queue reviews and open PRs.
6. Only after approving some facts, set `SEO_AUTOPUBLISH_ENABLED=true` on Vercel.
