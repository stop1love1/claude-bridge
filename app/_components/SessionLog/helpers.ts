
export type ActiveRun = {
  sessionId: string;
  repoPath: string;
  role: string;
  repo: string;
  /** `Run.model` — the pin a continuation of this session inherits, if any. */
  model?: string | null;
};

export interface ImageSource {
  type?: string;
  media_type?: string;
  data?: string;
  url?: string;
}

export interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  id?: string;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  source?: ImageSource;
}

export interface UsageBlock {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface LogEntry {
  type?: string;
  timestamp?: string;
  uuid?: string;
  aiTitle?: string;
  message?: {
    role?: string;
    id?: string;
    content?: string | ContentBlock[];
    usage?: UsageBlock;
    stop_reason?: string;
  };
}

export interface AskUserOption {
  label: string;
  description?: string;
}
export interface AskUserQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskUserOption[];
}

export function parseAskUserQuestion(input: unknown): AskUserQuestion[] | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return null;
  const out: AskUserQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") continue;
    const o = q as Record<string, unknown>;
    const optsRaw = Array.isArray(o.options) ? o.options : [];
    const options: AskUserOption[] = optsRaw
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        label: typeof x.label === "string" ? x.label : "",
        description: typeof x.description === "string" ? x.description : undefined,
      }))
      .filter((x) => x.label.length > 0);
    out.push({
      question: typeof o.question === "string" ? o.question : "",
      header: typeof o.header === "string" ? o.header : "",
      multiSelect: o.multiSelect === true,
      options,
    });
  }
  return out.length > 0 ? out : null;
}

export function buildAnswerMessage(
  questions: AskUserQuestion[],
  selections: string[][],
): string {
  return questions
    .map((q, i) => {
      const picks = (selections[i] ?? []).map((s) => s.trim()).filter(Boolean);
      if (picks.length === 0) return null;
      const label = (q.header || q.question || `Question ${i + 1}`).trim();
      return `${label}: ${picks.join(", ")}`;
    })
    .filter((line): line is string => line !== null)
    .join("\n");
}

export interface ParsedAttachment {
  rawPath: string;
  name: string;
  size?: number;
  isImage: boolean;
}

export type Kind = "user" | "assistant" | "tool_result" | "hidden";

export const HIDDEN_TYPES = new Set([
  "queue-operation", "attachment", "summary",
  "system-prompt-injection", "command-message",
  "ai-title", "last-prompt", "file-history-snapshot",
]);

export const MAX_RENDERED = 300;

export function classify(entry: LogEntry): Kind {
  if (HIDDEN_TYPES.has(entry.type ?? "")) return "hidden";
  if (entry.type === "user") {
    const c = entry.message?.content;
    if (Array.isArray(c) && c.some((b) => b?.type === "tool_result")) return "tool_result";
    return "user";
  }
  if (entry.type === "assistant") return "assistant";
  return "hidden";
}

export function asBlocks(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content as ContentBlock[];
  return [];
}

const SYSTEM_TAGS = [
  "system-reminder",
  "task-notification",
  "ide_opened_file",
  "ide_selection",
  "command-message",
  "command-name",
  "local-command-stdout",
  "local-command-stderr",
  "command-stdout",
  "command-stderr",
  "task-id",
  "task-title",
  "task-body",
  "task-section",
  "task-status",
  "task-app",
  "task-checked",
];
const SYSTEM_TAG_RE = new RegExp(
  `<(${SYSTEM_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1>`,
  "g",
);
const SYSTEM_TAG_OPEN_RE = new RegExp(
  `<(${SYSTEM_TAGS.join("|")})\\b[^>]*\\/?>`,
  "g",
);
const SYSTEM_TAG_CLOSE_RE = new RegExp(
  `<\\/(${SYSTEM_TAGS.join("|")})\\s*>`,
  "g",
);

export function stripSystemTags(text: string): string {
  if (!text || text.indexOf("<") === -1) return text;
  let prev = text;
  for (let i = 0; i < 4; i++) {
    const next = prev.replace(SYSTEM_TAG_RE, "");
    if (next === prev) break;
    prev = next;
  }
  prev = prev.replace(SYSTEM_TAG_OPEN_RE, "").replace(SYSTEM_TAG_CLOSE_RE, "");
  return prev.replace(/\n{3,}/g, "\n\n").trim();
}

export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  const primary = o.file_path ?? o.path ?? o.command ?? o.pattern ?? o.url ?? o.query ?? o.description;
  if (typeof primary === "string") return primary.length > 90 ? primary.slice(0, 90) + "…" : primary;
  return "";
}

/** A single unknown block can carry a payload; never let one flood the log. */
const MAX_BLOCK_CHARS = 2000;

