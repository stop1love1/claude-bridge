import type { Run } from "./meta";
import { isTerminal } from "./runStatus";

/**
 * Which runs have a post-exit flow (gates → commit → merge) still in progress
 * in THIS process.
 *
 * `status: "done"` is set by the first gate result, long before that flow
 * ends; `Run.postExit` is written when it does. Between the two, the run is
 * terminal but not finished. This set closes the gap for rows that never get a
 * `postExit` — gate-agent rows that are not wired to the lifecycle, rows from
 * before the field existed, and flows a restart killed: none is in here, so
 * nothing about them is still pending.
 *
 * Leaf module (types + runStatus only) so the pipeline engine and the
 * coordinator nudge can use it without the lifecycle's import cycle.
 */
const G = globalThis as unknown as { __bridgePostExitInFlight?: Set<string> };
const inFlight: Set<string> = G.__bridgePostExitInFlight ?? new Set();
G.__bridgePostExitInFlight = inFlight;

export function markPostExitStarted(sessionId: string): void {
  inFlight.add(sessionId);
}

export function markPostExitEnded(sessionId: string): void {
  inFlight.delete(sessionId);
}

export function isPostExitInFlight(sessionId: string): boolean {
  return inFlight.has(sessionId);
}

/**
 * True once nothing more will happen to this run on its own: terminal, and
 * either settled or with no post-exit flow left to settle it.
 */
export function isRunSettled(run: Run): boolean {
  if (!isTerminal(run.status)) return false;
  if (run.postExit) return true;
  return !inFlight.has(run.sessionId);
}

/** Latest moment the run changed what it finished with: its settlement, else its end. */
export function runSettledAtMs(run: Run): number {
  const at = run.postExit?.settledAt ?? run.endedAt;
  const t = at ? Date.parse(at) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

export function _resetPostExitTrackerForTest(): void {
  inFlight.clear();
}
