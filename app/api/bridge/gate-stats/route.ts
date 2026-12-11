import { NextResponse, type NextRequest } from "next/server";
import { gateStatsReport } from "@/libs/gateStats";
import { serverError } from "@/libs/errorResponse";

export const dynamic = "force-dynamic";

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

/** GET /api/bridge/gate-stats?days=30 — per-gate efficacy and cost. */
export async function GET(req: NextRequest) {
  const raw = Number(new URL(req.url).searchParams.get("days") ?? DEFAULT_DAYS);
  const days = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), MAX_DAYS) : DEFAULT_DAYS;
  try {
    return NextResponse.json(gateStatsReport(days));
  } catch (err) {
    return NextResponse.json(serverError(err, "gate-stats"), { status: 500 });
  }
}
