import type { Meta } from "./meta";
import { loadAllMetas, taskUsage } from "./taskCost";
import { readBudgetConfig, dailySpendUsd } from "./budget";

/**
 * What a task will probably cost, from what finished tasks cost — shown at
 * plan approval, before anything is spent. Prefers shipped tasks on the same
 * app; falls back to every shipped task when the app has too few to say.
 */

export const MIN_SAMPLES = 3;

export interface CostEstimate {
  basis: "app" | "all" | "none";
  samples: number;
  medianUsd: number | null;
  p90Usd: number | null;
  taskBudgetUsd: number | null;
  dailyRemainingUsd: number | null;
}

function quantile(sorted: number[], q: number): number {
  // Nearest-rank: always a value some task actually cost.
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

export function estimateFromHistory(
  task: Pick<Meta, "taskId" | "taskApp">,
  metas: Meta[],
  costOf: (meta: Meta) => number,
): Pick<CostEstimate, "basis" | "samples" | "medianUsd" | "p90Usd"> {
  const shipped = metas.filter((m) => m.taskChecked === true && m.taskId !== task.taskId);
  const sameApp = task.taskApp ? shipped.filter((m) => m.taskApp === task.taskApp) : [];
  const basis = sameApp.length >= MIN_SAMPLES ? "app" : shipped.length >= MIN_SAMPLES ? "all" : "none";
  if (basis === "none") return { basis, samples: shipped.length, medianUsd: null, p90Usd: null };
  const pool = basis === "app" ? sameApp : shipped;
  const costs = pool.map(costOf).filter((c) => c > 0).sort((a, b) => a - b);
  if (costs.length < MIN_SAMPLES) return { basis: "none", samples: costs.length, medianUsd: null, p90Usd: null };
  return { basis, samples: costs.length, medianUsd: quantile(costs, 0.5), p90Usd: quantile(costs, 0.9) };
}

export function estimateTaskCost(meta: Meta): CostEstimate {
  const hist = estimateFromHistory(meta, loadAllMetas(), (m) => taskUsage(m).total.costUsd);
  const budget = readBudgetConfig();
  return {
    ...hist,
    taskBudgetUsd: budget.taskUsd,
    dailyRemainingUsd: budget.dailyUsd === null ? null : Math.max(0, budget.dailyUsd - dailySpendUsd()),
  };
}
