import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Meta, Run } from "./meta";
import { BRIDGE_STATE_DIR } from "./paths";

/**
 * Cross-task learning. When the same kind of gate failure keeps coming back
 * in one app — the same verify step failing the same way, the style critic
 * raising the same issue — it is cheaper to tell every future child up front
 * than to pay a retry each time. This module finds those patterns and turns
 * them into *suggested* house rules; the operator accepts (optionally
 * rewording), or dismisses. Nothing is applied without that click.
 *
 * Deterministic and local: word-set similarity, no model call.
 *
 * Accepted rules live bridge-side in `.bridge-state/learned-rules/<app>.md`,
 * not in the app repo: a file the bridge writes into the app's tree would
 * show up in the next run's diff and trip the claim gate.
 */

export type LessonGate = "verify" | "preflight" | "claim" | "style" | "semantic";

export interface LessonSuggestion {
  id: string;
  app: string;
  gate: LessonGate;
  /** Distinct tasks the pattern appeared in, inside the window. */
  taskCount: number;
  taskIds: string[];
  /** A representative failure message, verbatim (trimmed). */
  example: string;
  /** Normalised text used for similarity matching. */
  signature: string;
  proposedRule: string;
  lastSeenAt: string;
}

export interface LessonDecision {
  status: "accepted" | "dismissed";
  app: string;
  gate: LessonGate;
  signature: string;
  rule?: string;
  at: string;
}

interface LessonsFile {
  decisions: Record<string, LessonDecision>;
}

export const LESSON_MIN_TASKS = 3;
export const LESSON_WINDOW_DAYS = 60;
const SIMILARITY = 0.6;
const MAX_EXAMPLE = 240;
const MAX_RULE = 400;

interface Failure {
  app: string;
  gate: LessonGate;
  taskId: string;
  text: string;
  /** For verify: the command that failed, used in the rule. */
  cmd?: string;
  at: string;
}

// ── normalisation ────────────────────────────────────────────────────────

const STOP = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was",
  "be", "it", "this", "that", "with", "not", "no", "but", "as", "at", "by", "from",
]);

