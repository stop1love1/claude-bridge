import type { ChildProcess } from "node:child_process";
import { basename } from "node:path";
import {
  emitRetried,
  readMeta,
  updateRun,
  type Run,
  type RunVerify,
  type RunVerifyStep,
  type RunVerifier,
  type RunStyleCritic,
  type RunSemanticVerifier,
  type RunPostExit,
} from "./meta";
import { BRIDGE_ROOT, readBridgeMd } from "./paths";
import { resolveRepoCwd } from "./repos";
import { getApp, loadApps, semanticVerifierEnabled, type App } from "./apps";
import { computeConfidence, shouldHoldOutward } from "./confidenceScore";
import { readConfidenceConfig } from "./confidenceConfig";
import {
  autoCommitAndPush,
  mergeIntoTargetBranch,
  readCurrentBranch,
} from "./gitOps";
import { mergeAndRemoveWorktree } from "./worktrees";
import { runDevopsAgent } from "./devops";
import { escalateGateBlock, type EscalationGate } from "./gateEscalation";
import { releaseRepoReservation } from "./repoReservation";
import { hasLiveChild } from "./spawnRegistry";
import { markPostExitEnded, markPostExitStarted } from "./postExitTracker";
import { logError, logInfo, logWarn } from "./log";
import type * as Preflight from "./preflightCheck";

type GateField = "verify" | "verifier" | "styleCritic" | "semanticVerifier" | "contract";
function loadVerifyChain(): typeof import("./verifyChain") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./verifyChain");
}
function loadVerifier(): typeof import("./verifier") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./verifier");
}
function loadPreflight(): typeof import("./preflightCheck") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./preflightCheck");
}
function loadStyleCritic(): typeof import("./styleCritic") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./styleCritic");
}
function loadSemanticVerifier(): typeof import("./semanticVerifier") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./semanticVerifier");
}

async function attachGateResult<F extends GateField>(
  dir: string,
  runSessionId: string,
  field: F,
  value: Run[F],
): Promise<void> {
  const metaNow = readMeta(dir);
  const r = metaNow?.runs.find((x) => x.sessionId === runSessionId);
  const patch: Partial<Run> = { [field]: value } as Partial<Run>;
  // A gate that just spawned a same-session retry leaves the row running for
  // that retry; flipping it to done here would mark a live run finished.
  if (r && r.status === "running" && !hasLiveChild(runSessionId)) {
    patch.status = "done";
    patch.endedAt = new Date().toISOString();
  }
  await updateRun(dir, runSessionId, patch);
}

// A gate refused for budget is not a crash, and must not read like one: the
// verdict stays "crashed" (it still blocks the commit) but says why.
function gateCrashReason(label: string, err: unknown): string {
  if (err instanceof Error && err.name === "BudgetExceededError") {
    return `${label} not run — ${err.message}`;
  }
  return `${label} crashed — inconclusive`;
}

async function blockOnGateCrash<F extends GateField>(
  ctx: PostExitContext,
  opts: {
    logScope: string;
    field: F;
    gateResult: Run[F];
    gate: EscalationGate;
    reason: string;
  },
): Promise<"blocked"> {
  const { dir, tid, t, run } = ctx;
  logWarn(opts.logScope, "crashed — blocking auto-commit (operator must verify manually)", { tag: t });
  await attachGateResult(dir, run.sessionId, opts.field, opts.gateResult);
  await escalateGateBlock({
    taskId: tid,
    sessionsDir: dir,
    gate: opts.gate,
    reason: opts.reason,
    retryScheduled: false,
  });
  return "blocked";
}

export async function markMergeNotPushed(
  dir: string,
  runSessionId: string,
  message: string,
  error?: string,
): Promise<void> {
  try {
    await updateRun(dir, runSessionId, {
      mergeNotPushed: {
        message,
        error: error ?? null,
        at: new Date().toISOString(),
      },
    });
  } catch (e) {
    logError("lifecycle", "markMergeNotPushed failed", e);
  }
}

interface PostExitContext {
  dir: string;
  tid: string;
  t: string;
  run: Run;
  title: string;
  app: App | null;
  identityRetained: boolean;
  /** Session of the retry a gate spawned, when one did. */
  retrySessionId: string | null;
  observedChangedFiles: string[] | null;
}

type GateOutcome = "proceed" | "blocked";

function observedNoChanges(ctx: PostExitContext): boolean {
  return ctx.observedChangedFiles !== null && ctx.observedChangedFiles.length === 0;
}

