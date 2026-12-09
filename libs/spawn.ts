import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getChild, registerChild } from "./spawnRegistry";
import { emitAlive, emitPartial, emitStatus } from "./sessionEvents";
import { BRIDGE_PORT, BRIDGE_URL } from "./paths";
import { getOrCreateInternalToken } from "./auth";
import { withUltracodeDirective } from "./systemPrompt";
import { isValidModel } from "./validate";

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

export interface ChatSettings {
  mode?: "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" | "dontAsk";
  effort?: EffortLevel;
  model?: string;
  /**
   * Resume-only intent, not an argv flag: "do not inherit the model this
   * session was spawned with". Read by `resumeSessionWithLifecycle` before it
   * resolves `model`; the arg builders below never look at it.
   */
  clearModel?: boolean;
  disallowedTools?: string[];
  /**
   * `--max-budget-usd` for this process. Unset falls back to
   * `BRIDGE_CHILD_MAX_BUDGET_USD`, but only for `bypassPermissions` spawns —
   * the unattended ones nobody is watching the spend of.
   */
  maxBudgetUsd?: number;
  /** `--json-schema`: the run's final answer lands in the result's `structured_output`. */
  jsonSchema?: Record<string, unknown>;
  /**
   * `--name`: the label `claude --resume` shows for this session, so a bridge
   * run can be found from a terminal. Build it with `sessionLabel`.
   */
  sessionName?: string;
}

/** "<role> · <taskId>" — the `--name` every bridge-dispatched session gets. */
export function sessionLabel(role: string, taskId: string): string {
  return `${role} · ${taskId}`;
}

export type CliEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type EffortLevel = CliEffort | "ultracode";

const VALID_MODES = new Set<NonNullable<ChatSettings["mode"]>>([
  "default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk",
]);
const CLI_EFFORTS = new Set<CliEffort>(["low", "medium", "high", "xhigh", "max"]);

export function resolveEffort(
  e: ChatSettings["effort"],
): { cliEffort?: CliEffort; ultracode: boolean } {
  if (e === "ultracode") return { cliEffort: "xhigh", ultracode: true };
  if (e && CLI_EFFORTS.has(e as CliEffort)) {
    return { cliEffort: e as CliEffort, ultracode: false };
  }
  return { ultracode: false };
}

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\([^)]*\))?$/;

function isPositiveAmount(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

// Read per call, not at import, so a restart is the only thing needed to
// change them and tests can set them per case.
function childBudgetFromEnv(): number | undefined {
  const n = Number(process.env.BRIDGE_CHILD_MAX_BUDGET_USD);
  return isPositiveAmount(n) ? n : undefined;
}

const SETTING_SOURCES = new Set(["user", "project", "local"]);

// e.g. "project,local" keeps the operator's ~/.claude settings (global hooks,
// plugins) out of unattended children. Any unknown entry disables the flag
// rather than passing the CLI something it rejects on every spawn.
function childSettingSourcesFromEnv(): string | undefined {
  const raw = process.env.BRIDGE_CHILD_SETTING_SOURCES?.trim();
  if (!raw) return undefined;
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || !parts.every((p) => SETTING_SOURCES.has(p))) return undefined;
  return [...new Set(parts)].join(",");
}

const SESSION_NAME_MAX = 100;

function cleanSessionName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, SESSION_NAME_MAX);
  return s || undefined;
}

function fallbackModelFromEnv(): string | undefined {
  const m = process.env.BRIDGE_FALLBACK_MODEL?.trim();
  return isValidModel(m) ? m : undefined;
}

