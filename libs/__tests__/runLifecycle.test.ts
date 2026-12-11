import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Run } from "../meta";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require("node:module") as typeof import("node:module") & {
  _resolveFilename: (
    request: string,
    parent: NodeJS.Module | null,
    isMain?: boolean,
    options?: object,
  ) => string;
  _cache: Record<string, NodeJS.Module>;
};
const originalResolve = Module._resolveFilename;

function seedRequireCache(overrides: Record<string, object> = {}) {
  const libsDir = resolvePath(__dirname, "..");
  const fakes: Record<string, object> = {
    verifyChain: {
      verifyConfigOf: () => null,
      hasAnyVerifyCommand: () => false,
      isAlreadyRetryRun: () => false,
      runVerifyChain: async () => null,
      spawnVerifyRetry: async () => null,
      isEligibleForVerifyRetry: () => false,
    },
    verifier: {
      runVerifier: async () => null,
      spawnClaimRetry: async () => null,
      isEligibleForClaimRetry: () => false,
    },
    preflightCheck: {
      runPreflight: () => null,
      spawnPreflightRetry: async () => null,
      isEligibleForPreflightRetry: () => false,
    },
    styleCritic: {
      runStyleCritic: async () => null,
      spawnStyleCriticRetry: async () => null,
      isEligibleForStyleCriticRetry: () => false,
    },
    semanticVerifier: {
      runSemanticVerifier: async () => null,
      spawnSemanticVerifierRetry: async () => null,
      isEligibleForSemanticVerifierRetry: () => false,
    },
    childRetry: { maybeScheduleRetry: () => undefined },
    permissionSettings: { cleanupSessionSettings: () => undefined },
    speculative: {
      claimSpeculativeWinner: async () => ({
        proceed: true,
        outcome: "n/a",
        reason: "test",
        killed: [],
      }),
    },
    memoryDistill: {
      runMemoryDistill: async () => ({
        appended: 0,
        reason: "test",
        distillSessionId: null,
      }),
    },
  };
  const fakeKeyFor: Record<string, string> = {};
  for (const [name, mod] of Object.entries(fakes)) {
    const filename = resolvePath(libsDir, name + ".ts");
    fakeKeyFor[name] = filename;
    Module._cache[filename] = {
      id: filename,
      filename,
      loaded: true,
      exports: { ...mod, ...(overrides[name] ?? {}) },
      children: [],
      paths: [],
    } as unknown as NodeJS.Module;
  }
  Module._resolveFilename = function patched(
    request: string,
    parent: NodeJS.Module | null,
    isMain?: boolean,
    options?: object,
  ): string {
    if (request.startsWith("./")) {
      const bare = request.slice(2);
      if (bare in fakeKeyFor) return fakeKeyFor[bare];
    }
    return originalResolve.call(this, request, parent, isMain, options);
  };
}


vi.mock("../verifyChain", () => ({
  verifyConfigOf: () => null,
  hasAnyVerifyCommand: () => false,
  isAlreadyRetryRun: () => false,
  runVerifyChain: vi.fn(),
  spawnVerifyRetry: vi.fn(),
  isEligibleForVerifyRetry: () => false,
}));
vi.mock("../verifier", () => ({
  runVerifier: vi.fn().mockResolvedValue(null),
  spawnClaimRetry: vi.fn(),
  isEligibleForClaimRetry: () => false,
}));
vi.mock("../preflightCheck", () => ({
  runPreflight: () => null,
  spawnPreflightRetry: vi.fn(),
  isEligibleForPreflightRetry: () => false,
}));
vi.mock("../styleCritic", () => ({
  runStyleCritic: vi.fn().mockResolvedValue(null),
  spawnStyleCriticRetry: vi.fn(),
  isEligibleForStyleCriticRetry: () => false,
}));
vi.mock("../semanticVerifier", () => ({
  runSemanticVerifier: vi.fn().mockResolvedValue(null),
  spawnSemanticVerifierRetry: vi.fn(),
  isEligibleForSemanticVerifierRetry: () => false,
}));

vi.mock("../childRetry", () => ({
  maybeScheduleRetry: vi.fn(),
}));

vi.mock("../permissionSettings", () => ({
  cleanupSessionSettings: vi.fn(),
}));

const getAppMock = vi.fn();
vi.mock("../apps", () => ({
  getApp: (name: string) => getAppMock(name),
  loadApps: () => [],
  isValidAppName: () => true,
  semanticVerifierEnabled: (app: { quality?: { verifier?: boolean } }) =>
    app.quality?.verifier !== false,
}));

vi.mock("../paths", async () => {
  const actual = await vi.importActual<typeof import("../paths")>("../paths");
  return {
    ...actual,
    readBridgeMd: () => "",
  };
});

vi.mock("../gitOps", () => ({
  autoCommitAndPush: vi.fn(),
  mergeIntoTargetBranch: vi.fn(),
  readCurrentBranch: vi.fn().mockReturnValue(null),
}));
vi.mock("../worktrees", () => ({
  mergeAndRemoveWorktree: vi.fn(),
}));
vi.mock("../devops", () => ({
  runDevopsAgent: vi.fn(),
}));

