import { join } from "node:path";
import { existsSync } from "node:fs";
import { getApp } from "./apps";
import { readMeta, updateRun, type Run } from "./meta";
import { wireRunLifecycle } from "./coordinator";
import { resolveRepoCwd } from "./repos";
import { denyTaskToolNames, resumeClaude } from "./spawn";
import { acquireRepoReservation, releaseRepoReservation } from "./repoReservation";
import { hasLiveChild } from "./spawnRegistry";
import { freeSessionSettingsPath, writeSessionSettings } from "./permissionSettings";
import { enforceBudget, isBudgetExceeded } from "./budget";
import { BRIDGE_ROOT, SESSIONS_DIR, readBridgeMd } from "./paths";
import {
  checkEligibility,
  maxAttemptsFor,
  nextRetryRole,
  parseRole,
  renderStrategyPrefix,
  type RetryGate,
} from "./retryLadder";
import { logError, logWarn } from "./log";
import { resolveModelForContinuation } from "./modelResolve";

export interface SpawnRetryArgs {
  taskId: string;
  finishedRun: Run;
  gate: RetryGate;
  ctxBlock: string;
  logLabel: string;
  precomputedAttempt?: { nextAttempt: number };
}

export async function spawnRetry(
  args: SpawnRetryArgs,
): Promise<{ sessionId: string; run: Run } | null> {
  const {
    taskId,
    finishedRun,
    gate,
    ctxBlock,
    logLabel,
    precomputedAttempt,
  } = args;

  const sessionsDir = join(SESSIONS_DIR, taskId);

  const md = readBridgeMd();
  const liveRepoCwd = resolveRepoCwd(md, BRIDGE_ROOT, finishedRun.repo);
  if (!liveRepoCwd) {
    releaseRepoReservation(finishedRun.repo, finishedRun.sessionId);
    return null;
  }
  // Over budget reads like an ineligible retry: the caller then escalates
  // the gate block instead of spending more.
  let maxBudgetUsd: number | undefined;
  try {
    maxBudgetUsd = enforceBudget(taskId, `${gate} retry`);
  } catch (err) {
    if (!isBudgetExceeded(err)) throw err;
    releaseRepoReservation(finishedRun.repo, finishedRun.sessionId);
    return null;
  }

  let spawnCwd = liveRepoCwd;
  if (finishedRun.worktreePath && existsSync(finishedRun.worktreePath)) {
    spawnCwd = finishedRun.worktreePath;
  }

  const app = getApp(finishedRun.repo);

  let nextAttempt: number;
  if (precomputedAttempt) {
    nextAttempt = precomputedAttempt.nextAttempt;
  } else {
    const meta = readMeta(sessionsDir);
    if (!meta) {
      releaseRepoReservation(finishedRun.repo, finishedRun.sessionId);
      return null;
    }
    const elig = checkEligibility({ finishedRun, meta, gate, retry: app?.retry });
    if (!elig.eligible) {
      releaseRepoReservation(finishedRun.repo, finishedRun.sessionId);
      return null;
    }
    nextAttempt = elig.nextAttempt;
  }

  const parsed = parseRole(finishedRun.role);
  // A gate retry continues the same session, so it re-pins the model that
  // session was spawned with rather than sliding back to the CLI default
  // halfway through a diff.
  const model = resolveModelForContinuation({
    priorModel: finishedRun.model ?? null,
    app,
    role: finishedRun.role,
    taskModel: readMeta(sessionsDir)?.taskModel ?? null,
  });
  const maxAttempts = maxAttemptsFor(app?.retry, gate);
  const strategyPrefix = renderStrategyPrefix({ gate, attempt: nextAttempt, maxAttempts });

  const retryMessage = [strategyPrefix, ctxBlock].join("\n");

  const sessionId = finishedRun.sessionId;

  const nextRole = nextRetryRole(parsed.baseRole, gate, nextAttempt);
  try {
    const updateResult = await updateRun(
      sessionsDir,
      sessionId,
      {
        role: nextRole,
        status: "running",
        startedAt: new Date().toISOString(),
        // `diffBaseline` is deliberately absent from this patch: the retry
        // reuses the same run row, so the dispatch-time snapshot carries over
        // untouched. Re-capturing it would swallow exactly the edits the retry
        // is being asked to declare correctly.
        endedAt: null,
        retryAttempt: nextAttempt,
      },
      (liveRun, liveMeta) => {
        // A gate retry is issued from the post-exit flow, while the row still
        // reads "running" (no gate has recorded a result yet) but its process
        // is gone; refusing that killed every verify retry. A live process,
        // or any crash retry, still means someone else owns the row.
        if (
          liveRun.status === "running" &&
          (gate === "crash" || hasLiveChild(sessionId))
        ) {
          return false;
        }
        const elig = checkEligibility({
          finishedRun: liveRun,
          meta: liveMeta,
          gate,
          retry: app?.retry,
        });
        return elig.eligible && elig.nextAttempt === nextAttempt;
      },
    );
    if (!updateResult.applied || !updateResult.run) {
      logError(
        logLabel,
        "retry not applied (budget raced or precondition failed)",
        undefined,
        { taskId, sessionId },
      );
      releaseRepoReservation(finishedRun.repo, sessionId);
      return null;
    }
  } catch (e) {
    logError(logLabel, "meta updateRun failed", e, { taskId, sessionId });
    releaseRepoReservation(finishedRun.repo, sessionId);
    return null;
  }

  if (app && !finishedRun.worktreePath) {
    const reservation = acquireRepoReservation(finishedRun.repo, sessionId);
    if (!reservation.ok) {
      logWarn(
        logLabel,
        `could not reserve ${finishedRun.repo} for retry (held by ${reservation.heldBy}) — proceeding anyway`,
        { taskId, sessionId },
      );
    }
  }

  let child;
  try {
    const settingsPath = writeSessionSettings(freeSessionSettingsPath(sessionId), spawnCwd);
    child = resumeClaude(
      spawnCwd,
      sessionId,
      retryMessage,
      { mode: "bypassPermissions", disallowedTools: denyTaskToolNames(), model, maxBudgetUsd },
      settingsPath,
    );
  } catch (e) {
    logError(logLabel, "resume failed", e, { taskId, sessionId });
    try {
      await updateRun(sessionsDir, sessionId, {
        status: "failed",
        endedAt: new Date().toISOString(),
      });
    } catch {
    }
    releaseRepoReservation(finishedRun.repo, sessionId);
    return null;
  }

  const refreshedMeta = readMeta(sessionsDir);
  const retryRun = refreshedMeta?.runs.find((r) => r.sessionId === sessionId);
  if (!retryRun) {
    logError(
      logLabel,
      "resumed run vanished from meta",
      undefined,
      { taskId, sessionId },
    );
    releaseRepoReservation(finishedRun.repo, sessionId);
    return null;
  }

  wireRunLifecycle(
    sessionsDir,
    sessionId,
    child,
    finishedRun.repo,
    `${logLabel} ${taskId}/${sessionId}`,
  );
  return { sessionId, run: retryRun };
}