function settingsArgs(s: ChatSettings | undefined): string[] {
  const args: string[] = [];
  if (!s) return args;
  if (s.mode && VALID_MODES.has(s.mode)) args.push("--permission-mode", s.mode);
  const { cliEffort } = resolveEffort(s.effort);
  if (cliEffort) args.push("--effort", cliEffort);
  if (isValidModel(s.model)) args.push("--model", s.model);
  // The CLI refuses a fallback equal to the main model, so skip it then.
  const fallback = fallbackModelFromEnv();
  if (fallback && fallback !== s.model) args.push("--fallback-model", fallback);
  const budget =
    s.maxBudgetUsd ??
    (s.mode === "bypassPermissions" ? childBudgetFromEnv() : undefined);
  if (isPositiveAmount(budget)) args.push("--max-budget-usd", String(budget));
  if (s.jsonSchema && typeof s.jsonSchema === "object") {
    args.push("--json-schema", JSON.stringify(s.jsonSchema));
  }
  const name = cleanSessionName(s.sessionName);
  if (name) args.push("--name", name);
  if (s.mode === "bypassPermissions") {
    const sources = childSettingSourcesFromEnv();
    if (sources) args.push("--setting-sources", sources);
  }
  if (Array.isArray(s.disallowedTools) && s.disallowedTools.length > 0) {
    const clean = s.disallowedTools.filter(
      (t) => typeof t === "string" && TOOL_NAME_RE.test(t),
    );
    if (clean.length > 0) args.push("--disallowed-tools", ...clean);
  }
  return args;
}

export function readOnlyChildArgs(): string[] {
  return [
    "--disallowed-tools",
    "Bash",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "WebFetch",
    "Task",
  ];
}

export function denyTaskToolNames(): string[] {
  return ["Task"];
}

function streamingArgs(): string[] {
  return [
    // Realtime streaming input keeps stdin open for the whole turn, which is
    // what lets a chat message reach a session that is still working instead
    // of sitting in the queue until the run ends. See `sendToLiveSession`.
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];
}

// The wire format the CLI expects on stdin under `--input-format stream-json`,
// one JSON object per line.
export function encodeUserMessage(text: string): string {
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
    }) + "\n"
  );
}

// `structured_output` from a `--json-schema` run's result event, kept until
// the caller takes it once the process has exited.
const structuredOutputs = new Map<string, unknown>();

/** Returns and forgets the structured output of a finished `--json-schema` run. */
export function takeStructuredOutput(sessionId: string): unknown {
  const v = structuredOutputs.get(sessionId);
  structuredOutputs.delete(sessionId);
  return v ?? null;
}

interface StreamParseState {
  currentMessageId: string | null;
}

// Returns true when the line marks the end of a turn. With stdin held open the
// CLI does not exit on its own — it waits for more input — so the caller has to
// close stdin on this signal or every run would hang and never reach
// `wireRunLifecycle`.
function handleStreamLine(
  sessionId: string,
  state: StreamParseState,
  line: string,
): boolean {
  if (!line || !line.startsWith("{")) return false;
  let evt: unknown;
  try {
    evt = JSON.parse(line);
  } catch {
    return false;
  }
  if (!evt || typeof evt !== "object") return false;
  const e = evt as Record<string, unknown>;

  if (e.type === "result") {
    if (e.structured_output !== undefined && e.structured_output !== null) {
      structuredOutputs.set(sessionId, e.structured_output);
    }
    return true;
  }

  if (e.type === "system") {
    if (e.subtype === "status" && typeof e.status === "string") {
      if (e.status === "requesting") {
        emitStatus(sessionId, { kind: "thinking" });
      }
      return false;
    }
    if (e.subtype === "task_started") {
      const desc = typeof e.description === "string" ? e.description : "";
      const taskType = typeof e.task_type === "string" ? e.task_type : "";
      const label = desc || taskType || "task";
      emitStatus(sessionId, { kind: "running", label });
      return false;
    }
    if (e.subtype === "task_notification") {
      emitStatus(sessionId, { kind: "thinking" });
      return false;
    }
    return false;
  }

  if (e.type !== "stream_event") return false;
  const inner = e.event as Record<string, unknown> | undefined;
  if (!inner) return false;

  if (inner.type === "message_start") {
    const msg = inner.message as Record<string, unknown> | undefined;
    if (msg && typeof msg.id === "string") state.currentMessageId = msg.id;
    emitStatus(sessionId, { kind: "thinking" });
    return false;
  }
  if (inner.type === "message_stop") {
    state.currentMessageId = null;
    return false;
  }
  if (inner.type !== "content_block_delta") return false;

  const delta = inner.delta as Record<string, unknown> | undefined;
  if (!delta || delta.type !== "text_delta") return false;
  const text = typeof delta.text === "string" ? delta.text : "";
  if (!text) return false;
  const messageId = state.currentMessageId ?? `live:${sessionId}`;
  const index = typeof inner.index === "number" ? inner.index : 0;
  emitPartial(sessionId, { messageId, index, text });
  return false;
}

