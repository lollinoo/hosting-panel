// BFF routes for panel branding: PATCH settings, PUT/DELETE assets, POST test-email, and public GET asset proxy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchUpstream = vi.fn();
const getSession = vi.fn();
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...a: unknown[]) => getSession(...a),
}));

import * as route from "@/app/api/admin/branding/route";
import * as customer from "@/app/api/admin/branding/customers/[orgId]/route";
import * as owner from "@/app/api/bff/orgs/[orgId]/branding/editor/route";
import * as customerTest from "@/app/api/admin/branding/customers/[orgId]/test-email/route";
import * as domain from "@/app/api/admin/branding/customers/[orgId]/domain/route";
import * as verifyDomain from "@/app/api/admin/branding/customers/[orgId]/domain/verify/route";
import * as assetAdminRoute from "@/app/api/admin/branding/assets/[slot]/route";
import * as testEmailRoute from "@/app/api/admin/branding/test-email/route";
import * as assetPublicRoute from "@/app/api/branding/assets/[slot]/route";

const GOOD = { name: "Studio Rossi", accent: "teal" };

function req(method: string, over: { url?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new Request(over.url ?? "http://localhost:3000/x", {
    method,
    headers: {
      Host: "localhost:3000",
      Origin: "http://localhost:3000",
      "X-CSRF-Token": "csrf",
      ...(over.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...over.headers,
    },
    body: over.body === undefined ? undefined : JSON.stringify(over.body),
  });
}

beforeEach(() => {
  fetchUpstream.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PATCH /api/admin/branding", () => {
  it("forwards the branding update to the administrator's route, with the session's token", async () => {
    fetchUpstream.mockResolvedValue({ status: 200, ok: true, data: { data: GOOD } });
    const res = await route.PATCH(req("PATCH", { body: GOOD }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: GOOD });
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const [path, opts] = fetchUpstream.mock.calls[0]!;
    expect(path).toBe("v1/admin/branding");
    expect(opts).toMatchObject({ method: "PATCH", accessToken: "tok", body: GOOD });
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("refuses a body the API would refuse, and does not call it", async () => {
    for (const body of [
      { name: "", accent: "blue" },
      { name: "   ", accent: "blue" },
      { name: "a".repeat(41), accent: "blue" },
      { name: "a\u202Eb", accent: "blue" },
      { name: "Rossi", accent: "pink" },
      { name: "Rossi" },
      { accent: "blue" },
      { name: "Rossi", accent: "blue", extra: true },
    ]) {
      const res = await route.PATCH(req("PATCH", { body }));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.text()).toContain("VALIDATION_ERROR");
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a wrong CSRF token, a foreign Origin and a missing session are refused before the API", async () => {
    for (const headers of [{ "X-CSRF-Token": "bad" }, { Origin: "http://evil.test" }] as Record<string, string>[]) {
      expect((await route.PATCH(req("PATCH", { headers, body: GOOD }))).status).toBe(403);
    }
    getSession.mockResolvedValue(null);
    expect((await route.PATCH(req("PATCH", { body: GOOD }))).status).toBeGreaterThanOrEqual(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("hands the API's refusal back unchanged", async () => {
    fetchUpstream.mockResolvedValue({
      status: 403,
      ok: false,
      error: { error: { code: "PERMISSION_DENIED", message: "no", details: [] } },
    });
    const res = await route.PATCH(req("PATCH", { body: GOOD }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("PERMISSION_DENIED");
  });
});

describe("PUT/DELETE /api/admin/branding/assets/[slot]", () => {
  it("forwards valid upload and delete calls and rejects unknown slots", async () => {
    const bad = await assetAdminRoute.PUT(req("PUT", { body: { dataBase64: "AAAA" } }), {
      params: Promise.resolve({ slot: "banner" }),
    });
    expect(bad.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce({ status: 200, ok: true, data: { data: GOOD } });
    const put = await assetAdminRoute.PUT(req("PUT", { body: { dataBase64: "iVBORw0KGgo=" } }), {
      params: Promise.resolve({ slot: "logo_light" }),
    });
    expect(put.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/branding/assets/logo_light",
      expect.objectContaining({ method: "PUT", accessToken: "tok", body: { dataBase64: "iVBORw0KGgo=" } }),
    );

    fetchUpstream.mockResolvedValueOnce({ status: 200, ok: true, data: { data: GOOD } });
    const del = await assetAdminRoute.DELETE(req("DELETE"), {
      params: Promise.resolve({ slot: "favicon" }),
    });
    expect(del.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/branding/assets/favicon",
      expect.objectContaining({ method: "DELETE", accessToken: "tok" }),
    );
  });
});

describe("POST /api/admin/branding/test-email", () => {
  it("validates payload and forwards with extended mail timeout", async () => {
    const bad = await testEmailRoute.POST(req("POST", { body: { to: "bad", kind: "test", locale: "it" } }));
    expect(bad.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce({ status: 200, ok: true, data: { data: { outcome: "sent", problem: null, detail: null } } });
    const ok = await testEmailRoute.POST(
      req("POST", { body: { to: "admin@rossi.test", kind: "password_reset", locale: "it" } }),
    );
    expect(ok.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/branding/test-email",
      expect.objectContaining({ method: "POST", timeoutMs: 25_000 }),
    );
  });
});

describe("GET /api/branding/assets/[slot]", () => {
  it("returns 404 for unknown slot and proxies binary image with sandbox headers and 304 support", async () => {
    const unknown = await assetPublicRoute.GET(new Request("http://localhost:3000/api/branding/assets/bad"), {
      params: Promise.resolve({ slot: "bad" }),
    });
    expect(unknown.status).toBe(404);

    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    fetchStub.mockResolvedValueOnce(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: {
          "content-type": "image/png",
          etag: '"abc123"',
          "cache-control": "public, max-age=31536000, immutable",
        },
      }),
    );

    const ok = await assetPublicRoute.GET(
      new Request("http://localhost:3000/api/branding/assets/logo_light?v=abc123"),
      { params: Promise.resolve({ slot: "logo_light" }) },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("etag")).toBe('"abc123"');
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // Rejects unexpected upstream MIME (e.g., SVG)
    fetchStub.mockResolvedValueOnce(new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } }));
    const blocked = await assetPublicRoute.GET(
      new Request("http://localhost:3000/api/branding/assets/logo_light"),
      { params: Promise.resolve({ slot: "logo_light" }) },
    );
    expect(blocked.status).toBe(502);

    // Forwards 304 Not Modified
    fetchStub.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"abc123"' } }));
    const notMod = await assetPublicRoute.GET(
      new Request("http://localhost:3000/api/branding/assets/logo_light?v=abc123", {
        headers: { "If-None-Match": '"abc123"' },
      }),
      { params: Promise.resolve({ slot: "logo_light" }) },
    );
    expect(notMod.status).toBe(304);
  });
});

describe("customer branding", () => {
  const orgId = "org_alfa";
  const context = { params: Promise.resolve({ orgId }) };
  const path = "v1/admin/branding/customers/org_alfa";
  const patch = { revision: 1, fields: { "links.websiteUrl": null }, inherit: ["assets.logoLight"] };
  it.each([
    [customer.PATCH, "PATCH", path, { ...patch, delegation: { identity: true, access: false } }],
    [owner.PATCH, "PATCH", "v1/organizations/org_alfa/branding/editor", patch],
    [customerTest.POST, "POST", path + "/test-email", { to: "ops@example.test", locale: "en", kind: "notification" }],
    [domain.PUT, "PUT", path + "/domain", { hostname: "panel.alfa.it" }],
    [domain.DELETE, "DELETE", path + "/domain", { txtValue: "current-proof" }],
    [verifyDomain.POST, "POST", path + "/domain/verify", undefined],
  ] as const)("checks the organization and CSRF before forwarding %s %s %s", async (handler, method, url, body) => {
    getSession.mockResolvedValue({ accessToken: "tok", activeOrgId: orgId, csrfToken: "csrf" });
    const unsafe = { params: Promise.resolve({ orgId: "../beta" }) };
    expect((await handler(req(method, { body }), unsafe)).status).toBe(400);
    expect((await handler(req(method, { body, headers: { "X-CSRF-Token": "bad" } }), context)).status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
    fetchUpstream.mockResolvedValue({ status: 200, ok: true, data: { data: null } });
    expect((await handler(req(method, { body }), context)).status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(url, expect.objectContaining({ accessToken: "tok", method, body }));
  });

  it("rejects unrecognized fields, customer image metadata, invalid hosts and invalid test recipients", async () => {
    const bad = { revision: 1, fields: { "links.other": "hidden" } };
    expect((await owner.PATCH(req("PATCH", { body: bad }), context)).status).toBe(400);
    expect((await customer.PATCH(req("PATCH", { body: { revision: 1, assets: { logo_light: { version: 1 } } } }), context)).status).toBe(400);
    expect((await domain.DELETE(req("DELETE", {}), context)).status).toBe(400);
    expect((await verifyDomain.POST(req("POST", { body: { hostname: "other.example.test" } }), context)).status).toBe(400);
    expect((await domain.PUT(req("PUT", { body: { hostname: "https://panel.alfa.it" } }), context)).status).toBe(400);
    expect((await customerTest.POST(req("POST", { body: { to: "bad", locale: "it", kind: "test" } }), context)).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("the module", () => {
  it("offers the one call the form makes", () => {
    expect(Object.keys(route).sort()).toEqual(["PATCH"]);
  });
});