async function runVerifyChainGate(ctx: PostExitContext): Promise<GateOutcome> {
  const { dir, tid, t, run, app } = ctx;
  const vc = loadVerifyChain();
  const verifyCfg = vc.verifyConfigOf(app);
  const willRunVerify =
    app !== null && vc.hasAnyVerifyCommand(verifyCfg);

  if (!willRunVerify || !verifyCfg || !app) return "proceed";

  let verifyResult: RunVerify | null = null;
  let verifyCrashed = false;
  {
    try {
      verifyResult = await vc.runVerifyChain({
        cwd: run.worktreePath ?? app.path,
        verify: verifyCfg,
      });
    } catch (err) {
      logError("verify", "chain crashed", err, { tag: t });
      verifyResult = null;
      verifyCrashed = true;
    }

    let scheduledRetry: Awaited<ReturnType<typeof vc.spawnVerifyRetry>> = null;
    if (verifyResult && !verifyResult.passed) {
      const metaForCheck = readMeta(dir);
      const eligible =
        !!metaForCheck &&
        vc.isEligibleForVerifyRetry({ finishedRun: run, meta: metaForCheck, retry: app?.retry });
      if (eligible) {
        scheduledRetry = await vc.spawnVerifyRetry({
          taskId: tid,
          finishedRun: run,
          verify: verifyResult,
        });
      }
    }

    const finalVerify: RunVerify | null = verifyResult
      ? { ...verifyResult, retryScheduled: !!scheduledRetry }
      : null;

    if (finalVerify) {
      await attachGateResult(dir, run.sessionId, "verify", finalVerify);
    }

    if (verifyCrashed) {
      logWarn("verify", "chain crashed — blocking auto-commit (operator must verify manually)", { tag: t });
      await updateRun(
        dir,
        run.sessionId,
        { status: "done", endedAt: new Date().toISOString() },
        (r) => r.status === "running",
      );
      await escalateGateBlock({
        taskId: tid,
        sessionsDir: dir,
        gate: "verify",
        reason: "verify chain crashed — inconclusive",
        retryScheduled: false,
      });
      return "blocked";
    }

    if (verifyResult && !verifyResult.passed) {
      const failedName = verifyResult.steps.find((s: RunVerifyStep) => !s.ok)?.name;
      if (scheduledRetry) {
        ctx.identityRetained = true;
        ctx.retrySessionId = scheduledRetry.sessionId;
        emitRetried(tid, scheduledRetry.run, run.sessionId);
        logInfo("verify", `chain failed at \`${failedName}\` — spawned retry`, {
          tag: t,
          retrySessionId: scheduledRetry.sessionId,
        });
      } else {
        logInfo("verify", `chain failed at \`${failedName}\` — retry ineligible / already attempted`, { tag: t });
        await escalateGateBlock({
          taskId: tid,
          sessionsDir: dir,
          gate: "verify",
          reason: `chain failed at \`${failedName}\` — retry ineligible / already attempted`,
          retryScheduled: false,
        });
      }
      return "blocked";
    }
  }
  return "proceed";
}

async function runPreflightGate(ctx: PostExitContext): Promise<GateOutcome> {
  const { dir, tid, t, run, app } = ctx;
  if (!app) return "proceed";

  const pf = loadPreflight();
  let preflightCwd = run.worktreePath ?? app.path;
  if (!run.worktreePath) {
    const md = readBridgeMd();
    if (md) {
      const resolved = resolveRepoCwd(md, BRIDGE_ROOT, run.repo);
      if (resolved) preflightCwd = resolved;
    }
  }
  let preflightResult: Preflight.PreflightResult | null = null;
  let preflightCrashed = false;
  try {
    preflightResult = pf.runPreflight({
      finishedRun: run,
      appPath: preflightCwd,
    });
  } catch (err) {
    logError("preflight", "crashed", err, { tag: t });
    preflightResult = null;
    preflightCrashed = true;
  }

  if (preflightCrashed) {
    return await blockOnGateCrash(ctx, {
      logScope: "preflight",
      field: "verifier",
      gateResult: {
        verdict: "crashed",
        reason: "preflight crashed — inconclusive",
        claimedFiles: [],
        actualFiles: [],
        unmatchedClaims: [],
        unclaimedActual: [],
        durationMs: 0,
        retryScheduled: false,
      },
      gate: "preflight",
      reason: "preflight crashed — inconclusive",
    });
  }

  if (!preflightResult || preflightResult.verdict !== "fail") return "proceed";

  const metaForCheck = readMeta(dir);
  const eligible =
    !!metaForCheck &&
    pf.isEligibleForPreflightRetry({ finishedRun: run, meta: metaForCheck, retry: app?.retry });
  let scheduledPreflightRetry: Awaited<
    ReturnType<typeof pf.spawnPreflightRetry>
  > = null;
  if (eligible) {
    scheduledPreflightRetry = await pf.spawnPreflightRetry({
      taskId: tid,
      finishedRun: run,
      preflight: preflightResult,
    });
  }

  const finalVerifier: RunVerifier = {
    verdict: "drift",
    reason: `preflight: ${preflightResult.reason}`,
    claimedFiles: [],
    actualFiles: [],
    unmatchedClaims: [],
    unclaimedActual: [],
    durationMs: 0,
    retryScheduled: !!scheduledPreflightRetry,
  };
  await attachGateResult(dir, run.sessionId, "verifier", finalVerifier);

  if (scheduledPreflightRetry) {
    ctx.identityRetained = true;
    ctx.retrySessionId = scheduledPreflightRetry.sessionId;
    emitRetried(tid, scheduledPreflightRetry.run, run.sessionId);
    logInfo("preflight", `${preflightResult.reason} — spawned retry`, {
      tag: t,
      retrySessionId: scheduledPreflightRetry.sessionId,
    });
  } else {
    logInfo("preflight", `${preflightResult.reason} — retry ineligible / already attempted`, { tag: t });
    await escalateGateBlock({
      taskId: tid,
      sessionsDir: dir,
      gate: "preflight",
      reason: `${preflightResult.reason} — retry ineligible / already attempted`,
      retryScheduled: false,
    });
  }
  return "blocked";
}