const stderrTails = new WeakMap<ChildProcess, Buffer[]>();
const STDERR_TAIL_MAX_CHUNKS = 32;

function appendStderr(child: ChildProcess, chunk: Buffer) {
  const buf = stderrTails.get(child);
  if (!buf) return;
  buf.push(chunk);
  if (buf.length > STDERR_TAIL_MAX_CHUNKS) buf.shift();
}

function readStderrTail(child: ChildProcess, maxBytes = 2000): string {
  const buf = stderrTails.get(child);
  if (!buf || buf.length === 0) return "";
  const joined = Buffer.concat(buf).toString("utf8");
  return joined.length > maxBytes ? joined.slice(-maxBytes) : joined;
}

export function autoApproveEnv(
  settings: ChatSettings | undefined,
): { BRIDGE_AUTO_APPROVE: string } | Record<string, never> {
  if (settings?.mode === "bypassPermissions") return { BRIDGE_AUTO_APPROVE: "1" };
  return {};
}

function spawnClaudeWithStdin(
  cwd: string,
  args: string[],
  stdinPayload: string,
  sessionId: string,
  settings: ChatSettings | undefined,
): ChildProcess {
  const child = spawn(CLAUDE_BIN, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: (() => {
      const { BRIDGE_AUTO_APPROVE: _drop, ...rest } = process.env;
      void _drop;
      return {
        ...rest,
        BRIDGE_PORT: String(BRIDGE_PORT),
        BRIDGE_URL,
        BRIDGE_INTERNAL_TOKEN: getOrCreateInternalToken(),
        ...autoApproveEnv(settings),
      };
    })(),
    windowsHide: true,
  });
  if (child.stdin) {
    child.stdin.on("error", () => { });
    // Deliberately not ended here: stdin stays open for the duration of the
    // turn so `sendToLiveSession` can inject a follow-up. It is closed on the
    // `result` event below, which is what lets the process exit.
    child.stdin.write(encodeUserMessage(stdinPayload));
  }
  emitAlive(sessionId, true);
  const state: StreamParseState = { currentMessageId: null };
  const finish = () => {
    try {
      if (child.stdin && !child.stdin.writableEnded) child.stdin.end();
    } catch {
    }
  };
  let buf = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (handleStreamLine(sessionId, state, line)) finish();
      nl = buf.indexOf("\n");
    }
  });
  child.stdout?.on("end", () => {
    if (buf.trim() && handleStreamLine(sessionId, state, buf.trim())) finish();
    buf = "";
  });
  stderrTails.set(child, []);
  child.stderr?.on("data", (chunk: Buffer) => appendStderr(child, chunk));
  const onTerminate = () => {
    emitAlive(sessionId, false);
    emitStatus(sessionId, { kind: "idle" });
  };
  child.once("exit", onTerminate);
  child.once("error", onTerminate);
  return child;
}

/**
 * Hand a follow-up message to a session that is still mid-turn, so the operator
 * does not have to wait for the run to finish. Returns false when there is no
 * live child, or its stdin has already been closed by the `result` handler — in
 * which case the caller must fall back to the message queue rather than drop
 * the message on the floor.
 */
export function sendToLiveSession(sessionId: string, text: string): boolean {
  const child = getChild(sessionId);
  const stdin = child?.stdin;
  if (!child || !stdin || stdin.writableEnded || stdin.destroyed) return false;
  try {
    return stdin.write(encodeUserMessage(text)) || true;
  } catch {
    return false;
  }
}

export interface EarlyFailure {
  code: number;
  stderr: string;
}

export function waitEarlyFailure(
  child: ChildProcess,
  windowMs = 1500,
): Promise<EarlyFailure | null> {
  if (child.exitCode !== null) {
    const code = child.exitCode;
    return Promise.resolve(
      code === 0 ? null : { code, stderr: readStderrTail(child) },
    );
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: EarlyFailure | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), windowMs);
    if (typeof timer.unref === "function") timer.unref();
    child.once("exit", (code) => {
      if (code === 0 || code === null) return finish(null);
      finish({ code, stderr: readStderrTail(child) });
    });
    child.once("error", (err) => {
      finish({ code: -1, stderr: String(err) });
    });
  });
}

