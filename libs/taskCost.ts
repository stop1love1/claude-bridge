import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readMeta, type Meta, type Run } from "./meta";
import { BRIDGE_ROOT, SESSIONS_DIR, readBridgeMd } from "./paths";
import { isValidTaskId } from "./tasks";
import { resolveRepoCwd } from "./repos";
import { projectDirFor } from "./sessions";
import { addUsage, sumUsageFromJsonl, zeroUsage, type SessionUsage } from "./sessionUsage";

export interface RunUsage extends SessionUsage {
  sessionId: string;
  role: string;
  repo: string;
  startedAt: string | null;
}

export interface TaskUsage {
  total: SessionUsage;
  runs: RunUsage[];
}

/**
 * Where a run's transcript lives. Claude Code files a session under the cwd
 * it ran in, which is the run's worktree when it had one — and gate sessions
 * (style critic, semantic verifier, judges) run in the worktree of the run
 * they review without recording it. So try the run's own worktree, the repo,
 * then every worktree the task used.
 */
export function runTranscriptPath(meta: Meta, run: Run, bridgeMd = readBridgeMd()): string | null {
  const cwds: string[] = [];
  if (run.worktreePath) cwds.push(run.worktreePath);
  const repoCwd = bridgeMd ? resolveRepoCwd(bridgeMd, BRIDGE_ROOT, run.repo) : null;
  if (repoCwd) cwds.push(repoCwd);
  for (const r of meta.runs) {
    if (r.worktreePath && !cwds.includes(r.worktreePath)) cwds.push(r.worktreePath);
  }
  for (const cwd of cwds) {
    const file = join(projectDirFor(cwd), `${run.sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

export function taskUsage(meta: Meta, bridgeMd = readBridgeMd()): TaskUsage {
  let total = zeroUsage();
  const runs: RunUsage[] = [];
  for (const r of meta.runs) {
    const file = runTranscriptPath(meta, r, bridgeMd);
    const usage = file ? sumUsageFromJsonl(file) : zeroUsage();
    runs.push({
      sessionId: r.sessionId,
      role: r.role,
      repo: r.repo,
      startedAt: r.startedAt,
      ...usage,
    });
    total = addUsage(total, usage);
  }
  return { total, runs };
}

export function loadAllMetas(): Meta[] {
  if (!existsSync(SESSIONS_DIR)) return [];
  const out: Meta[] = [];
  for (const id of readdirSync(SESSIONS_DIR)) {
    if (!isValidTaskId(id)) continue;
    const meta = readMeta(join(SESSIONS_DIR, id));
    if (meta) out.push(meta);
  }
  return out;
}