async function runClaimGate(ctx: PostExitContext): Promise<GateOutcome> {
  const { dir, tid, t, run, app } = ctx;
  if (!app) return "proceed";

  const vfn = loadVerifier();
  let verifierResult: RunVerifier | null = null;
  let claimCrashed = false;
  try {
    verifierResult = await vfn.runVerifier({
      appPath: run.worktreePath ?? app.path,
      taskId: tid,
      finishedRun: run,
    });
  } catch (err) {
    logError("verifier", "crashed", err, { tag: t });
    verifierResult = null;
    claimCrashed = true;
  }

  if (claimCrashed) {
    return await blockOnGateCrash(ctx, {
      logScope: "verifier",
      field: "verifier",
      gateResult: {
        verdict: "crashed",
        reason: "claim verifier crashed — inconclusive",
        claimedFiles: [],
        actualFiles: [],
        unmatchedClaims: [],
        unclaimedActual: [],
        durationMs: 0,
        retryScheduled: false,
      },
      gate: "claim",
      reason: "claim verifier crashed — inconclusive",
    });
  }

  if (verifierResult && verifierResult.verdict !== "skipped") {
    ctx.observedChangedFiles = verifierResult.actualFiles;
  }

  const needsClaimRetry =
    !!verifierResult &&
    (verifierResult.verdict === "drift" || verifierResult.verdict === "broken");
  let scheduledClaimRetry: Awaited<ReturnType<typeof vfn.spawnClaimRetry>> = null;
  if (needsClaimRetry && verifierResult) {
    const metaForCheck = readMeta(dir);
    const eligible =
      !!metaForCheck &&
      vfn.isEligibleForClaimRetry({ finishedRun: run, meta: metaForCheck, retry: app?.retry });
    if (eligible) {
      scheduledClaimRetry = await vfn.spawnClaimRetry({
        taskId: tid,
        finishedRun: run,
        verifier: verifierResult,
      });
    }
  }

  const finalVerifier: RunVerifier | null = verifierResult
    ? { ...verifierResult, retryScheduled: !!scheduledClaimRetry }
    : null;

  if (finalVerifier) {
    await attachGateResult(dir, run.sessionId, "verifier", finalVerifier);
  }

  if (needsClaimRetry && verifierResult) {
    if (scheduledClaimRetry) {
      ctx.identityRetained = true;
      ctx.retrySessionId = scheduledClaimRetry.sessionId;
      emitRetried(tid, scheduledClaimRetry.run, run.sessionId);
      logInfo("verifier", `${verifierResult.verdict} — ${verifierResult.reason} — spawned retry`, {
        tag: t,
        retrySessionId: scheduledClaimRetry.sessionId,
      });
    } else {
      logInfo("verifier", `${verifierResult.verdict} — ${verifierResult.reason} — retry ineligible / already attempted`, { tag: t });
      await escalateGateBlock({
        taskId: tid,
        sessionsDir: dir,
        gate: "claim",
        reason: `${verifierResult.verdict} — ${verifierResult.reason} — retry ineligible / already attempted`,
        retryScheduled: false,
      });
    }
    return "blocked";
  }
  return "proceed";
}

async function runStyleCriticGate(ctx: PostExitContext): Promise<GateOutcome> {
  const { dir, tid, t, run, title, app } = ctx;
  if (!app || app.quality?.critic !== true) {
    return "proceed";
  }
  if (observedNoChanges(ctx)) {
    logInfo("style-critic", "skipped — run produced no changed files, no diff to judge", { tag: t });
    return "proceed";
  }

  const sc = loadStyleCritic();
  let criticResult: RunStyleCritic | null = null;
  let styleCrashed = false;
  let styleCrashedReason = "style critic crashed — inconclusive";
  try {
    criticResult = await sc.runStyleCritic({
      appPath: run.worktreePath ?? app.path,
      taskId: tid,
      finishedRun: run,
      taskTitle: title,
      taskBody: readMeta(dir)?.taskBody ?? "",
    });
  } catch (err) {
    styleCrashedReason = gateCrashReason("style critic", err);
    logError("style-critic", "crashed", err, { tag: t });
    criticResult = null;
    styleCrashed = true;
  }

  if (styleCrashed) {
    return await blockOnGateCrash(ctx, {
      logScope: "style-critic",
      field: "styleCritic",
      gateResult: {
        verdict: "crashed",
        reason: styleCrashedReason,
        issues: [],
        durationMs: 0,
        retryScheduled: false,
      },
      gate: "style",
      reason: styleCrashedReason,
    });
  }

  const needsStyleRetry =
    !!criticResult && criticResult.verdict === "alien";
  let scheduledStyleRetry: Awaited<
    ReturnType<typeof sc.spawnStyleCriticRetry>
  > = null;
  if (needsStyleRetry && criticResult) {
    const metaForCheck = readMeta(dir);
    const eligible =
      !!metaForCheck &&
      sc.isEligibleForStyleCriticRetry({
        finishedRun: run,
        meta: metaForCheck,
        retry: app?.retry,
      });
    if (eligible) {
      scheduledStyleRetry = await sc.spawnStyleCriticRetry({
        taskId: tid,
        finishedRun: run,
        critic: criticResult,
      });
    }
  }

  const finalCritic: RunStyleCritic | null = criticResult
    ? { ...criticResult, retryScheduled: !!scheduledStyleRetry }
    : null;

  if (finalCritic) {
    await attachGateResult(dir, run.sessionId, "styleCritic", finalCritic);
  }

  if (needsStyleRetry && criticResult) {
    if (scheduledStyleRetry) {
      ctx.identityRetained = true;
      ctx.retrySessionId = scheduledStyleRetry.sessionId;
      emitRetried(tid, scheduledStyleRetry.run, run.sessionId);
      logInfo("style-critic", `${criticResult.verdict} — ${criticResult.reason} — spawned retry`, {
        tag: t,
        retrySessionId: scheduledStyleRetry.sessionId,
      });
    } else {
      logInfo("style-critic", `${criticResult.verdict} — ${criticResult.reason} — retry ineligible / already attempted`, { tag: t });
      await escalateGateBlock({
        taskId: tid,
        sessionsDir: dir,
        gate: "style",
        reason: `${criticResult.verdict} — ${criticResult.reason} — retry ineligible / already attempted`,
        retryScheduled: false,
      });
    }
    return "blocked";
  }
  return "proceed";
}

/**
 * Cross-repo API contract gate (libs/contractGate.ts). Local and free: no
 * model call. "warn" records the result and opens one manual follow-up task
 * per consumer repo that still calls a removed endpoint; "block" also holds
 * the commit. No retry ladder — the fix usually belongs in the *other* repo.
 */