// The contract gate shells out to git; its own tests cover it
// (contractGate.test.ts). Here it must answer instantly so the flush-count
// based waits below keep lining up.
const contractMocks = vi.hoisted(() => ({
  runContractCheck: vi.fn(),
  createTask: vi.fn(),
  loadAllMetas: vi.fn(() => [] as Array<{ taskId: string; taskBody: string }>),
  sendTelegramRaw: vi.fn(async () => {}),
}));
const SKIPPED_CONTRACT = {
  verdict: "skipped", reason: "mocked", removed: [], added: [], impacts: [], durationMs: 0,
};
vi.mock("../contractGate", () => ({
  runContractCheck: contractMocks.runContractCheck,
  followUpMarker: (tid: string, repo: string) => `<!-- contract-followup:${tid}:${repo} -->`,
  followUpTaskBody: (o: { sourceTaskId: string; consumer: string }) =>
    `body <!-- contract-followup:${o.sourceTaskId}:${o.consumer} -->`,
}));
vi.mock("../tasksStore", () => ({ createTask: contractMocks.createTask }));
vi.mock("../taskCost", () => ({ loadAllMetas: contractMocks.loadAllMetas }));
vi.mock("../telegramNotifier", () => ({
  sendTelegramRaw: contractMocks.sendTelegramRaw,
  escapeMarkdownV2: (s: string) => s,
}));
beforeEach(() => {
  contractMocks.runContractCheck.mockReset().mockResolvedValue(SKIPPED_CONTRACT);
  contractMocks.createTask.mockReset().mockImplementation(() => ({ id: "t_20261211_900" }));
  contractMocks.loadAllMetas.mockReset().mockReturnValue([]);
  contractMocks.sendTelegramRaw.mockClear();
});

vi.mock("../gateEscalation", () => ({
  escalateGateBlock: vi.fn(),
  notifyGateInfraSkip: vi.fn(),
}));

let tmp: string;
const SID = "11111111-2222-3333-4444-555555555555";
const TASK_HEADER = {
  taskId: "t_20260424_001",
  taskTitle: "test task",
  taskBody: "test body",
  taskStatus: "doing" as const,
  taskSection: "DOING" as const,
  taskChecked: false,
  createdAt: "2026-04-24T10:00:00Z",
};

beforeEach(() => {
  vi.resetModules();
  tmp = mkdtempSync(join(tmpdir(), "runlifecycle-"));
  getAppMock.mockReset();
  getAppMock.mockReturnValue(null);
  seedRequireCache();
});

afterEach(() => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { }
  Module._resolveFilename = originalResolve;
});

function makeFakeChild(): ChildProcess & { emit: (ev: string, ...args: unknown[]) => boolean } {
  const ee = new EventEmitter();
  return ee as unknown as ChildProcess & { emit: (ev: string, ...args: unknown[]) => boolean };
}

async function flushAsync(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

describe("wireRunLifecycle — state transitions", () => {
  it("flips running → done on a clean coordinator exit (code 0)", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "test-coordinator");
    child.emit("exit", 0, null);
    await flushAsync(8);

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("done");
    expect(run?.endedAt).toBeTruthy();
  });

  it("flips running → failed on a non-zero exit", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "test-coordinator");
    child.emit("exit", 1, null);
    await flushAsync();

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("failed");
    expect(run?.endedAt).toBeTruthy();
  });

  it("treats a signal-only exit (code=null) as failed so the run isn't stuck running", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "fake-repo",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "test-signal-kill");
    child.emit("exit", null, "SIGTERM");
    await flushAsync();

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("failed");
  });

  it("does NOT demote a row that is already `done` when the exit handler later fires (succeedRun precondition)", async () => {
    const { createMeta, appendRun, readMeta, updateRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    await updateRun(tmp, SID, { status: "done", endedAt: "2026-04-24T10:00:02Z" });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "tag");
    child.emit("exit", 0, null);
    await flushAsync();

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("done");
    expect(run?.endedAt).toBe("2026-04-24T10:00:02Z");
  });

  it("does NOT demote a row that is already `failed` when a non-zero exit fires (failRun precondition)", async () => {
    const { createMeta, appendRun, readMeta, updateRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    await updateRun(tmp, SID, {
      status: "failed",
      endedAt: "2026-04-24T10:00:02Z",
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "tag");
    child.emit("exit", 137, null);
    await flushAsync();

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("failed");
    expect(run?.endedAt).toBe("2026-04-24T10:00:02Z");
  });

  it("calls failRun on `child.error` (spawn failure path)", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: null,
      endedAt: null,
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "tag");
    child.emit("error", new Error("ENOENT: claude not on PATH"));
    await flushAsync();

    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("failed");
    expect(run?.endedAt).toBeTruthy();
  });

  it("DEFERS the running → done flip to the end of the post-exit flow when an app is registered and the run isn't a coordinator", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });

    getAppMock.mockReturnValue({
      name: "real-app",
      path: "/tmp/fake-app",
      git: { branchMode: "current", worktreeMode: "disabled", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
      verify: {},
      quality: { critic: false, verifier: false },
      retry: {},
      memory: { distill: false },
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    // succeedRun itself does not flip the row: the gates still have to run.
    const atExit = readMeta(tmp)?.runs.find((r) => r.sessionId === SID);
    expect(atExit?.status).toBe("running");
    expect(atExit?.postExit ?? null).toBeNull();

    await flushAsync(8);

    // No gate recorded a result here, which used to strand the row on
    // "running" until the stale reaper; settlement closes it out instead.
    const run = readMeta(tmp)?.runs.find((r) => r.sessionId === SID);
    expect(run?.status).toBe("done");
    expect(run?.endedAt).not.toBeNull();
    expect(run?.postExit).toMatchObject({ outcome: "shipped", blockedBy: null });
  });

  it("does not write to a non-existent run (lookup miss) — meta stays untouched", async () => {
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: "other-sid",
      role: "coordinator",
      repo: "fake-repo",
      status: "running",
      startedAt: null,
      endedAt: null,
    });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "fake-repo", "tag");
    child.emit("exit", 0, null);
    await flushAsync();

    const meta = readMeta(tmp);
    const other = meta?.runs.find((r) => r.sessionId === "other-sid");
    expect(other?.status).toBe("running");
    expect(meta?.runs.find((r) => r.sessionId === SID)).toBeUndefined();
  });
});

