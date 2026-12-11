import { NextResponse } from "next/server";
import { DEFAULT_SANDBOX_DOMAINS, sandboxSupport } from "@/libs/sandbox";

export const dynamic = "force-dynamic";

/** Whether this host can run Claude Code's sandbox, and what it always allows. */
export function GET(req: Request) {
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  return NextResponse.json({ ...sandboxSupport(refresh), defaultDomains: DEFAULT_SANDBOX_DOMAINS });
}
