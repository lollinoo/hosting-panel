import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/impersonation/route";
import { DELETE } from "@/app/api/impersonation/[id]/route";
import { decryptSession, encryptSession, type SessionData } from "@/lib/session";
import { proxy } from "@/proxy";

const origin = "https://panel.test";
const admin: SessionData = {
  user: {
    id: "usr_admin", email: "admin@example.com", name: "Operator", globalRoles: ["infrastructure_admin"],
    hostingAdminOrgIds: [], locale: "it", isServerAdmin: true, mustChangePassword: false,
  },
  csrfToken: "admin-csrf", accessToken: "admin-token", activeConsole: "admin", activeOrgSlug: null,
};
const visit = {
  id: "imp_" + "a".repeat(32), userId: "usr_customer", organizationId: "org_acme",
  organizationName: "商".repeat(120), name: "客".repeat(120), email: "customer@example.com",
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
};
const input = { userId: visit.userId, organizationId: visit.organizationId, reason: "setup", code: "123456" };
const me = {
  user: { ...admin.user, id: visit.userId, email: visit.email, name: visit.name, isServerAdmin: false },
  memberships: [{ organizationId: visit.organizationId, organizationSlug: "acme" }],
};

async function start(csrf = admin.csrfToken, body = input) {
  return POST(new Request(origin + "/api/admin/impersonation", {
    method: "POST", body: JSON.stringify(body),
    headers: { origin, cookie: "hp_session=" + await encryptSession(admin), "content-type": "application/json", "x-csrf-token": csrf },
  }));
}

function upstream(accessToken = "delegated", profile = me) {
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: { visit, accessToken } }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ data: profile }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("customer impersonation in a separate tab", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("checks CSRF and input before opening a visit", async () => {
    const mock = upstream();
    expect((await start("wrong")).status).toBe(403);
    expect((await start(undefined, { ...input, code: "" })).status).toBe(400);
    expect(mock).not.toHaveBeenCalled();
  });

  it("isolates credentials by path and administrator session and revokes only the delegated token", async () => {
    const mock = upstream();
    const res = await start();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: visit });
    const path = "/as/" + visit.id;
    const cookie = res.cookies.get("hp_visit");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "strict", path });
    expect(res.cookies.has("hp_session")).toBe(false);
    const delegated = await decryptSession(cookie!.value);
    expect(delegated?.csrfToken).not.toBe(admin.csrfToken);
    expect(delegated?.user.name).toEqual(visit.name);
    const route = async (target: string, parent = admin) => proxy(new NextRequest(origin + target, {
      headers: { cookie: "hp_session=" + await encryptSession(parent) + "; hp_visit=" + cookie!.value },
    }));
    const response = await route(path + "/apps?tab=sites");
    expect(response.headers.get("x-middleware-rewrite")).toBe(origin + "/apps?tab=sites");
    const internal = response.headers.get("x-middleware-request-cookie");
    expect(internal).toBe("hp_session=" + cookie!.value);
    expect((await route(path + "/admin/users")).status).toBe(404);
    expect((await route(path + "/account")).status).toBe(404);
    expect((await route(path + "/api/session", { ...admin, csrfToken: "new-login" })).status).toBe(401);
    const gone = await route("/as/imp_" + "b".repeat(32) + "/apps");
    expect(gone.status).toBe(303);
    expect(gone.headers.get("location")).toBe(origin + "/admin/users");
    const close = (csrf: string) => DELETE(new Request(origin + path + "/api/impersonation/" + visit.id, {
      method: "DELETE", headers: { origin, cookie: internal!, "x-csrf-token": csrf },
    }), { params: Promise.resolve({ id: visit.id }) });
    expect((await close(admin.csrfToken)).status).toBe(403);
    const ended = await close(delegated!.csrfToken);
    expect(ended.status).toBe(204);
    expect(ended.cookies.get("hp_visit")).toMatchObject({ path, maxAge: 0 });
    expect(ended.cookies.has("hp_session")).toBe(false);
    expect(mock).toHaveBeenLastCalledWith(expect.stringMatching(/\/v1\/auth\/revoke$/), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer delegated" }),
    }));
  });

  it.each(["wrong profile", "oversized cookie"])("frees the slot when opening fails due to %s", async (failure) => {
    const mock = failure === "wrong profile" ? upstream("delegated", { ...me, memberships: [] }) : upstream("x".repeat(4000));
    const res = await start();
    expect(res.status).toBe(502);
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(mock).toHaveBeenLastCalledWith(expect.stringContaining("/v1/admin/impersonation/" + visit.id), expect.objectContaining({
      method: "DELETE", headers: expect.objectContaining({ Authorization: "Bearer admin-token" }),
    }));
  });
});