describe("postExitFlow — escalateGateBlock call-site wiring", () => {
  const REAL_APP = {
    name: "real-app",
    path: "/tmp/fake-app",
    git: { branchMode: "current", worktreeMode: "disabled", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
    verify: {},
    quality: { critic: false, verifier: false },
    retry: {},
    memory: { distill: false },
  };

  async function driveExit(appOverrides: object = {}) {
    const { createMeta, appendRun } = await import("../meta");
    const ge = await import("../gateEscalation");
    const { wireRunLifecycle } = await import("../runLifecycle");
    vi.mocked(ge.escalateGateBlock).mockClear();

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
    });
    getAppMock.mockReturnValue({ ...REAL_APP, ...appOverrides });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(10);

    return vi.mocked(ge.escalateGateBlock).mock.calls;
  }

  describe("contract gate", () => {
    const DRIFT = {
      verdict: "drift",
      reason: "GET /api/x removed but still called by web",
      removed: [{ method: "GET", path: "/api/x" }],
      added: [],
      impacts: [{
        repo: "web",
        endpoint: { method: "GET", path: "/api/x" },
        hits: [{ file: "a.ts", line: 1, text: "fetch('/api/x')" }],
        coveredInTask: false,
      }],
      durationMs: 1,
    };

    it("warn (default) opens one manual follow-up in the consumer repo and does not block", async () => {
      contractMocks.runContractCheck.mockResolvedValue({ ...DRIFT });
      const calls = await driveExit();
      expect(calls.filter((c) => (c[0] as { gate: string }).gate === "contract")).toHaveLength(0);
      expect(contractMocks.createTask).toHaveBeenCalledTimes(1);
      expect(contractMocks.createTask.mock.calls[0][0]).toMatchObject({ app: "web", dispatch: "manual" });
      expect(contractMocks.sendTelegramRaw).toHaveBeenCalledTimes(1);
      const { readMeta } = await import("../meta");
      const run = readMeta(tmp)?.runs.find((r) => r.sessionId === SID);
      expect(run?.contract).toMatchObject({ verdict: "drift", followUpTaskIds: ["t_20261211_900"] });
    });

    it("block escalates with gate:'contract'", async () => {
      contractMocks.runContractCheck.mockResolvedValue({ ...DRIFT });
      const calls = await driveExit({ quality: { contract: "block" } });
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toMatchObject({ gate: "contract", retryScheduled: false });
    });

    it("reuses an existing follow-up instead of opening a second one", async () => {
      contractMocks.runContractCheck.mockResolvedValue({ ...DRIFT });
      contractMocks.loadAllMetas.mockReturnValue([
        { taskId: "t_20261211_777", taskBody: `x <!-- contract-followup:${basename(tmp)}:web -->` },
      ]);
      await driveExit();
      expect(contractMocks.createTask).not.toHaveBeenCalled();
      expect(contractMocks.sendTelegramRaw).not.toHaveBeenCalled();
    });

    it("off never runs the check", async () => {
      await driveExit({ quality: { contract: "off" } });
      expect(contractMocks.runContractCheck).not.toHaveBeenCalled();
    });
  });

  it("verify-crash branch escalates with gate:'verify' and the inconclusive reason", async () => {
    seedRequireCache({
      verifyChain: {
        verifyConfigOf: () => ({ test: "x" }),
        hasAnyVerifyCommand: () => true,
        runVerifyChain: async () => { throw new Error("boom"); },
      },
    });
    const calls = await driveExit();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({
      taskId: basename(tmp),
      sessionsDir: tmp,
      gate: "verify",
      reason: "verify chain crashed — inconclusive",
      retryScheduled: false,
    });
  });

  it("verify-fail with ineligible retry escalates with gate:'verify' and the failed step name", async () => {
    seedRequireCache({
      verifyChain: {
        verifyConfigOf: () => ({ test: "x" }),
        hasAnyVerifyCommand: () => true,
        runVerifyChain: async () => ({
          steps: [{ name: "test", ok: false, exitCode: 1, durationMs: 1, output: "" }],
          passed: false,
          startedAt: "2026-04-24T10:00:02Z",
          endedAt: "2026-04-24T10:00:03Z",
        }),
      },
    });
    const calls = await driveExit();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "verify", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("chain failed at `test`");
  });

  it("preflight-fail with ineligible retry escalates with gate:'preflight'", async () => {
    seedRequireCache({
      preflightCheck: {
        runPreflight: () => ({ verdict: "fail", reason: "read 0 files before editing" }),
      },
    });
    const calls = await driveExit();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "preflight", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("read 0 files before editing");
  });

  it("claim-vs-diff drift with ineligible retry escalates with gate:'claim'", async () => {
    seedRequireCache({
      verifier: {
        runVerifier: async () => ({
          verdict: "drift",
          reason: "claimed files never touched",
          claimedFiles: ["a.ts"],
          actualFiles: [],
          unmatchedClaims: ["a.ts"],
          unclaimedActual: [],
          durationMs: 1,
        }),
      },
    });
    const calls = await driveExit();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "claim", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("claimed files never touched");
  });

  it("style-critic alien with ineligible retry escalates with gate:'style'", async () => {
    seedRequireCache({
      styleCritic: {
        runStyleCritic: async () => ({
          verdict: "alien",
          reason: "raw fetch instead of api client",
          issues: [],
          durationMs: 1,
        }),
      },
    });
    const calls = await driveExit({ quality: { critic: true, verifier: false } });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "style", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("raw fetch instead of api client");
  });

  it("semantic-verifier broken with ineligible retry escalates with gate:'semantic'", async () => {
    seedRequireCache({
      semanticVerifier: {
        runSemanticVerifier: async () => ({
          verdict: "broken",
          reason: "does not implement the task body",
          concerns: [],
          durationMs: 1,
        }),
      },
    });
    const calls = await driveExit({ quality: { critic: false, verifier: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "semantic", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("does not implement the task body");
  });

  it("does NOT escalate when the gate schedules a retry (retryScheduled branch)", async () => {
    const retryRun = {
      sessionId: "99999999-9999-9999-9999-999999999999",
      role: "coder-vretry",
      repo: "real-app",
      status: "running",
      startedAt: null,
      endedAt: null,
    };
    seedRequireCache({
      verifyChain: {
        verifyConfigOf: () => ({ test: "x" }),
        hasAnyVerifyCommand: () => true,
        runVerifyChain: async () => ({
          steps: [{ name: "test", ok: false, exitCode: 1, durationMs: 1, output: "" }],
          passed: false,
          startedAt: "2026-04-24T10:00:02Z",
          endedAt: "2026-04-24T10:00:03Z",
        }),
        isEligibleForVerifyRetry: () => true,
        spawnVerifyRetry: async () => ({ sessionId: retryRun.sessionId, run: retryRun }),
      },
    });
    const calls = await driveExit();
    expect(calls).toHaveLength(0);
  });

  it("gates that pass do not escalate (clean proceed path)", async () => {
    const calls = await driveExit();
    expect(calls).toHaveLength(0);
  });

  it("preflight crash blocks the commit and escalates", async () => {
    seedRequireCache({
      preflightCheck: {
        runPreflight: () => { throw new Error("boom"); },
      },
    });
    const gitOps = await import("../gitOps");
    vi.mocked(gitOps.autoCommitAndPush).mockClear();

    const calls = await driveExit({ git: { ...REAL_APP.git, autoCommit: true } });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "preflight", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("crashed");
    expect(gitOps.autoCommitAndPush).not.toHaveBeenCalled();

    const { readMeta } = await import("../meta");
    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.verifier?.verdict).toBe("crashed");
  });

  it("claim crash blocks the commit and escalates", async () => {
    seedRequireCache({
      verifier: {
        runVerifier: async () => { throw new Error("boom"); },
      },
    });
    const gitOps = await import("../gitOps");
    vi.mocked(gitOps.autoCommitAndPush).mockClear();

    const calls = await driveExit({ git: { ...REAL_APP.git, autoCommit: true } });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "claim", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("crashed");
    expect(gitOps.autoCommitAndPush).not.toHaveBeenCalled();
  });

  it("style crash blocks the commit and escalates", async () => {
    seedRequireCache({
      styleCritic: {
        runStyleCritic: async () => { throw new Error("boom"); },
      },
    });
    const gitOps = await import("../gitOps");
    vi.mocked(gitOps.autoCommitAndPush).mockClear();

    const calls = await driveExit({
      git: { ...REAL_APP.git, autoCommit: true },
      quality: { critic: true, verifier: false },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "style", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("crashed");
    expect(gitOps.autoCommitAndPush).not.toHaveBeenCalled();
  });

  it("semantic crash blocks the commit and escalates", async () => {
    seedRequireCache({
      semanticVerifier: {
        runSemanticVerifier: async () => { throw new Error("boom"); },
      },
    });
    const gitOps = await import("../gitOps");
    vi.mocked(gitOps.autoCommitAndPush).mockClear();

    const calls = await driveExit({
      git: { ...REAL_APP.git, autoCommit: true },
      quality: { critic: false, verifier: true },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ gate: "semantic", retryScheduled: false });
    expect((calls[0][0] as { reason: string }).reason).toContain("crashed");
    expect(gitOps.autoCommitAndPush).not.toHaveBeenCalled();
  });

  it("records an explicit crashed verdict so the score can see it (semantic)", async () => {
    seedRequireCache({
      semanticVerifier: {
        runSemanticVerifier: async () => { throw new Error("panel exploded"); },
      },
    });
    await driveExit({ quality: { critic: false, verifier: true } });

    const { readMeta } = await import("../meta");
    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.semanticVerifier?.verdict).toBe("crashed");
  });
});

describe("postExitFlow — automatic worktree merge-back call site acts on failure (Task 25)", () => {
  const REAL_APP = {
    name: "real-app",
    path: "/tmp/fake-app",
    git: { branchMode: "current", worktreeMode: "auto", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
    verify: {},
    quality: { critic: false, verifier: false },
    retry: {},
    memory: { distill: false },
  };

  async function driveWorktreeExit() {
    const { createMeta, appendRun } = await import("../meta");
    const worktrees = await import("../worktrees");
    const ge = await import("../gateEscalation");
    const gitOps = await import("../gitOps");
    const { wireRunLifecycle } = await import("../runLifecycle");
    vi.mocked(ge.escalateGateBlock).mockClear();
    vi.mocked(gitOps.autoCommitAndPush).mockResolvedValue({ ok: true, message: "committed" });

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
      worktreePath: "/tmp/fake-app/.worktrees/sid",
      worktreeBranch: "claude/wt/x",
      worktreeBaseBranch: "main",
    });
    getAppMock.mockReturnValue(REAL_APP);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(10);

    return { escalateCalls: vi.mocked(ge.escalateGateBlock).mock.calls, worktrees };
  }

  it("stamps the run and escalates when the automatic merge-back conflicts at the merge stage", async () => {
    const { worktrees } = await (async () => {
      const w = await import("../worktrees");
      vi.mocked(w.mergeAndRemoveWorktree).mockResolvedValue({
        ok: false,
        message: "merge of claude/wt/x into main failed (aborted; worktree kept at /tmp/fake-app/.worktrees/sid)",
        error: "CONFLICT (content): Merge conflict in foo.ts",
      });
      return { worktrees: w };
    })();

    const { escalateCalls } = await driveWorktreeExit();

    const { readMeta } = await import("../meta");
    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.mergeNotPushed).toBeTruthy();
    expect(run?.mergeNotPushed?.message).toContain("MERGE-CONFLICT:");

    expect(escalateCalls).toHaveLength(1);
    expect(escalateCalls[0][0]).toMatchObject({
      taskId: basename(tmp),
      sessionsDir: tmp,
      gate: "merge",
      retryScheduled: false,
    });

    expect(vi.mocked(worktrees.mergeAndRemoveWorktree)).toHaveBeenCalledTimes(1);
  });

  it("does NOT stamp or escalate when the automatic merge-back succeeds", async () => {
    const w = await import("../worktrees");
    vi.mocked(w.mergeAndRemoveWorktree).mockResolvedValue({
      ok: true,
      message: "merged claude/wt/x into main; removed worktree",
    });

    const { escalateCalls } = await driveWorktreeExit();

    const { readMeta } = await import("../meta");
    const meta = readMeta(tmp);
    const run = meta?.runs.find((r) => r.sessionId === SID);
    expect(run?.mergeNotPushed ?? null).toBeNull();
    expect(escalateCalls).toHaveLength(0);
  });
});

