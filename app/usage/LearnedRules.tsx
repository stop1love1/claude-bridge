"use client";

import { useCallback, useEffect, useState } from "react";
import { Lightbulb } from "lucide-react";
import { api } from "@/libs/client/api";
import type { LessonSuggestion } from "@/libs/lessons";
import { useToast } from "@/app/_components/Toasts";

const GATE_LABEL: Record<LessonSuggestion["gate"], string> = {
  verify: "Verify",
  preflight: "Preflight",
  claim: "Claim vs diff",
  style: "Style critic",
  semantic: "Semantic",
};

/**
 * House rules suggested from gate failures that keep coming back in one app.
 * Accepting (optionally after rewording) adds the rule to every future
 * child's and critic's house rules for that app.
 */
export function LearnedRules() {
  const toast = useToast();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.lessons>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    api.lessons()
      .then((d) => { setData(d); setError(null); })
      .catch((e: unknown) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);

  const act = async (key: string, body: Parameters<typeof api.decideLesson>[0], done: string) => {
    setBusy(key);
    try {
      await api.decideLesson(body);
      toast("success", done);
      load();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="rounded-md border border-border bg-card p-3">
      <div className="flex items-center gap-2 mb-1">
        <Lightbulb size={14} className="text-primary shrink-0" />
        <h3 className="text-[12.5px] font-semibold flex-1">Learned house rules</h3>
      </div>
      <p className="text-[11px] text-muted-foreground mb-2">
        When the same gate failure blocks 3 or more tasks in one app (last 60 days), the bridge
        suggests a rule. Accepted rules go into that app&apos;s house rules for every future agent.
      </p>

      {error && <p className="text-[11px] text-destructive">{error}</p>}
      {!data && !error && <p className="text-[11px] text-muted-foreground italic">Loading…</p>}

      {data && data.suggestions.length === 0 && (
        <p className="text-[11px] text-muted-foreground italic">No repeated failures to learn from right now.</p>
      )}

      {data?.suggestions.map((s) => {
        const draft = drafts[s.id] ?? s.proposedRule;
        return (
          <div key={s.id} className="rounded-md border border-border p-2 mb-2 grid gap-1.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="font-medium">{s.app}</span>
              <span className="text-muted-foreground">· {GATE_LABEL[s.gate]}</span>
              <span className="text-muted-foreground" title={s.taskIds.join(", ")}>
                · {s.taskCount} tasks
              </span>
            </div>
            <p className="text-[10.5px] font-mono text-muted-foreground break-words">{s.example}</p>
            <textarea
              value={draft}
              onChange={(e) => setDrafts((d) => ({ ...d, [s.id]: e.target.value.replace(/\n/g, " ") }))}
              rows={2}
              aria-label="Rule text"
              className="w-full rounded border border-input bg-background px-2 py-1 text-[11.5px]"
            />
            <div className="flex gap-2 justify-end">
              <button
                disabled={busy === s.id}
                onClick={() => act(s.id, { id: s.id, action: "dismiss" }, "Dismissed")}
                className="px-2 py-0.5 rounded border border-border text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                Dismiss
              </button>
              <button
                disabled={busy === s.id || !draft.trim()}
                onClick={() => act(s.id, { id: s.id, action: "accept", rule: draft }, `Rule added to ${s.app}`)}
                className="px-2 py-0.5 rounded border border-primary bg-primary text-primary-foreground text-[11px] disabled:opacity-50"
              >
                Add rule
              </button>
            </div>
          </div>
        );
      })}

      {data && data.accepted.length > 0 && (
        <div className="mt-2 grid gap-2">
          {data.accepted.map((a) => (
            <div key={a.app}>
              <div className="text-[11px] font-medium mb-1">{a.app} — active rules</div>
              <ul className="grid gap-1">
                {a.rules.map((r) => (
                  <li key={r} className="flex items-start gap-2 text-[11px]">
                    <span className="flex-1">{r}</span>
                    <button
                      disabled={busy === r}
                      onClick={() => act(r, { action: "remove", app: a.app, rule: r }, "Rule removed")}
                      className="text-muted-foreground hover:text-destructive text-[10.5px] disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
