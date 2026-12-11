import { mkdirSync, rmSync } from "node:fs";

/**
 * Creates the throwaway state dir that vitest.config.ts points
 * `BRIDGE_STATE_DIR` at, and removes it after the run. Without this, every
 * route test that spawns a (mocked) child wrote a real
 * `.bridge-state/<fixture-uuid>/settings.json` into the operator's checkout.
 */
export default function setup(): () => void {
  const dir = process.env.BRIDGE_STATE_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  return () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
}