async function runContractGate(ctx: PostExitContext): Promise<GateOutcome> {
  const { dir, tid, t, run, title, app } = ctx;
  if (!app || run.role === "coordinator") return "proceed";
  // Same rule as contractModeOf in libs/apps/types.ts: absent means "warn".
  const mode = app.quality?.contract ?? "warn";
  if (mode === "off" || observedNoChanges(ctx)) return "proceed";

  const cg = await import("./contractGate");
  const meta = readMeta(dir);
  let result: import("./contractGate").RunContractCheck;
  try {
    result = await cg.runContractCheck({
      cwd: run.worktreePath ?? app.path,
      changedFiles: ctx.observedChangedFiles,
      consumers: loadApps()
        .filter((a) => a.name !== app.name)
        .map((a) => ({ name: a.name, path: a.path })),
      reposInTask: new Set((meta?.runs ?? []).map((r) => r.repo).filter((r) => r !== app.name)),
    });
  } catch (err) {
    logError("contract", "crashed", err, { tag: t });
    if (mode !== "block") return "proceed";
    return await blockOnGateCrash(ctx, {
      logScope: "contract",
      field: "contract",
      gateResult: {
        verdict: "skipped",
        reason: "contract check crashed — inconclusive",
        removed: [],
        added: [],
        impacts: [],
        durationMs: 0,
      },
      gate: "contract",
      reason: "contract check crashed — inconclusive",
    });
  }

  if (result.verdict === "drift") {
    result.followUpTaskIds = await openContractFollowUps({
      taskId: tid,
      taskTitle: title,
      producer: app.name,
      result,
    });
  }
  await updateRun(dir, run.sessionId, { contract: result });
  logInfo("contract", `${result.verdict} — ${result.reason}`, { tag: t });

  if (result.verdict !== "drift" || mode !== "block") return "proceed";
  await escalateGateBlock({
    taskId: tid,
    sessionsDir: dir,
    gate: "contract",
    reason: result.reason,
    retryScheduled: false,
  });
  return "blocked";
}

async function openContractFollowUps(opts: {
  taskId: string;
  taskTitle: string;
  producer: string;
  result: import("./contractGate").RunContractCheck;
}): Promise<string[]> {
  const cg = await import("./contractGate");
  const byRepo = new Map<string, import("./contractGate").ContractImpact[]>();
  for (const i of opts.result.impacts) {
    if (i.coveredInTask) continue;
    byRepo.set(i.repo, [...(byRepo.get(i.repo) ?? []), i]);
  }
  if (byRepo.size === 0) return [];
  const { createTask } = await import("./tasksStore");
  const { loadAllMetas } = await import("./taskCost");
  const existing = loadAllMetas();
  const ids: string[] = [];
  const created: string[] = [];
  for (const [repo, impacts] of byRepo) {
    const marker = cg.followUpMarker(opts.taskId, repo);
    const prior = existing.find((m) => m.taskBody.includes(marker));
    if (prior) {
      ids.push(prior.taskId);
      continue;
    }
    try {
      // Manual dispatch: the operator decides when (and whether) the
      // consumer repo is touched; auto-queue skips manual tasks.
      const task = createTask({
        title: `Update ${repo} for API change in ${opts.producer}`,
        body: cg.followUpTaskBody({
          sourceTaskId: opts.taskId,
          sourceTaskTitle: opts.taskTitle,
          producer: opts.producer,
          consumer: repo,
          impacts,
          added: opts.result.added,
        }),
        app: repo,
        dispatch: "manual",
      });
      ids.push(task.id);
      created.push(task.id);
    } catch (err) {
      logError("contract", "could not open follow-up task", err, { taskId: opts.taskId, repo });
    }
  }
  if (created.length > 0) {
    try {
      const { sendTelegramRaw, escapeMarkdownV2 } = await import("./telegramNotifier");
      await sendTelegramRaw(
        `🔗 ${escapeMarkdownV2(opts.taskId)}: ${escapeMarkdownV2(opts.result.reason)}\. ` +
          `Follow\-up task\(s\) ${escapeMarkdownV2(created.join(", "))} wait for you to start them\.`,
      );
    } catch {
      // Telegram is optional.
    }
  }
  return ids;
}

// Allow-list, deliberately not a deny-list: a recorded verdict may be replayed
// as a skip ONLY if it is named `true` here. `broken` and `crashed` are the
// verdicts this gate answers with "blocked" further down, so replaying either
// would wave through a diff the panel never judged. Anything unrecognised —
// including a verdict added to the union later — falls through to re-running
// the panel, so the failure mode is a duplicate panel, never a silent
// fail-open. The exhaustive `Record` makes adding a verdict a compile error
// here rather than an omission nobody notices.
const SKIPPABLE_SEMANTIC_VERDICTS: Record<
  RunSemanticVerifier["verdict"],
  boolean
> = {
  pass: true,
  drift: true,
  skipped: true,
  broken: false,
  crashed: false,
};

