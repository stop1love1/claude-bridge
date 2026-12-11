/**
 * The HTTP endpoints a source file declares, read with patterns rather than
 * a parser — good enough to notice that an endpoint disappeared or moved,
 * which is all the contract gate needs. Covers:
 *
 * - Next.js app router: `app/.../route.ts` exporting GET/POST/…
 * - Next.js pages router: `pages/api/...` (method unknown → "*")
 * - Express / Fastify / Koa / Hono style: `router.get("/x", …)`
 * - NestJS: `@Controller("prefix")` + `@Get(":id")`
 * - FastAPI / Flask: `@app.get("/x")`, `@router.post(...)`, `@app.route("/x", methods=[…])`
 *
 * Not covered: response/request *shapes*, GraphQL, gRPC, OpenAPI files.
 */

export interface Endpoint {
  method: string;
  /** Normalised: leading slash, no trailing slash, params as `:name`. */
  path: string;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export function endpointKey(e: Endpoint): string {
  return `${e.method} ${e.path}`;
}

/** `/users/[id]`, `/users/{id}`, `/users/<int:id>` → `/users/:id`. */
export function normalizePath(raw: string): string {
  let p = raw.trim().split("?")[0];
  p = p.replace(/\[\[?\.\.\.(\w+)\]?\]/g, ":$1*"); // [...slug] / [[...slug]]
  p = p.replace(/\[(\w+)\]/g, ":$1");
  p = p.replace(/\{(\w+)(?::[^}]*)?\}/g, ":$1");
  p = p.replace(/<(?:\w+:)?(\w+)>/g, ":$1");
  p = p.replace(/\/+/g, "/");
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function joinPaths(a: string, b: string): string {
  return normalizePath(`${a}/${b}`);
}

/** Route path implied by a Next.js file location, or null if not a route file. */
function nextRoutePath(relPath: string): { path: string; router: "app" | "pages" } | null {
  const f = relPath.replace(/\\/g, "/");
  const app = f.match(/(?:^|\/)app\/(.*?)\/?route\.(?:ts|tsx|js|jsx|mjs)$/);
  if (app) {
    // Route groups `(group)` and parallel slots `@slot` do not appear in the URL.
    const segs = app[1].split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"));
    return { path: normalizePath(segs.join("/")), router: "app" };
  }
  const pages = f.match(/(?:^|\/)pages\/(api\/.*)\.(?:ts|tsx|js|jsx|mjs)$/);
  if (pages) {
    return { path: normalizePath(pages[1].replace(/\/index$/, "")), router: "pages" };
  }
  return null;
}

// One capture group (the string body), so callers can count groups.
const STR = String.raw`['"\`]([^'"\`]*)['"\`]`;

export function extractEndpoints(relPath: string, source: string): Endpoint[] {
  const found = new Map<string, Endpoint>();
  const add = (method: string, path: string) => {
    const e = { method: method.toUpperCase(), path: normalizePath(path) };
    found.set(endpointKey(e), e);
  };

  const next = nextRoutePath(relPath);
  if (next?.router === "app") {
    for (const m of HTTP_METHODS) {
      const re = new RegExp(
        String.raw`export\s+(?:async\s+)?function\s+${m}\b|export\s+const\s+${m}\s*=|export\s*\{[^}]*\b${m}\b[^}]*\}`,
      );
      if (re.test(source)) add(m, next.path);
    }
  } else if (next?.router === "pages") {
    add("*", next.path);
  }

  // router.get("/x"), app.post('/x'), fastify.delete(`/x`)
  const callRe = new RegExp(
    String.raw`\b[A-Za-z_$][\w$]*\.(get|post|put|patch|delete|head|options|all)\s*\(\s*${STR}`,
    "gi",
  );
  for (const m of source.matchAll(callRe)) {
    const path = m[2];
    if (!path.startsWith("/")) continue; // `map.get("key")`, `params.get("q")`
    add(m[1].toLowerCase() === "all" ? "*" : m[1], path);
  }

  // NestJS
  const controller = source.match(new RegExp(String.raw`@Controller\(\s*(?:${STR})?`));
  if (controller) {
    const prefix = controller[1] ?? "";
    const nestRe = new RegExp(
      String.raw`@(Get|Post|Put|Patch|Delete|Head|Options|All)\(\s*(?:${STR})?\s*\)`,
      "g",
    );
    for (const m of source.matchAll(nestRe)) {
      add(m[1] === "All" ? "*" : m[1], joinPaths(prefix, m[2] ?? ""));
    }
  }

  // FastAPI / Flask decorators
  const pyRe = new RegExp(
    String.raw`@[A-Za-z_][\w.]*\.(get|post|put|patch|delete|head|options)\(\s*${STR}`,
    "g",
  );
  for (const m of source.matchAll(pyRe)) add(m[1], m[2]);
  const flaskRe = new RegExp(
    String.raw`@[A-Za-z_][\w.]*\.route\(\s*${STR}(?:[^)]*methods\s*=\s*\[([^\]]*)\])?`,
    "g",
  );
  for (const m of source.matchAll(flaskRe)) {
    const methods = m[2] ? [...m[2].matchAll(/['"](\w+)['"]/g)].map((x) => x[1]) : ["GET"];
    for (const method of methods) add(method, m[1]);
  }

  return [...found.values()];
}

/**
 * Endpoints present before and gone after. A method that still serves the
 * path under `*` (or vice versa) does not count as removed.
 */
export function removedEndpoints(before: Endpoint[], after: Endpoint[]): Endpoint[] {
  const afterKeys = new Set(after.map(endpointKey));
  const afterWildPaths = new Set(after.filter((e) => e.method === "*").map((e) => e.path));
  const afterPaths = new Set(after.map((e) => e.path));
  return before.filter((e) => {
    if (afterKeys.has(endpointKey(e))) return false;
    if (afterWildPaths.has(e.path)) return false;
    if (e.method === "*" && afterPaths.has(e.path)) return false;
    return true;
  });
}

/**
 * A regex (for `git grep -E`) that finds a client calling `path`: static
 * segments literal, params matching a value or a `${…}` interpolation, and
 * a boundary after the last segment so `/users` does not match `/users-old`.
 */
export function consumerPattern(path: string): string | null {
  const segs = path.split("/").filter(Boolean);
  const staticChars = segs.filter((s) => !s.startsWith(":")).join("").length;
  // `/`, `/:id` or `/api` alone would match half of any codebase.
  if (segs.length === 0 || staticChars < 4 || segs.every((s) => s.startsWith(":"))) return null;
  const parts = segs.map((s) =>
    s.startsWith(":") ? String.raw`(\$\{[^}]+\}|[^/'"\` ?#]+)` : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return String.raw`/${parts.join("/")}([/'"\` ?#]|$)`;
}
