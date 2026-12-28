import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUserDto, ChangeRequestDto } from "@hosting-panel/contracts";
import { POST as submitRequest } from "@/app/api/account/change-requests/route";
import { POST as cancelRequest } from "@/app/api/account/change-requests/[requestId]/cancel/route";
import { POST as decide } from "@/app/api/admin/change-requests/[requestId]/decision/route";
import { RequestForm, RequestDetails } from "@/components/account/change-request";
import { PATCH as profile } from "@/app/api/account/profile/route";
import { GET as pending, POST as change } from "@/app/api/account/email-change/route";
import { POST as approve } from "@/app/api/account/email-change/approve/route";
import { POST as cancel } from "@/app/api/account/email-change/cancel/route";
import { POST as resend } from "@/app/api/account/email-change/resend/route";
import { PATCH as adminProfile } from "@/app/api/admin/users/[userId]/profile/route";
import { POST as adminChange } from "@/app/api/admin/users/[userId]/email-change/route";
import { PATCH as rename } from "@/app/api/bff/orgs/[orgId]/name/route";
import { PATCH as adminRename } from "@/app/api/admin/organizations/[orgId]/name/route";
import { POST as confirm } from "@/app/api/session/email-change/confirm/route";
import { AccountCatalog } from "@/components/account/account-catalog";
import { DetailsForm } from "@/components/account/details-form";
import { EmailChange } from "@/components/account/email-change";
import { ConfirmEmailForm } from "@/components/auth/confirm-email-form";
import { format } from "@/i18n";
import { en } from "@/i18n/en";
import { it as italian } from "@/i18n/it";
import { getRequestLocale } from "@/i18n/server";
import { encryptSession, type SessionData } from "@/lib/session";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const upstream = vi.fn();
const refresh = vi.fn();
const send = vi.fn<typeof fetch>();
const csrfToken = "csrf";
const session: SessionData = {
  accessToken: "test-access", csrfToken, activeConsole: "customer", activeOrgSlug: "acme",
  user: {
    id: "usr_1", name: "Anna", email: "anna@example.test", locale: "en", globalRoles: [], hostingAdminOrgIds: [],
    isServerAdmin: false, mustChangePassword: false,
  },
};
const user: AdminUserDto = {
  id: "usr_2", name: "Alice", email: "alice@example.test", locale: "it", role: "customer", status: "disabled",
  totpEnabled: false, mustChangePassword: false, lockedUntil: null, createdAt: "2026-01-01T10:00:00.000Z",
};
const email = "new@example.test";
const code = "012345";
const id = "11b52ad8-b3b3-4969-8500-7e00fe6e9a1f";
const token = "x".repeat(43);
const request = { id, email, expiresAt: "2026-01-01T10:30:00.000Z", needsCurrent: true, needsNew: true, needsApproval: false };
const params = Promise.resolve({ userId: user.id, orgId: "org_1", requestId: id });
const changeRequest: ChangeRequestDto = {
  id, field: "email", status: "pending", previousValue: user.email, value: email, reason: "Changed address", rejectionReason: null,
  organizationId: null, organizationName: null, userId: user.id, userName: user.name, createdAt: user.createdAt,
  verifiedAt: user.createdAt, closedAt: null, expiresAt: request.expiresAt, reviewerId: null, reviewerName: null,
};

vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...args: unknown[]) => upstream(...args) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: async () => undefined }) }));
vi.mock("@/lib/server-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/server-session")>()),
  getServerSession: async () => session,
}));

