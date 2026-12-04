import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchUpstream = vi.fn();
const getSession = vi.fn();
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...a: unknown[]) => getSession(...a),
}));

import * as loginsRoute from "@/app/api/admin/registry-logins/route";
import * as loginRoute from "@/app/api/admin/registry-logins/[loginId]/route";
import * as testRoute from "@/app/api/admin/registry-logins/[loginId]/test/route";

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const LOGIN = `rlg_${"a".repeat(32)}`;
const TOKEN = "ghp_SECRET-token-value-1234567890";
const create = { host: "ghcr.io", username: "deploy-bot", token: TOKEN };
const replace = { username: "deploy-bot-2", token: TOKEN };
const test = { image: "ghcr.io/acme/app:1.4" };

interface Case {
  name: string;
  handler: Handler;
  method: "GET" | "POST" | "PUT" | "DELETE";
  params: Record<string, string>;
  path: string;
  body?: unknown;
  timeoutMs: number;
  /** none: no key is forwarded; admin: the page's Idempotency-Key is required (400) and forwarded */
  idempotency: "admin" | "none";
  status: number;
  badBodies?: unknown[];
}

const L = { loginId: LOGIN };
const cases: Case[] = [
  { name: "list", handler: loginsRoute.GET as unknown as Handler, method: "GET", params: {}, path: "v1/admin/registry-logins", timeoutMs: 20_000, idempotency: "none", status: 200 },
  {
    name: "add",
    handler: loginsRoute.POST as unknown as Handler,
    method: "POST",
    params: {},
    path: "v1/admin/registry-logins",
    body: create,
    timeoutMs: 20_000,
    idempotency: "admin",
    status: 201,
    badBodies: [
      { ...create, extra: 1 },
      { host: "ghcr.io", username: "bot" },
      { host: "ghcr.io", token: TOKEN },
      { username: "bot", token: TOKEN },
      { ...create, host: "https://ghcr.io" },
      { ...create, host: "ghcr.io/acme" },
      { ...create, host: "localhost" },
      { ...create, username: "" },
      { ...create, token: "" },
      { ...create, token: `${TOKEN}\n` + "x".repeat(10) + "\u0000" },
      { ...create, token: "t".repeat(4097) },
      { ...create, username: "u".repeat(257) },
      { ...create, id: LOGIN },
    ],
  },
  {
    name: "replace",
    handler: loginRoute.PUT as unknown as Handler,
    method: "PUT",
    params: L,
    path: `v1/admin/registry-logins/${LOGIN}`,
    body: replace,
    timeoutMs: 20_000,
    idempotency: "admin",
    status: 200,
    // The host is the login's identity: it never changes.
    badBodies: [{ ...replace, host: "ghcr.io" }, { username: "bot" }, { token: TOKEN }, { ...replace, token: "" }, { ...replace, token: "a\u0007b" }, {}],
  },
  {
    name: "remove",
    handler: loginRoute.DELETE as unknown as Handler,
    method: "DELETE",
    params: L,
    path: `v1/admin/registry-logins/${LOGIN}`,
    body: {},
    timeoutMs: 20_000,
    idempotency: "admin",
    status: 200,
    badBodies: [{ force: true }, { host: "ghcr.io" }],
  },
  {
    name: "test",
    handler: testRoute.POST as unknown as Handler,
    method: "POST",
    params: L,
    path: `v1/admin/registry-logins/${LOGIN}/test`,
    body: test,
    timeoutMs: 45_000,
    idempotency: "admin",
    status: 200,
    // The image is the only thing a test names: the login is the path's, the credentials are never sent again.
    badBodies: [{}, { image: "" }, { ...test, token: TOKEN }, { ...test, username: "bot" }, { ...test, host: "ghcr.io" }, { image: "i".repeat(256) }],
  },
];

function req(method: string, over: { headers?: Record<string, string>; body?: unknown; raw?: string } = {}) {
  return new Request("http://localhost:3000/x", {
    method,
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...over.headers },
    body: method === "GET" ? undefined : (over.raw ?? (over.body === undefined ? undefined : JSON.stringify(over.body))),
  });
}
const headersFor = (c: Case, key: string): Record<string, string> => (c.idempotency === "admin" ? { "Idempotency-Key": key } : {});
const ctxOf = (params: Record<string, string>) => ({ params: Promise.resolve(params) });
const okResponse = (c: Case) => ({ status: c.status, ok: true, data: { data: {} } });

beforeEach(() => {
  fetchUpstream.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
});