function isImageBlock(b: unknown): b is { type: "image"; source?: Record<string, unknown> } {
  return !!b && typeof b === "object" && (b as { type?: unknown }).type === "image";
}

export function stringifyResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === "string") return b;
        if (b && typeof b === "object" && "text" in b) return String((b as { text: unknown }).text ?? "");
        // Images are shown as images by the caller — stringifying one dumps its
        // whole base64 payload into the transcript as text.
        if (isImageBlock(b)) return "";
        const json = JSON.stringify(b);
        return json.length > MAX_BLOCK_CHARS
          ? `${json.slice(0, MAX_BLOCK_CHARS)}… (truncated ${json.length - MAX_BLOCK_CHARS} chars)`
          : json;
      })
      .filter((s) => s !== "")
      .join("\n");
  }
  return JSON.stringify(content, null, 2);
}

/**
 * Base64 images carried by a tool result (e.g. reading a PNG), so the caller
 * can render them instead of printing their payload.
 */
export function extractResultImages(
  content: unknown,
): Array<{ mediaType: string; data: string }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ mediaType: string; data: string }> = [];
  for (const b of content) {
    if (!isImageBlock(b)) continue;
    const src = b.source;
    if (!src || src.type !== "base64") continue;
    const data = typeof src.data === "string" ? src.data : "";
    const mediaType = typeof src.media_type === "string" ? src.media_type : "image/png";
    if (data) out.push({ mediaType, data });
  }
  return out;
}

export function prettyToolName(raw: string): string {
  if (!raw) return raw;
  if (!raw.startsWith("mcp__plugin_")) return raw;
  const rest = raw.slice("mcp__plugin_".length);
  const sepIdx = rest.indexOf("__");
  if (sepIdx === -1) return rest.replace(/__/g, " · ").replace(/_/g, " ");
  const head = rest.slice(0, sepIdx);
  const tail = rest.slice(sepIdx + 2);
  const headParts = head.split("_").filter(Boolean);
  const dedup: string[] = [];
  for (const p of headParts) if (dedup[dedup.length - 1] !== p) dedup.push(p);
  const label = dedup.join(" ");
  const toolPretty = tail.replace(/__/g, " · ").replace(/_/g, " ");
  return label ? `${label} · ${toolPretty}` : toolPretty;
}

const IMG_MD_RE = /\[[^\]]*\]\(([^)]+\.(?:png|jpe?g|gif|webp|svg|bmp|avif))\)/gi;
const IMG_LINE_RE = /^([^\s<>][^\n]*\.(?:png|jpe?g|gif|webp|svg|bmp|avif))\s*$/gim;

