import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  autoApproveEnv,
  buildCoordinatorArgs,
  buildFreeSessionArgs,
  buildResumeArgs,
  denyTaskToolNames,
  resolveEffort,
  sessionLabel,
} from "../spawn";
import { ULTRACODE_DIRECTIVE, withUltracodeDirective } from "../systemPrompt";
import { appendRun, createMeta, readMeta, updateRun } from "../meta";

describe("buildCoordinatorArgs", () => {
  it("pins the session-id and ends with -p (prompt is piped via stdin)", () => {
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_20260424_001", prompt: "Do the thing." },
      sessionId,
    );
    expect(args[0]).toBe("--session-id");
    expect(args[1]).toBe(sessionId);
    expect(args[args.length - 1]).toBe("-p");
  });

  it("requests stream-json output so stdout carries token deltas", () => {
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "" },
      "id",
    );
    expect(args).toContain("--output-format");
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args).toContain("--verbose");
    expect(args).toContain("--include-partial-messages");
  });

  it("emits no model / effort / permission-mode flag when settings absent", () => {
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "" },
      "id",
    );
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--effort");
    expect(args).not.toContain("--permission-mode");
  });

  it("forwards valid settings as flags", () => {
    const args = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        settings: { mode: "acceptEdits", effort: "high", model: "opus" },
      },
      "id",
    );
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("opus");
  });

  it("rejects invalid settings values silently", () => {
    const args = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        // @ts-expect-error — explicitly testing runtime rejection
        settings: { mode: "rm -rf /", effort: "ULTRA", model: "../etc/passwd" },
      },
      "id",
    );
    expect(args).not.toContain("--permission-mode");
    expect(args).not.toContain("--effort");
    expect(args).not.toContain("--model");
  });

  it("emits --disallowed-tools when settings.disallowedTools is set", () => {
    const args = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        settings: { mode: "bypassPermissions", disallowedTools: ["Task"] },
      },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("Task");
  });

  it("filters disallowedTools entries that don't match the tool-name charset", () => {
    const args = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        settings: {
          disallowedTools: ["Task", "rm -rf /", "", "Bash(git *)", "--inject-flag"],
        },
      },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args.slice(idx + 1, idx + 3)).toEqual(["Task", "Bash(git *)"]);
    expect(args).not.toContain("rm -rf /");
    expect(args).not.toContain("--inject-flag");
  });

  it("emits no --disallowed-tools when the array is empty or all entries are invalid", () => {
    const a = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "", settings: { disallowedTools: [] } },
      "id",
    );
    expect(a).not.toContain("--disallowed-tools");
    const b = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        settings: { disallowedTools: ["", "rm -rf", "--evil"] },
      },
      "id",
    );
    expect(b).not.toContain("--disallowed-tools");
  });

  it.each([
    "default",
    "acceptEdits",
    "plan",
    "auto",
    "bypassPermissions",
    "dontAsk",
  ] as const)("forwards the valid permission mode %s", (mode) => {
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "", settings: { mode } },
      "id",
    );
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe(mode);
  });

  it.each(["low", "medium", "high", "xhigh", "max"] as const)(
    "forwards the valid effort %s",
    (effort) => {
      const args = buildCoordinatorArgs(
        { role: "coordinator", taskId: "t_x", prompt: "", settings: { effort } },
        "id",
      );
      expect(args).toContain("--effort");
      expect(args[args.indexOf("--effort") + 1]).toBe(effort);
    },
  );

  it("resolves the ultracode tier to --effort xhigh, never --effort ultracode", () => {
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "", settings: { effort: "ultracode" } },
      "id",
    );
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort") + 1]).toBe("xhigh");
    expect(args).not.toContain("ultracode");
  });

  it("rejects model strings that contain shell or path traversal characters", () => {
    const reject = ["opus 4", "../etc/passwd", "model;rm -rf /", "model$(whoami)", ""];
    for (const model of reject) {
      const args = buildCoordinatorArgs(
        { role: "coordinator", taskId: "t_x", prompt: "", settings: { model } },
        "id",
      );
      expect(args, `model=${JSON.stringify(model)} should be rejected`).not.toContain("--model");
    }
  });

  it("accepts model strings within the allowed charset", () => {
    for (const model of ["opus", "claude-3.5-sonnet", "gpt-4_turbo", "model-2024.07"]) {
      const args = buildCoordinatorArgs(
        { role: "coordinator", taskId: "t_x", prompt: "", settings: { model } },
        "id",
      );
      expect(args).toContain("--model");
      expect(args[args.indexOf("--model") + 1]).toBe(model);
    }
  });

  it("threads a settings file path through --settings before the streaming flags", () => {
    const args = buildCoordinatorArgs(
      {
        role: "coordinator",
        taskId: "t_x",
        prompt: "",
        settingsPath: "/tmp/sess.json",
      },
      "id",
    );
    const idx = args.indexOf("--settings");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("/tmp/sess.json");
    expect(idx).toBeLessThan(args.indexOf("--output-format"));
  });

  it("omits --settings when settingsPath is absent", () => {
    const args = buildCoordinatorArgs(
      { role: "coordinator", taskId: "t_x", prompt: "" },
      "id",
    );
    expect(args).not.toContain("--settings");
  });
});

