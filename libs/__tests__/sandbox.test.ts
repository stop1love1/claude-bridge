import { describe, expect, it } from "vitest";
import {
  appForCwd,
  DEFAULT_SANDBOX_DOMAINS,
  defaultWritablePaths,
  isValidSandboxDomain,
  sandboxSettingsFor,
  sandboxSupport,
} from "../sandbox";
import { normalizeSandbox } from "../apps/manifest";

describe("sandboxSettingsFor", () => {
  it("is null unless enabled — today's behaviour is unchanged", () => {
    expect(sandboxSettingsFor(undefined)).toBeNull();
    expect(sandboxSettingsFor({})).toBeNull();
    expect(sandboxSettingsFor({ enabled: false, allowedDomains: ["x.com"] })).toBeNull();
  });

  it("fails closed and removes the escape hatch", () => {
    const s = sandboxSettingsFor({ enabled: true })!;
    expect(s).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
    });
  });

  it("merges extra hosts with the defaults, dropping invalid ones", () => {
    const s = sandboxSettingsFor({
      enabled: true,
      allowedDomains: ["api.example.com", "*.corp.example", "bad host", "github.com"],
      allowLocalBinding: false,
    })!;
    const net = s.network as { allowedDomains: string[]; allowLocalBinding: boolean };
    expect(net.allowedDomains).toEqual([...DEFAULT_SANDBOX_DOMAINS, "api.example.com", "*.corp.example"]);
    expect(net.allowLocalBinding).toBe(false);
    expect((s.filesystem as { allowWrite: string[] }).allowWrite).toEqual(defaultWritablePaths());
  });
});

describe("isValidSandboxDomain", () => {
  it.each([
    ["example.com", true],
    ["*.example.com", true],
    ["localhost", true],
    ["a_b.com", false],
    ["*", false],
    ["http://x.com", false],
    ["x.com/path", false],
  ])("%s → %s", (d, ok) => expect(isValidSandboxDomain(d)).toBe(ok));
});

describe("appForCwd", () => {
  const apps = [
    { name: "web", path: "/srv/web", sandbox: { enabled: true } },
    { name: "web-admin", path: "/srv/web-admin" },
    { name: "nested", path: "/srv/web/packages/nested" },
  ];

  it("matches the app root, its worktrees and subdirs, preferring the deepest app", () => {
    expect(appForCwd(apps, "/srv/web")?.name).toBe("web");
    expect(appForCwd(apps, "/srv/web/.bridge-worktrees/abc")?.name).toBe("web");
    expect(appForCwd(apps, "/srv/web/packages/nested/src")?.name).toBe("nested");
  });

  it("does not match a sibling that shares a prefix", () => {
    expect(appForCwd(apps, "/srv/web-admin/src")?.name).toBe("web-admin");
    expect(appForCwd(apps, "/srv/webby")).toBeNull();
  });
});

describe("normalizeSandbox (manifest)", () => {
  it("keeps only meaningful, valid fields", () => {
    expect(normalizeSandbox(undefined)).toBeUndefined();
    expect(normalizeSandbox({ enabled: false })).toBeUndefined();
    expect(
      normalizeSandbox({ enabled: true, allowedDomains: [" API.Example.com ", "bad host", 3], allowLocalBinding: true }),
    ).toEqual({ enabled: true, allowedDomains: ["api.example.com"] });
    expect(normalizeSandbox({ allowLocalBinding: false })).toEqual({ allowLocalBinding: false });
  });
});

describe("sandboxSupport", () => {
  it("reports the platform and what is missing", () => {
    const s = sandboxSupport(true);
    expect(s.platform).toBe(process.platform);
    expect(s.available).toBe(s.missing.length === 0);
  });
});

describe("writeSessionSettings", () => {
  it("adds the sandbox only for a cwd inside a sandboxed app", async () => {
    const { vi } = await import("vitest");
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    vi.resetModules();
    vi.doMock("../apps", () => ({
      loadApps: () => [
        { name: "boxed", path: "/srv/boxed", sandbox: { enabled: true } },
        { name: "open", path: "/srv/open" },
      ],
    }));
    const { writeSessionSettings } = await import("../permissionSettings");
    const dir = mkdtempSync(join(tmpdir(), "perm-settings-"));
    try {
      const read = (cwd: string | null) =>
        JSON.parse(readFileSync(writeSessionSettings(join(dir, "s.json"), cwd), "utf8"));
      expect(read("/srv/boxed/.bridge-worktrees/x").sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
      expect(read("/srv/open").sandbox).toBeUndefined();
      expect(read(null).sandbox).toBeUndefined();
      expect(read("/srv/boxed").hooks.PreToolUse).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.doUnmock("../apps");
    }
  });
});
