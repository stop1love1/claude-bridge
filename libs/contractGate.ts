import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  consumerPattern,
  endpointKey,
  extractEndpoints,
  removedEndpoints,
  type Endpoint,
} from "./contractSurface";

const execFileP = promisify(execFile);

/**
 * Cross-repo contract gate: after a run edits an app, did it remove or move
 * an HTTP endpoint that *another* registered app still calls?
 *
 * Per-repo verify cannot see this — each repo's own tests stay green while
 * the client hits a 404 in production. The gate compares the endpoints each
 * changed file declares at HEAD with what it declares now, then searches the
 * other apps' tracked files for callers of whatever disappeared.
 *
 * Local only (git + regex), no model call, so it costs nothing to run.
 */

export interface ContractHit {
  file: string;
  line: number;
  text: string;
}

export interface ContractImpact {
  repo: string;
  endpoint: Endpoint;
  hits: ContractHit[];
  /** The same task already has a run in this repo — likely handling it. */
  coveredInTask: boolean;
}

export interface RunContractCheck {
  verdict: "pass" | "drift" | "skipped";
  reason: string;
  removed: Endpoint[];
  added: Endpoint[];
  impacts: ContractImpact[];
  followUpTaskIds?: string[];
  durationMs: number;
}

export interface ConsumerApp {
  name: string;
  path: string;
}

const MAX_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HITS_PER_IMPACT = 5;
const GIT_TIMEOUT_MS = 15_000;
const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py)$/i;

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileP("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    // `git grep` exits 1 for "no match" — that is an answer, not a failure.
    const e = err as { code?: number; stdout?: string };
    if (e.code === 1 && typeof e.stdout === "string") return e.stdout;
    return null;
  }
}

/** Files changed against HEAD, tracked and untracked, relative to `cwd`. */
export async function changedFilesAgainstHead(cwd: string): Promise<string[] | null> {
  const out = await git(cwd, ["status", "--porcelain", "-uall", "--no-renames"]);
  if (out === null) return null;
  return out
    .split("\n")
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""));
}

function readNow(cwd: string, rel: string): string {
  const abs = join(cwd, rel);
  try {
    if (!existsSync(abs) || statSync(abs).size > MAX_FILE_BYTES) return "";
    return readFileSync(abs, "utf8");
  } catch {
    return "";
  }
}

export async function endpointDelta(
  cwd: string,
  files: string[],
): Promise<{ removed: Endpoint[]; added: Endpoint[] }> {
  const before: Endpoint[] = [];
  const after: Endpoint[] = [];
  for (const rel of files.filter((f) => SOURCE_RE.test(f)).slice(0, MAX_FILES)) {
    const old = (await git(cwd, ["show", `HEAD:${rel}`])) ?? "";
    before.push(...extractEndpoints(rel, old.length > MAX_FILE_BYTES ? "" : old));
    after.push(...extractEndpoints(rel, readNow(cwd, rel)));
  }
  // An endpoint moved between two changed files is not removed.
  const removed = removedEndpoints(before, after);
  const beforeKeys = new Set(before.map(endpointKey));
  const added = after.filter((e) => !beforeKeys.has(endpointKey(e)));
  return { removed, added };
}

export async function findCallers(app: ConsumerApp, endpoint: Endpoint): Promise<ContractHit[]> {
  const pattern = consumerPattern(endpoint.path);
  if (!pattern || !existsSync(app.path)) return [];
  const out = await git(app.path, [
    "grep", "-n", "-I", "-E", "--no-color", pattern, "--",
    ".", ":(exclude)**/*.lock", ":(exclude)**/package-lock.json", ":(exclude)**/*.min.js",
  ]);
  if (!out) return [];
  const hits: ContractHit[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    hits.push({ file: m[1], line: Number(m[2]), text: m[3].trim().slice(0, 200) });
    if (hits.length >= MAX_HITS_PER_IMPACT) break;
  }
  return hits;
}

export async function runContractCheck(opts: {
  cwd: string;
  changedFiles: string[] | null;
  consumers: ConsumerApp[];
  reposInTask: Set<string>;
}): Promise<RunContractCheck> {
  const start = Date.now();
  const done = (r: Omit<RunContractCheck, "durationMs">): RunContractCheck => ({
    ...r,
    durationMs: Date.now() - start,
  });

  const files = opts.changedFiles ?? (await changedFilesAgainstHead(opts.cwd));
  if (files === null) {
    return done({ verdict: "skipped", reason: "not a git checkout", removed: [], added: [], impacts: [] });
  }
  const { removed, added } = await endpointDelta(opts.cwd, files);
  if (removed.length === 0) {
    return done({
      verdict: "pass",
      reason: added.length ? `${added.length} endpoint(s) added, none removed` : "no endpoint removed",
      removed, added, impacts: [],
    });
  }
  if (opts.consumers.length === 0) {
    return done({
      verdict: "pass",
      reason: `${removed.length} endpoint(s) removed; no other app registered to check`,
      removed, added, impacts: [],
    });
  }

  const impacts: ContractImpact[] = [];
  for (const endpoint of removed) {
    for (const app of opts.consumers) {
      const hits = await findCallers(app, endpoint);
      if (hits.length > 0) {
        impacts.push({ repo: app.name, endpoint, hits, coveredInTask: opts.reposInTask.has(app.name) });
      }
    }
  }
  const open = impacts.filter((i) => !i.coveredInTask);
  if (open.length === 0) {
    return done({
      verdict: "pass",
      reason: impacts.length
        ? `removed endpoint(s) still called by ${[...new Set(impacts.map((i) => i.repo))].join(", ")}, already part of this task`
        : `${removed.length} endpoint(s) removed; no other app calls them`,
      removed, added, impacts,
    });
  }
  const repos = [...new Set(open.map((i) => i.repo))];
  return done({
    verdict: "drift",
    reason: `${open.map((i) => endpointKey(i.endpoint)).filter((v, k, a) => a.indexOf(v) === k).join(", ")} removed but still called by ${repos.join(", ")}`,
    removed, added, impacts,
  });
}

/** Body of the follow-up task that asks a consumer repo to catch up. */
export function followUpTaskBody(opts: {
  sourceTaskId: string;
  sourceTaskTitle: string;
  producer: string;
  consumer: string;
  impacts: ContractImpact[];
  added: Endpoint[];
}): string {
  const lines = [
    `Task \`${opts.sourceTaskId}\` (“${opts.sourceTaskTitle}”) changed the API of **${opts.producer}**. ` +
      `These endpoints were removed or moved, but **${opts.consumer}** still calls them:`,
    "",
  ];
  for (const i of opts.impacts) {
    lines.push(`- \`${endpointKey(i.endpoint)}\``);
    for (const h of i.hits) lines.push(`  - \`${h.file}:${h.line}\` — \`${h.text.replace(/`/g, "'")}\``);
  }
  if (opts.added.length > 0) {
    lines.push("", `Endpoints ${opts.producer} added in the same change (likely replacements):`, "");
    for (const e of opts.added) lines.push(`- \`${endpointKey(e)}\``);
  }
  lines.push(
    "",
    `Update ${opts.consumer} to the new API, or confirm the calls are dead code and remove them.`,
    "",
    `<!-- contract-followup:${opts.sourceTaskId}:${opts.consumer} -->`,
  );
  return lines.join("\n");
}

export function followUpMarker(sourceTaskId: string, consumer: string): string {
  return `<!-- contract-followup:${sourceTaskId}:${consumer} -->`;
}