beforeEach(() => {
  upstream.mockReset().mockResolvedValue({ ok: true, status: 204 });
  send.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function req(method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request("https://panel.example.test/api", {
    method,
    headers: {
      "Content-Type": "application/json", Origin: "https://panel.example.test", "X-CSRF-Token": csrfToken,
      Cookie: `hp_session=${await encryptSession(session)}`, ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("account BFF", () => {
  it("checks requests, decisions and withdrawal before forwarding", async () => {
    const body = { field: "organization", value: "New name", organizationId: "org_1", code, reason: "Correction" };
    const invalid = { params: Promise.resolve({ requestId: "../other" }) };
    expect((await submitRequest(await req("POST", { ...body, reason: " " }))).status).toBe(400);
    expect((await submitRequest(await req("POST", { ...body, password: "pass" }))).status).toBe(400);
    expect((await submitRequest(await req("POST", body, { "X-CSRF-Token": "stale" }))).status).toBe(403);
    expect((await cancelRequest(await req("POST", { id }), { params })).status).toBe(400);
    expect((await cancelRequest(await req("POST"), invalid)).status).toBe(400);
    expect((await decide(await req("POST", { decision: "reject" }), { params })).status).toBe(400);
    expect((await decide(await req("POST", { decision: "approve" }), invalid)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    await submitRequest(await req("POST", body));
    await cancelRequest(await req("POST"), { params });
    await decide(await req("POST", { decision: "approve", code }), { params });
    expect(upstream.mock.calls.map(([path, opts]) => [path, opts.body])).toEqual([
      ["v1/me/change-requests", body],
      [`v1/me/change-requests/${id}/cancel`, undefined],
      [`v1/admin/change-requests/${id}/decision`, { decision: "approve", code }],
    ]);
  });

  it("saves name and locale on the account without replacing a newer session cookie", async () => {
    const body = { name: "  Anna Rossi ", locale: "it" };
    const res = await profile(await req("PATCH", body));
    expect(res.status).toBe(204);
    expect(upstream).toHaveBeenCalledWith("v1/me/profile", expect.objectContaining({ method: "PATCH", body }));
    expect(res.headers.has("set-cookie")).toBe(false);
    upstream.mockResolvedValueOnce({ ok: false, status: 403, error: {} });
    expect((await profile(await req("PATCH", body))).headers.has("set-cookie")).toBe(false);
  });

  it("shows a language selected by another administrator even when the session is older", async () => {
    upstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { user: { locale: "it" } } } });
    expect(await getRequestLocale()).toBe("it");
    upstream.mockResolvedValueOnce({ ok: false, status: 401 });
    expect(await getRequestLocale()).toBe("en");
  });

  it("checks tokens, path segments and input shapes before forwarding", async () => {
    const invalid = { params: Promise.resolve({ userId: "../other", orgId: "../other" }) };
    expect((await profile(await req("PATCH", { name: "A", email }))).status).toBe(400);
    expect((await change(await req("POST", { email, code }, { "X-CSRF-Token": "stale" }))).status).toBe(403);
    expect((await approve(await req("POST", { id }))).status).toBe(400);
    expect((await adminProfile(await req("PATCH", { name: "A" }), { params })).status).toBe(400);
    expect((await adminChange(await req("POST", { email, code }), invalid)).status).toBe(400);
    expect((await rename(await req("PATCH", { name: "A" }), invalid)).status).toBe(400);
    expect((await adminRename(await req("PATCH", { name: "A", slug: "b" }), { params })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("keeps administrator, owner and self actions separate", async () => {
    await adminProfile(await req("PATCH", { name: "A", locale: "en" }), { params });
    await adminChange(await req("POST", { email, code, confirmEmail: email }), { params });
    await adminRename(await req("PATCH", { name: "B" }), { params });
    await rename(await req("PATCH", { name: "C" }), { params });
    await pending(await req("GET"));
    await change(await req("POST", { email, code }));
    await approve(await req("POST", { id, code }));
    await resend(await req("POST", { id }));
    await cancel(await req("POST", { id }));
    expect(upstream.mock.calls.map(([path, opts]) => [opts.method, path, opts.accessToken])).toEqual([
      ["PATCH", "v1/admin/users/usr_2/profile", "test-access"],
      ["POST", "v1/admin/users/usr_2/email-change", "test-access"],
      ["PATCH", "v1/admin/organizations/org_1/name", "test-access"],
      ["PATCH", "v1/organizations/org_1/name", "test-access"],
      ["GET", "v1/me/email-change", "test-access"],
      ["POST", "v1/me/email-change", "test-access"],
      ["POST", "v1/me/email-change/approve", "test-access"],
      ["POST", "v1/me/email-change/resend", "test-access"],
      ["POST", "v1/me/email-change/cancel", "test-access"],
    ]);
  });

  it("requires the same origin and a single token on the public route, without forwarding a session", async () => {
    expect((await confirm(await req("POST", { token }, { Origin: "" }))).status).toBe(403);
    expect((await confirm(await req("POST", { token }, { Origin: "https://elsewhere.test" }))).status).toBe(403);
    expect((await confirm(await req("POST", { token, email }))).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    upstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { completed: true } } });
    const res = await confirm(await req("POST", { token }));
    expect(upstream.mock.calls[0]![0]).toBe("v1/auth/email-change/confirm");
    expect(upstream.mock.calls[0]![1]).toMatchObject({ method: "POST", body: { token } });
    expect(upstream.mock.calls[0]![1]).not.toHaveProperty("accessToken");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.text()).not.toContain(token);
  });
});

async function submit(tree: unknown, fields: Record<string, string>) {
  vi.stubGlobal("FormData", class { get(key: string) { return fields[key] ?? null; } });
  const handler = els(tree).find((el) => el.type === "form")!.props.onSubmit;
  await (handler as (event: unknown) => Promise<void>)({ preventDefault() {}, currentTarget: { reset: vi.fn() } });
}

async function click(tree: unknown, text: string) {
  const button = els(tree).find((el) => el.props.onClick && textOf(el) === text)!;
  await (button.props.onClick as () => Promise<void>)();
}

it("refreshes pending requests on focus and expiry, and removes both listeners on unmount", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(request.expiresAt).getTime() - 10_000);
  vi.stubGlobal("window", new EventTarget());
  refresh.mockClear();
  const catalog = mountWithHooks(AccountCatalog, {
    csrfToken, userName: session.user.name, userEmail: session.user.email, companies: [], pending: request,
    isServerAdmin: false, totpEnabled: false, meLoaded: true, passwordPanel: null, totpPanel: null, languagePanel: null,
  }, en);
  window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(11_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  catalog.unmount();
  window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(2);
});

describe.each([en, italian])("account forms in $common.dateLocale", (m) => {
  const t = m.account.details;

  const r = m.account.requests;

  it.each(["name", "email", "organization"] as const)("reviews a %s change with a reason and one proof before sending", async (field) => {
    const totpEnabled = field !== "name";
    const organizationId = field === "organization" ? "org_1" : undefined;
    const value = field === "email" ? email : "New name";
    const onDone = vi.fn();
    const form = mountWithHooks(RequestForm, { csrfToken, field, current: "Current", organizationId, totpEnabled, onDone }, m);
    const fields = { code, password: "pass", value, reason: "Correction" };
    await submit(form.tree, { ...fields, reason: " " });
    expect(textOf(form.render())).toContain(r.invalidReason);
    await submit(form.tree, fields);
    expect(send).not.toHaveBeenCalled();
    expect(textOf(form.render())).toContain(r.send);
    await submit(form.tree, fields);
    expect(send.mock.calls[0]![0]).toBe("/api/account/change-requests");
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual({
      field, value, reason: fields.reason, organizationId, ...(totpEnabled ? { code } : { password: fields.password }),
    });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("resends only for a matching unverified mailbox and cancels using the request ID", async () => {
    const form = mountWithHooks(RequestDetails, {
      request: { ...changeRequest, status: "verifying" }, pending: { ...request, id: "mail-id" }, csrfToken, admin: false, onDone: vi.fn(),
    }, m);
    expect(textOf(form.tree)).not.toContain(r.approve);
    await click(form.tree, t.resend);
    expect(send).toHaveBeenCalledWith("/api/account/email-change/resend", expect.objectContaining({ body: JSON.stringify({ id: "mail-id" }) }));
    await click(form.render(), t.cancel);
    expect(send).toHaveBeenCalledWith(`/api/account/change-requests/${id}/cancel`, expect.objectContaining({ method: "POST", body: undefined }));
  });

  it("asks the reviewer for a fresh email approval code or a nonblank rejection reason", async () => {
    const props = { request: changeRequest, csrfToken, admin: true, onDone: vi.fn() };
    const approval = mountWithHooks(RequestDetails, props, m);
    await click(approval.tree, r.approve);
    expect(textOf(approval.render())).toContain(r.confirmApproval);
    expect(textOf(approval.tree)).toContain(r.emailWarning);
    expect(send).not.toHaveBeenCalled();
    await submit(approval.tree, { code, reason: "ignored" });
    const path = `/api/admin/change-requests/${id}/decision`;
    expect(send).toHaveBeenCalledWith(path, expect.objectContaining({ body: JSON.stringify({ decision: "approve", code }) }));
    const rejection = mountWithHooks(RequestDetails, props, m);
    await click(rejection.tree, r.reject);
    await submit(rejection.render(), { reason: " " });
    expect(textOf(rejection.render())).toContain(r.invalidReason);
    expect(send).toHaveBeenCalledTimes(1);
    await submit(rejection.tree, { reason: " Mistake ", code });
    expect(send).toHaveBeenCalledWith(path, expect.objectContaining({ body: JSON.stringify({ decision: "reject", reason: "Mistake" }) }));
  });

  it("refreshes a stale name approval without replaying the decision", async () => {
    const onDone = vi.fn();
    const form = mountWithHooks(RequestDetails, { request: { ...changeRequest, field: "name" }, csrfToken, admin: true, onDone }, m);
    await click(form.tree, r.approve);
    send.mockResolvedValueOnce(Response.json({ error: { code: "RESOURCE_LOCKED" } }, { status: 409 }));
    refresh.mockClear();
    await submit(form.render(), { code });
    expect(send.mock.calls[0]![1]?.body).toBe(JSON.stringify({ decision: "approve" }));
    expect(textOf(form.render())).toContain(r.stale);
    expect(refresh).toHaveBeenCalledOnce();
    expect(onDone).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps closed requests read-only and shows rejection or expired detail", () => {
    const closed = { ...changeRequest, status: "rejected" as const, closedAt: request.expiresAt, rejectionReason: "Invalid address" };
    const form = mountWithHooks(RequestDetails, { request: closed, csrfToken, admin: false, onDone: vi.fn() }, m);
    expect(textOf(form.tree)).toContain(closed.rejectionReason);
    expect(textOf(form.tree)).not.toContain(t.cancel);
    const removed = mountWithHooks(RequestDetails, {
      request: { ...closed, value: null, previousValue: null, reason: null, rejectionReason: null }, csrfToken, admin: true, onDone: vi.fn(),
    }, m);
    expect(textOf(removed.tree)).toContain(r.removed);
    expect(textOf(removed.tree)).not.toContain(r.approve);
  });

  it("reports mailbox verification separately from approval", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { hash: "#" + token, pathname: "/confirm-email" }, history: { replaceState: vi.fn() } }));
    const form = mountWithHooks(ConfirmEmailForm, {}, m);
    send.mockResolvedValueOnce(Response.json({ data: { completed: false, awaitingReview: true } }));
    await click(form.render(), t.confirm);
    expect(textOf(form.render())).toContain(r.awaitingReview);
    expect(textOf(form.tree)).not.toContain(t.completed);
  });

  it("requires a fresh confirmation for a revised organization name", async () => {
    const form = mountWithHooks(DetailsForm, { orgId: "org_1", name: "First", isAdmin: true, csrfToken }, m);
    await submit(form.tree, { name: "Second" });
    expect(textOf(form.render())).toContain(r.company);
    await submit(form.tree, { name: "Third" });
    expect(send).not.toHaveBeenCalled();
    await submit(form.render(), { name: "Third" });
    expect(send).toHaveBeenCalledWith("/api/admin/organizations/org_1/name", expect.objectContaining({ body: JSON.stringify({ name: "Third" }) }));
  });

  it("keeps profile changes independent of the address and credentials", async () => {
    const form = mountWithHooks(DetailsForm, { user, name: user.name, csrfToken, isAdmin: false }, m);
    expect(els(form.tree).find((el) => el.props.name === "locale")?.props.defaultValue).toBe("it");
    await submit(form.tree, { name: " Alice New ", locale: "en", email, code });
    expect(send).not.toHaveBeenCalled();
    expect(textOf(form.render())).toContain(m.account.requests.confirmChange);
    await submit(form.tree, { name: " Alice New ", locale: "en", email, code });
    expect(send).toHaveBeenCalledWith("/api/admin/users/usr_2/profile", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ name: "Alice New", locale: "en" }),
    }));
    expect(textOf(form.render())).toContain(t.saved);
  });

  it("asks twice for a customer address, warns about recovery and checks for a match before sending", async () => {
    const form = mountWithHooks(EmailChange, { user, csrfToken }, m);
    expect(textOf(form.tree)).toContain(m.admin.users.details.correction);
    await submit(form.tree, { email, confirmEmail: "other@example.test", code });
    expect(send).not.toHaveBeenCalled();
    expect(textOf(form.render())).toContain(t.email_mismatch);
    await submit(form.tree, { email, confirmEmail: email, code });
    expect(send).toHaveBeenCalledWith("/api/admin/users/usr_2/email-change", expect.objectContaining({
      body: JSON.stringify({ email, confirmEmail: email, code }),
    }));
    expect(textOf(form.render())).toContain(m.admin.users.details.corrected);
  });

  it("blocks an email change for a disabled administrator and proposes one for an active administrator", async () => {
    const other = { ...user, role: "server_admin" as const };
    const disabled = mountWithHooks(EmailChange, { user: other, csrfToken }, m);
    expect(textOf(disabled.tree)).toContain(t.email_disabled);
    expect(els(disabled.tree).some((el) => el.type === "form")).toBe(false);
    const form = mountWithHooks(EmailChange, { user: { ...other, status: "active" }, csrfToken }, m);
    expect(textOf(form.tree)).toContain(format(m.admin.users.details.proposal, { minutes: 30 }));
    await submit(form.tree, { email, code });
    expect(send).toHaveBeenCalledWith("/api/admin/users/usr_2/email-change", expect.objectContaining({
      body: JSON.stringify({ email, code }),
    }));
  });

  it.each([true, false])("asks only for the applicable proof with two-step verification %s", async (totpEnabled) => {
    const form = mountWithHooks(EmailChange, { csrfToken, pending: null, totpEnabled }, m);
    expect(textOf(form.tree)).toContain(totpEnabled ? t.newOnly : t.both);
    expect(textOf(form.tree)).toContain(format(t.expiry, { minutes: 30 }));
    expect(els(form.tree).map((el) => el.props.name).filter(Boolean)).toEqual(["email", totpEnabled ? "code" : "password"]);
    send.mockResolvedValueOnce(Response.json({ error: { code: "MAIL_RELAY_UNAVAILABLE" } }, { status: 503 }));
    await submit(form.tree, { email, code, password: "pass" });
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual(totpEnabled ? { email, code } : { email, password: "pass" });
    expect(textOf(form.render())).toContain(t.mailUnavailable);
  });

  it("approves with a code, and only allows resending after approval", async () => {
    const proposed = { ...request, needsApproval: true, needsCurrent: false, needsNew: false };
    const form = mountWithHooks(EmailChange, { csrfToken, pending: proposed, totpEnabled: true }, m);
    expect(textOf(form.tree)).toContain(email);
    expect(textOf(form.tree)).not.toContain(t.resend);
    await submit(form.tree, { code });
    expect(send).toHaveBeenCalledWith("/api/account/email-change/approve", expect.objectContaining({ body: JSON.stringify({ id, code }) }));
    const waiting = mountWithHooks(EmailChange, { csrfToken, pending: { ...request, needsNew: false }, totpEnabled: false }, m);
    expect(textOf(waiting.tree)).toContain(t.current);
    await click(waiting.tree, t.resend);
    await click(waiting.tree, t.cancel);
    for (const action of ["cancel", "resend"]) expect(send).toHaveBeenCalledWith(
      `/api/account/email-change/${action}`, expect.objectContaining({ body: JSON.stringify({ id }) }),
    );
  });

  it("reports an expired mailbox link without reusing it", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { hash: "#" + token, pathname: "/confirm-email" }, history: { replaceState: vi.fn() } }));
    const form = mountWithHooks(ConfirmEmailForm, {}, m);
    send.mockResolvedValueOnce(Response.json({ error: { code: "VALIDATION_ERROR", details: [{ reason: "email_expired" }] } }, { status: 400 }));
    await click(form.render(), t.confirm);
    expect(textOf(form.render())).toContain(t.invalidLink);
    expect(els(form.tree).some((el) => !!el.props.onClick)).toBe(false);
  });

  it.each([true, false])("removes the fragment, waits for a click, and distinguishes completion %s", async (completed) => {
    const replaceState = vi.fn();
    const reload = vi.fn();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { hash: "#" + token, pathname: "/confirm-email", reload }, history: { replaceState } }));
    const form = mountWithHooks(ConfirmEmailForm, {}, m);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/confirm-email");
    expect(send).not.toHaveBeenCalled();
    expect(textOf(form.render())).not.toContain(token);
    send.mockResolvedValueOnce(Response.json({ data: { completed } }));
    await click(form.tree, t.confirm);
    expect(send).toHaveBeenCalledWith("/api/session/email-change/confirm", expect.objectContaining({ method: "POST", body: JSON.stringify({ token }) }));
    expect(textOf(form.render())).toContain(completed ? t.completed : t.partial);
    window.dispatchEvent(new Event("hashchange"));
    expect(reload).toHaveBeenCalledOnce();
  });
});
