#!/usr/bin/env node
// Daily SEO improvement run, as executed by .github/workflows/daily-seo-improvement.yml.
// Also runnable locally against a dev server for a dry run:
//   PIPELINE_API_URL=http://localhost:3000 DRY_RUN=true node --env-file=.env.local scripts/seo-pipeline/run.mjs
//
// 1. plan   — the site picks up to two evidence-backed candidates (existing pages first)
// 2. audit  — the pinned claude-seo plugin audits each candidate until one is worth changing
// 3. apply  — content: the site drafts, applies the publishing policy, publishes or queues it
//             code: Claude edits a branch, checks run, a PR is opened (never merged)
// 4. report — the site sends one message only if something went live, a PR is ready, or input is needed
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const api = (process.env.PIPELINE_API_URL || process.env.SITE_URL || "").replace(/\/$/, "");
const secret = process.env.CRON_SECRET;
const dryRun = process.env.DRY_RUN !== "false";
const claudeBin = process.env.CLAUDE_BIN || "claude";
const claudeModel = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const outDir = process.env.PIPELINE_OUT_DIR || "seo-pipeline-output";
const pluginPin = { name: "claude-seo", marketplace: "agricidaniel-claude-seo", version: process.env.CLAUDE_SEO_VERSION || "", sha: process.env.CLAUDE_SEO_SHA || "" };
const prBase = process.env.PR_BASE_BRANCH || "main";
const log = [];

if (!api || !secret) throw new Error("PIPELINE_API_URL (or SITE_URL) and CRON_SECRET are required.");
mkdirSync(outDir, { recursive: true });

function say(line = "") {
  log.push(line);
  console.log(line);
}

async function call(phase, body) {
  const response = await fetch(`${api}/api/jobs/daily-improvement/${phase}`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ dryRun, ...body }) });
  const json = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }));
  writeFileSync(join(outDir, `${phase}${body.candidate ? `-${body.candidate.key.replace(/[^a-z0-9]+/gi, "_")}` : ""}.json`), JSON.stringify(json, null, 2));
  if (!response.ok || json.ok === false) throw new Error(`${phase} failed: ${json.error ?? response.status}`);
  return json;
}

function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? "");
}

function claude(prompt, { tools, maxTurns, label, cwd }) {
  const args = ["-p", prompt, "--output-format", "json", "--model", claudeModel, "--max-turns", String(maxTurns), "--allowedTools", tools.join(","), "--permission-mode", "acceptEdits"];
  const [bin, ...pre] = claudeBin.split(" ");
  const run = spawnSync(bin, [...pre, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 25 * 60 * 1000, env: process.env, cwd });
  writeFileSync(join(outDir, `${label}.claude.json`), run.stdout || run.stderr || "");
  if (run.status !== 0) throw new Error(`claude (${label}) exited ${run.status}: ${(run.stderr || run.stdout || "").slice(0, 400)}`);
  const parsed = JSON.parse(run.stdout);
  if (parsed.is_error) throw new Error(`claude (${label}) reported an error: ${String(parsed.result).slice(0, 400)}`);
  return { text: String(parsed.result ?? ""), cost: parsed.total_cost_usd ?? null, turns: parsed.num_turns ?? null };
}

function lastJsonBlock(text) {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((match) => match[1]);
  const raw = blocks.at(-1) ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  return JSON.parse(raw);
}

function audit(candidate) {
  // Local rehearsal only: reuse findings produced by the same pinned plugin elsewhere (file per candidate key).
  if (process.env.AUDIT_FINDINGS_DIR) {
    const file = join(process.env.AUDIT_FINDINGS_DIR, `${candidate.key.replace(/[^a-z0-9]+/gi, "_")}.json`);
    if (existsSync(file)) return { ...JSON.parse(readFileSync(file, "utf8")), plugin: { ...pluginPin, source: "pre-recorded findings file" } };
  }
  const prompt = fill(readFileSync(join(here, "audit-prompt.md"), "utf8"), {
    url: candidate.url,
    change_type: candidate.changeType,
    target_kind: candidate.targetKind,
    reason: candidate.reason,
    evidence: JSON.stringify(candidate.evidence, null, 2),
  });
  const result = claude(prompt, { label: `audit-${candidate.key.replace(/[^a-z0-9]+/gi, "_")}`, maxTurns: 40, tools: ["Skill", "Read", "Glob", "Grep", "WebFetch", "Bash(python3:*)", "Bash(python:*)", "Bash(curl:*)"] });
  const findings = lastJsonBlock(result.text);
  if (!["improve", "no_change"].includes(findings.verdict)) throw new Error(`Audit returned an unknown verdict: ${findings.verdict}`);
  return { ...findings, plugin: { ...pluginPin, cost_usd: result.cost, turns: result.turns } };
}

