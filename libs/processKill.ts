import { spawn, type ChildProcess } from "node:child_process";

export function treeKill(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): boolean {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    return false;
  }

  if (process.platform === "win32") {
    try {
      const tk = spawn(
        "taskkill",
        ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", windowsHide: true },
      );
      tk.on("error", () => { });
    } catch {
      try { child.kill(signal); } catch { }
    }
    return true;
  }

  // A child spawned with `detached: true` leads its own process group, so
  // signalling `-pid` also reaches what it started (`sh -c "npm test"` →
  // npm → node). Only for children registered as group leaders: `-pid` for
  // anything else would name some other group, and `-1` names every process.
  if (groupLeaders.has(child) && pid > 1) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
    }
  }
  try { child.kill(signal); return true; } catch { return false; }
}

const groupLeaders = new WeakSet<ChildProcess>();

/** Call right after `spawn(..., { detached: true })` on POSIX. */
export function markProcessGroupLeader(child: ChildProcess): void {
  if (process.platform !== "win32") groupLeaders.add(child);
}
