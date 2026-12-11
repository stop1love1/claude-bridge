import type { Meta, Run } from "./meta";
import { readBridgeMd } from "./paths";
import { loadAllMetas, taskUsage } from "./taskCost";
import { STYLE_CRITIC_ROLE } from "./styleCritic";
import { SEMANTIC_VERIFIER_ROLE } from "./semanticVerifier";

/**
 * Is each quality gate worth what it costs? Aggregated from every task's
 * meta.json over a window: how often each gate passes or blocks, how often a
 * block's retry recovered, how often the operator shipped a task a gate had
 * blocked for good (the closest signal of a false positive), and what the
 * gate's own agent sessions cost.
 */

export const GATES = ["verify", "preflight", "claim", "contract", "style", "semantic"] as const;
export type GateName = (typeof GATES)[number];

type Outcome = "pass" | "block" | "skipped" | "crashed";

export interface GateStat {
  gate: GateName;
  evaluated: number;
  passed: number;
  blocked: number;
  skipped: number;
  crashed: number;
  /** Blocks that scheduled an automatic retry. */
  retriesScheduled: number;
  /** Of those, how many retries then passed the same gate. */
  retriesRecovered: number;
  /** Blocks with no retry on tasks the operator then shipped anyway. */
  overriddenByOperator: number;
  avgDurationMs: number;
  /** Estimated cost of the gate's own agent sessions (0 for local gates). */
  costUsd: number;
}

export interface GateStatsReport {
  since: string;
  days: number;
  tasks: { total: number; shipped: number; blocked: number };
  cost: {
    totalUsd: number;
    gatesUsd: number;
    shippedUsd: number;
    perShippedTaskUsd: number | null;
  };
  gates: GateStat[];
}

export interface RunCost {
  sessionId: string;
  role: string;
  costUsd: number;
}

function gateOfAgentRole(role: string): GateName | null {
  if (role.startsWith(STYLE_CRITIC_ROLE)) return "style";
  if (role.startsWith(SEMANTIC_VERIFIER_ROLE)) return "semantic";
  return null;
}

function outcomesOf(run: Run): Array<{ gate: GateName; outcome: Outcome; retry: boolean; durationMs: number }> {
  const out: Array<{ gate: GateName; outcome: Outcome; retry: boolean; durationMs: number }> = [];
  if (run.verify) {
    out.push({
      gate: "verify",
      outcome: run.verify.passed ? "pass" : "block",
      retry: !!run.verify.retryScheduled,
      durationMs: run.verify.steps.reduce((n, s) => n + (s.durationMs || 0), 0),
    });
  }
  if (run.verifier) {
    const v = run.verifier;
    // Preflight records into the same field as the claim gate, tagged by reason.
    const gate: GateName = v.reason.startsWith("preflight") ? "preflight" : "claim";
    out.push({
      gate,
      outcome: v.verdict === "pass" ? "pass" : v.verdict === "skipped" ? "skipped" : v.verdict === "crashed" ? "crashed" : "block",
      retry: !!v.retryScheduled,
      durationMs: v.durationMs || 0,
    });
  }
  if (run.contract) {
    const v = run.contract;
    // In "warn" mode a drift does not hold the commit, but it is still the
    // gate flagging the run — which is what the block rate measures.
    out.push({
      gate: "contract",
      outcome: v.verdict === "drift" ? "block" : v.verdict === "skipped" ? "skipped" : "pass",
      retry: false,
      durationMs: v.durationMs || 0,
    });
  }
  if (run.styleCritic) {
    const v = run.styleCritic;
    out.push({
      gate: "style",
      outcome: v.verdict === "match" ? "pass" : v.verdict === "skipped" ? "skipped" : v.verdict === "crashed" ? "crashed" : "block",
      retry: !!v.retryScheduled,
      durationMs: v.durationMs || 0,
    });
  }
  if (run.semanticVerifier) {
    const v = run.semanticVerifier;
    out.push({
      gate: "semantic",
      outcome: v.verdict === "pass" ? "pass" : v.verdict === "skipped" ? "skipped" : v.verdict === "crashed" ? "crashed" : "block",
      retry: !!v.retryScheduled,
      durationMs: v.durationMs || 0,
    });
  }
  return out;
}

