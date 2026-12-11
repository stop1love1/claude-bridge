import { existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { estimateCostUsd } from "./modelPricing";

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turns: number;
  /** Estimated from list prices per model — see libs/modelPricing.ts. */
  costUsd: number;
}

const ZERO: SessionUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  turns: 0,
  costUsd: 0,
};

interface JsonlEntry {
  type?: string;
  message?: {
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
}

function pickNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

const USAGE_CACHE_MAX = 256;
const usageCache = new Map<string, SessionUsage>();

function usageCacheKey(path: string, mtimeMs: number, size: number): string {
  return `${path}:${mtimeMs}:${size}`;
}

export function __resetUsageCacheForTests(): void {
  usageCache.clear();
}

const SUM_CHUNK_BYTES = 256 * 1024;

interface SumUsageResult {
  ok: boolean;
  usage: SessionUsage;
}

function sumUsageFromFile(filePath: string): SumUsageResult {
  const out: SessionUsage = { ...ZERO };
  let fd: number;
  try { fd = openSync(filePath, "r"); }
  catch { return { ok: false, usage: { ...ZERO } }; }

  const buf = Buffer.alloc(SUM_CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let leftover = "";
  let ok = true;

  // Claude Code writes one line per content block of a message (thinking,
  // text, tool_use), each repeating the whole message's usage. Count each
  // message once — the last line wins, as it carries the final output count.
  const byMessage = new Map<string, { usage: NonNullable<NonNullable<JsonlEntry["message"]>["usage"]>; model?: string }>();
  let anon = 0;

  const consume = (line: string) => {
    if (!line) return;
    let entry: JsonlEntry;
    try { entry = JSON.parse(line) as JsonlEntry; }
    catch { return; }
    if (entry.type !== "assistant") return;
    const u = entry.message?.usage;
    if (!u) return;
    const id = entry.message?.id;
    byMessage.set(typeof id === "string" && id ? id : `__anon_${anon++}`, {
      usage: u,
      model: entry.message?.model,
    });
  };

  const total = () => {
    for (const { usage: u, model } of byMessage.values()) {
      const t = {
        inputTokens: pickNumber(u.input_tokens),
        outputTokens: pickNumber(u.output_tokens),
        cacheCreationTokens: pickNumber(u.cache_creation_input_tokens),
        cacheReadTokens: pickNumber(u.cache_read_input_tokens),
      };
      out.inputTokens += t.inputTokens;
      out.outputTokens += t.outputTokens;
      out.cacheCreationTokens += t.cacheCreationTokens;
      out.cacheReadTokens += t.cacheReadTokens;
      out.costUsd += estimateCostUsd(model, t);
      out.turns += 1;
    }
  };

  try {
    let pos = 0;
    while (true) {
      let n: number;
      try { n = readSync(fd, buf, 0, SUM_CHUNK_BYTES, pos); }
      catch { ok = false; break; }
      if (n === 0) break;
      pos += n;
      const text = leftover + decoder.write(buf.subarray(0, n));
      const lastNl = text.lastIndexOf("\n");
      if (lastNl < 0) { leftover = text; continue; }
      const ready = text.slice(0, lastNl);
      leftover = text.slice(lastNl + 1);
      for (const line of ready.split("\n")) consume(line);
    }
    if (ok) {
      consume(leftover + decoder.end());
      total();
    }
  } finally {
    try { closeSync(fd); } catch { }
  }
  return { ok, usage: ok ? out : { ...ZERO } };
}

export function sumUsageFromJsonl(filePath: string): SessionUsage {
  if (!existsSync(filePath)) return { ...ZERO };
  let mtimeMs = 0;
  let size = 0;
  let cacheable = false;
  try {
    const st = statSync(filePath);
    mtimeMs = st.mtime.getTime();
    size = st.size;
    cacheable = true;
  } catch { }

  if (cacheable) {
    const key = usageCacheKey(filePath, mtimeMs, size);
    const hit = usageCache.get(key);
    if (hit) {
      usageCache.delete(key);
      usageCache.set(key, hit);
      return { ...hit };
    }
  }

  const { ok, usage: out } = sumUsageFromFile(filePath);

  if (cacheable && ok) {
    const key = usageCacheKey(filePath, mtimeMs, size);
    usageCache.set(key, { ...out });
    if (usageCache.size > USAGE_CACHE_MAX) {
      const oldest = usageCache.keys().next().value;
      if (oldest !== undefined) usageCache.delete(oldest);
    }
  }
  return out;
}

export function zeroUsage(): SessionUsage {
  return { ...ZERO };
}

export function addUsage(a: SessionUsage, b: SessionUsage): SessionUsage {
  return {
    inputTokens:         a.inputTokens         + b.inputTokens,
    outputTokens:        a.outputTokens        + b.outputTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    cacheReadTokens:     a.cacheReadTokens     + b.cacheReadTokens,
    turns:               a.turns               + b.turns,
    costUsd:             a.costUsd             + b.costUsd,
  };
}