async function runSemanticVerifierGate(
  ctx: PostExitContext,
): Promise<GateOutcome> {
  const { dir, tid, t, run, title, app } = ctx;
  if (!app || !semanticVerifierEnabled(app)) {
    return "proceed";
  }
  if (observedNoChanges(ctx)) {
    logInfo("semantic-verifier", "skipped — run produced no changed files, no diff to judge", { tag: t });
    return "proceed";
  }
  // Idempotency guard: re-read from disk (not ctx.run) because the duplicate
  // panel we are blocking comes from a second post-exit flow in a process that
  // restarted after the first panel already recorded its verdict.
  // Replay only an allow-listed verdict — see SKIPPABLE_SEMANTIC_VERDICTS
  // above. A resume clears this field (libs/resumeSession.ts), so anything
  // still here was recorded against the same diff we are about to commit.
  const persisted = readMeta(dir)?.runs.find((x) => x.sessionId === run.sessionId);
  const persistedVerdict = persisted?.semanticVerifier?.verdict;
  if (persistedVerdict && SKIPPABLE_SEMANTIC_VERDICTS[persistedVerdict] === true) {
    logInfo("semantic-verifier", `skipped — run already has a recorded \`${persistedVerdict}\` semanticVerifier gate result`, { tag: t });
    return "proceed";
  }
  if (persistedVerdict) {
    logInfo("semantic-verifier", `re-judging — recorded \`${persistedVerdict}\` verdict is not replayable and the diff may have changed since`, { tag: t });
  }

  const sv = loadSemanticVerifier();
  let semanticResult: RunSemanticVerifier | null = null;
  let semanticCrashed = false;
  let semanticCrashedReason = "semantic verifier crashed — inconclusive";
  try {
    semanticResult = await sv.runSemanticVerifier({
      appPath: run.worktreePath ?? app.path,
      taskId: tid,
      finishedRun: run,
      taskTitle: title,
      taskBody: readMeta(dir)?.taskBody ?? "",
    });
  } catch (err) {
    semanticCrashedReason = gateCrashReason("semantic verifier", err);
    logError("semantic-verifier", "crashed", err, { tag: t });
    semanticResult = null;
    semanticCrashed = true;
  }

  if (semanticCrashed) {
    return await blockOnGateCrash(ctx, {
      logScope: "semantic-verifier",
      field: "semanticVerifier",
      gateResult: {
        verdict: "crashed",
        reason: semanticCrashedReason,
        concerns: [],
        durationMs: 0,
        retryScheduled: false,
      },
      gate: "semantic",
      reason: semanticCrashedReason,
    });
  }

  const needsSemanticRetry =
    !!semanticResult && semanticResult.verdict === "broken";
  let scheduledSemanticRetry: Awaited<
    ReturnType<typeof sv.spawnSemanticVerifierRetry>
  > = null;
  if (needsSemanticRetry && semanticResult) {
    const metaForCheck = readMeta(dir);
    const eligible =
      !!metaForCheck &&
      sv.isEligibleForSemanticVerifierRetry({
        finishedRun: run,
        meta: metaForCheck,
        retry: app?.retry,
      });
    if (eligible) {
      scheduledSemanticRetry = await sv.spawnSemanticVerifierRetry({
        taskId: tid,
        finishedRun: run,
        verifier: semanticResult,
      });
    }
  }

  const finalSemantic: RunSemanticVerifier | null = semanticResult
    ? { ...semanticResult, retryScheduled: !!scheduledSemanticRetry }
    : null;

  if (finalSemantic) {
    await attachGateResult(dir, run.sessionId, "semanticVerifier", finalSemantic);
  }

  if (needsSemanticRetry && semanticResult) {
    if (scheduledSemanticRetry) {
      ctx.identityRetained = true;
      ctx.retrySessionId = scheduledSemanticRetry.sessionId;
      emitRetried(tid, scheduledSemanticRetry.run, run.sessionId);
      logInfo("semantic-verifier", `${semanticResult.verdict} — ${semanticResult.reason} — spawned retry`, {
        tag: t,
        retrySessionId: scheduledSemanticRetry.sessionId,
      });
    } else {
      logInfo("semantic-verifier", `${semanticResult.verdict} — ${semanticResult.reason} — retry ineligible / already attempted`, { tag: t });
      await escalateGateBlock({
        taskId: tid,
        sessionsDir: dir,
        gate: "semantic",
        reason: `${semanticResult.verdict} — ${semanticResult.reason} — retry ineligible / already attempted`,
        retryScheduled: false,
      });
    }
    return "blocked";
  }
  return "proceed";
}

interface PostExitFlowResult {
  releaseReservation: boolean;
  outcome: RunPostExit["outcome"];
  blockedBy?: string | null;
  retrySessionId?: string | null;
}

// Run in order; the first gate that blocks stops the run short of any
// commit / merge / integration. Adding a gate means adding it here.
const GATE_SEQUENCE: Array<[name: string, gate: (ctx: PostExitContext) => Promise<GateOutcome>]> = [
  ["verify", runVerifyChainGate],
  ["preflight", runPreflightGate],
  ["claim", runClaimGate],
  ["contract", runContractGate],
  ["style", runStyleCriticGate],
  ["semantic", runSemanticVerifierGate],
];

