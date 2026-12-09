import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

const TMP_SESSIONS = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require("node:path") as typeof import("node:path");
  return mkdtempSync(join(tmpdir(), "bridge-pipeline-plangate-"));
});

vi.mock("../paths", async () => {
  const actual = await vi.importActual<typeof import("../paths")>("../paths");
  return { ...actual, SESSIONS_DIR: TMP_SESSIONS };
});

vi.mock("../auth", () => ({
  verifyRequestActor: () => null,
  loadAuthConfig: () => null,
  INTERNAL_TOKEN_HEADER: "x-bridge-internal-token",
}));

vi.mock("../detect", () => ({
  getOrComputeScope: async () => ({
    source: "heuristic",
    confidence: "high",
    reason: "test",
    repos: [{ name: "fake-model-app", score: 1, reason: "test" }],
    features: [],
    entities: [],
    files: [],
  }),
  loadDetectInput: () => ({ taskBody: "", repos: [] }),
}));

// The DEFAULT plan-gate config — operator gated — and the REAL gate.
vi.mock("../planGateConfig", () => ({
  readPlanGateConfig: () => ({ operatorEnabled: true, maxClarifyRounds: 3 }),
}));
const coordinatorSpawns = vi.hoisted(() => [] as string[]);
vi.mock("../coordinator", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../coordinator");
  return {
    ...actual,
    spawnCoordinatorForTask: async (t: { id: string }) => {
      coordinatorSpawns.push(t.id);
      return "coord-sid";
    },
  };
});
vi.mock("../workflowStore", () => ({
  getWorkflow: () => ({
    id: "wf_test", name: "Ship it", app: "fake-model-app", enabled: true, schedule: null,
    createdAt: "2026-12-09T00:00:00Z", lastRunAt: null, nextRunAt: null, history: [],
    stages: [
      { name: "Code", role: "coder", prompt: "implement", verify: true },
      { name: "Review", role: "reviewer", prompt: "review", verify: false },
    ],
  }),
  recordWorkflowFire: () => {},
}));
vi.mock("../guestRepoBinding", () => ({ guestMayTargetRepo: () => true }));
vi.mock("../houseRules", () => ({ loadHouseRules: () => "" }));
vi.mock("../memory", () => ({ topMemoryEntries: () => [] }));
vi.mock("../playbooks", () => ({ loadPlaybook: () => "" }));
vi.mock("../sharedPlan", () => ({ loadSharedPlan: () => null }));
vi.mock("../peerNotes", () => ({ loadPeerNotes: () => "" }));
vi.mock("../pinnedFiles", () => ({ loadPinnedFiles: () => [] }));
vi.mock("../contextAttach", () => ({ attachReferences: () => [] }));
vi.mock("../recentDirection", () => ({ buildRecentDirection: async () => null }));
vi.mock("../styleStore", () => ({ ensureFreshStyleFingerprint: () => null }));
vi.mock("../symbolStore", () => ({ ensureFreshSymbolIndex: () => null }));
// These tests care about what reaches the spawn, not about the post-exit gate
// chain; stubbing the lifecycle keeps the repo reservation bookkeeping while
// skipping verify/critic/commit entirely.
vi.mock("../runLifecycle", async () => {
  const { releaseRepoReservation } = await import("../repoReservation");
  return {
    wireRunLifecycle: (
      _dir: string,
      sessionId: string,
      child: { on: (ev: string, cb: () => void) => void },
      repo: string,
    ) => {
      child.on("exit", () => releaseRepoReservation(repo, sessionId));
    },
  };
});

interface SpawnCall {
  kind: "spawn" | "resume";
  settings: { model?: string } | undefined;
}
const spawnCalls = vi.hoisted(() => [] as SpawnCall[]);
const liveChildren = vi.hoisted(
  () => [] as Array<ChildProcess & { emit: (ev: string, ...a: unknown[]) => boolean }>,
);

function fakeChild() {
  const ee = new EventEmitter() as unknown as ChildProcess & {
    emit: (ev: string, ...a: unknown[]) => boolean;
  };
  liveChildren.push(ee);
  return ee;
}

vi.mock("../spawn", () => ({
  sessionLabel: (role: string, taskId: string) => `${role} · ${taskId}`,
  spawnFreeSession: (
    _cwd: string,
    _prompt: string,
    settings: { model?: string } | undefined,
    _settingsPath: string,
    sessionId: string,
  ) => {
    spawnCalls.push({ kind: "spawn", settings });
    return { child: fakeChild(), sessionId };
  },
  resumeClaude: (
    _cwd: string,
    _sid: string,
    _msg: string,
    settings: { model?: string } | undefined,
  ) => {
    spawnCalls.push({ kind: "resume", settings });
    if (resumeShouldThrow.value) throw new Error("simulated resume spawn failure");
    return fakeChild();
  },
  denyTaskToolNames: () => ["Task"],
}));

const roleModels = vi.hoisted(() => ({ value: undefined as Record<string, string> | undefined }));
const resumeShouldThrow = vi.hoisted(() => ({ value: false }));

const FAKE_APP = {
  name: "fake-model-app",
  rawPath: "fake-model-app",
  path: TMP_SESSIONS,
  description: "",
  git: {
    branchMode: "current" as const,
    fixedBranch: "",
    autoCommit: false,
    autoPush: false,
    worktreeMode: "disabled" as const,
    mergeTargetBranch: "",
    integrationMode: "none" as const,
  },
  verify: {},
  pinnedFiles: [],
  symbolDirs: [],
  quality: {},
  retry: {},
  memory: {},
  dispatch: {},
  capabilities: [],
};

vi.mock("../apps", () => ({
  getApp: (name: string) =>
    name === "fake-model-app" ? { ...FAKE_APP, roleModels: roleModels.value } : null,
  loadApps: () => [FAKE_APP],
}));


afterEach(() => {
  vi.unstubAllGlobals();
  for (const c of liveChildren) c.emit("exit", 0, null);
  liveChildren.length = 0;
});

describe("a workflow run under the default plan gate", () => {
  it("dispatches its first (mutating) stage instead of being refused with a 423", async () => {
    const { POST } = await import("@/app/api/tasks/[id]/agents/route");
    const statuses: number[] = [];
    // The engine calls its own HTTP API; route that straight into the handler.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const id = decodeURIComponent(/\/api\/tasks\/([^/]+)\/agents/.exec(url)![1]);
      const req = new Request(`http://localhost:7777/api/tasks/${id}/agents`, {
        method: "POST", headers: { "content-type": "application/json" }, body: init.body as string,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await POST(req as any, { params: Promise.resolve({ id }) });
      statuses.push(res.status);
      return res;
    });

    const { startWorkflowRun } = await import("../pipelineEngine");
    const started = await startWorkflowRun("wf_test");
    expect(started).not.toBeNull();

    const { readMeta } = await import("../meta");
    const meta = readMeta(join(TMP_SESSIONS, started!.taskId))!;
    expect(statuses).toEqual([201]);
    expect(spawnCalls).toHaveLength(1);
    expect(meta.pipeline?.status).toBe("running");
    expect(meta.intake).toMatchObject({ status: "approved", approvedBy: { kind: "operator", label: "workflow" } });
    // No stray coordinator kicked into planning the placeholder body.
    expect(coordinatorSpawns).toHaveLength(0);
    try { rmSync(join(TMP_SESSIONS, started!.taskId), { recursive: true, force: true }); } catch { }
  });
});
