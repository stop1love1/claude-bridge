import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BRIDGE_STATE_DIR, SESSIONS_DIR, readBridgeMd } from "./paths";
import { writeJsonAtomic } from "./atomicWrite";
import { readMeta, type Meta } from "./meta";
import { loadAllMetas, taskUsage } from "./taskCost";
import { logWarn } from "./log";

/**
 * Spend limits for unattended work, in estimated USD (libs/modelPricing.ts).
 *
 * - `taskUsd`: everything one task may spend — coordinator, children,
 *   retries, gate agents, judges.
 * - `dailyUsd`: everything all tasks may spend since local midnight; what
 *   keeps the auto-queue and cron from running up a bill overnight.
 *
 * Checked before every automatic spawn. When a limit is reached the spawn is
 * refused, the task moves to BLOCKED, and the operator is pinged once. A
 * spawn that is allowed also gets the remaining task budget as its own
 * `--max-budget-usd`, so a single runaway child cannot blow past the limit
 * between two checks. Operator-driven actions (typing in the chat, Continue)
 * are never refused: a human is already looking.
 */

export interface BudgetConfig {
  taskUsd: number | null;
  dailyUsd: number | null;
}

const CONFIG_FILE = join(BRIDGE_STATE_DIR, "budget.json");
const DEFAULTS: BudgetConfig = { taskUsd: null, dailyUsd: null };
const DAILY_CACHE_MS = 30_000;

interface State {
  data: BudgetConfig;
  loaded: boolean;
  daily: { dayStart: number; usd: number; at: number } | null;
  notified: Set<string>;
}
const G = globalThis as unknown as { __bridgeBudget?: State };
const state: State =
  G.__bridgeBudget ??
  (G.__bridgeBudget = { data: { ...DEFAULTS }, loaded: false, daily: null, notified: new Set() });