describe("wireRunLifecycle — repo reservation release (Task 16)", () => {
  const REAL_APP = {
    name: "real-app",
    path: "/tmp/fake-app",
    git: { branchMode: "current", worktreeMode: "disabled", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
    verify: {},
    quality: { critic: false, verifier: false },
    retry: {},
    memory: { distill: false },
  };

  it("releases the app reservation once failRun completes", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 1, null);
    await flushAsync();

    expect(currentReservation("real-app")).toBeNull();
  });

  it("releases the app reservation on the spawn-error path (child.error)", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: null,
      endedAt: null,
    });
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("error", new Error("ENOENT"));
    await flushAsync();

    expect(currentReservation("real-app")).toBeNull();
  });

  it("holds the reservation while postExitFlow's async gate work is still pending, and releases once it settles", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    let resolveVerify: (v: unknown) => void = () => {};
    const verifyPromise = new Promise((resolve) => { resolveVerify = resolve; });
    seedRequireCache({
      verifyChain: {
        verifyConfigOf: () => ({ test: "x" }),
        hasAnyVerifyCommand: () => true,
        runVerifyChain: () => verifyPromise,
      },
    });

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
    });
    getAppMock.mockReturnValue(REAL_APP);
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(5);

    expect(currentReservation("real-app")?.sessionId).toBe(SID);

    resolveVerify({
      steps: [{ name: "test", ok: true, exitCode: 0, durationMs: 1, output: "" }],
      passed: true,
      startedAt: "2026-04-24T10:00:02Z",
      endedAt: "2026-04-24T10:00:03Z",
    });
    await flushAsync(10);

    expect(currentReservation("real-app")).toBeNull();
  });

  it("does not disturb a different session's reservation on the same repo", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation, releaseRepoReservation } =
      await import("../repoReservation");

    releaseRepoReservation("real-app", "someone-else");
    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    acquireRepoReservation("real-app", "someone-else");

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 1, null);
    await flushAsync();

    expect(currentReservation("real-app")?.sessionId).toBe("someone-else");
    releaseRepoReservation("real-app", "someone-else");
  });

  it("releases using the wire-time repo even when the task's meta directory is already gone (Critical 1 — task deletion)", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");

    const { rmSync } = await import("node:fs");
    rmSync(tmp, { recursive: true, force: true });

    child.emit("exit", 1, null);
    await flushAsync();

    expect(currentReservation("real-app")).toBeNull();
  });

  it("releases immediately for a coordinator-role run (postExitFlow never runs for coordinators)", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coordinator",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    getAppMock.mockReturnValue(REAL_APP);
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(8);

    expect(currentReservation("real-app")).toBeNull();
  });

  it("releases when the run row can't be found at succeedRun time (meta lookup miss)", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: "other-sid",
      role: "coder",
      repo: "other-repo",
      status: "running",
      startedAt: null,
      endedAt: null,
    });
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync();

    expect(currentReservation("real-app")).toBeNull();
  });

  it("keeps the reservation held when a gate schedules a same-session retry, and releases only once that retry's own run settles", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    let verifyCallCount = 0;
    let retryChild: ReturnType<typeof makeFakeChild> | null = null;
    seedRequireCache({
      verifyChain: {
        verifyConfigOf: () => ({ test: "x" }),
        hasAnyVerifyCommand: () => true,
        runVerifyChain: async () => {
          verifyCallCount += 1;
          if (verifyCallCount === 1) {
            return {
              steps: [{ name: "test", ok: false, exitCode: 1, durationMs: 1, output: "" }],
              passed: false,
              startedAt: "2026-04-24T10:00:02Z",
              endedAt: "2026-04-24T10:00:03Z",
            };
          }
          return {
            steps: [{ name: "test", ok: true, exitCode: 0, durationMs: 1, output: "" }],
            passed: true,
            startedAt: "2026-04-24T10:01:02Z",
            endedAt: "2026-04-24T10:01:03Z",
          };
        },
        isEligibleForVerifyRetry: () => true,
        spawnVerifyRetry: async () => {
          retryChild = makeFakeChild();
          wireRunLifecycle(tmp, SID, retryChild, "real-app", "retry-tag");
          return {
            sessionId: SID,
            run: {
              sessionId: SID,
              role: "coder-vretry",
              repo: "real-app",
              status: "running",
              startedAt: null,
              endedAt: null,
            },
          };
        },
      },
    });

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
    });
    getAppMock.mockReturnValue(REAL_APP);
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(15);

    expect(retryChild).not.toBeNull();
    expect(currentReservation("real-app")?.sessionId).toBe(SID);

    retryChild!.emit("exit", 0, null);
    await flushAsync(15);

    expect(currentReservation("real-app")).toBeNull();
  });

  it("keeps the reservation held when the semantic-verifier gate schedules a retry under a NEW session id (F1)", async () => {
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    const RETRY_SID = "99999999-8888-7777-6666-555555555555";
    seedRequireCache({
      semanticVerifier: {
        runSemanticVerifier: async () => ({
          verdict: "broken",
          reason: "does not implement the task body",
          concerns: [],
          durationMs: 1,
        }),
        isEligibleForSemanticVerifierRetry: () => true,
        // Mirrors the real spawnSemanticVerifierRetry contract: it mints a FRESH
        // sessionId (never the finished run's own) and never touches the
        // reservation itself — that's exactly the F1 gap being pinned here.
        spawnSemanticVerifierRetry: async () => ({
          sessionId: RETRY_SID,
          run: {
            sessionId: RETRY_SID,
            role: "coder-svretry",
            repo: "real-app",
            status: "running",
            startedAt: null,
            endedAt: null,
          },
        }),
      },
    });

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
    });
    getAppMock.mockReturnValue({ ...REAL_APP, quality: { critic: false, verifier: true } });
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(15);

    // The original session's process has exited, but a semantic-verifier retry
    // (a DIFFERENT, freshly-spawned claude process) is now running in the same
    // live tree. The reservation must still be held — releasing it here is
    // exactly the bug: it frees "real-app" for a concurrent dispatch while the
    // retry is still actively running in that same working tree.
    expect(currentReservation("real-app")?.sessionId).toBe(SID);
  });
});

