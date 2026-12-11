import { afterEach, beforeEach } from "vitest";

/**
 * For a test file that derives the state dir from a mocked `process.cwd()`:
 * opts it out of the suite-wide `BRIDGE_STATE_DIR` override set in
 * vitest.config.ts, so `libs/paths.ts` falls back to `<cwd>/.bridge-state`.
 * Call at the top level of the file.
 */
export function optOutOfStateDirOverride(): void {
  const saved = process.env.BRIDGE_STATE_DIR;
  beforeEach(() => {
    delete process.env.BRIDGE_STATE_DIR;
  });
  afterEach(() => {
    if (saved !== undefined) process.env.BRIDGE_STATE_DIR = saved;
  });
}
