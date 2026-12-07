import { bearerMatches } from "@/lib/automation/content-rules";
import { applyDailyImprovement, planDailyImprovement, reportDailyImprovement, rollbackRun } from "@/lib/improvement/pipeline";
import { productionDeps } from "@/lib/improvement/server";
import { createServiceSupabaseClient } from "@/lib/supabase/service";

// Generation plus up to 90 seconds of re-fetching the public page after a publish.
export const maxDuration = 300;

type RouteContext = { params: Promise<{ phase: string }> };

export async function POST(request: Request, context: RouteContext) {
  if (!bearerMatches(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  }
  const { phase } = await context.params;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  // Anything but an explicit `false` is a dry run: a malformed call can never publish.
  const dryRun = body.dryRun !== false;
  if (process.env.AUTOMATION_ENABLED === "false") return Response.json({ ok: true, phase, dryRun, skipped: "AUTOMATION_ENABLED=false" });
  try {
    const deps = productionDeps();
    if (phase === "plan") return Response.json({ ok: true, dryRun, ...(await planDailyImprovement(deps)) });
    if (phase === "apply") {
      if (!body.candidate || !body.findings) return Response.json({ ok: false, error: "candidate and findings are required." }, { status: 400 });
      const result = await applyDailyImprovement(deps, { dryRun, candidate: body.candidate as never, findings: body.findings as never });
      return Response.json({ ok: true, dryRun, result });
    }
    if (phase === "report") return Response.json({ ok: true, dryRun, ...(await reportDailyImprovement(deps, { dryRun, result: (body.result ?? null) as never, pr: body.pr as never })) });
    if (phase === "rollback") {
      if (dryRun) return Response.json({ ok: false, error: "Send dryRun: false to roll back." }, { status: 400 });
      const { data: run, error } = await createServiceSupabaseClient().from("improvement_runs").select("id,url,path_key,change,status").eq("id", String(body.runId ?? "")).maybeSingle();
      if (error || !run) return Response.json({ ok: false, error: error?.message ?? "Run not found." }, { status: 404 });
      const result = await rollbackRun(deps.live!, run as never);
      if (result.ok) await deps.store.updateRun(String(run.id), { status: "rolled_back" });
      return Response.json({ ok: result.ok, result }, { status: result.ok ? 200 : 400 });
    }
    return Response.json({ ok: false, error: "Unknown phase." }, { status: 404 });
  } catch (error) {
    return Response.json({ ok: false, phase, error: error instanceof Error ? error.message : "Pipeline failed." }, { status: 500 });
  }
}
