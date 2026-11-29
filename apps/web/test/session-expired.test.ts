import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyUpstream } from "@/lib/server-api";
import { GET as getExpired } from "@/app/api/session/expired/route";
import { encryptSession, SESSION_COOKIE_NAME } from "@/lib/session";
import { getSessionFromRequest } from "@/lib/server-session";

const fetchUpstream = vi.hoisted(() => vi.fn());
vi.mock("@/lib/upstream", async (orig) => ({
  ...(await orig<typeof import("@/lib/upstream")>()),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));

const session = {
  accessToken: "sentinel-access-token",
  csrfToken: "csrf-sentinel-value",
  activeConsole: "customer" as const,
  activeOrgSlug: null,
  user: {
    id: "user_1",
    email: "owner@example.test",
    name: "Owner",
    globalRoles: [],
    hostingAdminOrgIds: [],
    locale: "en" as const,
    isServerAdmin: false,
    mustChangePassword: false,
  },
};
const expiredReqWith = (cookie?: string) =>
  new Request("http://localhost:3000/api/session/expired", { headers: cookie ? { Cookie: cookie } : {} });
const expiredReq = async (withSession: boolean) => expiredReqWith(withSession ? `${SESSION_COOKIE_NAME}=${await encryptSession(session)}` : undefined);
// The route clears a cookie with an empty value and a zero lifetime.
const clears = (res: Response) => {
  const setCookie = (res.headers.get("set-cookie") ?? "").toLowerCase();
  return setCookie.includes(`${SESSION_COOKIE_NAME}=;`) && setCookie.includes("max-age=0");
};

describe("dead API session handling", () => {
  it("classifyUpstream tells a dead session, a missing resource and other failures apart", () => {
    expect(classifyUpstream({ ok: true, status: 200 })).toBe("ok");
    expect(classifyUpstream({ ok: false, status: 401 })).toBe("expired");
    expect(classifyUpstream({ ok: false, status: 404 })).toBe("notFound");
    expect(classifyUpstream({ ok: false, status: 403 })).toBe("error");
    expect(classifyUpstream({ ok: false, status: 500 })).toBe("error");
    expect(classifyUpstream({ ok: false, status: 502 })).toBe("error");
  });

  describe("GET /api/session/expired", () => {
    beforeEach(() => fetchUpstream.mockReset());

    it("sends a visitor with no session to /login without asking the API", async () => {
      const res = await getExpired(await expiredReq(false));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/login");
      expect(clears(res)).toBe(true);
      expect(fetchUpstream).not.toHaveBeenCalled();
    });

    it("clears a cookie that holds no session and sends to /login without asking the API", async () => {
      const res = await getExpired(expiredReqWith(`${SESSION_COOKIE_NAME}=garbage`));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/login");
      expect(clears(res)).toBe(true);
      expect(fetchUpstream).not.toHaveBeenCalled();
    });

    it("clears the cookie and sends to /login when the API no longer accepts the session", async () => {
      fetchUpstream.mockResolvedValue({ ok: false, status: 401, error: null });
      const res = await getExpired(await expiredReq(true));
      expect(fetchUpstream).toHaveBeenCalledWith("v1/me", expect.objectContaining({ accessToken: "sentinel-access-token" }));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/login");
      expect(clears(res)).toBe(true);
    });

    // A page on another site can send the browser here: a live session must survive it.
    it("keeps the cookie of a live session and sends it back to the panel", async () => {
      fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
      const res = await getExpired(await expiredReq(true));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe("/");
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("keeps the cookie when the API cannot answer: a 503, no answer or a timeout", async () => {
      for (const status of [503, 502, 504]) {
        fetchUpstream.mockResolvedValue({ ok: false, status, error: null });
        const res = await getExpired(await expiredReq(true));
        expect(res.status).toBe(307);
        expect(res.headers.get("location")).toBe("/");
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    });
  });

  it("a foreign cookie with a broken % code is skipped: the session still reads, and alone it means no session", async () => {
    const token = await encryptSession({
      accessToken: "sentinel-access-token",
      csrfToken: "csrf-sentinel-value",
      activeConsole: "customer",
      activeOrgSlug: null,
      user: {
        id: "user_1",
        email: "owner@example.test",
        name: "Owner",
        globalRoles: [],
        hostingAdminOrgIds: [],
        locale: "en",
        isServerAdmin: false,
        mustChangePassword: false,
      },
    });
    const req = (cookie: string) => new Request("http://localhost:3000/api/session", { headers: { Cookie: cookie } });
    const session = await getSessionFromRequest(req(`x=%zz; ${SESSION_COOKIE_NAME}=${token}`));
    expect(session?.user.id).toBe("user_1");
    await expect(getSessionFromRequest(req(`${SESSION_COOKIE_NAME}=%zz`))).resolves.toBeNull();
  });
});
