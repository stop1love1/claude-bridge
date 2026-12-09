import { afterAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import type { ChildProcess } from "node:child_process";

/**
 * End to end through the REAL verify chain and the REAL retry spawner — the
 * pieces runLifecycle.test stubs out, which is how "every verify retry is
 * refused" went unnoticed: the gate asks for the retry while the row still
 * reads "running", and the spawner used to refuse every running row.
 */

const TMP = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require("node:path") as typeof import("node:path");
  return mkdtempSync(join(tmpdir(), "bridge-gate-retry-"));
});

vi.mock("../paths", async () => {
  const actual = await vi.importActual<typeof import("../paths")>("../paths");
  return { ...actual, SESSIONS_DIR: TMP };
});

const retryChildren = vi.hoisted(() => [] as Array<{ sid: string; child: ChildProcess }>);
vi.mock("../spawn", async () => {
  const { registerChild } = await vi.importActual<typeof import("../spawnRegistry")>("../spawnRegistry");
  return {
    // Registered like the real resumeClaude does, so the lifecycle sees a
    // live process for the retry.
    resumeClaude: (_cwd: string, sid: string) => {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null, signalCode: null, killed: false,
      }) as unknown as ChildProcess;
      registerChild(sid, child);
      retryChildren.push({ sid, child });
      return child;
    },
    denyTaskToolNames: () => ["Task"],
  };
});

// Verify passes once this marker exists — the retry "fixes" the code by
// creating it.
const MARKER = join(TMP, "fixed");
const APP = {
  name: "retry-app",
  path: TMP,
  git: {
    branchMode: "current" as const, fixedBranch: "", autoCommit: false, autoPush: false,
    worktreeMode: "disabled" as const, mergeTargetBranch: "", integrationMode: "none" as const,
  },
  verify: { test: `test -f "${MARKER}"` },
  quality: {},
  retry: { verify: 2 },
  memory: {},
};
vi.mock("../apps", () => ({
  getApp: (n: string) => (n === "retry-app" ? APP : null),
  loadApps: () => [APP],
  semanticVerifierEnabled: () => false,
}));
const escalations = vi.hoisted(() => [] as unknown[]);
vi.mock("../gateEscalation", () => ({
  escalateGateBlock: async (a: unknown) => { escalations.push(a); },
  notifyGateInfraSkip: async () => {},
}));

// runLifecycle require()s its gates lazily; seed the require cache so the
// verify chain is the real module and the LLM gates are inert.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require("node:module") as {
  _resolveFilename: (r: string, p: unknown, m?: boolean, o?: object) => string;
  _cache: Record<string, unknown>;
};
const originalResolve = Module._resolveFilename;
function seedRequireCache(mods: Record<string, object>) {
  const libs = resolvePath(__dirname, "..");
  const keys: Record<string, string> = {};
  for (const [name, exports] of Object.entries(mods)) {
    const filename = resolvePath(libs, name + ".ts");
    keys[name] = filename;
    Module._cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] };
  }
  Module._resolveFilename = function (r: string, p: unknown, m?: boolean, o?: object) {
    if (r.startsWith("./") && r.slice(2) in keys) return keys[r.slice(2)];
    return originalResolve.call(this, r, p, m, o);
  };
}

afterAll(() => {
  Module._resolveFilename = originalResolve;
  try { rmSync(TMP, { recursive: true, force: true }); } catch { }
});

async function waitFor(cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("verify gate retry, end to end", () => {
  it("retries a failed verify in the same session, keeps the row running, then settles shipped", async () => {
    seedRequireCache({
      verifyChain: await vi.importActual("../verifyChain"),
      preflightCheck: { runPreflight: () => null, spawnPreflightRetry: async () => null, isEligibleForPreflightRetry: () => false },
      verifier: { runVerifier: async () => null, spawnClaimRetry: async () => null, isEligibleForClaimRetry: () => false },
      styleCritic: { runStyleCritic: async () => null, spawnStyleCriticRetry: async () => null, isEligibleForStyleCriticRetry: () => false },
      semanticVerifier: { runSemanticVerifier: async () => null, spawnSemanticVerifierRetry: async () => null, isEligibleForSemanticVerifierRetry: () => false },
      permissionSettings: { cleanupSessionSettings: () => undefined },
    });
    const { createMeta, appendRun, readMeta } = await import("../meta");
    const { wireRunLifecycle } = await import("../runLifecycle");

    const TASK = "t_20261209_960";
    const dir = join(TMP, TASK);
    createMeta(dir, {
      taskId: TASK, taskTitle: "t", taskBody: "", taskStatus: "doing", taskSection: "DOING",
      taskChecked: false, createdAt: "2026-12-09T00:00:00Z",
    });
    const sid = "cccccccc-0000-0000-0000-000000000003";
    await appendRun(dir, {
      sessionId: sid, role: "coder", repo: "retry-app", status: "running",
      startedAt: "2026-12-09T00:00:01Z", endedAt: null, parentSessionId: "p",
    });
    const readRun = () => readMeta(dir)!.runs.find((r) => r.sessionId === sid)!;

    // First attempt exits cleanly but the test command fails.
    const first = new EventEmitter() as unknown as ChildProcess;
    wireRunLifecycle(dir, sid, first, "retry-app", "first");
    first.emit("exit", 0, null);

    await waitFor(() => readRun().verify != null);
    expect(retryChildren.map((r) => r.sid)).toEqual([sid]);
    expect(readRun().verify).toMatchObject({ passed: false, retryScheduled: true });
    // The retry owns the row now: not flipped to done, not settled, no escalation.
    expect(readRun().status).toBe("running");
    expect(readRun().retryAttempt).toBe(1);
    expect(readRun().postExit ?? null).toBeNull();
    expect(escalations).toHaveLength(0);

    // The retry fixes the code and exits; verify passes this time.
    writeFileSync(MARKER, "");
    const retry = retryChildren[0].child as unknown as { exitCode: number | null; emit: (e: string, ...a: unknown[]) => void };
    retry.exitCode = 0;
    retry.emit("exit", 0, null);

    await waitFor(() => readRun().postExit != null);
    expect(readRun()).toMatchObject({
      status: "done",
      verify: { passed: true },
      postExit: { outcome: "shipped" },
    });
    expect(escalations).toHaveLength(0);
  }, 20000);
});
