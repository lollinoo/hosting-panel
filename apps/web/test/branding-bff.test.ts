// The panel's route for the Branding form: it forwards the one call the form makes, and refuses before the API what the
// API would refuse, with the same rules (the contracts' own schema).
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

import * as route from "@/app/api/admin/branding/route";

const GOOD = { name: "Studio Rossi", accent: "teal" };

function req(method: string, over: { headers?: Record<string, string>; body?: unknown } = {}) {
  return new Request("http://localhost:3000/x", {
    method,
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...over.headers },
    body: over.body === undefined ? undefined : JSON.stringify(over.body),
  });
}

beforeEach(() => {
  fetchUpstream.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
});

describe("PATCH /api/admin/branding", () => {
  it("forwards the name and the accent to the administrator's route, with the session's token", async () => {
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
      { name: "a‮b", accent: "blue" },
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

describe("the module", () => {
  it("offers the one call the form makes", () => {
    expect(Object.keys(route).sort()).toEqual(["PATCH"]);
  });
});