export function extractImagePaths(text: string): string[] {
  const out = new Set<string>();
  let m: RegExpExecArray | null;
  IMG_MD_RE.lastIndex = 0;
  while ((m = IMG_MD_RE.exec(text)) !== null) out.add(m[1].trim());
  IMG_LINE_RE.lastIndex = 0;
  while ((m = IMG_LINE_RE.exec(text)) !== null) out.add(m[1].trim());
  return [...out].filter((p) => !/^https?:\/\//i.test(p));
}

const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

export function extractAttachments(text: string): { stripped: string; items: ParsedAttachment[] } {
  const items: ParsedAttachment[] = [];
  const lines = text.split("\n");
  const kept: string[] = [];
  const re = /^Attached file:\s+`([^`]+)`\s*(?:\(([^)]+)\))?/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) {
      kept.push(line);
      continue;
    }
    const rawPath = m[1];
    const meta = m[2] ?? "";
    const sizeM = meta.match(/(\d+)\s*bytes?/i);
    const nameM = meta.split(",")[0]?.trim();
    const fallback = rawPath.split(/[\\/]/).pop() ?? rawPath;
    items.push({
      rawPath,
      name: nameM || fallback,
      size: sizeM ? Number(sizeM[1]) : undefined,
      isImage: IMG_EXT.test(rawPath),
    });
  }
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  while (kept.length && !kept[0].trim()) kept.shift();
  return { stripped: kept.join("\n"), items };
}

/** Wall-clock time for a log row. Empty string when there is nothing to show. */
export function formatEntryTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The text of a turn as a human would copy it: reply text only, with the
 * thinking, tool calls and injected system tags left out.
 */
export function entryPlainText(entry: LogEntry): string {
  const parts: string[] = [];
  for (const b of asBlocks(entry.message?.content)) {
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return stripSystemTags(parts.join("\n\n")).trim();
}

/**
 * Removes optimistic placeholders whose real entry has now arrived.
 *
 * Tool results are `type: "user"` too, so a running agent's tool traffic must
 * not be mistaken for the user's own message landing — that is what made a
 * message sent mid-run disappear from the log while it sat in the send queue.
 * Placeholders are matched on their text, so one queued message settling does
 * not take the others down with it.
 */
export function pruneOptimistic(prev: LogEntry[], arrived: LogEntry[]): LogEntry[] {
  if (prev.length === 0 || arrived.length === 0) return prev;

  // The composer prepends `Attached file: …` lines to what it sends, so compare
  // on the same stripped text the row renderer displays.
  const spoken = (e: LogEntry): string =>
    extractAttachments(entryPlainText(e)).stripped.trim();

  const settled: string[] = [];
  for (const l of arrived) {
    if (classify(l) !== "user") continue;
    const text = spoken(l);
    if (text) settled.push(text);
  }
  if (settled.length === 0) return prev;

  const next = prev.filter((e) => {
    if (!e.uuid?.startsWith("optimistic:")) return true;
    return !settled.includes(spoken(e));
  });
  return next.length === prev.length ? prev : next;
}

export const OUTPUT_HEAD_LINES = 4;
export const OUTPUT_TAIL_LINES = 3;
export const OUTPUT_MAX_CHARS = 600;

export type CollapsedOutput =
  | { collapsed: false; text: string }
  | { collapsed: true; head: string; tail: string; hiddenLines: number; hiddenChars: number };

/**
 * How a long tool result reads before it is expanded: the first and the last
 * few lines with the count of what lies between, the way Claude Code shows
 * it. Keeping the tail matters — test runners, builds and linters print their
 * verdict last, so a head-only preview shows the noise and hides the result.
 * A result that is long only because of one huge line is cut by characters.
 */
export function collapseToolOutput(text: string): CollapsedOutput {
  const lines = text.split("\n");
  const fitsLines = lines.length <= OUTPUT_HEAD_LINES + OUTPUT_TAIL_LINES + 1;
  if (fitsLines && text.length <= OUTPUT_MAX_CHARS) return { collapsed: false, text };
  if (fitsLines) {
    return {
      collapsed: true,
      head: text.slice(0, OUTPUT_MAX_CHARS),
      tail: "",
      hiddenLines: 0,
      hiddenChars: text.length - OUTPUT_MAX_CHARS,
    };
  }
  return {
    collapsed: true,
    head: lines.slice(0, OUTPUT_HEAD_LINES).join("\n"),
    tail: lines.slice(-OUTPUT_TAIL_LINES).join("\n"),
    hiddenLines: lines.length - OUTPUT_HEAD_LINES - OUTPUT_TAIL_LINES,
    hiddenChars: 0,
  };
}

export interface InferredActivity {
  kind: "thinking" | "running";
  label?: string;
  /** Epoch ms the current step began, so the row can count from it. */
  startedAt: number;
}

/** A turn silent for longer than this is treated as abandoned, not working. */
export const INFERRED_ACTIVITY_MAX_MS = 15 * 60_000;

const FINAL_STOP_REASONS = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

/**
 * What a session is doing, read from its transcript alone.
 *
 * For a session the bridge did not spawn (started from a terminal or an
 * editor) there is no live process to ask, and Claude Code writes an assistant
 * message only once it is complete — its thinking block included. So while
 * the model thinks the transcript simply stops at the last tool result or
 * prompt. That trailing entry is the signal: it means a reply is pending.
 */
export function inferTranscriptActivity(
  entries: LogEntry[],
  now: number,
): InferredActivity | null {
  let startedAt = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
    if (e.type === "api-request") {
      if (Number.isFinite(ts)) startedAt = Math.max(startedAt, ts);
      continue;
    }
    if (e.type !== "user" && e.type !== "assistant") continue;
    if (Number.isFinite(ts)) startedAt = Math.max(startedAt, ts);
    if (!startedAt || now - startedAt > INFERRED_ACTIVITY_MAX_MS) return null;

    if (e.type === "assistant") {
      const stop = e.message?.stop_reason;
      if (stop && FINAL_STOP_REASONS.has(stop)) return null;
      if (stop === "tool_use") {
        const blocks = asBlocks(e.message?.content);
        const tool = [...blocks].reverse().find((b) => b.type === "tool_use");
        return { kind: "running", label: tool?.name, startedAt };
      }
      return null;
    }

    const blocks = asBlocks(e.message?.content);
    if (blocks.some((b) => b.type === "tool_result")) {
      return { kind: "thinking", startedAt };
    }
    const text = blocks
      .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("")
      .trim();
    if (!text || text.startsWith("[Request interrupted")) return null;
    return { kind: "thinking", startedAt };
  }
  return null;
}