describe("buildFreeSessionArgs — terminality (Task 28 follow-up)", () => {
  it("emits --disallowed-tools Task when denyTaskToolNames() is passed", () => {
    const args = buildFreeSessionArgs(
      { settings: { mode: "bypassPermissions", disallowedTools: denyTaskToolNames() } },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("Task");
  });

  it("the token immediately after the deny list is a flag, never a bare positional prompt", () => {
    const args = buildFreeSessionArgs(
      { settings: { mode: "bypassPermissions", disallowedTools: denyTaskToolNames() } },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    const afterDenyList = args[idx + 2];
    expect(afterDenyList).toBeDefined();
    expect(afterDenyList.startsWith("-")).toBe(true);
  });

  it("ends with the bare -p flag (prompt is piped via stdin, never positional)", () => {
    const args = buildFreeSessionArgs(
      { settings: { disallowedTools: denyTaskToolNames() } },
      "id",
    );
    expect(args[args.length - 1]).toBe("-p");
  });
});

describe("buildResumeArgs — terminality (Task 28 follow-up)", () => {
  it("emits --disallowed-tools Task when denyTaskToolNames() is passed", () => {
    const args = buildResumeArgs(
      { settings: { mode: "bypassPermissions", disallowedTools: denyTaskToolNames() } },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("Task");
  });

  it("the token immediately after the deny list is a flag, never a bare positional prompt", () => {
    const args = buildResumeArgs(
      { settings: { mode: "bypassPermissions", disallowedTools: denyTaskToolNames() } },
      "id",
    );
    const idx = args.indexOf("--disallowed-tools");
    expect(idx).toBeGreaterThanOrEqual(0);
    const afterDenyList = args[idx + 2];
    expect(afterDenyList).toBeDefined();
    expect(afterDenyList.startsWith("-")).toBe(true);
  });

  it("nothing in the message/prompt path can reach argv here — resumeClaude pipes it via stdin, never appends it after buildResumeArgs's output", () => {
    const args = buildResumeArgs(
      { settings: { disallowedTools: denyTaskToolNames() } },
      "id",
    );
    expect(args[args.length - 1]).toBe("--include-partial-messages");
  });
});

// Model pinning threads a `settings.model` down every dispatch path. The
// contract that matters most is the *absence* case: a bridge.json with no
// `roleModels`, a task with no `taskModel`, and a request with no `model` must
// produce exactly the argv it produced before pinning existed — no `--model`.
describe("--model is opt-in on every dispatch path", () => {
  const builders = [
    ["buildCoordinatorArgs", (settings?: Parameters<typeof buildFreeSessionArgs>[0]["settings"]) =>
      buildCoordinatorArgs({ role: "coder", taskId: "t_x", prompt: "", settings }, "id")],
    ["buildFreeSessionArgs", (settings?: Parameters<typeof buildFreeSessionArgs>[0]["settings"]) =>
      buildFreeSessionArgs({ settings }, "id")],
    ["buildResumeArgs", (settings?: Parameters<typeof buildResumeArgs>[0]["settings"]) =>
      buildResumeArgs({ settings }, "id")],
  ] as const;

  it.each(builders)("%s emits no --model when settings are absent entirely", (_name, build) => {
    expect(build(undefined)).not.toContain("--model");
  });

  it.each(builders)(
    "%s emits no --model when settings carry mode/effort/deny-list but no model",
    (_name, build) => {
      const args = build({
        mode: "bypassPermissions",
        effort: "high",
        disallowedTools: denyTaskToolNames(),
      });
      expect(args).not.toContain("--model");
    },
  );

  it.each(builders)("%s emits no --model when the resolved model is undefined", (_name, build) => {
    // This is literally what the dispatch sites pass: `model: resolveModelForRun(...)`,
    // which is `undefined` whenever no source pinned one.
    const args = build({ mode: "bypassPermissions", model: undefined });
    expect(args).not.toContain("--model");
  });

  it.each(builders)("%s forwards a pinned model exactly once, as a flag pair", (_name, build) => {
    const args = build({ mode: "bypassPermissions", model: "claude-opus-5" });
    expect(args.filter((a) => a === "--model")).toHaveLength(1);
    expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5");
  });

  it.each(builders)("%s drops a model that fails the shared charset guard", (_name, build) => {
    for (const model of ["opus 5", "../etc/passwd", "m;rm -rf /", "--dangerously-skip", ""]) {
      expect(build({ model }), `model=${JSON.stringify(model)}`).not.toContain("--model");
    }
  });
});

describe("appendRun-before-spawn (H4)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "spawn-h4-"));
  });

  const HEADER = {
    taskId: "t_20260424_h4",
    taskTitle: "agents H4",
    taskBody: "exercise spawn-failure path",
    taskStatus: "todo" as const,
    taskSection: "TODO" as const,
    taskChecked: false,
    createdAt: "2026-04-24T10:00:00Z",
  };

  const SESSION_ID = "h4-failed-session";

  async function fakeRouteFlow(opts: { spawnThrows: boolean }) {
    await appendRun(tmp, {
      sessionId: SESSION_ID,
      role: "coder",
      repo: "fake-repo",
      status: "queued",
      startedAt: null,
      endedAt: null,
      parentSessionId: null,
    });

    try {
      if (opts.spawnThrows) {
        throw new Error("ENOENT: claude binary not on PATH");
      }
      await updateRun(tmp, SESSION_ID, {
        status: "running",
        startedAt: "2026-04-24T10:00:01Z",
      });
      return { ok: true as const };
    } catch (err) {
      await updateRun(tmp, SESSION_ID, {
        status: "failed",
        endedAt: "2026-04-24T10:00:01Z",
      });
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  }

  it("records run as failed when spawn throws — no orphan window", async () => {
    createMeta(tmp, HEADER);
    const result = await fakeRouteFlow({ spawnThrows: true });
    expect(result.ok).toBe(false);

    const meta = readMeta(tmp);
    expect(meta).not.toBeNull();
    expect(meta!.runs).toHaveLength(1);
    const run = meta!.runs[0];
    expect(run.sessionId).toBe(SESSION_ID);
    expect(run.status).toBe("failed");
    expect(run.endedAt).toBe("2026-04-24T10:00:01Z");
    expect(run.startedAt).toBeNull();
  });

  it("promotes queued → running on successful spawn", async () => {
    createMeta(tmp, HEADER);
    const result = await fakeRouteFlow({ spawnThrows: false });
    expect(result.ok).toBe(true);

    const meta = readMeta(tmp);
    const run = meta!.runs[0];
    expect(run.status).toBe("running");
    expect(run.startedAt).toBe("2026-04-24T10:00:01Z");
    expect(run.endedAt).toBeNull();
  });
});

describe("autoApproveEnv (CRIT-1)", () => {
  it("returns BRIDGE_AUTO_APPROVE=1 only for bypassPermissions", () => {
    expect(autoApproveEnv({ mode: "bypassPermissions" })).toEqual({
      BRIDGE_AUTO_APPROVE: "1",
    });
  });

  it("returns empty for every interactive mode (popup must fire)", () => {
    expect(autoApproveEnv({ mode: "default" })).toEqual({});
    expect(autoApproveEnv({ mode: "acceptEdits" })).toEqual({});
    expect(autoApproveEnv({ mode: "plan" })).toEqual({});
    expect(autoApproveEnv({ mode: "auto" })).toEqual({});
    expect(autoApproveEnv({ mode: "dontAsk" })).toEqual({});
  });

  it("returns empty when settings or mode is absent", () => {
    expect(autoApproveEnv(undefined)).toEqual({});
    expect(autoApproveEnv({})).toEqual({});
  });
});

describe("resolveEffort", () => {
  it.each(["low", "medium", "high", "xhigh", "max"] as const)(
    "passes the real CLI level %s through unchanged, ultracode off",
    (e) => {
      expect(resolveEffort(e)).toEqual({ cliEffort: e, ultracode: false });
    },
  );

  it("maps ultracode → { cliEffort: 'xhigh', ultracode: true }", () => {
    expect(resolveEffort("ultracode")).toEqual({ cliEffort: "xhigh", ultracode: true });
  });

  it("treats undefined / unknown values as no-effort, ultracode off", () => {
    expect(resolveEffort(undefined)).toEqual({ ultracode: false });
    // @ts-expect-error — runtime rejection of an out-of-band value
    expect(resolveEffort("ULTRA")).toEqual({ ultracode: false });
  });
});

describe("withUltracodeDirective", () => {
  it("returns the base file unchanged when ultracode is off", () => {
    expect(withUltracodeDirective(undefined, false)).toBeUndefined();
    expect(withUltracodeDirective("/tmp/base.txt", false)).toBe("/tmp/base.txt");
  });

  it("writes a directive-only file when ultracode is on and there is no base", () => {
    const path = withUltracodeDirective(undefined, true);
    expect(path).toBeTruthy();
    const content = readFileSync(path!, "utf8");
    expect(content).toContain("<bridge-ultracode>");
    expect(content).toBe(ULTRACODE_DIRECTIVE);
  });
});

describe("budget / fallback / json-schema flags", () => {
  const ENV_KEYS = ["BRIDGE_CHILD_MAX_BUDGET_USD", "BRIDGE_FALLBACK_MODEL"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    return () => {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    };
  });

  const flagValue = (args: string[], flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };

  it("adds none of them by default", () => {
    const args = buildFreeSessionArgs({ settings: { mode: "bypassPermissions" } }, "id");
    expect(args).not.toContain("--max-budget-usd");
    expect(args).not.toContain("--fallback-model");
    expect(args).not.toContain("--json-schema");
  });

  it("applies the env budget only to bypassPermissions spawns", () => {
    process.env.BRIDGE_CHILD_MAX_BUDGET_USD = "2.5";
    const headless = buildFreeSessionArgs({ settings: { mode: "bypassPermissions" } }, "id");
    const attended = buildFreeSessionArgs({ settings: { mode: "default" } }, "id");
    expect(flagValue(headless, "--max-budget-usd")).toBe("2.5");
    expect(attended).not.toContain("--max-budget-usd");
  });

  it("an explicit maxBudgetUsd wins over the env and works in any mode", () => {
    process.env.BRIDGE_CHILD_MAX_BUDGET_USD = "2.5";
    const args = buildFreeSessionArgs({ settings: { mode: "default", maxBudgetUsd: 1 } }, "id");
    expect(flagValue(args, "--max-budget-usd")).toBe("1");
  });

  it("ignores a budget that is not a positive number", () => {
    process.env.BRIDGE_CHILD_MAX_BUDGET_USD = "abc";
    const args = buildFreeSessionArgs({ settings: { mode: "bypassPermissions", maxBudgetUsd: 0 } }, "id");
    expect(args).not.toContain("--max-budget-usd");
  });

  it("passes the env fallback model unless it equals the main model or is invalid", () => {
    process.env.BRIDGE_FALLBACK_MODEL = "sonnet";
    expect(flagValue(buildFreeSessionArgs({ settings: { model: "opus" } }, "id"), "--fallback-model")).toBe("sonnet");
    expect(buildFreeSessionArgs({ settings: { model: "sonnet" } }, "id")).not.toContain("--fallback-model");
    process.env.BRIDGE_FALLBACK_MODEL = "bad model; rm";
    expect(buildFreeSessionArgs({ settings: {} }, "id")).not.toContain("--fallback-model");
  });

  it("serializes jsonSchema into --json-schema", () => {
    const schema = { type: "object", required: ["verdict"] };
    const args = buildFreeSessionArgs({ settings: { jsonSchema: schema } }, "id");
    expect(JSON.parse(flagValue(args, "--json-schema")!)).toEqual(schema);
  });
});