/** Every run that descends from `sessionId` through `retryOf`. */
function retryDescendants(meta: Meta, sessionId: string): Run[] {
  const found: Run[] = [];
  const queue = [sessionId];
  const seen = new Set<string>([sessionId]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const r of meta.runs) {
      if (r.retryOf === cur && !seen.has(r.sessionId)) {
        seen.add(r.sessionId);
        found.push(r);
        queue.push(r.sessionId);
      }
    }
  }
  return found;
}

export function computeGateStats(
  metas: Meta[],
  costOf: (meta: Meta) => RunCost[],
  opts: { days: number; now: number },
): GateStatsReport {
  const sinceMs = opts.now - opts.days * 24 * 60 * 60_000;
  const acc = new Map<GateName, GateStat & { durationTotal: number; durationCount: number }>();
  for (const g of GATES) {
    acc.set(g, {
      gate: g, evaluated: 0, passed: 0, blocked: 0, skipped: 0, crashed: 0,
      retriesScheduled: 0, retriesRecovered: 0, overriddenByOperator: 0,
      avgDurationMs: 0, costUsd: 0, durationTotal: 0, durationCount: 0,
    });
  }

  let total = 0;
  let shipped = 0;
  let blocked = 0;
  let totalUsd = 0;
  let gatesUsd = 0;
  let shippedUsd = 0;

  for (const meta of metas) {
    const created = Date.parse(meta.createdAt);
    if (!Number.isFinite(created) || created < sinceMs) continue;
    total += 1;
    const isShipped = meta.taskChecked === true;
    if (isShipped) shipped += 1;
    if (meta.taskSection === "BLOCKED") blocked += 1;

    for (const run of meta.runs) {
      for (const o of outcomesOf(run)) {
        const s = acc.get(o.gate)!;
        s.evaluated += 1;
        if (o.outcome === "pass") s.passed += 1;
        else if (o.outcome === "skipped") s.skipped += 1;
        else if (o.outcome === "crashed") s.crashed += 1;
        else s.blocked += 1;
        if (o.durationMs > 0) {
          s.durationTotal += o.durationMs;
          s.durationCount += 1;
        }
        if (o.outcome !== "block") continue;
        if (o.retry) {
          s.retriesScheduled += 1;
          const recovered = retryDescendants(meta, run.sessionId).some((d) =>
            outcomesOf(d).some((x) => x.gate === o.gate && x.outcome === "pass"),
          );
          if (recovered) s.retriesRecovered += 1;
        } else if (isShipped) {
          s.overriddenByOperator += 1;
        }
      }
    }

    let taskUsd = 0;
    for (const c of costOf(meta)) {
      taskUsd += c.costUsd;
      const g = gateOfAgentRole(c.role);
      if (g) {
        acc.get(g)!.costUsd += c.costUsd;
        gatesUsd += c.costUsd;
      }
    }
    totalUsd += taskUsd;
    if (isShipped) shippedUsd += taskUsd;
  }

  const gates: GateStat[] = GATES.map((g) => {
    const { durationTotal, durationCount, ...rest } = acc.get(g)!;
    return { ...rest, avgDurationMs: durationCount ? Math.round(durationTotal / durationCount) : 0 };
  });

  return {
    since: new Date(sinceMs).toISOString(),
    days: opts.days,
    tasks: { total, shipped, blocked },
    cost: {
      totalUsd,
      gatesUsd,
      shippedUsd,
      perShippedTaskUsd: shipped > 0 ? shippedUsd / shipped : null,
    },
    gates,
  };
}

export function gateStatsReport(days: number, now = Date.now()): GateStatsReport {
  const bridgeMd = readBridgeMd();
  return computeGateStats(
    loadAllMetas(),
    (meta) => taskUsage(meta, bridgeMd).runs,
    { days, now },
  );
}