async function postExitFlow(args: {
  sessionsDir: string;
  taskId: string;
  tag: string;
  finishedRun: Run;
  taskTitle: string;
}): Promise<PostExitFlowResult> {
  const { sessionsDir: dir, taskId: tid, tag: t, finishedRun: run, taskTitle: title } = args;

  const app = getApp(run.repo);
  const ctx: PostExitContext = {
    dir,
    tid,
    t,
    run,
    title,
    app,
    identityRetained: false,
    retrySessionId: null,
    observedChangedFiles: null,
  };

  for (const [name, gate] of GATE_SEQUENCE) {
    if ((await gate(ctx)) === "blocked") {
      return ctx.retrySessionId
        ? {
            releaseReservation: !ctx.identityRetained,
            outcome: "retried",
            retrySessionId: ctx.retrySessionId,
          }
        : { releaseReservation: !ctx.identityRetained, outcome: "blocked", blockedBy: name };
    }
  }

  const vcGuard = loadVerifyChain();

  if (!app) {
    const metaNow = readMeta(dir);
    const r = metaNow?.runs.find((x) => x.sessionId === run.sessionId);
    if (r && r.status === "running") {
      await updateRun(dir, run.sessionId, {
        status: "done",
        endedAt: new Date().toISOString(),
      });
    }
  }

  if (run.speculativeGroup) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { claimSpeculativeWinner } = require("./speculative") as typeof import("./speculative");
      const claim = await claimSpeculativeWinner({ taskId: tid, run });
      logInfo("speculative", `${claim.outcome} — ${claim.reason}`, {
        tag: t,
        killedSiblings: claim.killed.length,
      });
      if (!claim.proceed) {
        return { releaseReservation: true, outcome: "blocked", blockedBy: "speculative" };
      }
    } catch (err) {
      logError("speculative", "claim crashed", err, { tag: t });
    }
  }

  if (
    app &&
    app.memory?.distill === true &&
    !vcGuard.isAlreadyRetryRun(run.role)
  ) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { runMemoryDistill } = require("./memoryDistill") as typeof import("./memoryDistill");
      const distillResult = await runMemoryDistill({
        appPath: run.worktreePath ?? app.path,
        taskId: tid,
        finishedRun: run,
        taskTitle: title,
        taskBody: readMeta(dir)?.taskBody ?? "",
      });
      if (distillResult.appended > 0) {
        logInfo("memory-distill", distillResult.reason, {
          tag: t,
          distillSessionId: distillResult.distillSessionId,
        });
      } else {
        logInfo("memory-distill", distillResult.reason, { tag: t });
      }
    } catch (err) {
      logError("memory-distill", "crashed", err, { tag: t });
    }
  }

  const useWorktree = !!run.worktreePath;

  let held = false;
  if (app) {
    try {
      const judged = readMeta(dir)?.runs.find((r) => r.sessionId === run.sessionId) ?? run;
      const conf = computeConfidence(judged);
      const cfg = readConfidenceConfig();
      held = shouldHoldOutward(conf.score, cfg, useWorktree);
      await updateRun(dir, run.sessionId, {
        confidence: {
          score: conf.score,
          band: conf.band,
          heldAt: held ? new Date().toISOString() : null,
          reviewedBy: null,
        },
      });
      if (held) {
        logWarn("confidence", `score ${conf.score} (${conf.band}) < threshold ${cfg.threshold} — holding push/integration for review`, { tag: t });
      } else {
        logInfo("confidence", `score ${conf.score} (${conf.band})`, { tag: t });
      }
    } catch (err) {
      logError("confidence", "scoring crashed (non-fatal)", err, { tag: t });
    }
  }

  const commitCwd = run.worktreePath ?? app?.path ?? null;
  const commitSettings = app
    ? useWorktree
      ? { ...app.git, autoCommit: true, autoPush: false }
      : held
        ? { ...app.git, autoPush: false }
        : app.git
    : null;
  const message = `[${tid}] ${title}`.trim();
  if (
    app &&
    commitCwd &&
    commitSettings &&
    (commitSettings.autoCommit || commitSettings.autoPush)
  ) {
    try {
      const r = await autoCommitAndPush(commitCwd, commitSettings, message);
      if (r.ok) {
        logInfo("auto-git", r.message, { tag: t });
      } else {
        logWarn("auto-git", `${r.message} — ${r.error ?? ""}`, { tag: t });
      }
    } catch (err) {
      logError("auto-git", "crashed", err, { tag: t });
    }
  }

  if (
    app &&
    !held &&
    !run.worktreePath &&
    app.git.integrationMode !== "none" &&
    app.git.mergeTargetBranch.trim().length > 0 &&
    commitCwd
  ) {
    try {
      const sourceBranch = await readCurrentBranch(commitCwd);
      if (!sourceBranch) {
        logWarn("integration", "skipped: detached HEAD or non-git tree", { tag: t, cwd: commitCwd });
      } else if (app.git.integrationMode === "auto-merge") {
        const m = await mergeIntoTargetBranch({
          cwd: commitCwd,
          sourceBranch,
          targetBranch: app.git.mergeTargetBranch,
          message: `merge ${sourceBranch} → ${app.git.mergeTargetBranch} (${tid})`,
          push: app.git.autoPush,
          pushTimeoutMs: app.git.pushTimeoutMs,
        });
        if (m.ok) {
          logInfo("auto-merge", m.message, { tag: t });
        } else {
          logWarn("auto-merge", `${m.message} — ${m.error ?? ""}`, { tag: t });
          if (m.message.startsWith("MERGE-NO-PUSH:")) {
            await markMergeNotPushed(dir, run.sessionId, m.message, m.error);
          }
        }
      } else if (app.git.integrationMode === "pull-request") {
        const d = await runDevopsAgent({
          appPath: commitCwd,
          taskId: tid,
          finishedRun: run,
          taskTitle: title,
          taskBody: readMeta(dir)?.taskBody ?? "",
          sourceBranch,
          targetBranch: app.git.mergeTargetBranch,
        });
        if (d.status === "opened" || d.status === "exists") {
          logInfo("pull-request", `${d.status} — ${d.reason}`, { tag: t, url: d.url ?? null });
        } else {
          logWarn("pull-request", `${d.status} — ${d.reason}`, { tag: t });
        }
      }
    } catch (err) {
      logError("integration", "crashed", err, { tag: t });
    }
  }

  if (app && run.worktreePath) {
    if (held) {
      logInfo("confidence", "worktree run held — merge-back deferred pending operator review", { tag: t });
    } else {
      const mb = await performWorktreeMergeBack({ app, run, tid, title, t, dir, message });
      if (!mb.ok && mb.stage === "merge") {
        logWarn("worktree", `automatic merge-back conflicted — worktree kept, escalating: ${mb.detail ?? ""}`, { tag: t });
        await markMergeNotPushed(
          dir,
          run.sessionId,
          `MERGE-CONFLICT: automatic worktree merge-back failed to land — worktree kept, resolve and retry: ${mb.detail ?? "see server logs"}`,
          mb.detail,
        );
        await escalateGateBlock({
          taskId: tid,
          sessionsDir: dir,
          gate: "merge",
          reason: mb.detail ?? "automatic worktree merge-back conflicted",
          retryScheduled: false,
        });
      }
    }
  }

  return { releaseReservation: true, outcome: "shipped" };
}

/**
 * Records that the post-exit flow is done with this run (see `Run.postExit`).
 * A same-session retry is skipped: the row is running again and its own exit
 * settles it. Also closes out a row no gate ever moved off running.
 */
