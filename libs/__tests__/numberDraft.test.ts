import { describe, expect, it } from "vitest";
import { commitNumberDraft } from "../client/numberDraft";

describe("commitNumberDraft", () => {
  it("does not save a cleared field — it snaps back instead of becoming the minimum", () => {
    // The bug: clearing the confidence threshold to retype it saved 0.
    expect(commitNumberDraft("", 70, 0, 100)).toBeNull();
    expect(commitNumberDraft("   ", 70, 0, 100)).toBeNull();
  });

  it("does not save garbage", () => {
    expect(commitNumberDraft("abc", 70, 0, 100)).toBeNull();
  });

  it("does not re-save an unchanged value (tabbing through the field)", () => {
    expect(commitNumberDraft("70", 70, 0, 100)).toBeNull();
  });

  it("saves a real change, floored and clamped", () => {
    expect(commitNumberDraft("85", 70, 0, 100)).toBe(85);
    expect(commitNumberDraft("85.9", 70, 0, 100)).toBe(85);
    expect(commitNumberDraft("250", 70, 0, 100)).toBe(100);
    expect(commitNumberDraft("0", 3, 1, 10)).toBe(1);
  });

  it("treats a clamp that lands on the saved value as no change", () => {
    expect(commitNumberDraft("500", 100, 0, 100)).toBeNull();
  });

  it("still allows an explicit 0 where 0 is in range", () => {
    expect(commitNumberDraft("0", 70, 0, 100)).toBe(0);
  });
});
