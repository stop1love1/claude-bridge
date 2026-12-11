import { describe, expect, it } from "vitest";
import { estimateFromHistory } from "../costEstimate";
import type { Meta } from "../meta";

const m = (taskId: string, p: Partial<Meta> = {}): Meta =>
  ({ taskId, taskApp: "api", taskChecked: true, runs: [], ...p }) as Meta;

describe("estimateFromHistory", () => {
  const cost: Record<string, number> = { a: 1, b: 2, c: 3, d: 10, x: 50, y: 60, z: 70 };
  const costOf = (meta: Meta) => cost[meta.taskId] ?? 0;

  it("uses shipped tasks on the same app when there are enough", () => {
    const metas = [m("a"), m("b"), m("c"), m("d"), m("x", { taskApp: "web" }), m("u", { taskChecked: false })];
    expect(estimateFromHistory({ taskId: "new", taskApp: "api" }, metas, costOf)).toEqual({
      basis: "app", samples: 4, medianUsd: 2, p90Usd: 10,
    });
  });

  it("falls back to every shipped task, excluding the task itself", () => {
    const metas = [m("a"), m("x", { taskApp: "web" }), m("y", { taskApp: "web" }), m("new", { taskApp: "web" })];
    const r = estimateFromHistory({ taskId: "new", taskApp: "web" }, metas, costOf);
    expect(r).toMatchObject({ basis: "all", samples: 3, medianUsd: 50, p90Usd: 60 });
  });

  it("declines to guess from fewer than three tasks", () => {
    expect(estimateFromHistory({ taskId: "n", taskApp: "api" }, [m("a"), m("b")], costOf)).toMatchObject({
      basis: "none", medianUsd: null, p90Usd: null,
    });
  });
});