/** Strip what varies between occurrences of "the same" failure. */
export function normalizeFailure(text: string): string {
  return text
    .toLowerCase()
    .replace(/`[^`]*`/g, " ")
    .replace(/(['"])(?:(?!\1).){0,200}\1/g, " ")
    .replace(/(?:[a-z]:)?[\w.-]*[\\/][\w./\\-]+/g, " ") // paths
    .replace(/\b0x[0-9a-f]+\b|\b\d+(?:\.\d+)?\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function words(sig: string): Set<string> {
  return new Set(sig.split(" ").filter((w) => w.length > 2 && !STOP.has(w)));
}

export function similarity(a: string, b: string): number {
  const A = words(a);
  const B = words(b);
  if (A.size === 0 || B.size === 0) return a === b ? 1 : 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** The first line of tool output that looks like the actual error. */
export function firstErrorLine(output: string): string {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /\berror\b|\bfail(?:ed|ure)?\b|✗|×|cannot|not found|expected/i.test(l));
  return (hit ?? lines[0] ?? "").slice(0, MAX_EXAMPLE);
}

// ── collection ───────────────────────────────────────────────────────────

function failuresOfRun(app: string, taskId: string, run: Run): Failure[] {
  const at = run.endedAt ?? run.startedAt ?? "";
  const out: Failure[] = [];
  if (run.verify && !run.verify.passed) {
    const step = run.verify.steps.find((s) => !s.ok);
    if (step) {
      const line = firstErrorLine(step.output);
      out.push({ app, gate: "verify", taskId, at, cmd: step.cmd, text: `${step.name}: ${line || `exit ${step.exitCode}`}` });
    }
  }
  const v = run.verifier;
  if (v && (v.verdict === "drift" || v.verdict === "broken")) {
    out.push({ app, gate: v.reason.startsWith("preflight") ? "preflight" : "claim", taskId, at, text: v.reason });
  }
  const sc = run.styleCritic;
  if (sc && (sc.verdict === "alien" || sc.verdict === "drift")) {
    const items = sc.issues.length ? sc.issues : [sc.reason];
    for (const i of items) out.push({ app, gate: "style", taskId, at, text: i });
  }
  const sv = run.semanticVerifier;
  if (sv && (sv.verdict === "broken" || sv.verdict === "drift")) {
    const items = sv.concerns.length ? sv.concerns : [sv.reason];
    for (const c of items) out.push({ app, gate: "semantic", taskId, at, text: c });
  }
  return out.filter((f) => f.text.trim().length > 0);
}

export function collectFailures(metas: Meta[], opts: { now?: number; days?: number } = {}): Failure[] {
  const now = opts.now ?? Date.now();
  const since = now - (opts.days ?? LESSON_WINDOW_DAYS) * 86_400_000;
  const out: Failure[] = [];
  for (const meta of metas) {
    for (const run of meta.runs) {
      if (!run.repo || run.role === "coordinator") continue;
      const t = Date.parse(run.endedAt ?? run.startedAt ?? "");
      if (!Number.isFinite(t) || t < since) continue;
      out.push(...failuresOfRun(run.repo, meta.taskId, run));
    }
  }
  return out;
}

// ── clustering ───────────────────────────────────────────────────────────

interface Cluster {
  app: string;
  gate: LessonGate;
  signature: string;
  members: Failure[];
}

export function clusterFailures(failures: Failure[]): Cluster[] {
  const clusters: Cluster[] = [];
  // Oldest first, so a cluster's signature (its first member) stays put as
  // newer occurrences arrive — the suggestion id is derived from it.
  const sorted = [...failures].sort((a, b) => a.at.localeCompare(b.at));
  for (const f of sorted) {
    const sig = normalizeFailure(f.text);
    if (!sig) continue;
    const home = clusters.find(
      (c) => c.app === f.app && c.gate === f.gate && similarity(c.signature, sig) >= SIMILARITY,
    );
    if (home) home.members.push(f);
    else clusters.push({ app: f.app, gate: f.gate, signature: sig, members: [f] });
  }
  return clusters;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export function proposeRule(gate: LessonGate, example: string, n: number, cmd?: string): string {
  const ex = clip(example, 160);
  switch (gate) {
    case "verify":
      return clip(
        `Before you finish, run \`${cmd ?? "the verify commands"}\` yourself and fix what it reports — it failed in ${n} recent tasks, most often with: ${ex}`,
        MAX_RULE,
      );
    case "preflight":
      return `Read the files you are about to change, and their callers, before the first edit — preflight blocked ${n} recent tasks (${ex}).`;
    case "claim":
      return `In your report, list exactly the files you changed — no more, no fewer — and do not leave stray edits behind. The claim check flagged ${n} recent tasks (${ex}).`;
    case "style":
      return clip(`${ex} — the style critic raised this in ${n} recent tasks.`, MAX_RULE);
    case "semantic":
      return clip(`Before finishing, check: ${ex} — the semantic verifier raised this in ${n} recent tasks.`, MAX_RULE);
  }
}

function idOf(app: string, gate: string, signature: string): string {
  return createHash("sha256").update(`${app}\0${gate}\0${signature}`).digest("hex").slice(0, 12);
}

// ── decisions ────────────────────────────────────────────────────────────

function lessonsPath(): string {
  return join(BRIDGE_STATE_DIR, "lessons.json");
}

export function learnedRulesPath(app: string): string {
  return join(BRIDGE_STATE_DIR, "learned-rules", `${app.replace(/[^\w.-]/g, "_")}.md`);
}

function readLessons(): LessonsFile {
  try {
    const raw = JSON.parse(readFileSync(lessonsPath(), "utf8")) as Partial<LessonsFile>;
    return { decisions: raw.decisions && typeof raw.decisions === "object" ? raw.decisions : {} };
  } catch {
    return { decisions: {} };
  }
}