describe("--name and --setting-sources", () => {
  const KEY = "BRIDGE_CHILD_SETTING_SOURCES";
  beforeEach(() => {
    const prev = process.env[KEY];
    delete process.env[KEY];
    return () => {
      if (prev === undefined) delete process.env[KEY];
      else process.env[KEY] = prev;
    };
  });

  const flagValue = (args: string[], flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };

  it("names coordinator sessions after role and task", () => {
    const args = buildCoordinatorArgs({ role: "coordinator", taskId: "t_1", prompt: "p" }, "id");
    expect(flagValue(args, "--name")).toBe(sessionLabel("coordinator", "t_1"));
  });

  it("passes a free session's name, stripped of control characters", () => {
    const args = buildFreeSessionArgs({ settings: { sessionName: "coder\n· t_1" } }, "id");
    expect(flagValue(args, "--name")).toBe("coder · t_1");
  });

  it("omits --name when none is given", () => {
    expect(buildFreeSessionArgs({ settings: {} }, "id")).not.toContain("--name");
  });

  it("applies setting sources only to bypassPermissions spawns", () => {
    process.env[KEY] = "project, local";
    const headless = buildFreeSessionArgs({ settings: { mode: "bypassPermissions" } }, "id");
    const attended = buildFreeSessionArgs({ settings: { mode: "default" } }, "id");
    expect(flagValue(headless, "--setting-sources")).toBe("project,local");
    expect(attended).not.toContain("--setting-sources");
  });

  it("drops the flag entirely when any source is unknown", () => {
    process.env[KEY] = "project,global";
    const args = buildFreeSessionArgs({ settings: { mode: "bypassPermissions" } }, "id");
    expect(args).not.toContain("--setting-sources");
  });
});
