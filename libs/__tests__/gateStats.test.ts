import { describe, expect, it } from "vitest";
import { computeGateStats, type RunCost } from "../gateStats";
import type { Meta, Run } from "../meta";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

function run(p: Partial<Run> & { sessionId: string }): Run {
  return {
    role: "coder",
    repo: "app-api",
    status: "done",
    startedAt: null,
    endedAt: null,
    ...p,
  };
}

function meta(p: Partial<Meta> & { taskId: string; runs: Run[] }): Meta {
  return {
    taskTitle: p.taskId,
    taskBody: "",
    taskStatus: "doing",
    taskSection: "DOING",
    taskChecked: false,
    createdAt: new Date(NOW - DAY).toISOString(),
    ...p,
  } as Meta;
}

const verifyOk = { steps: [{ name: "test" as const, cmd: "t", ok: true, exitCode: 0, durationMs: 1000, output: "" }], passed: true, startedAt: "", endedAt: "" };
const verifyFail = (retry: boolean) => ({ ...verifyOk, passed: false, retryScheduled: retry, steps: [{ ...verifyOk.steps[0], ok: false, exitCode: 1, durationMs: 3000 }] });
const semantic = (verdict: "pass" | "drift", retry = false) => ({ verdict, reason: "", concerns: [], durationMs: 2000, retryScheduled: retry });

describe("computeGateStats", () => {
  it("counts outcomes, recovered retries, and operator overrides per gate", () => {
    const metas: Meta[] = [
      // verify blocks, a retry is scheduled and its retry passes → recovered.
      meta({
        taskId: "t_20261210_001",
        taskChecked: true,
        runs: [
          run({ sessionId: "a1", verify: verifyFail(true) }),
          run({ sessionId: "a2", role: "coder-vretry-1", retryOf: "a1", verify: verifyOk, semanticVerifier: semantic("pass") }),
          run({ sessionId: "a3", role: "semantic-verifier" }),
        ],
      }),
      // semantic blocks with no retry left, operator ships anyway → override.
      meta({
        taskId: "t_20261210_002",
        taskChecked: true,
        runs: [
          run({ sessionId: "b1", verify: verifyOk, semanticVerifier: semantic("drift") }),
          run({ sessionId: "b2", role: "semantic-verifier-lens" }),
        ],
      }),
      // preflight is recorded in `verifier` and must not count as claim.
      meta({
        taskId: "t_20261210_003",
        taskSection: "BLOCKED",
        runs: [
          run({
            sessionId: "c1",
            verifier: { verdict: "drift", reason: "preflight: read 0 files", claimedFiles: [], actualFiles: [], unmatchedClaims: [], unclaimedActual: [], durationMs: 0 },
          }),
        ],
      }),
      // Outside the window: ignored entirely.
      meta({
        taskId: "t_20261001_001",
        createdAt: new Date(NOW - 90 * DAY).toISOString(),
        runs: [run({ sessionId: "z1", verify: verifyFail(false) })],
      }),
    ];
    const costs: Record<string, RunCost[]> = {
      t_20261210_001: [
        { sessionId: "a1", role: "coder", costUsd: 1 },
        { sessionId: "a2", role: "coder-vretry-1", costUsd: 0.5 },
        { sessionId: "a3", role: "semantic-verifier", costUsd: 0.25 },
      ],
      t_20261210_002: [
        { sessionId: "b1", role: "coder", costUsd: 2 },
        { sessionId: "b2", role: "semantic-verifier-lens", costUsd: 0.75 },
      ],
      t_20261210_003: [{ sessionId: "c1", role: "coder", costUsd: 0.4 }],
    };

    const r = computeGateStats(metas, (m) => costs[m.taskId] ?? [], { days: 30, now: NOW });
    const g = Object.fromEntries(r.gates.map((s) => [s.gate, s]));

    expect(r.tasks).toEqual({ total: 3, shipped: 2, blocked: 1 });

    expect(g.verify).toMatchObject({ evaluated: 3, passed: 2, blocked: 1, retriesScheduled: 1, retriesRecovered: 1, overriddenByOperator: 0 });
    expect(g.verify.avgDurationMs).toBe(Math.round((3000 + 1000 + 1000) / 3));

    expect(g.semantic).toMatchObject({ evaluated: 2, passed: 1, blocked: 1, retriesScheduled: 0, overriddenByOperator: 1 });
    expect(g.semantic.costUsd).toBeCloseTo(1, 9);

    expect(g.preflight).toMatchObject({ evaluated: 1, blocked: 1 });
    expect(g.claim.evaluated).toBe(0);

    expect(r.cost.totalUsd).toBeCloseTo(4.9, 9);
    expect(r.cost.gatesUsd).toBeCloseTo(1, 9);
    expect(r.cost.shippedUsd).toBeCloseTo(4.5, 9);
    expect(r.cost.perShippedTaskUsd).toBeCloseTo(2.25, 9);
  });

  it("reports no per-task cost when nothing shipped", () => {
    const r = computeGateStats([], () => [], { days: 7, now: NOW });
    expect(r.tasks.total).toBe(0);
    expect(r.cost.perShippedTaskUsd).toBeNull();
    expect(r.gates).toHaveLength(6);
  });
});
