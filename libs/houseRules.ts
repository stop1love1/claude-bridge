import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BRIDGE_LOGIC_DIR } from "./paths";
import { loadLearnedRules } from "./lessons";

const HOUSE_RULES_CAP_BYTES = 32 * 1024;

function safeReadCapped(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const buf = readFileSync(path);
    return buf.subarray(0, HOUSE_RULES_CAP_BYTES).toString("utf8").trim() || null;
  } catch {
    return null;
  }
}

export function loadGlobalHouseRules(): string | null {
  return safeReadCapped(join(BRIDGE_LOGIC_DIR, "house-rules.md"));
}

export function loadAppHouseRules(appPath: string): string | null {
  if (!appPath) return null;
  return safeReadCapped(join(appPath, ".bridge", "house-rules.md"));
}

/**
 * `appName` adds the rules the operator accepted from repeated gate
 * failures (libs/lessons.ts), stored bridge-side per app.
 */
export function loadHouseRules(appPath: string | null, appName?: string | null): string | null {
  const global = loadGlobalHouseRules();
  const perApp = appPath ? loadAppHouseRules(appPath) : null;
  const learned = loadLearnedRules(appName);
  if (!global && !perApp && !learned) return null;
  const parts: string[] = [];
  if (global) {
    parts.push("### Global", "", global);
  }
  if (perApp) {
    if (parts.length > 0) parts.push("", "---", "");
    parts.push("### App-specific", "", perApp);
  }
  if (learned) {
    if (parts.length > 0) parts.push("", "---", "");
    parts.push(
      "### Learned from repeated gate failures",
      "",
      "The operator accepted each of these after the same failure blocked several tasks in this app.",
      "",
      learned,
    );
  }
  return parts.join("\n");
}