function sh(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

// main already carries lint errors in files the pipeline never touches, so lint covers the changed files only.
function runChecks(cwd, changedFiles) {
  const lintable = changedFiles.filter((path) => /\.(m?[jt]sx?)$/.test(path));
  const checks = [["lint", "npx", ["eslint", "--no-warn-ignored", ...(lintable.length ? lintable : ["--version"])]], ["typegen", "npx", ["next", "typegen"]], ["typecheck", "npx", ["tsc", "--noEmit"]], ["tests", "npm", ["test"]], ["build", "npm", ["run", "build"]]];
  const results = [];
  for (const [name, cmd, args] of checks) {
    const run = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env, cwd });
    writeFileSync(join(outDir, `check-${name}.log`), `${run.stdout}\n${run.stderr}`);
    results.push({ name, ok: run.status === 0 });
    if (run.status !== 0) break;
  }
  return results;
}

// The fix is made in a separate git worktree off the base branch, so the checkout running
// this script (and any branch someone has open, such as an existing PR) is never touched.
function codeFix(candidate, findings, runId) {
  const slug = (candidate.pathKey.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home").slice(0, 40);
  const branch = `seo-auto/${new Date().toISOString().slice(0, 10)}-${slug}`;
  const dir = join(process.env.RUNNER_TEMP || tmpdir(), `seo-fix-${Date.now()}`);
  sh("git", ["fetch", "origin", prBase]);
  sh("git", ["worktree", "add", "-B", branch, dir, `origin/${prBase}`]);
  try {
    // A real install: Turbopack rejects a node_modules symlink that points outside the worktree.
    sh("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    const git = (...args) => sh("git", args, { cwd: dir });
    const prompt = fill(readFileSync(join(here, "code-fix-prompt.md"), "utf8"), { url: candidate.url, reason: candidate.reason, evidence: JSON.stringify(candidate.evidence, null, 2), findings: JSON.stringify(findings, null, 2) });
    let summary = "";
    try {
      summary = claude(prompt, { label: "code-fix", cwd: dir, maxTurns: 60, tools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash(npx eslint:*)", "Bash(npx next typegen)", "Bash(npx tsc --noEmit)", "Bash(npm test)", "Bash(git diff:*)", "Bash(git status)"] }).text.trim();
    } catch (error) {
      return { pr: { branch, checks: "not run", checksPassed: false, error: `The code-fix step could not run: ${error instanceof Error ? error.message : error}` } };
    }
    const changed = git("status", "--porcelain").split("\n").filter(Boolean).map((line) => line.slice(3));
    const forbidden = changed.filter((path) => /^(\.github\/|supabase\/migrations\/|config\/approved-facts\.json|\.env|package(-lock)?\.json|scripts\/seo-pipeline\/)/.test(path));
    if (forbidden.length) return { pr: { branch, checks: "not run", checksPassed: false, error: `The fix touched protected files (${forbidden.join(", ")}); discarded.` } };
    if (!changed.length) return { noChange: true };
    git("add", "-A"); // node_modules is covered by .gitignore
    const diffStat = git("diff", "--cached", "--stat");
    const diff = git("diff", "--cached");
    writeFileSync(join(outDir, "code-fix.diff"), diff);
    // A plain-language account of the change for the report: Claude's own summary plus the changed lines.
    summary = summary.replace(/[*`#]/g, "").replace(/\s+/g, " ").trim();
    if (summary.length > 400) summary = summary.slice(0, 400).replace(/(?<=[.!?])\s[^.!?]*$/, "") || summary.slice(0, 400);
    const changedLines = diff.split("\n").filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line)).map((line) => `${line[0] === "+" ? "added" : "removed"}: ${line.slice(1).trim().slice(0, 160)}`).filter((line) => !/^(added|removed): $/.test(line));
    const files = `${changed.join(", ")} (${diffStat.trim().split("\n").at(-1).trim()})`;
    const info = { branch, summary, changedLines, diffstat: files };
    const checks = runChecks(dir, changed);
    const passed = checks.length === 5 && checks.every((check) => check.ok);
    const checkText = checks.map((check) => `${check.name} ${check.ok ? "passed" : "FAILED"}`).join(", ");
    say(`Code fix on ${branch}:\n${diffStat}\nChecks: ${checkText}`);
    if (!passed) return { pr: { ...info, checks: checkText, checksPassed: false, error: "Checks failed; see the workflow artifacts. No PR was opened." } };
    if (dryRun) return { pr: { ...info, checks: checkText, checksPassed: true, url: "", error: "Dry run: branch not pushed, no PR opened." } };
    git("commit", "-m", `SEO: ${candidate.reason.slice(0, 60)}\n\nAutomated by the daily SEO pipeline (run ${runId}).`);
    git("push", "--force", "-u", "origin", branch); // the branch belongs to the pipeline; a same-day re-run replaces it
    const body = fill(readFileSync(join(here, "pr-body.md"), "utf8"), { url: candidate.url, reason: candidate.reason, evidence: JSON.stringify(candidate.evidence, null, 2), findings: findings.summary, issues: (findings.issues ?? []).map((issue) => `- **${issue.title}** — ${issue.detail ?? ""}`).join("\n"), checks: checkText, diffstat: diffStat, summary: summary || "(no summary)", diff: diff.slice(0, 6000), run_id: runId ?? "", plugin: `${pluginPin.name}@${pluginPin.marketplace} ${pluginPin.version} (${pluginPin.sha.slice(0, 12)})`, branch });
    writeFileSync(join(outDir, "pr-body.md"), body);
    // Opened for review only. This script never merges and never enables auto-merge.
    const url = sh("gh", ["pr", "create", "--base", prBase, "--head", branch, "--title", `SEO: ${candidate.reason.slice(0, 70)}`, "--body-file", resolve(outDir, "pr-body.md")], { cwd: dir }).trim();
    return { pr: { ...info, url, checks: checkText, checksPassed: true } };
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", dir]);
    if (dryRun) spawnSync("git", ["branch", "-D", branch]);
  }
}

async function main() {
  say(`# Daily SEO improvement — ${new Date().toISOString().slice(0, 10)} (${dryRun ? "DRY RUN: nothing is written, published, pushed or sent" : "live"})`);
  const plan = await call("plan", {});
  say(`Plugin: ${pluginPin.name} ${pluginPin.version} @ ${pluginPin.sha || "(local install)"}`);
  say(`Live publishing switch: ${plan.autoPublishEnabled ? "ON" : "OFF"}; weekly cap ${plan.weeklyCap - plan.capRemaining}/${plan.weeklyCap} used; approved facts: ${plan.approvedFacts}; ledger table: ${plan.ledgerAvailable ? "present" : "MISSING (apply the migration)"}`);
  say(`Evidence: ${plan.evidence.gscRows} Search Console rows, ${plan.evidence.pagesWithImpressions} URLs with impressions, ${plan.evidence.backlogTickets} backlog tickets; ${plan.candidatesConsidered} candidates, ${plan.skipped.length} blocked by dedupe/cooldown.`);
  if (!plan.shortlist.length) {
    say("No evidence-backed candidate today. Nothing to do.");
    return finish({ plan, result: null });
  }
  let result = null;
  for (const [index, candidate] of plan.shortlist.entries()) {
    say(`\n## Candidate ${index + 1}: ${candidate.changeType} on ${candidate.url}\n${candidate.reason}`);
    const findings = audit(candidate);
    say(`Plugin verdict: ${findings.verdict} — ${findings.summary}`);
    const applied = await call("apply", { candidate, findings });
    result = applied.result;
    say(`Outcome: ${result.outcome}${result.decision ? `\nPolicy: ${result.decision.decision} — ${result.decision.reasons.join(" ")}` : ""}`);
    if (result.change) for (const key of Object.keys(result.change.after)) say(`  ${key}:\n    before: ${JSON.stringify(result.change.before[key] ?? "")}\n    after:  ${JSON.stringify(result.change.after[key])}`);
    if (!["skipped", "no_change"].includes(result.outcome)) break; // at most one task acted on per day
  }
  let pr;
  if (result?.outcome === "code_task") {
    const fix = codeFix(result.candidate, result.findings, result.runId);
    if (fix.noChange) {
      say("Claude found no code change worth making.");
      result = { ...result, outcome: "no_change" };
    } else pr = fix.pr;
  }
  const report = await call("report", { result, pr });
  say(`\n## Report\n${report.report ? `${report.sent ? "Sent" : dryRun ? "Would send" : "Not sent"}: ${report.report.headline}\n${report.report.lines.join("\n")}` : "No report: nothing went live, no PR is ready and no input is needed."}`);
  return finish({ plan, result, pr, report });
}

function finish(summary) {
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  writeFileSync(join(outDir, "summary.md"), `${log.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${log.join("\n")}\n`);
}

main().catch((error) => {
  say(`\nRun failed: ${error instanceof Error ? error.message : error}`);
  finish({ error: String(error) });
  process.exit(1);
});
