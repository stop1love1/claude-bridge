import { NextResponse, type NextRequest } from "next/server";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSIONS_DIR } from "@/libs/paths";
import { readMeta, readIntake } from "@/libs/meta";
import { isValidTaskId } from "@/libs/tasks";
import { badRequest } from "@/libs/validate";
import { verifyRequestActor } from "@/libs/auth";
import { estimateTaskCost, type CostEstimate } from "@/libs/costEstimate";
import { logWarn } from "@/libs/log";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!isValidTaskId(id)) return badRequest("invalid task id");
  const sessionsDir = join(SESSIONS_DIR, id);
  const meta = readMeta(sessionsDir);
  if (!meta) return NextResponse.json({ error: "task not found" }, { status: 404 });

  const intake = readIntake(sessionsDir) ?? null;
  let planMarkdown: string | null = null;
  const planPath = join(sessionsDir, "plan.md");
  if (existsSync(planPath)) {
    try { planMarkdown = readFileSync(planPath, "utf8"); } catch { planMarkdown = null; }
  }
  // Built from every other task's spend, so only the operator sees it.
  let costEstimate: CostEstimate | null = null;
  if (verifyRequestActor(req)?.kind !== "guest") {
    try {
      costEstimate = estimateTaskCost(meta);
    } catch (err) {
      logWarn("plan", "cost estimate failed (non-fatal)", { taskId: id, error: (err as Error).message });
    }
  }
  return NextResponse.json({ intake, planMarkdown, costEstimate });
}