export async function settlePostExit(
  dir: string,
  sessionId: string,
  result: Omit<PostExitFlowResult, "releaseReservation">,
): Promise<void> {
  if (result.outcome === "retried" && result.retrySessionId === sessionId) {
    // The row is running again for the retry, whose own exit re-opens it.
    markPostExitEnded(sessionId);
    return;
  }
  try {
    const nowIso = new Date().toISOString();
    const r = readMeta(dir)?.runs.find((x) => x.sessionId === sessionId);
    // Already settled: the crash path can reach here from both failRun and
    // the retry scheduler when they disagree on eligibility.
    if (!r || r.postExit || hasLiveChild(sessionId)) return;
    await updateRun(
      dir,
      sessionId,
      {
        ...(r.status === "running" ? { status: "done" as const, endedAt: nowIso } : {}),
        postExit: {
          settledAt: nowIso,
          outcome: result.outcome,
          blockedBy: result.blockedBy ?? null,
          retrySessionId: result.retrySessionId ?? null,
        },
      },
      // A resume can claim the row between the read above and this write.
      (live) => !live.postExit && !hasLiveChild(sessionId),
    );
  } catch (e) {
    logError("post-exit", "failed to record settlement", e, { sessionId });
  } finally {
    markPostExitEnded(sessionId);
  }
}

export interface WorktreeMergeBackResult {
  ok: boolean;
  stage?: "merge" | "integration" | "push";
  detail?: string;
}

