import { NextResponse, type NextRequest } from "next/server";
import { join } from "node:path";
import { readMeta } from "@/libs/meta";
import { taskUsage } from "@/libs/taskCost";
import { SESSIONS_DIR } from "@/libs/paths";
import { isValidTaskId } from "@/libs/tasks";
import { badRequest } from "@/libs/validate";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!isValidTaskId(id)) return badRequest("invalid task id");

  const dir = join(SESSIONS_DIR, id);
  const meta = readMeta(dir);
  if (!meta) {
    return NextResponse.json({ error: "task not found" }, { status: 404 });
  }

  const { total, runs } = taskUsage(meta);

  return NextResponse.json({ taskId: id, total, runs });
}
