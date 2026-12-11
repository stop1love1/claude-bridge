import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { App, AppSandbox } from "./apps/types";

/**
 * Per-app OS sandbox for child agents, using Claude Code's own `sandbox`
 * settings (bubblewrap on Linux, Seatbelt on macOS). It confines what the
 * child's *Bash* commands can write and reach over the network; file edits
 * through Edit/Write stay governed by the permission hook as before.
 *
 * Fail closed: `failIfUnavailable` refuses to run a command when no sandbox
 * backend is present, and `allowUnsandboxedCommands: false` takes away the
 * model's escape hatch (`dangerouslyDisableSandbox`). A sandboxed app with a
 * broken backend therefore stops its children's shell commands instead of
 * quietly running them unconfined — the settings page warns about this.
 */

/**
 * Reachable without listing: the bridge itself (children self-register with
 * curl against localhost) and the usual package registries and git host.
 */
export const DEFAULT_SANDBOX_DOMAINS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

/**
 * Package-manager caches and the temp dir. Without these, `npm install`,
 * `pip install` or a test runner writing to /tmp fails inside the sandbox
 * even though nothing about it is risky.
 */
export function defaultWritablePaths(home: string = homedir(), tmp: string = tmpdir()): string[] {
  return [
    tmp,
    join(home, ".npm"),
    join(home, ".cache"),
    join(home, ".bun"),
    join(home, ".yarn"),
    join(home, ".local", "share", "pnpm"),
  ];
}

const DOMAIN_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

export function isValidSandboxDomain(d: string): boolean {
  return d.length <= 253 && DOMAIN_RE.test(d);
}

export function sandboxSettingsFor(sb: AppSandbox | undefined): Record<string, unknown> | null {
  if (!sb?.enabled) return null;
  const extra = (sb.allowedDomains ?? []).filter(isValidSandboxDomain);
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    // Children run unattended; inside the sandbox a Bash call needs no prompt.
    autoAllowBashIfSandboxed: true,
    filesystem: {
      allowWrite: defaultWritablePaths(),
    },
    network: {
      allowedDomains: [...new Set([...DEFAULT_SANDBOX_DOMAINS, ...extra])],
      // Dev servers and test runners bind local ports.
      allowLocalBinding: sb.allowLocalBinding !== false,
    },
  };
}

/** The registered app whose tree (including its worktrees) holds `cwd`. */
export function appForCwd(apps: Pick<App, "name" | "path" | "sandbox">[], cwd: string): Pick<App, "name" | "path" | "sandbox"> | null {
  const c = resolve(cwd);
  let best: Pick<App, "name" | "path" | "sandbox"> | null = null;
  for (const a of apps) {
    if (!a.path) continue;
    const p = resolve(a.path);
    if (c === p || c.startsWith(p.endsWith(sep) ? p : p + sep)) {
      if (!best || p.length > resolve(best.path).length) best = a;
    }
  }
  return best;
}

export interface SandboxSupport {
  available: boolean;
  platform: NodeJS.Platform;
  missing: string[];
}

function onPath(bin: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

let cachedSupport: SandboxSupport | null = null;

/**
 * Whether this machine can run Claude Code's sandbox. Linux needs bubblewrap
 * and socat (the network proxy bridge); macOS ships sandbox-exec; Windows has
 * no backend.
 */
export function sandboxSupport(refresh = false): SandboxSupport {
  if (cachedSupport && !refresh) return cachedSupport;
  const platform = process.platform;
  let missing: string[] = [];
  if (platform === "linux") missing = ["bwrap", "socat"].filter((b) => !onPath(b));
  else if (platform === "darwin") missing = onPath("sandbox-exec") ? [] : ["sandbox-exec"];
  else missing = ["(no sandbox backend on this platform)"];
  cachedSupport = { available: missing.length === 0, platform, missing };
  return cachedSupport;
}
