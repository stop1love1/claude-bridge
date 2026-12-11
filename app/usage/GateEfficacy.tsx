"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { api } from "@/libs/client/api";
import type { GateStat, GateStatsReport } from "@/libs/gateStats";

const WINDOWS = [7, 30, 90] as const;

const GATE_LABEL: Record<GateStat["gate"], string> = {
  verify: "Verify (test/lint/build)",
  preflight: "Preflight",
  claim: "Claim vs diff",
  contract: "API contract (cross-repo)",
  style: "Style critic",
  semantic: "Semantic",
};

function usd(n: number): string {
  if (n === 0) return "$0";
  return n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";
}

function secs(ms: number): string {
  if (!ms) return "—";
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m`;
}

/**
 * Per-gate efficacy: is each gate catching real problems, how often a retry
 * fixes what it caught, and what it costs. "Shipped anyway" counts blocks the
 * operator overrode by shipping — the best available hint of a false positive.
 */
export function GateEfficacy() {
  const [days, setDays] = useState<number>(30);
  const [report, setReport] = useState<GateStatsReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.gateStats(days)
      .then((r) => { if (!cancelled) { setReport(r); setError(null); } })
      .catch((e: unknown) => { if (!cancelled) setError((e as Error).message); });
    return () => { cancelled = true; };
  }, [days]);

  return (
    <section className="rounded-md border border-border bg-card p-3">
      <div className="flex items-center gap-2 mb-2">
        <ShieldCheck size={14} className="text-primary shrink-0" />
        <h3 className="text-[12.5px] font-semibold flex-1">Gate efficacy</h3>
        <div className="flex gap-1" role="group" aria-label="Time window">
          {WINDOWS.map((d) => (
            <button
              key={d}
              onClick={() => setDays(d)}
              aria-pressed={days === d}
              className={`px-1.5 py-0.5 rounded text-[10.5px] border ${
                days === d ? "border-primary text-foreground" : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-[11px] text-destructive">{error}</p>}
      {!report && !error && <p className="text-[11px] text-muted-foreground italic">Loading…</p>}

      {report && (
        <>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3 text-[11px]">
            <Summary label="Tasks" value={String(report.tasks.total)} hint={`${report.tasks.shipped} shipped · ${report.tasks.blocked} blocked`} />
            <Summary label="Est. spend" value={usd(report.cost.totalUsd)} hint="all runs in the window" />
            <Summary
              label="Per shipped task"
              value={report.cost.perShippedTaskUsd === null ? "—" : usd(report.cost.perShippedTaskUsd)}
              hint="every run of the task, retries and gates included"
            />
            <Summary label="Spent on gates" value={usd(report.cost.gatesUsd)} hint={pct(report.cost.gatesUsd, report.cost.totalUsd) + " of spend"} />
          </dl>

          {report.tasks.total === 0 ? (
            <p className="text-[11px] text-muted-foreground italic">No tasks in the last {report.days} days.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] tabular-nums">
                <thead className="text-muted-foreground">
                  <tr className="text-left">
                    <th className="font-medium py-1 pr-2">Gate</th>
                    <th className="font-medium py-1 px-2 text-right">Runs</th>
                    <th className="font-medium py-1 px-2 text-right" title="Share of evaluated runs the gate blocked">Blocked</th>
                    <th className="font-medium py-1 px-2 text-right" title="Blocks whose automatic retry then passed this gate">Retry fixed</th>
                    <th className="font-medium py-1 px-2 text-right" title="Blocks with no retry left on tasks you shipped anyway — possible false positives">Shipped anyway</th>
                    <th className="font-medium py-1 px-2 text-right" title="Skipped or crashed: the gate did not decide">No verdict</th>
                    <th className="font-medium py-1 px-2 text-right">Avg time</th>
                    <th className="font-medium py-1 pl-2 text-right">Est. cost</th>
                  </tr>
                </thead>
                <tbody>
                  {report.gates.map((g) => (
                    <tr key={g.gate} className="border-t border-border">
                      <td className="py-1 pr-2">{GATE_LABEL[g.gate]}</td>
                      <td className="py-1 px-2 text-right">{g.evaluated || "—"}</td>
                      <td className="py-1 px-2 text-right">
                        {g.evaluated ? `${g.blocked} (${pct(g.blocked, g.evaluated)})` : "—"}
                      </td>
                      <td className="py-1 px-2 text-right">
                        {g.retriesScheduled ? `${g.retriesRecovered}/${g.retriesScheduled}` : "—"}
                      </td>
                      <td className={`py-1 px-2 text-right ${g.overriddenByOperator ? "text-warning" : ""}`}>
                        {g.blocked ? g.overriddenByOperator : "—"}
                      </td>
                      <td className="py-1 px-2 text-right">{g.skipped + g.crashed || "—"}</td>
                      <td className="py-1 px-2 text-right">{secs(g.avgDurationMs)}</td>
                      <td className="py-1 pl-2 text-right">{g.costUsd ? usd(g.costUsd) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-2 text-[10.5px] text-muted-foreground">
            Costs are estimates from list prices per model, not your bill.
          </p>
        </>
      )}
    </section>
  );
}

function Summary({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded border border-border px-2 py-1.5" title={hint}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-[13px] font-semibold text-foreground">{value}</dd>
      <dd className="text-[10px] text-fg-dim truncate">{hint}</dd>
    </div>
  );
}
