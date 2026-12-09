import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Run, RunPostExit, PipelineStageSnapshot } from "../meta";
import { _resetPostExitTrackerForTest, markPostExitStarted } from "../postExitTracker";

/**
 * The pipeline moves to the next stage only once the stage run's post-exit
 * flow has settled — not on `status: "done"`, which the first gate result sets
 * while later gates, the commit and the merge-back are still ahead.
 */

const TMP = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require("node:path") as typeof import("node:path");
  return mkdtempSync(join(tmpdir(), "bridge-pipeline-advance-"));
});

vi.mock("../paths", async () => {
  const actual = await vi.importActual<typeof import("../paths")>("../paths");
  return { ...actual, SESSIONS_DIR: TMP };
});

const sectionUpdates = vi.hoisted(() => [] as Array<{ id: string; section?: string }>);
vi.mock("../tasksStore", () => ({
  createTask: vi.fn(),
  updateTask: async (id: string, patch: { section?: string }) => {
    sectionUpdates.push({ id, section: patch.section });
  },
}));
vi.mock("../workflowStore", () => ({ getWorkflow: vi.fn(), recordWorkflowFire: vi.fn() }));
vi.mock("../auth", () => ({ INTERNAL_TOKEN_HEADER: "x-t", loadAuthConfig: () => null }));
vi.mock("../processLock", () => ({ isLockHolder: () => true }));

const TASK_ID = "t_20261209_950";
const STAGE_SID = "aaaaaaaa-0000-0000-0000-000000000001";
const NEXT_SID = "bbbbbbbb-0000-0000-0000-000000000002";

const STAGES: PipelineStageSnapshot[] = [
  { name: "Code", role: "coder", prompt: "build it", verify: true },
  { name: "Review", role: "reviewer", prompt: "review it", verify: true },
];

const dispatched: Array<{ role: string }> = [];

function dir() {
  return join(TMP, TASK_ID);
}

async function seed(run: Partial<Run>, stages: PipelineStageSnapshot[] = STAGES) {
  const { createMeta, writeMeta, readMeta } = await import("../meta");
  createMeta(dir(), {
    taskId: TASK_ID, taskTitle: "wf", taskBody: "", taskStatus: "doing", taskSection: "DOING",
    taskChecked: false, createdAt: "2026-12-09T00:00:00Z",
  });
  const meta = readMeta(dir())!;
  meta.runs = [{
    sessionId: STAGE_SID, role: "coder", repo: "app", status: "done",
    startedAt: "2026-12-09T00:00:01Z", endedAt: "2026-12-09T00:00:02Z", ...run,
  } as Run];
  meta.pipeline = {
    workflowId: "wf1", workflowName: "wf", stages, stageIndex: 0, stageCount: stages.length,
    repo: "app", stageRunSessionId: STAGE_SID, status: "running",
    startedAt: "2026-12-09T00:00:00Z", completedStages: [],
  };
  writeMeta(dir(), meta);
}

const settled = (p: Partial<RunPostExit>): RunPostExit => ({
  settledAt: "2026-12-09T00:01:00Z", outcome: "shipped", blockedBy: null, retrySessionId: null, ...p,
});

async function advance() {
  const { _internal } = await import("../pipelineEngine");
  await _internal.advancePipeline(TASK_ID);
  const { readMeta } = await import("../meta");
  return readMeta(dir())!.pipeline!;
}

beforeEach(() => {
  dispatched.length = 0;
  sectionUpdates.length = 0;
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { role: string };
    dispatched.push({ role: body.role });
    return { ok: true, status: 200, json: async () => ({ sessionId: NEXT_SID, repo: "app" }) };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  _resetPostExitTrackerForTest();
  try { rmSync(dir(), { recursive: true, force: true }); } catch { }
});

describe("advancePipeline waits for the post-exit settlement", () => {
  it("does NOT dispatch the next stage on status done alone (gates / commit still running)", async () => {
    await seed({ status: "done", postExit: null });
    markPostExitStarted(STAGE_SID);
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("running");
    expect(p.stageIndex).toBe(0);
  });

  it("dispatches the next stage once the stage settled as shipped", async () => {
    await seed({ status: "done", postExit: settled({ outcome: "shipped" }) });
    const p = await advance();
    expect(dispatched).toEqual([{ role: "reviewer" }]);
    expect(p.stageIndex).toBe(1);
    expect(p.stageRunSessionId).toBe(NEXT_SID);
    expect(p.completedStages).toEqual(["Code"]);
  });

  it("blocks when a later gate (style) stopped the stage", async () => {
    await seed({ status: "done", postExit: settled({ outcome: "blocked", blockedBy: "style" }) });
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("blocked");
  });

  it("blocks when a crash exhausted its retries", async () => {
    await seed({ status: "failed", postExit: settled({ outcome: "blocked", blockedBy: "crash" }) });
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("blocked");
  });

  it("waits on a failed run that has not settled — a crash retry may still be coming", async () => {
    await seed({ status: "failed", postExit: null });
    markPostExitStarted(STAGE_SID);
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("running");
  });

  it("carries on past a verify block when the stage turned verify off, and puts the card back in DOING", async () => {
    const stages = [{ ...STAGES[0], verify: false }, STAGES[1]];
    await seed({ status: "done", postExit: settled({ outcome: "blocked", blockedBy: "verify" }) }, stages);
    const p = await advance();
    expect(dispatched).toEqual([{ role: "reviewer" }]);
    expect(p.stageIndex).toBe(1);
    expect(sectionUpdates).toContainEqual({ id: TASK_ID, section: "DOING" });
  });

  it("still blocks on a verify block when the stage kept verify on", async () => {
    await seed({ status: "done", postExit: settled({ outcome: "blocked", blockedBy: "verify" }) });
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("blocked");
  });

  it("follows a retry that runs in a new session instead of advancing", async () => {
    await seed({ status: "done", postExit: settled({ outcome: "retried", retrySessionId: NEXT_SID }) });
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.stageIndex).toBe(0);
    expect(p.stageRunSessionId).toBe(NEXT_SID);
  });

  it("blocks a stage whose post-exit flow a restart cut short (terminal, unsettled, nothing in flight)", async () => {
    await seed({ status: "done", postExit: null });
    const p = await advance();
    expect(dispatched).toHaveLength(0);
    expect(p.status).toBe("blocked");
  });

  it("blocks a stale stage run without waiting for a settlement that will never come", async () => {
    await seed({ status: "stale", postExit: null });
    const p = await advance();
    expect(p.status).toBe("blocked");
  });
});