describe("wireRunLifecycle — crash-retry reservation timing (F2)", () => {
  const REAL_APP = {
    name: "real-app",
    path: "/tmp/fake-app",
    git: { branchMode: "current", worktreeMode: "disabled", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
    verify: {},
    quality: { critic: false, verifier: false },
    retry: {},
    memory: { distill: false },
  };

  it("does NOT release the reservation on a failed exit when the crash ladder will retry (closes the release-then-reacquire window)", async () => {
    seedRequireCache({
      childRetry: {
        maybeScheduleRetry: () => undefined,
        isEligibleForRetry: () => ({ nextAttempt: 1 }),
      },
    });
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    getAppMock.mockReturnValue(REAL_APP);
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 1, null);
    await flushAsync(8);

    // A concurrent dispatch must not be able to steal "real-app" in the gap
    // between this failed exit and the crash-retry's own re-acquire — the
    // reservation should never have gone through an observable null.
    expect(currentReservation("real-app")?.sessionId).toBe(SID);
  });

  it("still releases the reservation on a failed exit when the crash ladder will NOT retry", async () => {
    seedRequireCache({
      childRetry: {
        maybeScheduleRetry: () => undefined,
        isEligibleForRetry: () => ({ reason: "max attempts reached" }),
      },
    });
    const { createMeta, appendRun } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");
    const { acquireRepoReservation, currentReservation } = await import("../repoReservation");

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
    });
    getAppMock.mockReturnValue(REAL_APP);
    acquireRepoReservation("real-app", SID);

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 1, null);
    await flushAsync(8);

    expect(currentReservation("real-app")).toBeNull();
  });
});

