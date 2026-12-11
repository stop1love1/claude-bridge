/**
 * Estimated USD cost of Claude tokens, for budgets and gate-cost stats.
 *
 * An estimate, not a bill: subscription plans are not billed per token, and
 * rates change. The table is Anthropic's first-party list price (per million
 * tokens) as of 2026-11; `BRIDGE_PRICE_TABLE` (JSON, same shape, keyed by a
 * model-id prefix) overrides or extends it per machine.
 */

export interface ModelPrice {
  input: number;
  output: number;
  /** Per-million rate for cache reads. Defaults to 10% of `input`. */
  cacheRead?: number;
  /** Per-million rate for 5-minute cache writes. Defaults to 125% of `input`. */
  cacheWrite?: number;
}

// Longest-prefix match, so `claude-opus-5-5` wins over `claude-opus-5`.
const BUILTIN: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4": { input: 1, output: 5 },
};

// Aliases the CLI accepts in `--model`.
const ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

/** Used when a transcript names no model, or one the table does not know. */
export const DEFAULT_PRICED_MODEL = "claude-opus-5-5";

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

let overrideCache: { raw: string | undefined; table: Record<string, ModelPrice> } | null = null;

function overrides(): Record<string, ModelPrice> {
  const raw = process.env.BRIDGE_PRICE_TABLE;
  if (overrideCache && overrideCache.raw === raw) return overrideCache.table;
  const table: Record<string, ModelPrice> = {};
  if (raw?.trim()) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        const p = v as Partial<ModelPrice> | null;
        if (p && isRate(p.input) && isRate(p.output)) {
          table[k] = {
            input: p.input,
            output: p.output,
            ...(isRate(p.cacheRead) ? { cacheRead: p.cacheRead } : {}),
            ...(isRate(p.cacheWrite) ? { cacheWrite: p.cacheWrite } : {}),
          };
        }
      }
    } catch {
    }
  }
  overrideCache = { raw, table };
  return table;
}

function isRate(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function priceFor(model: string | null | undefined): ModelPrice {
  const id = (model ?? "").trim().toLowerCase();
  const resolved = ALIASES[id] ?? id;
  const table = { ...BUILTIN, ...overrides() };
  let best: string | null = null;
  for (const key of Object.keys(table)) {
    if (resolved.startsWith(key) && (!best || key.length > best.length)) best = key;
  }
  return table[best ?? DEFAULT_PRICED_MODEL] ?? BUILTIN[DEFAULT_PRICED_MODEL];
}

export function estimateCostUsd(model: string | null | undefined, t: TokenCounts): number {
  const p = priceFor(model);
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  const cacheWrite = p.cacheWrite ?? p.input * 1.25;
  return (
    (t.inputTokens * p.input +
      t.outputTokens * p.output +
      t.cacheReadTokens * cacheRead +
      t.cacheCreationTokens * cacheWrite) /
    1_000_000
  );
}
