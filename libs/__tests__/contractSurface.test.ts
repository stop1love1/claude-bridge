import { describe, expect, it } from "vitest";
import {
  consumerPattern,
  endpointKey,
  extractEndpoints,
  normalizePath,
  removedEndpoints,
} from "../contractSurface";

const keys = (rel: string, src: string) => extractEndpoints(rel, src).map(endpointKey).sort();

describe("normalizePath", () => {
  it("unifies param syntaxes and slashes", () => {
    expect(normalizePath("users/[id]/")).toBe("/users/:id");
    expect(normalizePath("/users/{id}")).toBe("/users/:id");
    expect(normalizePath("/users/{id:int}")).toBe("/users/:id");
    expect(normalizePath("/users/<int:id>")).toBe("/users/:id");
    expect(normalizePath("/docs/[...slug]")).toBe("/docs/:slug*");
    expect(normalizePath("/docs/[[...slug]]")).toBe("/docs/:slug*");
    expect(normalizePath("//a//b?x=1")).toBe("/a/b");
  });
});

describe("extractEndpoints", () => {
  it("reads Next app-router handlers, skipping route groups", () => {
    const src = `export async function GET() {}\nexport const POST = handler;\n`;
    expect(keys("app/(admin)/api/users/[id]/route.ts", src)).toEqual([
      "GET /api/users/:id",
      "POST /api/users/:id",
    ]);
  });

  it("reads re-exported handlers", () => {
    expect(keys("src/app/api/x/route.ts", "export { GET, DELETE } from './h';")).toEqual([
      "DELETE /api/x",
      "GET /api/x",
    ]);
  });

  it("reads pages/api files as any-method", () => {
    expect(keys("pages/api/orders/index.ts", "export default fn")).toEqual(["* /api/orders"]);
  });

  it("reads express-style calls and ignores non-path gets", () => {
    const src = `router.get("/items/:id", h);\napp.post('/items', h);\nmap.get("key");\nparams.get('q');`;
    expect(keys("src/routes.ts", src)).toEqual(["GET /items/:id", "POST /items"]);
  });

  it("reads NestJS controllers", () => {
    const src = `@Controller('courses')\nclass C {\n  @Get()\n  list() {}\n  @Patch(':id')\n  edit() {}\n}`;
    expect(keys("src/courses.controller.ts", src)).toEqual(["GET /courses", "PATCH /courses/:id"]);
  });

  it("reads FastAPI and Flask decorators", () => {
    const src = `@app.get("/health")\n@router.delete("/items/{item_id}")\n@bp.route("/login", methods=["GET", "POST"])\n@bp.route("/about")`;
    expect(keys("main.py", src)).toEqual([
      "DELETE /items/:item_id",
      "GET /about",
      "GET /health",
      "GET /login",
      "POST /login",
    ]);
  });
});

describe("removedEndpoints", () => {
  it("reports what disappeared, tolerating moves to a wildcard method", () => {
    const before = [
      { method: "GET", path: "/a" },
      { method: "POST", path: "/b" },
      { method: "*", path: "/c" },
    ];
    const after = [
      { method: "*", path: "/b" },
      { method: "GET", path: "/c" },
    ];
    expect(removedEndpoints(before, after)).toEqual([{ method: "GET", path: "/a" }]);
  });
});

describe("consumerPattern", () => {
  const match = (path: string, text: string) => new RegExp(consumerPattern(path)!).test(text);

  it("matches literal and interpolated calls", () => {
    expect(match("/api/users/:id", `fetch("/api/users/42")`)).toBe(true);
    expect(match("/api/users/:id", "fetch(`/api/users/${user.id}`)")).toBe(true);
    expect(match("/api/users/:id", `axios.get(base + "/api/users/" + id)`)).toBe(false);
  });

  it("respects the trailing boundary", () => {
    expect(match("/api/users", `fetch("/api/users-old")`)).toBe(false);
    expect(match("/api/users", `fetch("/api/users?page=2")`)).toBe(true);
    expect(match("/api/users", `fetch("/api/users")`)).toBe(true);
  });

  it("refuses paths too generic to search for", () => {
    expect(consumerPattern("/")).toBeNull();
    expect(consumerPattern("/:id")).toBeNull();
    expect(consumerPattern("/api")).toBeNull();
    expect(consumerPattern("/users")).not.toBeNull();
  });

  it("works with git grep -E (no PCRE-only syntax)", () => {
    expect(consumerPattern("/abc-d/:id")!).not.toMatch(/\\d|\(\?/);
  });
});
