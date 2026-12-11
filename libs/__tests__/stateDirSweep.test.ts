import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sweepOrphanSessionDirs } from "../stateDirSweep";

const SID_OLD = "11111111-2222-3333-4444-555555555555";
const SID_NEW = "22222222-3333-4444-5555-666666666666";
const SID_LIVE = "33333333-4444-5555-6666-777777777777";
const SID_FOREIGN = "44444444-5555-6666-7777-888888888888";

let dir: string;
const NOW = Date.now();
const DAY = 24 * 60 * 60_000;

function makeSessionDir(sid: string, ageMs: number, files = ["settings.json"]): void {
  const d = join(dir, sid);
  mkdirSync(d);
  const t = (NOW - ageMs) / 1000;
  for (const f of files) {
    writeFileSync(join(d, f), "{}");
    utimesSync(join(d, f), t, t);
  }
  utimesSync(d, t, t);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-sweep-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("sweepOrphanSessionDirs", () => {
  it("removes old, idle session dirs and keeps everything else", () => {
    makeSessionDir(SID_OLD, DAY);
    makeSessionDir(SID_NEW, 60_000);
    makeSessionDir(SID_LIVE, DAY);
    makeSessionDir(SID_FOREIGN, DAY, ["settings.json", "notes.md"]);
    mkdirSync(join(dir, "cache"));
    writeFileSync(join(dir, "roles.json"), "{}");

    const removed = sweepOrphanSessionDirs({
      dir,
      now: NOW,
      maxAgeMs: 6 * 60 * 60_000,
      isLive: (sid) => sid === SID_LIVE,
    });

    expect(removed).toEqual([SID_OLD]);
    expect(existsSync(join(dir, SID_OLD))).toBe(false);
    expect(existsSync(join(dir, SID_NEW))).toBe(true);
    expect(existsSync(join(dir, SID_LIVE))).toBe(true);
    expect(existsSync(join(dir, SID_FOREIGN))).toBe(true);
    expect(existsSync(join(dir, "cache"))).toBe(true);
    expect(existsSync(join(dir, "roles.json"))).toBe(true);
  });

  it("returns nothing when the state dir does not exist", () => {
    expect(sweepOrphanSessionDirs({ dir: join(dir, "missing") })).toEqual([]);
  });
});