describe("postExitFlow — diff-judging gates skip runs that changed nothing (Task 35)", () => {
  const REAL_APP = {
    name: "real-app",
    path: "/tmp/fake-app",
    git: { branchMode: "current", worktreeMode: "disabled", autoCommit: false, autoPush: false, mergeTargetBranch: "", integrationMode: "none" },
    verify: {},
    quality: { critic: false, verifier: false },
    retry: {},
    memory: { distill: false },
  };

  const NO_DIFF_VERIFIER = {
    verdict: "pass",
    reason: "analysis-only run — no diff, no claims, nothing to verify",
    claimedFiles: [],
    actualFiles: [],
    unmatchedClaims: [],
    unclaimedActual: [],
    durationMs: 1,
  };

  const TOUCHED_VERIFIER = {
    verdict: "pass",
    reason: "all 1 claimed file(s) match git diff (0 extra unclaimed)",
    claimedFiles: ["a.ts"],
    actualFiles: ["a.ts"],
    unmatchedClaims: [],
    unclaimedActual: [],
    durationMs: 1,
  };

  const UNMEASURED_VERIFIER = {
    verdict: "skipped",
    reason: "no report file at sessions/<task>/reports/<role>-<repo>.md",
    claimedFiles: [],
    actualFiles: [],
    unmatchedClaims: [],
    unclaimedActual: [],
    durationMs: 1,
  };

  async function driveExit(opts: {
    verifier: object | null;
    quality: object;
    styleCritic?: ReturnType<typeof vi.fn>;
    semanticVerifier?: ReturnType<typeof vi.fn>;
    seedRun?: Partial<Run>;
  }) {
    const styleCritic =
      opts.styleCritic ??
      vi.fn().mockResolvedValue({ verdict: "match", reason: "fits", issues: [], durationMs: 1 });
    const semanticVerifier =
      opts.semanticVerifier ??
      vi.fn().mockResolvedValue({ verdict: "pass", reason: "delivers the ask", concerns: [], durationMs: 1 });

    seedRequireCache({
      verifier: { runVerifier: async () => opts.verifier },
      styleCritic: { runStyleCritic: styleCritic },
      semanticVerifier: { runSemanticVerifier: semanticVerifier },
    });

    const { createMeta, appendRun, readMeta } = await import("../meta");
    const ge = await import("../gateEscalation");
    const { wireRunLifecycle } = await import("../runLifecycle");
    vi.mocked(ge.escalateGateBlock).mockClear();

    createMeta(tmp, TASK_HEADER);
    await appendRun(tmp, {
      sessionId: SID,
      role: "coder",
      repo: "real-app",
      status: "running",
      startedAt: "2026-04-24T10:00:01Z",
      endedAt: null,
      parentSessionId: "00000000-0000-0000-0000-000000000000",
      ...(opts.seedRun ?? {}),
    });
    getAppMock.mockReturnValue({ ...REAL_APP, quality: opts.quality });

    const child = makeFakeChild();
    wireRunLifecycle(tmp, SID, child, "real-app", "tag");
    child.emit("exit", 0, null);
    await flushAsync(12);

    return {
      styleCritic,
      semanticVerifier,
      escalations: vi.mocked(ge.escalateGateBlock).mock.calls,
      run: readMeta(tmp)?.runs.find((r) => r.sessionId === SID),
    };
  }

  it("never spawns the semantic verifier when the claim gate observed zero changed files", async () => {
    const { semanticVerifier, escalations, run } = await driveExit({
      verifier: NO_DIFF_VERIFIER,
      quality: { critic: false, verifier: true },
      semanticVerifier: vi.fn().mockResolvedValue({
        verdict: "broken",
        reason: "the task's sole deliverable was never produced",
        concerns: [],
        durationMs: 1,
      }),
    });

    expect(semanticVerifier).not.toHaveBeenCalled();
    expect(run?.semanticVerifier).toBeUndefined();
    expect(escalations).toHaveLength(0);
    expect(run?.status).toBe("done");
  });

  it("never spawns the style critic when the claim gate observed zero changed files", async () => {
    const { styleCritic, escalations, run } = await driveExit({
      verifier: NO_DIFF_VERIFIER,
      quality: { critic: true, verifier: false },
      styleCritic: vi.fn().mockResolvedValue({
        verdict: "alien",
        reason: "raw fetch instead of api client",
        issues: [],
        durationMs: 1,
      }),
    });

    expect(styleCritic).not.toHaveBeenCalled();
    expect(run?.styleCritic).toBeUndefined();
    expect(escalations).toHaveLength(0);
    expect(run?.status).toBe("done");
  });

  it("spawns both gates unchanged when the claim gate observed changed files", async () => {
    const { styleCritic, semanticVerifier, escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: true, verifier: true },
    });

    expect(styleCritic).toHaveBeenCalledTimes(1);
    expect(semanticVerifier).toHaveBeenCalledTimes(1);
    expect(run?.styleCritic?.verdict).toBe("match");
    expect(run?.semanticVerifier?.verdict).toBe("pass");
    expect(escalations).toHaveLength(0);
  });

  it("still escalates a `broken` semantic verdict on a run that changed files", async () => {
    const { escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: false, verifier: true },
      semanticVerifier: vi.fn().mockResolvedValue({
        verdict: "broken",
        reason: "does not implement the task body",
        concerns: [],
        durationMs: 1,
      }),
    });

    expect(escalations).toHaveLength(1);
    expect(escalations[0][0]).toMatchObject({ gate: "semantic", retryScheduled: false });
    expect(run?.semanticVerifier?.verdict).toBe("broken");
  });

  it("still records a `drift` semantic verdict without escalating on a run that changed files", async () => {
    const { escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: false, verifier: true },
      semanticVerifier: vi.fn().mockResolvedValue({
        verdict: "drift",
        reason: "partial delivery",
        concerns: ["missed criterion 2"],
        durationMs: 1,
      }),
    });

    expect(escalations).toHaveLength(0);
    expect(run?.semanticVerifier?.verdict).toBe("drift");
  });

  it("still escalates an `alien` style verdict on a run that changed files", async () => {
    const { escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: true, verifier: false },
      styleCritic: vi.fn().mockResolvedValue({
        verdict: "alien",
        reason: "raw fetch instead of api client",
        issues: [],
        durationMs: 1,
      }),
    });

    expect(escalations).toHaveLength(1);
    expect(escalations[0][0]).toMatchObject({ gate: "style", retryScheduled: false });
    expect(run?.styleCritic?.verdict).toBe("alien");
  });

  it("still blocks on a semantic-gate crash for a run that reaches the gate", async () => {
    const { escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: false, verifier: true },
      semanticVerifier: vi.fn().mockRejectedValue(new Error("panel exploded")),
    });

    expect(escalations).toHaveLength(1);
    expect(escalations[0][0]).toMatchObject({ gate: "semantic", retryScheduled: false });
    expect(run?.semanticVerifier?.verdict).toBe("crashed");
  });

  it("still blocks on a style-gate crash for a run that reaches the gate", async () => {
    const { escalations, run } = await driveExit({
      verifier: TOUCHED_VERIFIER,
      quality: { critic: true, verifier: false },
      styleCritic: vi.fn().mockRejectedValue(new Error("boom")),
    });

    expect(escalations).toHaveLength(1);
    expect(escalations[0][0]).toMatchObject({ gate: "style", retryScheduled: false });
    expect(run?.styleCritic?.verdict).toBe("crashed");
  });

  it("still spawns both gates when the claim gate never measured the tree (skipped verdict)", async () => {
    const { styleCritic, semanticVerifier } = await driveExit({
      verifier: UNMEASURED_VERIFIER,
      quality: { critic: true, verifier: true },
    });

    expect(styleCritic).toHaveBeenCalledTimes(1);
    expect(semanticVerifier).toHaveBeenCalledTimes(1);
  });

  it("still spawns both gates when the claim gate returned nothing at all", async () => {
    const { styleCritic, semanticVerifier } = await driveExit({
      verifier: null,
      quality: { critic: true, verifier: true },
    });

    expect(styleCritic).toHaveBeenCalledTimes(1);
    expect(semanticVerifier).toHaveBeenCalledTimes(1);
  });

  // A second post-exit flow for the same run — the process restarted after the
  // first panel already recorded its verdict — used to spawn a whole second
  // panel of judges. The gate is idempotent on the persisted result.
  describe("semantic verifier idempotency", () => {
    const RECORDED_SEMANTIC = {
      verdict: "drift" as const,
      reason: "the first panel already judged this run",
      concerns: [],
      durationMs: 1,
    };

    it("never re-spawns the panel for a run that already has a recorded non-blocking `drift` result", async () => {
      const { semanticVerifier, escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: { semanticVerifier: RECORDED_SEMANTIC },
      });

      expect(semanticVerifier).not.toHaveBeenCalled();
      expect(run?.semanticVerifier).toEqual(RECORDED_SEMANTIC);
      expect(escalations).toHaveLength(0);
    });

    it("still spawns the panel for a run with no recorded semanticVerifier result", async () => {
      const { semanticVerifier, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(run?.semanticVerifier?.verdict).toBe("pass");
    });

    it("reads the recorded result from disk, not from the in-memory exit snapshot", async () => {
      const { updateRun } = await import("../meta");
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "pass",
        reason: "second panel should never get here",
        concerns: [],
        durationMs: 1,
      });
      // The exit snapshot (ctx.run) carries no semanticVerifier; a concurrent
      // flow records one on disk while this flow is still in the style gate.
      const styleCritic = vi.fn().mockImplementation(async () => {
        await updateRun(tmp, SID, { semanticVerifier: RECORDED_SEMANTIC });
        return { verdict: "match", reason: "fits", issues: [], durationMs: 1 };
      });

      const { run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: true, verifier: true },
        styleCritic,
        semanticVerifier,
      });

      expect(styleCritic).toHaveBeenCalledTimes(1);
      expect(semanticVerifier).not.toHaveBeenCalled();
      expect(run?.semanticVerifier).toEqual(RECORDED_SEMANTIC);
    });

    it("never re-spawns the panel for a run that already has a recorded `pass` result", async () => {
      const { semanticVerifier, escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: { ...RECORDED_SEMANTIC, verdict: "pass" },
        },
      });

      expect(semanticVerifier).not.toHaveBeenCalled();
      expect(run?.semanticVerifier?.verdict).toBe("pass");
      expect(escalations).toHaveLength(0);
    });

    // A recorded `broken` / `crashed` verdict BLOCKS the commit. A resumed run
    // reuses the same run row with that verdict still attached, so replaying it
    // as a skip would auto-commit a diff no panel ever judged.
    it("re-judges a run whose recorded verdict is `broken` rather than skipping the gate", async () => {
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "pass",
        reason: "the resumed child addressed the concerns",
        concerns: [],
        durationMs: 1,
      });
      const { escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: { ...RECORDED_SEMANTIC, verdict: "broken" },
        },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(run?.semanticVerifier?.verdict).toBe("pass");
      expect(run?.semanticVerifier?.reason).toBe(
        "the resumed child addressed the concerns",
      );
      expect(escalations).toHaveLength(0);
    });

    it("re-judges a run whose recorded verdict is `crashed` rather than skipping the gate", async () => {
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "drift",
        reason: "second panel actually looked at the new diff",
        concerns: [],
        durationMs: 1,
      });
      const { escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: {
            ...RECORDED_SEMANTIC,
            verdict: "crashed",
            reason: "semantic verifier crashed — inconclusive",
          },
        },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(run?.semanticVerifier?.verdict).toBe("drift");
      expect(escalations).toHaveLength(0);
    });

    // Regression for the fail-open hole: a run blocked by `crashed`, resumed,
    // fixed and exited again must not sail past the gate on the stale verdict.
    // If the fresh panel still says stop, the gate must still say "blocked" —
    // observable here as the semantic escalation that precedes auto-commit.
    it("keeps blocking a resumed `crashed` run when the fresh panel also fails", async () => {
      const semanticVerifier = vi
        .fn()
        .mockRejectedValue(new Error("panel exploded again"));
      const { escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: {
            ...RECORDED_SEMANTIC,
            verdict: "crashed",
            reason: "semantic verifier crashed — inconclusive",
          },
        },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(escalations).toHaveLength(1);
      expect(escalations[0][0]).toMatchObject({
        gate: "semantic",
        retryScheduled: false,
      });
      expect(run?.semanticVerifier?.verdict).toBe("crashed");
    });

    it("keeps blocking a resumed `broken` run when the fresh panel votes broken again", async () => {
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "broken",
        reason: "the resume did not fix the deliverable",
        concerns: [],
        durationMs: 1,
      });
      const { escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: { ...RECORDED_SEMANTIC, verdict: "broken" },
        },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(escalations).toHaveLength(1);
      expect(escalations[0][0]).toMatchObject({
        gate: "semantic",
        retryScheduled: false,
      });
      expect(run?.semanticVerifier?.reason).toBe(
        "the resume did not fix the deliverable",
      );
    });

    it("never re-spawns the panel for a run that already has a recorded `skipped` result", async () => {
      const { semanticVerifier, escalations, run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: {
            ...RECORDED_SEMANTIC,
            verdict: "skipped",
            reason: "inconclusive panel: only 1/3 judges reported a usable verdict",
          },
        },
      });

      expect(semanticVerifier).not.toHaveBeenCalled();
      expect(run?.semanticVerifier?.verdict).toBe("skipped");
      expect(escalations).toHaveLength(0);
    });

    // The row state a resume leaves behind (libs/resumeSession.ts clears the
    // field). The resumed run wrote new code, so it must be judged afresh.
    it("re-judges a run whose verdict a resume cleared", async () => {
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "pass",
        reason: "judged the diff the resumed run actually produced",
        concerns: [],
        durationMs: 1,
      });
      const { run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: { semanticVerifier: null },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(run?.semanticVerifier?.reason).toBe(
        "judged the diff the resumed run actually produced",
      );
    });

    // Fail-closed: the allow-list names every replayable verdict, so a value it
    // does not recognise (a future union member, or junk on disk) re-runs the
    // panel instead of being waved through.
    it("re-judges a run carrying a verdict the allow-list does not name", async () => {
      const semanticVerifier = vi.fn().mockResolvedValue({
        verdict: "pass",
        reason: "fresh panel, not a replay",
        concerns: [],
        durationMs: 1,
      });
      const { run } = await driveExit({
        verifier: TOUCHED_VERIFIER,
        quality: { critic: false, verifier: true },
        seedRun: {
          semanticVerifier: {
            ...RECORDED_SEMANTIC,
            verdict: "quarantined" as unknown as "pass",
          },
        },
        semanticVerifier,
      });

      expect(semanticVerifier).toHaveBeenCalledTimes(1);
      expect(run?.semanticVerifier?.reason).toBe("fresh panel, not a replay");
    });
  });
});
