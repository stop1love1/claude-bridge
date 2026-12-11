import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { BRIDGE_STATE_DIR } from "./paths";
import { hasLiveChild } from "./spawnRegistry";
import { logInfo, logWarn } from "./log";

/**
 * Removes `.bridge-state/<sessionId>/` folders that outlived their session.
 *
 * Every spawn writes a per-session `settings.json` there (the permission
 * hook). The run lifecycle removes it on exit, but the semantic/quality gates,
 * free chat sessions, and any crash or restart between spawn and exit leave it
 * behind. Every spawn and resume rewrites the file, so deleting one for a
 * session that is not running is always safe.
 */

const SESSION_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Only these may be inside a folder we delete — anything else means the
// folder is not ours to remove.
const SWEEPABLE_FILES = new Set(["settings.json"]);

export const DEFAULT_SWEEP_MAX_AGE_MS = 6 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;

export interface SweepOptions {
  dir?: string;
  maxAgeMs?: number;
  now?: number;
  isLive?: (sessionId: string) => boolean;
}

export function sweepOrphanSessionDirs(opts: SweepOptions = {}): string[] {
  const dir = opts.dir ?? BRIDGE_STATE_DIR;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_SWEEP_MAX_AGE_MS;
  const now = opts.now ?? Date.now();
  const isLive = opts.isLive ?? hasLiveChild;
  const removed: string[] = [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return removed;
  }

  for (const name of entries) {
    if (!SESSION_DIR_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isDirectory()) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      if (isLive(name)) continue;
      const files = readdirSync(full);
      if (files.some((f) => !SWEEPABLE_FILES.has(f))) continue;
      const newest = files.reduce(
        (m, f) => Math.max(m, statSync(join(full, f)).mtimeMs),
        st.mtimeMs,
      );
      if (now - newest < maxAgeMs) continue;
      rmSync(full, { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      logWarn("state-sweep", "could not sweep session dir", {
        dir: name,
        error: (err as Error).message,
      });
    }
  }
  if (removed.length > 0) {
    logInfo("state-sweep", `removed ${removed.length} orphaned session dir(s)`);
  }
  return removed;
}

const g = globalThis as unknown as { __bridgeStateSweepTimer?: NodeJS.Timeout };

export function ensureStateDirSweep(): void {
  if (g.__bridgeStateSweepTimer) return;
  sweepOrphanSessionDirs();
  g.__bridgeStateSweepTimer = setInterval(() => sweepOrphanSessionDirs(), SWEEP_INTERVAL_MS);
  g.__bridgeStateSweepTimer.unref?.();
}