export interface SpawnOpts {
  role: string;
  taskId: string;
  prompt: string;
  settings?: ChatSettings;
  sessionId?: string;
  settingsPath?: string;
  systemPromptFile?: string;
}

export function buildCoordinatorArgs(opts: SpawnOpts, sessionId: string): string[] {
  return [
    "--session-id", sessionId,
    ...(opts.settingsPath ? ["--settings", opts.settingsPath] : []),
    ...(opts.systemPromptFile
      ? ["--append-system-prompt-file", opts.systemPromptFile]
      : []),
    ...settingsArgs({
      sessionName: sessionLabel(opts.role, opts.taskId),
      ...opts.settings,
    }),
    ...streamingArgs(),
    "-p",
  ];
}

export interface SpawnedSession {
  child: ChildProcess;
  sessionId: string;
}

export function spawnClaude(cwd: string, opts: SpawnOpts): SpawnedSession {
  const sessionId = opts.sessionId ?? randomUUID();
  const { ultracode } = resolveEffort(opts.settings?.effort);
  const effectiveOpts: SpawnOpts = ultracode
    ? { ...opts, systemPromptFile: withUltracodeDirective(opts.systemPromptFile, true) }
    : opts;
  const child = spawnClaudeWithStdin(
    cwd,
    buildCoordinatorArgs(effectiveOpts, sessionId),
    opts.prompt,
    sessionId,
    opts.settings,
  );
  registerChild(sessionId, child);
  return { child, sessionId };
}

export interface FreeSessionArgsOpts {
  settings?: ChatSettings;
  settingsPath?: string;
  systemPromptFile?: string;
}

export function buildFreeSessionArgs(
  opts: FreeSessionArgsOpts,
  sessionId: string,
): string[] {
  return [
    "--session-id", sessionId,
    ...(opts.settingsPath ? ["--settings", opts.settingsPath] : []),
    ...(opts.systemPromptFile
      ? ["--append-system-prompt-file", opts.systemPromptFile]
      : []),
    ...settingsArgs(opts.settings),
    ...streamingArgs(),
    "-p",
  ];
}

export function spawnFreeSession(
  cwd: string,
  prompt: string,
  settings?: ChatSettings,
  settingsPath?: string,
  sessionId?: string,
  systemPromptFile?: string,
): SpawnedSession {
  sessionId = sessionId ?? randomUUID();
  systemPromptFile = withUltracodeDirective(
    systemPromptFile,
    resolveEffort(settings?.effort).ultracode,
  );
  const child = spawnClaudeWithStdin(
    cwd,
    buildFreeSessionArgs({ settings, settingsPath, systemPromptFile }, sessionId),
    prompt,
    sessionId,
    settings,
  );
  registerChild(sessionId, child);
  return { child, sessionId };
}

export interface ResumeArgsOpts {
  settings?: ChatSettings;
  settingsPath?: string;
  systemPromptFile?: string;
}

export function buildResumeArgs(
  opts: ResumeArgsOpts,
  sessionId: string,
): string[] {
  return [
    "-p",
    "--resume", sessionId,
    ...(opts.settingsPath ? ["--settings", opts.settingsPath] : []),
    ...(opts.systemPromptFile
      ? ["--append-system-prompt-file", opts.systemPromptFile]
      : []),
    ...settingsArgs(opts.settings),
    ...streamingArgs(),
  ];
}

export function resumeClaude(
  cwd: string,
  sessionId: string,
  message: string,
  settings?: ChatSettings,
  settingsPath?: string,
): ChildProcess {
  const sysFile = withUltracodeDirective(
    undefined,
    resolveEffort(settings?.effort).ultracode,
  );
  const child = spawnClaudeWithStdin(
    cwd,
    buildResumeArgs({ settings, settingsPath, systemPromptFile: sysFile }, sessionId),
    message,
    sessionId,
    settings,
  );
  registerChild(sessionId, child);
  return child;
}
