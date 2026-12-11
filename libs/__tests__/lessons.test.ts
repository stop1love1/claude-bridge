import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Meta, Run } from "../meta";
import { BRIDGE_STATE_DIR } from "../paths";
import {
  decideLesson,
  firstErrorLine,
  listLearnedRules,
  loadLearnedRules,
  normalizeFailure,
  removeLearnedRule,
  similarity,
  suggestLessons,
} from "../lessons";
import { loadHouseRules } from "../houseRules";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const APP = "lessons-test-app";

function run(over: Partial<Run>): Run {
  return {
    sessionId: Math.random().toString(36).slice(2),
    role: "coder",
    repo: APP,
    status: "done",
    startedAt: "2026-12-10T10:00:00Z",
    endedAt: "2026-12-10T10:05:00Z",
    ...over,
  } as Run;
}

function meta(taskId: string, runs: Run[]): Meta {
  return { taskId, taskTitle: taskId, taskBody: "", runs } as unknown as Meta;
}

function verifyFail(output: string): Partial<Run> {
  return {
    verify: {
      passed: false,
      startedAt: "",
      endedAt: "",
      steps: [{ name: "typecheck", cmd: "npx tsc --noEmit", ok: false, exitCode: 2, durationMs: 1, output }],
    } as unknown as Run["verify"],
  };
}

function styleAlien(issue: string): Partial<Run> {
  return { styleCritic: { verdict: "alien", reason: "x", issues: [issue], durationMs: 1 } };
}

afterEach(() => {
  rmSync(join(BRIDGE_STATE_DIR, "lessons.json"), { force: true });
  rmSync(join(BRIDGE_STATE_DIR, "learned-rules"), { recursive: true, force: true });
});

describe("normalisation", () => {
  it("drops paths, numbers and quoted values", () => {
    expect(normalizeFailure(`src/a/b.ts(12,4): error TS2307: Cannot find module '@/x'`)).toBe(
      "error ts cannot find module",
    );
  });

  it("scores near-duplicates as similar and unrelated text as not", () => {
    const a = normalizeFailure("Uses raw fetch instead of the api client in components");
    const b = normalizeFailure("raw fetch used instead of api client");
    const c = normalizeFailure("missing migration for the new column");
    expect(similarity(a, b)).toBeGreaterThanOrEqual(0.6);
    expect(similarity(a, c)).toBeLessThan(0.2);
  });

  it("picks the line that carries the error", () => {
    expect(firstErrorLine("> tsc\n\nsrc/a.ts(1,1): error TS1005: ';' expected.\nFound 1 error")).toContain("TS1005");
  });
});

describe("suggestLessons", () => {
  it("suggests a rule once a failure repeats across 3 distinct tasks", () => {
    const metas = [
      meta("t1", [run(verifyFail("src/a.ts(3,1): error TS2307: Cannot find module './x'"))]),
      meta("t2", [run(verifyFail("src/b/c.ts(9,9): error TS2307: Cannot find module '../y'"))]),
      meta("t3", [run(verifyFail("lib/z.ts(1,2): error TS2307: Cannot find module 'z'"))]),
    ];
    const out = suggestLessons(metas, { now: NOW, decisions: { decisions: {} } });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ app: APP, gate: "verify", taskCount: 3 });
    expect(out[0].proposedRule).toContain("npx tsc --noEmit");
  });

  it("ignores repeats inside one task and old failures", () => {
    const metas = [
      meta("t1", [run(styleAlien("raw fetch instead of api client")), run(styleAlien("raw fetch instead of api client"))]),
      meta("t2", [run(styleAlien("raw fetch instead of api client"))]),
      meta("t3", [run({ ...styleAlien("raw fetch instead of api client"), endedAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:00Z" })]),
    ];
    expect(suggestLessons(metas, { now: NOW, decisions: { decisions: {} } })).toEqual([]);
  });

  it("does not mix apps or gates", () => {
    const metas = [
      meta("t1", [run(styleAlien("raw fetch instead of api client"))]),
      meta("t2", [run({ ...styleAlien("raw fetch instead of api client"), repo: "other" })]),
      meta("t3", [run({ semanticVerifier: { verdict: "broken", reason: "x", concerns: ["raw fetch instead of api client"], durationMs: 1 } })]),
    ];
    expect(suggestLessons(metas, { now: NOW, decisions: { decisions: {} } })).toEqual([]);
  });
});

describe("decisions and learned rules", () => {
  const metas = [
    meta("t1", [run(styleAlien("raw fetch instead of the api client"))]),
    meta("t2", [run(styleAlien("uses raw fetch instead of api client"))]),
    meta("t3", [run(styleAlien("raw fetch instead of api client wrapper"))]),
  ];

  it("accepting stores the rule bridge-side, feeds house rules, and hides the suggestion", () => {
    const [s] = suggestLessons(metas, { now: NOW });
    expect(s).toBeDefined();
    decideLesson(s, { status: "accepted", rule: "Use the api client, never raw fetch." });

    expect(loadLearnedRules(APP)).toBe("- Use the api client, never raw fetch.");
    expect(loadHouseRules(null, APP)).toContain("Use the api client, never raw fetch.");
    expect(loadHouseRules(null, "unrelated-app") ?? "").not.toContain("raw fetch");
    expect(suggestLessons(metas, { now: NOW })).toEqual([]);
    expect(listLearnedRules([APP, "x"])).toEqual([{ app: APP, rules: ["Use the api client, never raw fetch."] }]);

    expect(removeLearnedRule(APP, "Use the api client, never raw fetch.")).toBe(true);
    expect(listLearnedRules([APP])).toEqual([]);
    expect(removeLearnedRule(APP, "nope")).toBe(false);
  });

  it("dismissing hides the suggestion without writing a rule", () => {
    const [s] = suggestLessons(metas, { now: NOW });
    decideLesson(s, { status: "dismissed" });
    expect(suggestLessons(metas, { now: NOW })).toEqual([]);
    expect(loadLearnedRules(APP)).toBeNull();
  });
});
