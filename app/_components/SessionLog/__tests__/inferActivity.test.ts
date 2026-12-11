import { describe, it, expect } from "vitest";
import {
  INFERRED_ACTIVITY_MAX_MS,
  inferTranscriptActivity,
  type LogEntry,
} from "../helpers";

const T0 = Date.parse("2026-12-11T07:10:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const prompt = (s: number, text = "fix it"): LogEntry => ({
  type: "user", timestamp: at(s), message: { role: "user", content: text },
});
const toolResult = (s: number): LogEntry => ({
  type: "user", timestamp: at(s),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const toolUse = (s: number, name = "Bash"): LogEntry => ({
  type: "assistant", timestamp: at(s),
  message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name }] },
});
const finalText = (s: number): LogEntry => ({
  type: "assistant", timestamp: at(s),
  message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
});
const apiRequest = (s: number): LogEntry => ({ type: "api-request", timestamp: at(s) });
const meta = (): LogEntry => ({ type: "ai-title" });

describe("inferTranscriptActivity", () => {
  it("reads a trailing tool result as the model thinking, timed from the request", () => {
    const out = inferTranscriptActivity(
      [toolUse(0), toolResult(1), apiRequest(2), meta()],
      T0 + 10_000,
    );
    expect(out).toEqual({ kind: "thinking", startedAt: T0 + 2_000 });
  });

  it("reads a fresh prompt as thinking", () => {
    expect(inferTranscriptActivity([finalText(0), prompt(5)], T0 + 8_000)?.kind).toBe("thinking");
  });

  it("reads a trailing tool call as that tool running", () => {
    expect(inferTranscriptActivity([prompt(0), toolUse(3, "Edit")], T0 + 5_000)).toEqual({
      kind: "running", label: "Edit", startedAt: T0 + 3_000,
    });
  });

  it("is idle after a final answer", () => {
    expect(inferTranscriptActivity([prompt(0), finalText(4), meta()], T0 + 5_000)).toBeNull();
  });

  it("is idle after an interrupt", () => {
    expect(
      inferTranscriptActivity([toolUse(0), prompt(1, "[Request interrupted by user]")], T0 + 2_000),
    ).toBeNull();
  });

  it("gives up on a turn silent for too long", () => {
    expect(
      inferTranscriptActivity([toolResult(0)], T0 + INFERRED_ACTIVITY_MAX_MS + 1_000),
    ).toBeNull();
  });

  it("is idle for an empty transcript", () => {
    expect(inferTranscriptActivity([], T0)).toBeNull();
  });
});
