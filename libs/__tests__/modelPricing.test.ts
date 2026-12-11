import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PRICED_MODEL, estimateCostUsd, priceFor } from "../modelPricing";

const ZERO = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

afterEach(() => {
  delete process.env.BRIDGE_PRICE_TABLE;
});

describe("priceFor", () => {
  it("prefers the longest matching prefix", () => {
    expect(priceFor("claude-opus-5-5").input).toBe(4);
    expect(priceFor("claude-opus-5").input).toBe(5);
    expect(priceFor("claude-opus-4-8").input).toBe(5);
  });

  it("resolves CLI aliases and falls back to the default model", () => {
    expect(priceFor("sonnet")).toEqual(priceFor("claude-sonnet-5-5"));
    expect(priceFor("some-local-model")).toEqual(priceFor(DEFAULT_PRICED_MODEL));
    expect(priceFor(null)).toEqual(priceFor(DEFAULT_PRICED_MODEL));
  });

  it("lets BRIDGE_PRICE_TABLE override and extend, ignoring malformed entries", () => {
    process.env.BRIDGE_PRICE_TABLE = JSON.stringify({
      "claude-opus-5-5": { input: 1, output: 2 },
      "my-model": { input: 0.5, output: 1 },
      "broken": { input: "x" },
    });
    expect(priceFor("claude-opus-5-5")).toEqual({ input: 1, output: 2 });
    expect(priceFor("my-model-v2").input).toBe(0.5);
    expect(priceFor("broken").input).toBe(priceFor(DEFAULT_PRICED_MODEL).input);
  });
});

describe("estimateCostUsd", () => {
  it("defaults cache reads to 10% and cache writes to 125% of input", () => {
    const t = { ...ZERO, cacheReadTokens: 1_000_000, cacheCreationTokens: 1_000_000 };
    expect(estimateCostUsd("claude-opus-5", t)).toBeCloseTo(0.5 + 6.25, 9);
  });

  it("uses an explicit cache-read rate when the table has one", () => {
    expect(estimateCostUsd("claude-opus-5-5", { ...ZERO, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 9);
  });
});