export async function performWorktreeMergeBack(params: {
  app: App;
  run: Run;
  tid: string;
  title: string;
  t: string;
  dir: string;
  message: string;
}): Promise<WorktreeMergeBackResult> {
  const { app, run, tid, title, t, dir, message } = params;
  if (!run.worktreePath) return { ok: true };
  let firstFailure: WorktreeMergeBackResult | null = null;
  let stage: "merge" | "integration" | "push" = "merge";
  try {
    const wm = await mergeAndRemoveWorktree({
      appPath: app.path,
      handle: {
        path: run.worktreePath,
        branch: run.worktreeBranch ?? "",
        baseBranch: run.worktreeBaseBranch ?? null,
      },
    });
    if (!wm.ok) {
      logWarn("worktree", `cleanup: ${wm.message} — ${wm.error ?? ""}`, { tag: t });
      return { ok: false, stage: "merge", detail: `${wm.message}${wm.error ? ` — ${wm.error}` : ""}` };
    }
    logInfo("worktree", `cleanup: ${wm.message}`, { tag: t });
    stage = "integration";
    const baseBranch = run.worktreeBaseBranch ?? null;
    if (
      baseBranch &&
      app.git.integrationMode !== "none" &&
      app.git.mergeTargetBranch.trim().length > 0
    ) {
      if (app.git.integrationMode === "auto-merge") {
        const m = await mergeIntoTargetBranch({
          cwd: app.path,
          sourceBranch: baseBranch,
          targetBranch: app.git.mergeTargetBranch,
          message: `merge ${baseBranch} → ${app.git.mergeTargetBranch} (${tid})`,
          push: false,
        });
        if (m.ok) {
          logInfo("auto-merge", m.message, { tag: t });
        } else {
          logWarn("auto-merge", `${m.message} — ${m.error ?? ""}`, { tag: t });
          firstFailure ??= { ok: false, stage: "integration", detail: `${m.message}${m.error ? ` — ${m.error}` : ""}` };
        }
      } else if (app.git.integrationMode === "pull-request") {
        const d = await runDevopsAgent({
          appPath: app.path,
          taskId: tid,
          finishedRun: run,
          taskTitle: title,
          taskBody: readMeta(dir)?.taskBody ?? "",
          sourceBranch: baseBranch,
          targetBranch: app.git.mergeTargetBranch,
        });
        if (d.status === "opened" || d.status === "exists") {
          logInfo("pull-request", `${d.status} — ${d.reason}`, { tag: t, url: d.url ?? null });
        } else {
          logWarn("pull-request", `${d.status} — ${d.reason}`, { tag: t });
          firstFailure ??= { ok: false, stage: "integration", detail: `${d.status} — ${d.reason}` };
        }
      }
    }
    stage = "push";
    if (app.git.autoPush) {
      const r = await autoCommitAndPush(
        app.path,
        { ...app.git, autoCommit: false, autoPush: true },
        message,
      );
      if (r.ok) {
        logInfo("auto-push", `live tree: ${r.message}`, { tag: t });
      } else {
        logWarn("auto-push", `live tree: ${r.message} — ${r.error ?? ""}`, { tag: t });
        await markMergeNotPushed(
          dir,
          run.sessionId,
          `MERGE-NO-PUSH: worktree merge landed locally but push failed: ${r.message}`,
          r.error,
        );
        firstFailure ??= { ok: false, stage: "push", detail: `${r.message}${r.error ? ` — ${r.error}` : ""}` };
      }
    }
  } catch (err) {
    logError("worktree", "cleanup crashed", err, { tag: t });
    firstFailure ??= {
      ok: false,
      stage,
      detail: `crashed during ${stage}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return firstFailure ?? { ok: true };
}

export function wireRunLifecycle(
  sessionsDir: string,
  sessionId: string,
  child: ChildProcess,
  repo: string,
  context?: string,
): void {
  const tag = context ?? sessionsDir;
  const taskId = basename(sessionsDir);

  const loadFailedRunForRetry = (): Run | null => {
    const meta = readMeta(sessionsDir);
    const failedRun = meta?.runs.find((r) => r.sessionId === sessionId);
    if (!failedRun || failedRun.status !== "failed") return null;
    if (failedRun.speculativeOutcome === "lost") return null;
    return failedRun;
  };

  const tryAutoRetry = (failedRun: Run, exitCode: number | null) => {
    try {
      // Lazy require: `childRetry → retrySpawn → coordinator → runLifecycle`
      // forms a cycle. Static import would surface a half-initialised ns.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { maybeScheduleRetry } = require("./childRetry") as typeof import("./childRetry");
      maybeScheduleRetry({ taskId, failedRun, exitCode });
    } catch (e) {
      logError("auto-retry", "hook crashed", e, { tag });
    }
  };

  const failRun = async (reason: string, exitCode: number | null) => {
    try {
      await updateRun(
        sessionsDir,
        sessionId,
        { status: "failed", endedAt: new Date().toISOString() },
        (run) => run.status === "running",
      );
    } catch (e) {
      logError("lifecycle", "failed to mark run failed", e, { tag });
    }

    const failedRun = loadFailedRunForRetry();
    let retryWillBeAttempted = false;
    if (failedRun) {
      try {
        // Same cycle as `tryAutoRetry` above.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { isEligibleForRetry } = require("./childRetry") as typeof import("./childRetry");
        retryWillBeAttempted = "nextAttempt" in isEligibleForRetry(taskId, failedRun);
      } catch (e) {
        logError("auto-retry", "eligibility pre-check crashed", e, { tag });
      }
    }

    if (!retryWillBeAttempted) {
      releaseRepoReservation(repo, sessionId);
      await settlePostExit(sessionsDir, sessionId, { outcome: "blocked", blockedBy: "crash" });
    }
    logError("lifecycle", `run failed: ${reason}`, undefined, { tag });
    if (failedRun) tryAutoRetry(failedRun, exitCode);
  };

  const succeedRun = async () => {
    let finishedRun: Run | null = null;
    let taskTitle = "";
    try {
      const meta = readMeta(sessionsDir);
      const run = meta?.runs.find((r) => r.sessionId === sessionId);
      if (run && run.status === "running") {
        const app = getApp(run.repo);
        const willRunPostExitGate =
          app !== null && run.role !== "coordinator";

        const isCoordWithActiveChildren =
          run.role === "coordinator" &&
          !!meta &&
          meta.runs.some(
            (r) =>
              r.parentSessionId === sessionId &&
              r.sessionId !== sessionId &&
              (r.status === "queued" || r.status === "running"),
          );

        const coordHadChildren =
          run.role === "coordinator" &&
          !!meta &&
          meta.runs.some(
            (r) => r.parentSessionId === sessionId && r.sessionId !== sessionId,
          );
        let isCoordPendingSummary = false;
        if (run.role === "coordinator" && coordHadChildren) {
          try {
            // Lazy require: `coordinatorNudge → resumeSession → runLifecycle`.
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const cn = require("./coordinatorNudge") as typeof import("./coordinatorNudge");
            isCoordPendingSummary = cn.isSummaryMissing(taskId);
          } catch (e) {
            logWarn("lifecycle", "coordinatorNudge.isSummaryMissing unavailable; flipping coordinator without summary check", { tag, error: (e as Error).message });
          }
        }

        if (
          !willRunPostExitGate &&
          !isCoordWithActiveChildren &&
          !isCoordPendingSummary
        ) {
          await updateRun(
            sessionsDir,
            sessionId,
            { status: "done", endedAt: new Date().toISOString() },
            (r) => r.status === "running",
          );
        }
      }
      if (run && meta) {
        finishedRun = run;
        taskTitle = meta.taskTitle;
      }
    } catch (e) {
      logError("lifecycle", "failed to mark run done", e, { tag });
    }

    if (finishedRun && finishedRun.role === "coordinator") {
      try {
        // Same cycle as `isCoordPendingSummary` above.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const cn = require("./coordinatorNudge") as typeof import("./coordinatorNudge");
        cn.scheduleCoordinatorEvaluation(taskId, sessionId, "lifecycle-exit");
      } catch (e) {
        logError("lifecycle", "coordinator nudge scheduling failed", e, { tag });
      }
    }

    if (finishedRun && finishedRun.role.toLowerCase().startsWith("planner")) {
      try {
        // Lazy require: `planGateLifecycle → resumeSession → runLifecycle`.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { resolvePlanGateAfterPlanner } = require("./planGateLifecycle") as typeof import("./planGateLifecycle");
        void resolvePlanGateAfterPlanner({
          taskId,
          sessionsDir,
          plannerSessionId: finishedRun.sessionId,
        });
      } catch (e) {
        logError("lifecycle", "plan-gate planner-exit hook failed", e, { tag });
      }
    }

    if (finishedRun && finishedRun.role !== "coordinator") {
      void postExitFlow({
        sessionsDir,
        taskId,
        tag,
        finishedRun,
        taskTitle,
      }).then(
        async (result) => {
          if (result.releaseReservation) releaseRepoReservation(repo, sessionId);
          await settlePostExit(sessionsDir, sessionId, result);
        },
        async (err) => {
          logError("post-exit", "flow crashed", err, { tag });
          try {
            await updateRun(
              sessionsDir,
              sessionId,
              { status: "failed", endedAt: new Date().toISOString() },
              (r) => r.status === "running",
            );
          } catch (e) {
            logError("post-exit", "safety-net status:failed flip failed", e, { tag });
          }
          releaseRepoReservation(repo, sessionId);
          await settlePostExit(sessionsDir, sessionId, { outcome: "blocked", blockedBy: "post-exit-crash" });
        },
      );
    } else {
      // A coordinator has no post-exit flow.
      markPostExitEnded(sessionId);
      releaseRepoReservation(repo, sessionId);
    }
  };

  child.once("error", (err) => {
    markPostExitStarted(sessionId);
    void failRun(`spawn error: ${err.message}`, null);
    setImmediate(() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { cleanupSessionSettings } = require("./permissionSettings") as typeof import("./permissionSettings");
        cleanupSessionSettings(sessionId);
      } catch { }
    });
  });
  child.once("exit", (code, signal) => {
    // Before any status write, so there is no moment where the row reads
    // terminal while its flow is not yet known to be pending.
    markPostExitStarted(sessionId);
    if (code === 0) {
      void succeedRun();
    } else if (code !== null) {
      void failRun(`exit code ${code}`, code);
    } else {
      void failRun(`killed by signal ${signal ?? "unknown"}`, null);
    }
    setImmediate(() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { cleanupSessionSettings } = require("./permissionSettings") as typeof import("./permissionSettings");
        cleanupSessionSettings(sessionId);
      } catch { }
    });
  });
}
