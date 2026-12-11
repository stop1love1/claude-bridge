"use client";

import { useEffect, useRef, useState } from "react";
import type { TaskIntake } from "@/libs/client/types";
import type { CostEstimate } from "@/libs/costEstimate";
import { MarkdownText } from "./SessionLog/views";

/**
 * The planner's `plan.md` rendered with the same component map the session
 * log uses. The repo does not ship `@tailwindcss/typography`, so a bare
 * `prose` wrapper leaves GFM tables unstyled and lets a wide shortlist table
 * blow out the card; `MarkdownText` boxes tables in an `overflow-x-auto`
 * container with bordered, top-aligned cells.
 */
export function PlanMarkdown({ markdown }: { markdown: string }) {
  return (
    <div className="text-xs leading-relaxed min-w-0 overflow-hidden">
      <MarkdownText text={markdown} />
    </div>
  );
}

export function PlanReviewCard({
  taskId,
  intake,
  canApprove,
  onActed,
}: {
  taskId: string;
  intake: TaskIntake | null | undefined;
  canApprove: boolean;
  onActed?: () => void;
}) {
  const [planMd, setPlanMd] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<CostEstimate | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<string | null>(null);
  const status = intake?.status;
  const active = status === "planning" || status === "awaiting-approval" || status === "error";

  const lastFetchKey = useRef<string>("");
  useEffect(() => {
    if (!active) return;
    const key = `${taskId}:${status}:${intake?.questions?.length ?? 0}`;
    if (key === lastFetchKey.current) return;
    lastFetchKey.current = key;
    const ac = new AbortController();
    void (async () => {
      try {
        const r = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/plan`, { signal: ac.signal });
        if (!r.ok) return;
        const j = (await r.json()) as { planMarkdown: string | null; costEstimate?: CostEstimate | null };
        if (!ac.signal.aborted) {
          setPlanMd(j.planMarkdown);
          setEstimate(j.costEstimate ?? null);
        }
      } catch { }
    })();
    return () => ac.abort();
  }, [taskId, status, active, intake?.questions?.length]);

  if (!active) return null;

  async function act(action: "approve" | "request-changes" | "reject", note?: string) {
    setBusy(true);
    setActErr(null);
    try {
      const r = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/plan/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          note,
          answers: Object.entries(answers).map(([questionId, answer]) => ({ questionId, answer })),
        }),
      });
      if (!r.ok) {
        const j = (await r.json().catch(() => null)) as { reason?: string; error?: string } | null;
        setActErr(j?.reason ?? j?.error ?? `request failed (${r.status})`);
        return;
      }
      onActed?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 space-y-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        {status === "planning" && <span>🧭 Planning…</span>}
        {status === "awaiting-approval" && <span>⏳ Awaiting plan approval</span>}
        {status === "error" && <span>⚠️ Planning failed</span>}
      </div>

      {status === "planning" && (
        <p className="text-xs text-muted-foreground">Planner is running — the plan will appear here.</p>
      )}

      {intake?.summary && (
        <p className="text-xs text-muted-foreground italic">{intake.summary}</p>
      )}

      {status !== "planning" && planMd && <PlanMarkdown markdown={planMd} />}

      {status === "awaiting-approval" && estimate && <CostEstimateLine estimate={estimate} />}

      {status === "awaiting-approval" && (intake?.questions?.length ?? 0) > 0 && (
        <div className="space-y-2">
          {intake!.questions.map((q) => (
            <div key={q.id} className="text-xs">
              <div className="font-medium">{q.text}</div>
              {q.options && q.options.length > 0 && (
                <div className="text-[11px] text-muted-foreground">
                  Options: {q.options.join(" · ")}
                  {q.recommended ? ` — recommended: ${q.recommended}` : ""}
                </div>
              )}
              <input
                className="mt-1 w-full rounded border border-border bg-background px-2 py-1 text-xs"
                placeholder={q.recommended ? `Recommended: ${q.recommended}` : "Answer…"}
                value={answers[q.id] ?? ""}
                onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
              />
            </div>
          ))}
        </div>
      )}

      {canApprove ? (
        <div className="flex flex-wrap gap-2">
          {(status === "awaiting-approval" || status === "error") && (
            <button
              type="button"
              disabled={busy}
              onClick={() => act("approve")}
              className="rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              Approve &amp; code
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => act("request-changes", "operator requested changes")}
            className="rounded border border-border px-3 py-1 text-xs disabled:opacity-50"
          >
            Request changes…
          </button>
          {status === "awaiting-approval" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => act("reject")}
              className="rounded border border-red-500/40 px-3 py-1 text-xs text-red-500 disabled:opacity-50"
            >
              Reject
            </button>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Waiting for the project owner to approve the plan.</p>
      )}
      {actErr && <p className="text-xs text-red-500">{actErr}</p>}
    </div>
  );
}

function usd(n: number): string {
  return n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;
}

/** What approving is likely to spend, next to the limits it will run under. */
function CostEstimateLine({ estimate: e }: { estimate: CostEstimate }) {
  const limits: string[] = [];
  if (e.taskBudgetUsd !== null) limits.push(`task limit ${usd(e.taskBudgetUsd)}`);
  if (e.dailyRemainingUsd !== null) limits.push(`${usd(e.dailyRemainingUsd)} left today`);
  const tight =
    e.p90Usd !== null &&
    ((e.taskBudgetUsd !== null && e.p90Usd > e.taskBudgetUsd) ||
      (e.dailyRemainingUsd !== null && e.p90Usd > e.dailyRemainingUsd));
  if (e.medianUsd === null && limits.length === 0) return null;
  return (
    <p className={`text-[11px] ${tight ? "text-amber-500" : "text-muted-foreground"}`}>
      💰{" "}
      {e.medianUsd !== null && e.p90Usd !== null ? (
        <>
          Likely cost ~{usd(e.medianUsd)} (90% of past tasks under {usd(e.p90Usd)}), from {e.samples}{" "}
          shipped {e.basis === "app" ? "tasks on this app" : "tasks"}.
        </>
      ) : (
        <>Not enough shipped tasks yet to estimate cost.</>
      )}
      {limits.length > 0 && <> Runs under: {limits.join(" · ")}.</>}
      {tight && <> It may stop at the limit before finishing.</>}
    </p>
  );
}