describe("registry login BFF routes", () => {
  for (const c of cases) {
    describe(c.name, () => {
      it("forwards the exact path, method, token, key and timeout", async () => {
        fetchUpstream.mockResolvedValue(okResponse(c));
        const res = await c.handler(req(c.method, { headers: headersFor(c, "idem-1"), body: c.body }), ctxOf(c.params));
        expect(res.status).toBe(c.status);
        expect(fetchUpstream).toHaveBeenCalledTimes(1);
        const [path, opts] = fetchUpstream.mock.calls[0]!;
        expect(path).toBe(c.path);
        expect(opts).toMatchObject({ method: c.method, accessToken: "tok" });
        expect(opts.timeoutMs).toBe(c.timeoutMs);
        if (c.body !== undefined) expect(opts.body).toEqual(c.body);
        expect(res.headers.get("cache-control")).toContain("no-store");
      });

      it("a bad path segment is a 400 before the session is read", async () => {
        if (Object.keys(c.params).length === 0) return;
        for (const bad of ["../x", "a".repeat(129)]) {
          const res = await c.handler(req(c.method, { headers: headersFor(c, "k"), body: c.body }), ctxOf({ loginId: bad }));
          expect(res.status).toBe(400);
        }
        expect(getSession).not.toHaveBeenCalled();
        expect(fetchUpstream).not.toHaveBeenCalled();
      });

      if (c.method !== "GET") {
        it("a wrong CSRF token or a foreign Origin is a 403 and the API is not called", async () => {
          for (const headers of [{ "X-CSRF-Token": "bad" }, { Origin: "http://evil.test" }] as Record<string, string>[]) {
            const res = await c.handler(req(c.method, { headers: { ...headersFor(c, "k"), ...headers }, body: c.body }), ctxOf(c.params));
            expect(res.status).toBe(403);
          }
          expect(fetchUpstream).not.toHaveBeenCalled();
        });

        it("a request with no session is a 401 and the API is not called", async () => {
          getSession.mockResolvedValue(null);
          expect((await c.handler(req(c.method, { headers: headersFor(c, "k"), body: c.body }), ctxOf(c.params))).status).toBe(401);
          expect(fetchUpstream).not.toHaveBeenCalled();
        });
      } else {
        it("an unauthenticated GET is a 401 and the API is not called", async () => {
          getSession.mockResolvedValue(null);
          expect((await c.handler(req("GET"), ctxOf(c.params))).status).toBe(401);
          expect(fetchUpstream).not.toHaveBeenCalled();
        });
      }

      if (c.badBodies) {
        it("refuses bodies outside the strict contract before the API, and never repeats a value it was given", async () => {
          for (const body of c.badBodies!) {
            const res = await c.handler(req(c.method, { headers: headersFor(c, "k"), body }), ctxOf(c.params));
            expect(res.status, JSON.stringify(body)).toBe(400);
            const text = await res.text();
            expect(text).toContain("VALIDATION_ERROR");
            expect(text).not.toContain(TOKEN);
            expect(text).not.toContain("deploy-bot");
          }
          expect(fetchUpstream).not.toHaveBeenCalled();
        });
      }

      if (c.idempotency === "admin") {
        it("requires the Idempotency-Key and forwards the page's own", async () => {
          expect((await c.handler(req(c.method, { body: c.body }), ctxOf(c.params))).status).toBe(400);
          expect(fetchUpstream).not.toHaveBeenCalled();
          fetchUpstream.mockResolvedValue(okResponse(c));
          await c.handler(req(c.method, { headers: { "Idempotency-Key": "admin-key-1" }, body: c.body }), ctxOf(c.params));
          expect(fetchUpstream.mock.calls[0]![1].idempotencyKey).toBe("admin-key-1");
        });

        it("needs a JSON body: an empty one is a 400", async () => {
          expect((await c.handler(req(c.method, { headers: { "Idempotency-Key": "k" } }), ctxOf(c.params))).status).toBe(400);
          expect(fetchUpstream).not.toHaveBeenCalled();
        });
      }
    });
  }

  it("the API's refusal comes back unchanged and holds nothing the page sent", async () => {
    fetchUpstream.mockResolvedValue({
      status: 409,
      ok: false,
      error: { error: { code: "ALREADY_EXISTS", message: "A login for this registry already exists. Replace it instead.", details: [{ field: "host", message: "exists", reason: "registry_login_host_taken" }] } },
    });
    const res = await (loginsRoute.POST as unknown as Handler)(req("POST", { headers: { "Idempotency-Key": "k" }, body: create }), ctxOf({}));
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).toContain("ALREADY_EXISTS");
    expect(text).not.toContain(TOKEN);
  });

  it("the routes export only the verbs of the design: no PATCH, no token read", () => {
    expect(Object.keys(loginsRoute).sort()).toEqual(["GET", "POST"]);
    expect(Object.keys(loginRoute).sort()).toEqual(["DELETE", "PUT"]);
    expect(Object.keys(testRoute)).toEqual(["POST"]);
  });
});