function limit(v: unknown): number | null {
  const n = typeof v === "number" ? v : v === null || v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function load(): void {
  if (state.loaded) return;
  try {
    if (existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<BudgetConfig>;
      state.data = { taskUsd: limit(parsed.taskUsd), dailyUsd: limit(parsed.dailyUsd) };
    }
  } catch {
    state.data = { ...DEFAULTS };
  }
  state.loaded = true;
}

export function readBudgetConfig(): BudgetConfig {
  load();
  return { ...state.data };
}

export function writeBudgetConfig(patch: Partial<BudgetConfig>): BudgetConfig {
  load();
  const next = { ...state.data };
  if ("taskUsd" in patch) next.taskUsd = limit(patch.taskUsd);
  if ("dailyUsd" in patch) next.dailyUsd = limit(patch.dailyUsd);
  state.data = next;
  writeJsonAtomic(CONFIG_FILE, next);
  // A raised limit should let a previously refused task be pinged again.
  state.notified.clear();
  return { ...next };
}

export function localDayStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Estimated spend of runs started since local midnight, across all tasks. */
export function dailySpendUsd(now = Date.now(), metas?: Meta[]): number {
  const dayStart = localDayStart(now);
  const c = state.daily;
  if (!metas && c && c.dayStart === dayStart && now - c.at < DAILY_CACHE_MS) return c.usd;
  const bridgeMd = readBridgeMd();
  let usd = 0;
  for (const meta of metas ?? loadAllMetas()) {
    const startedToday = meta.runs.some((r) => r.startedAt && Date.parse(r.startedAt) >= dayStart);
    if (!startedToday) continue;
    for (const r of taskUsage(meta, bridgeMd).runs) {
      if (r.startedAt && Date.parse(r.startedAt) >= dayStart) usd += r.costUsd;
    }
  }
  if (!metas) state.daily = { dayStart, usd, at: now };
  return usd;
}

export function taskSpendUsd(taskId: string): number {
  const meta = readMeta(join(SESSIONS_DIR, taskId));
  return meta ? taskUsage(meta).total.costUsd : 0;
}

export type BudgetCheck =
  | { ok: true; remainingUsd: number | null }
  | { ok: false; scope: "task" | "daily"; spentUsd: number; limitUsd: number; reason: string };

export function checkBudget(
  taskId: string,
  deps: { config?: BudgetConfig; taskSpend?: number; dailySpend?: number } = {},
): BudgetCheck {
  const cfg = deps.config ?? readBudgetConfig();
  if (cfg.taskUsd === null && cfg.dailyUsd === null) return { ok: true, remainingUsd: null };

  let remaining: number | null = null;
  if (cfg.taskUsd !== null) {
    const spent = deps.taskSpend ?? taskSpendUsd(taskId);
    if (spent >= cfg.taskUsd) {
      return {
        ok: false, scope: "task", spentUsd: spent, limitUsd: cfg.taskUsd,
        reason: `task budget reached: ~$${spent.toFixed(2)} of $${cfg.taskUsd.toFixed(2)} spent`,
      };
    }
    remaining = cfg.taskUsd - spent;
  }
  if (cfg.dailyUsd !== null) {
    const spent = deps.dailySpend ?? dailySpendUsd();
    if (spent >= cfg.dailyUsd) {
      return {
        ok: false, scope: "daily", spentUsd: spent, limitUsd: cfg.dailyUsd,
        reason: `daily budget reached: ~$${spent.toFixed(2)} of $${cfg.dailyUsd.toFixed(2)} spent today`,
      };
    }
    const left = cfg.dailyUsd - spent;
    remaining = remaining === null ? left : Math.min(remaining, left);
  }
  return { ok: true, remainingUsd: remaining };
}

export class BudgetExceededError extends Error {
  readonly scope: "task" | "daily";
  constructor(scope: "task" | "daily", reason: string) {
    super(reason);
    this.name = "BudgetExceededError";
    this.scope = scope;
  }
}

export function isBudgetExceeded(err: unknown): err is BudgetExceededError {
  return err instanceof Error && err.name === "BudgetExceededError";
}

function envChildCap(): number | undefined {
  const n = Number(process.env.BRIDGE_CHILD_MAX_BUDGET_USD);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Gate for an automatic spawn on `taskId`. Throws BudgetExceededError (after
 * escalating) when a limit is reached; otherwise returns the per-process cap
 * to pass as `maxBudgetUsd`, or undefined to leave the CLI default.
 */
export function enforceBudget(taskId: string, label: string): number | undefined {
  const check = checkBudget(taskId);
  if (!check.ok) {
    void escalateBudgetBlock(taskId, label, check.reason);
    throw new BudgetExceededError(check.scope, check.reason);
  }
  const env = envChildCap();
  if (check.remainingUsd === null) return env;
  // The CLI's own accounting differs a little from ours; never hand a child
  // a cap so small it fails on its first turn.
  const remaining = Math.max(check.remainingUsd, 0.05);
  return env === undefined ? remaining : Math.min(env, remaining);
}

async function escalateBudgetBlock(taskId: string, label: string, reason: string): Promise<void> {
  logWarn("budget", `refused ${label}: ${reason}`, { taskId });
  const key = `${taskId}:${reason.split(":")[0]}`;
  if (state.notified.has(key)) return;
  state.notified.add(key);
  try {
    const { updateTask } = await import("./tasksStore");
    await updateTask(taskId, { section: "BLOCKED" });
  } catch (e) {
    logWarn("budget", "could not move task to BLOCKED", { taskId, error: (e as Error).message });
  }
  try {
    const { sendTelegramRaw, escapeMarkdownV2 } = await import("./telegramNotifier");
    await sendTelegramRaw(
      `💸 ${escapeMarkdownV2(taskId)} stopped: ${escapeMarkdownV2(reason)}\\. Raise the limit in Settings, or continue the task by hand\\.`,
    );
  } catch {
  }
}

export function _resetBudgetForTests(config: BudgetConfig = DEFAULTS): void {
  state.data = { ...config };
  state.loaded = true;
  state.daily = null;
  state.notified.clear();
}
