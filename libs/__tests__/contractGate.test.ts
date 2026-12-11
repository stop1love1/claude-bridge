import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followUpMarker, followUpTaskBody, runContractCheck } from "../contractGate";

let root: string;

function repo(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "contract-gate-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runContractCheck", () => {
  it("flags a removed route that another app still calls", async () => {
    const api = repo("api", {
      "app/api/courses/[id]/route.ts": "export async function GET() {}\nexport async function DELETE() {}\n",
    });
    const web = repo("web", {
      "src/client.ts": "export const del = (id: string) => fetch(`/api/courses/${id}`, { method: 'DELETE' });\n",
    });
    // The run deletes the whole route file and adds a renamed one.
    unlinkSync(join(api, "app/api/courses/[id]/route.ts"));
    mkdirSync(join(api, "app/api/classes/[id]"), { recursive: true });
    writeFileSync(join(api, "app/api/classes/[id]/route.ts"), "export async function GET() {}\n");

    const r = await runContractCheck({
      cwd: api,
      changedFiles: null,
      consumers: [{ name: "web", path: web }],
      reposInTask: new Set(),
    });
    expect(r.verdict).toBe("drift");
    expect(r.removed.map((e) => `${e.method} ${e.path}`).sort()).toEqual([
      "DELETE /api/courses/:id",
      "GET /api/courses/:id",
    ]);
    expect(r.added).toEqual([{ method: "GET", path: "/api/classes/:id" }]);
    expect(r.impacts[0]).toMatchObject({ repo: "web", coveredInTask: false });
    expect(r.impacts[0].hits[0]).toMatchObject({ file: "src/client.ts", line: 1 });
    expect(r.reason).toContain("web");
  });

  it("passes when the consumer is already part of the task", async () => {
    const api = repo("api", { "src/routes.ts": `router.get("/orders/:id", h);\n` });
    const web = repo("web", { "src/a.ts": `fetch("/orders/7")\n` });
    writeFileSync(join(api, "src/routes.ts"), `router.get("/purchases/:id", h);\n`);
    const r = await runContractCheck({
      cwd: api,
      changedFiles: ["src/routes.ts"],
      consumers: [{ name: "web", path: web }],
      reposInTask: new Set(["web"]),
    });
    expect(r.verdict).toBe("pass");
    expect(r.impacts).toHaveLength(1);
    expect(r.impacts[0].coveredInTask).toBe(true);
  });

  it("passes when nothing calls the removed route", async () => {
    const api = repo("api", { "src/routes.ts": `router.get("/orders/:id", h);\n` });
    const web = repo("web", { "src/a.ts": `fetch("/orders-archive/7")\n` });
    writeFileSync(join(api, "src/routes.ts"), "");
    const r = await runContractCheck({
      cwd: api,
      changedFiles: ["src/routes.ts"],
      consumers: [{ name: "web", path: web }],
      reposInTask: new Set(),
    });
    expect(r.verdict).toBe("pass");
    expect(r.removed).toHaveLength(1);
    expect(r.impacts).toEqual([]);
  });

  it("passes when no endpoint was removed", async () => {
    const api = repo("api", { "src/routes.ts": `router.get("/orders/:id", h);\n` });
    writeFileSync(join(api, "src/routes.ts"), `router.get("/orders/:id", h);\nrouter.post("/orders", h);\n`);
    const r = await runContractCheck({ cwd: api, changedFiles: null, consumers: [], reposInTask: new Set() });
    expect(r.verdict).toBe("pass");
    expect(r.added).toEqual([{ method: "POST", path: "/orders" }]);
  });

  it("skips outside a git checkout", async () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    const r = await runContractCheck({ cwd: dir, changedFiles: null, consumers: [], reposInTask: new Set() });
    expect(r.verdict).toBe("skipped");
  });
});

describe("followUpTaskBody", () => {
  it("lists callers and carries a dedupe marker", () => {
    const body = followUpTaskBody({
      sourceTaskId: "t_20261211_001",
      sourceTaskTitle: "Rename courses",
      producer: "api",
      consumer: "web",
      impacts: [{
        repo: "web",
        endpoint: { method: "GET", path: "/api/courses/:id" },
        hits: [{ file: "src/a.ts", line: 3, text: "fetch(`/api/courses/${id}`)" }],
        coveredInTask: false,
      }],
      added: [{ method: "GET", path: "/api/classes/:id" }],
    });
    expect(body).toContain("`GET /api/courses/:id`");
    expect(body).toContain("src/a.ts:3");
    expect(body).toContain("GET /api/classes/:id");
    expect(body).toContain(followUpMarker("t_20261211_001", "web"));
  });
});
