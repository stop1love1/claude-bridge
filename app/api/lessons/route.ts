import { NextResponse, type NextRequest } from "next/server";
import { loadApps } from "@/libs/apps";
import { checkCsrf } from "@/libs/csrf";
import {
  decideLesson,
  listLearnedRules,
  removeLearnedRule,
  suggestLessons,
} from "@/libs/lessons";
import { loadAllMetas } from "@/libs/taskCost";
import { badRequest } from "@/libs/validate";

export const dynamic = "force-dynamic";

/** Suggested house rules from repeated gate failures, plus the accepted ones. */
export function GET() {
  const appNames = loadApps().map((a) => a.name);
  return NextResponse.json({
    suggestions: suggestLessons(loadAllMetas()),
    accepted: listLearnedRules(appNames),
  });
}

/**
 * Body:
 * - `{ id, action: "accept", rule? }` — accept a current suggestion, optionally reworded
 * - `{ id, action: "dismiss" }`
 * - `{ action: "remove", app, rule }` — drop an accepted rule
 */
export async function POST(req: NextRequest) {
  const csrf = checkCsrf(req);
  if (!csrf.ok) {
    return NextResponse.json({ error: "csrf check failed", reason: csrf.reason ?? null }, { status: 403 });
  }
  let body: unknown;
  try { body = await req.json(); } catch { return badRequest("invalid JSON body"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("body must be a JSON object");
  const b = body as Record<string, unknown>;

  if (b.action === "remove") {
    if (typeof b.app !== "string" || typeof b.rule !== "string") return badRequest("app and rule are required");
    if (!removeLearnedRule(b.app, b.rule)) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  }

  if (b.action !== "accept" && b.action !== "dismiss") return badRequest('action must be "accept", "dismiss" or "remove"');
  if (typeof b.id !== "string") return badRequest("id is required");
  // Re-derive instead of trusting client fields: the id must name a live suggestion.
  const suggestion = suggestLessons(loadAllMetas()).find((s) => s.id === b.id);
  if (!suggestion) return NextResponse.json({ error: "suggestion not found (already decided?)" }, { status: 404 });

  if (b.action === "dismiss") {
    return NextResponse.json(decideLesson(suggestion, { status: "dismissed" }));
  }
  const rule = typeof b.rule === "string" && b.rule.trim() ? b.rule.trim() : suggestion.proposedRule;
  if (/\n/.test(rule)) return badRequest("rule must be a single line");
  return NextResponse.json(decideLesson(suggestion, { status: "accepted", rule }));
}
