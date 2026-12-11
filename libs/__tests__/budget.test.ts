import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateTask = vi.fn(async () => null);
const sendTelegramRaw = vi.fn(async () => undefined);
const taskCost = vi.hoisted(() => ({ spend: 0, daily: [] as Array<{ startedAt: string; costUsd: number }> }));

vi.mock("../tasksStore", () => ({ updateTask: (...a: unknown[]) => updateTask(...(a as [])) }));
vi.mock("../telegramNotifier", () => ({
  sendTelegramRaw: (...a: unknown[]) => sendTelegramRaw(...(a as [])),
  escapeMarkdownV2: (s: string) => s,
}));
vi.mock("../meta", () => ({
  readMeta: () => ({ taskId: "t_20261211_001", runs: [] }),
}));
vi.mock("../taskCost", () => ({
  loadAllMetas: () => [{ runs: taskCost.daily.map((r, i) => ({ sessionId: `s${i}`, startedAt: r.startedAt })) }],
  taskUsage: () => ({
    total: { costUsd: taskCost.spend },
    runs: taskCost.daily.map((r) => ({ startedAt: r.startedAt, costUsd: r.costUsd })),
  }),
}));

import {
  _resetBudgetForTests,
  checkBudget,
  dailySpendUsd,
  enforceBudget,
  isBudgetExceeded,
  localDayStart,
} from "../budget";

const TASK = "t_20261211_001";

beforeEach(() => {
  taskCost.spend = 0;
  taskCost.daily = [];
  delete process.env.BRIDGE_CHILD_MAX_BUDGET_USD;
});
afterEach(() => {
  _resetBudgetForTests();
});

describe("checkBudget", () => {
  it("allows everything with no limits set", () => {
    expect(checkBudget(TASK, { config: { taskUsd: null, dailyUsd: null } })).toEqual({ ok: true, remainingUsd: null });
  });

  it("refuses once the task limit is reached and reports the remainder otherwise", () => {
    const cfg = { taskUsd: 5, dailyUsd: null };
    expect(checkBudget(TASK, { config: cfg, taskSpend: 3 })).toEqual({ ok: true, remainingUsd: 2 });
    const over = checkBudget(TASK, { config: cfg, taskSpend: 5 });
    expect(over).toMatchObject({ ok: false, scope: "task", limitUsd: 5 });
  });

  it("takes the tighter of the task and daily remainders", () => {
    const cfg = { taskUsd: 5, dailyUsd: 20 };
    expect(checkBudget(TASK, { config: cfg, taskSpend: 1, dailySpend: 18.5 })).toEqual({ ok: true, remainingUsd: 1.5 });
    expect(checkBudget(TASK, { config: cfg, taskSpend: 1, dailySpend: 20 })).toMatchObject({ ok: false, scope: "daily" });
  });
});

describe("enforceBudget", () => {
  it("returns the env cap alone when no limit is set", () => {
    process.env.BRIDGE_CHILD_MAX_BUDGET_USD = "3";
    expect(enforceBudget(TASK, "test")).toBe(3);
  });

  it("caps a child at the remaining budget, never below a floor", () => {
    _resetBudgetForTests({ taskUsd: 10, dailyUsd: null });
    taskCost.spend = 4;
    expect(enforceBudget(TASK, "test")).toBeCloseTo(6, 9);
    process.env.BRIDGE_CHILD_MAX_BUDGET_USD = "2";
    expect(enforceBudget(TASK, "test")).toBe(2);
    delete process.env.BRIDGE_CHILD_MAX_BUDGET_USD;
    taskCost.spend = 9.999;
    expect(enforceBudget(TASK, "test")).toBe(0.05);
  });

  it("throws, blocks the task, and pings only once per limit", async () => {
    _resetBudgetForTests({ taskUsd: 1, dailyUsd: null });
    taskCost.spend = 1.5;
    let caught: unknown;
    try { enforceBudget(TASK, "retry"); } catch (e) { caught = e; }
    expect(isBudgetExceeded(caught)).toBe(true);
    expect(() => enforceBudget(TASK, "gate")).toThrow(/task budget reached/);
    await vi.waitFor(() => expect(sendTelegramRaw).toHaveBeenCalledTimes(1));
    expect(updateTask).toHaveBeenCalledWith(TASK, { section: "BLOCKED" });
  });
});

describe("dailySpendUsd", () => {
  it("sums only runs started since local midnight", () => {
    const now = Date.now();
    const today = localDayStart(now);
    taskCost.daily = [
      { startedAt: new Date(today + 60_000).toISOString(), costUsd: 1.25 },
      { startedAt: new Date(today - 60_000).toISOString(), costUsd: 9 },
    ];
    expect(dailySpendUsd(now)).toBeCloseTo(1.25, 9);
  });
});
