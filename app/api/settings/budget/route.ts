import { NextResponse, type NextRequest } from "next/server";
import { dailySpendUsd, readBudgetConfig, writeBudgetConfig, type BudgetConfig } from "@/libs/budget";
import { checkCsrf } from "@/libs/csrf";
import { badRequest } from "@/libs/validate";

export const dynamic = "force-dynamic";

function view(cfg: BudgetConfig) {
  return { ...cfg, spentTodayUsd: dailySpendUsd() };
}

export function GET() {
  return NextResponse.json(view(readBudgetConfig()));
}

/** Body: `{ taskUsd?, dailyUsd? }` — a positive number sets a limit, null clears it. */
export async function PUT(req: NextRequest) {
  const csrf = checkCsrf(req);
  if (!csrf.ok) {
    return NextResponse.json({ error: "csrf check failed", reason: csrf.reason ?? null }, { status: 403 });
  }
  let body: unknown;
  try { body = await req.json(); } catch { return badRequest("invalid JSON body"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("body must be a JSON object");
  const b = body as Record<string, unknown>;
  const patch: Partial<BudgetConfig> = {};
  for (const key of ["taskUsd", "dailyUsd"] as const) {
    if (!(key in b)) continue;
    const v = b[key];
    if (v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) {
      return badRequest(`${key} must be a non-negative number or null`);
    }
    patch[key] = v === 0 ? null : (v as number | null);
  }
  return NextResponse.json(view(writeBudgetConfig(patch)));
}