function writeLessons(f: LessonsFile): void {
  mkdirSync(BRIDGE_STATE_DIR, { recursive: true });
  writeFileSync(lessonsPath(), JSON.stringify(f, null, 2));
}

function alreadyDecided(f: LessonsFile, c: Pick<Cluster, "app" | "gate" | "signature">): boolean {
  return Object.values(f.decisions).some(
    (d) => d.app === c.app && d.gate === c.gate && similarity(d.signature, c.signature) >= SIMILARITY,
  );
}

export function suggestLessons(
  metas: Meta[],
  opts: { now?: number; days?: number; minTasks?: number; decisions?: LessonsFile } = {},
): LessonSuggestion[] {
  const decisions = opts.decisions ?? readLessons();
  const minTasks = opts.minTasks ?? LESSON_MIN_TASKS;
  const out: LessonSuggestion[] = [];
  for (const c of clusterFailures(collectFailures(metas, opts))) {
    const taskIds = [...new Set(c.members.map((m) => m.taskId))];
    if (taskIds.length < minTasks) continue;
    if (alreadyDecided(decisions, c)) continue;
    const latest = c.members[c.members.length - 1];
    const cmd = [...c.members].reverse().find((m) => m.cmd)?.cmd;
    out.push({
      id: idOf(c.app, c.gate, c.signature),
      app: c.app,
      gate: c.gate,
      taskCount: taskIds.length,
      taskIds,
      example: clip(latest.text, MAX_EXAMPLE),
      signature: c.signature,
      proposedRule: proposeRule(c.gate, latest.text, taskIds.length, cmd),
      lastSeenAt: latest.at,
    });
  }
  return out.sort((a, b) => b.taskCount - a.taskCount || b.lastSeenAt.localeCompare(a.lastSeenAt));
}

/** Record the operator's decision. Accepting appends the rule bridge-side. */
export function decideLesson(
  suggestion: Pick<LessonSuggestion, "id" | "app" | "gate" | "signature">,
  decision: { status: "accepted"; rule: string } | { status: "dismissed" },
  now: Date = new Date(),
): LessonDecision {
  const f = readLessons();
  const rule = decision.status === "accepted" ? clip(decision.rule, MAX_RULE) : undefined;
  const d: LessonDecision = {
    status: decision.status,
    app: suggestion.app,
    gate: suggestion.gate,
    signature: suggestion.signature,
    ...(rule ? { rule } : {}),
    at: now.toISOString(),
  };
  f.decisions[suggestion.id] = d;
  writeLessons(f);
  if (rule) {
    const path = learnedRulesPath(suggestion.app);
    mkdirSync(join(BRIDGE_STATE_DIR, "learned-rules"), { recursive: true });
    const prev = existsSync(path) ? readFileSync(path, "utf8").trimEnd() : "";
    writeFileSync(path, `${prev ? `${prev}\n` : ""}- ${rule}\n`);
  }
  return d;
}

export function loadLearnedRules(app: string | null | undefined): string | null {
  if (!app) return null;
  try {
    const text = readFileSync(learnedRulesPath(app), "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

/** Accepted rules per app, one entry per `- ` line of the bridge-side file. */
export function listLearnedRules(apps: string[]): Array<{ app: string; rules: string[] }> {
  return apps
    .map((app) => ({
      app,
      rules: (loadLearnedRules(app) ?? "")
        .split("\n")
        .filter((l) => l.startsWith("- "))
        .map((l) => l.slice(2)),
    }))
    .filter((x) => x.rules.length > 0);
}

/** Drop one accepted rule by its exact text. Returns false if not found. */
export function removeLearnedRule(app: string, rule: string): boolean {
  const path = learnedRulesPath(app);
  if (!existsSync(path)) return false;
  const lines = readFileSync(path, "utf8").split("\n");
  const idx = lines.indexOf(`- ${rule}`);
  if (idx < 0) return false;
  lines.splice(idx, 1);
  writeFileSync(path, lines.join("\n"));
  return true;
}

export function _lessonsFileForTests(): LessonsFile {
  return readLessons();
}
