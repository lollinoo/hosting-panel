import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as password } from "@/app/api/account/password/route";
import { POST as login } from "@/app/api/session/login/route";
import { POST as select } from "@/app/api/session/organizations/route";
import { OrganizationPicker } from "@/components/auth/organization-picker";
import { CompanyTabs } from "@/components/customer/company-tabs";
import { en } from "@/i18n/en";
import { els, mountWithHooks } from "./hook-runtime";
import { getSessionFromRequest } from "@/lib/server-session";
import { decryptSession, SESSION_COOKIE_NAME } from "@/lib/session";

const alpha = { organizationId: "org_a", organizationStatus: "active", organizationSlug: "alpha" };
const beta = { organizationId: "org_b", organizationStatus: "active", organizationSlug: "beta" };
const user = { id: "usr_1", isServerAdmin: false, mustChangePassword: false };
const host = "panel.example.test";
const request = (path: string, address = host, token = "", csrf = "", organizationId?: string) =>
  new Request(`https://${address}${path}`, {
    method: "POST",
    headers: {
      host: address, origin: "https://" + address, "content-type": "application/json",
      "x-forwarded-host": "forged.test", "x-hp-panel-host": "forged.test",
      cookie: `${SESSION_COOKIE_NAME}=${token}`, "x-csrf-token": csrf,
    },
    body: JSON.stringify({ organizationId }),
  });
const profile = (memberships: (typeof alpha)[]) => Response.json({ data: { user, memberships, globalRoles: [] } });
async function signIn(memberships: (typeof alpha)[], panelOrganizationId?: string) {
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: { status: "ok", accessToken: "secret", panelOrganizationId } }))
    .mockResolvedValueOnce(profile(memberships));
  vi.stubGlobal("fetch", mock);
  const response = await login(request("/api/session/login"));
  expect(mock.mock.calls[0]?.[1].headers["x-hp-panel-host"]).toBe(host);
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain("secret");
  const token = response.cookies.get(SESSION_COOKIE_NAME)!.value;
  return { token, session: (await decryptSession(token))!, mock };
}

describe("organization selection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires a choice, verifies current membership and binds the new session to one company", async () => {
    const { token, session, mock } = await signIn([alpha, beta]);
    expect(session.activeOrgId).toBeNull();
    expect(await getSessionFromRequest(request("/api/bff/orgs/org_a/sites", host, token))).toBeNull();
    const choose = (csrf = session.csrfToken) => select(request("/api/session/organizations", host, token, csrf, "org_b"));
    expect((await choose("invalid")).status).toBe(403);
    mock.mockResolvedValueOnce(profile([alpha]));
    expect((await choose()).status).toBe(404);
    mock.mockResolvedValueOnce(profile([alpha, beta]));
    const changed = await choose();
    expect(changed.status).toBe(200);
    const updated = changed.cookies.get(SESSION_COOKIE_NAME)!.value;
    const active = await getSessionFromRequest(request("/api/bff/orgs/org_b/sites", host, updated));
    expect(active).toMatchObject({ activeOrgSlug: "beta", activeOrgId: "org_b" });
    expect(active?.csrfToken).not.toBe(session.csrfToken);
    expect(await getSessionFromRequest(request("/api/bff/orgs/org_a/sites", host, updated))).toBeNull();
    expect(await getSessionFromRequest(request("/api/session", "other.test", updated))).toBeNull();
  });

  it("keeps a suspended company available on central sign-in and on switch, excluding archived companies", async () => {
    const suspended = { ...beta, organizationStatus: "suspended" };
    const archived = { ...alpha, organizationStatus: "archived" };
    const { token, session, mock } = await signIn([archived, suspended]);
    expect(session.activeOrgId).toBe("org_b");
    mock.mockResolvedValueOnce(profile([archived, suspended]));
    expect((await select(request("/api/session/organizations", host, token, session.csrfToken, "org_a"))).status).toBe(404);

    const other = await signIn([alpha, suspended]);
    expect(other.session.activeOrgId).toBeNull();
    other.mock.mockResolvedValueOnce(profile([suspended]));
    const changed = await select(request("/api/session/organizations", host, other.token, other.session.csrfToken, "org_b"));
    expect(changed.status).toBe(200);
    expect((await decryptSession(changed.cookies.get(SESSION_COOKIE_NAME)!.value))?.activeOrgId).toBe("org_b");
  });

  it("enters a sole company and disallows switching on its dedicated address", async () => {
    const { token, session, mock } = await signIn([alpha], alpha.organizationId);
    expect(session.activeOrgId).toBe("org_a");
    const result = await select(request("/api/session/organizations", host, token, session.csrfToken, beta.organizationId));
    expect(result.status).toBe(403);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("does not restore the former company when a normal password change completes after the switch", async () => {
    const { token, session, mock } = await signIn([alpha]);
    const pending = Promise.withResolvers<Response>();
    mock.mockReturnValueOnce(pending.promise);
    const save = password(request("/api/account/password", host, token, session.csrfToken));
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(3));
    mock.mockResolvedValueOnce(profile([alpha, beta]));
    const changed = await select(request("/api/session/organizations", host, token, session.csrfToken, beta.organizationId));
    expect(changed.status).toBe(200);
    pending.resolve(new Response(null, { status: 204 }));
    const result = await save;
    expect(result.status).toBe(204);
    expect(result.headers.has("set-cookie")).toBe(false);
  });

  it("catches switches before hydration and while open without BroadcastChannel", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const replace = vi.fn();
    const win = Object.assign(new EventTarget(), {
      location: { replace }, performance: { timeOrigin: Date.now() - 1000 },
      localStorage: { getItem: () => String(Date.now()) },
    });
    vi.stubGlobal("window", win);
    const tab = mountWithHooks(CompanyTabs, {}, en);
    expect(replace).toHaveBeenCalledWith("/apps");
    tab.unmount();
    replace.mockClear();
    win.performance.timeOrigin = Date.now() + 1000;
    const next = mountWithHooks(CompanyTabs, {}, en);
    const change = (key: string) => win.dispatchEvent(Object.assign(new Event("storage"), { key }));
    change("other");
    expect(replace).not.toHaveBeenCalled();
    change("hp-company");
    expect(replace).toHaveBeenCalledWith("/apps");
    next.unmount();
    change("hp-company");
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("refreshes other customer tabs only after success and reloads restored pages", async () => {
    const reload = vi.fn();
    const replace = vi.fn();
    const setItem = vi.fn();
    const win = Object.assign(new EventTarget(), {
      location: { reload, replace }, localStorage: { getItem: () => null, setItem }, performance,
    });
    vi.stubGlobal("window", win);
    const stale = { error: { code: "PERMISSION_DENIED", details: [{ reason: "csrf_token_stale" }] } };
    const mock = vi.fn().mockResolvedValueOnce(Response.json(stale, { status: 403 })).mockResolvedValueOnce(new Response());
    vi.stubGlobal("fetch", mock);
    const other = mountWithHooks(CompanyTabs, {}, en);
    const picker = mountWithHooks(OrganizationPicker, {
      choices: [{ ...beta, organizationStatus: "active", id: "m", role: "customer_owner", organizationName: "Beta" }],
      csrfToken: "csrf",
    }, en);
    const show = (persisted: boolean) => win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
    try {
      const click = els(picker.tree).find((el) => el.key === beta.organizationId)!.props.onClick as () => Promise<void>;
      await click();
      expect(replace).not.toHaveBeenCalled();
      expect(setItem).not.toHaveBeenCalled();
      expect(els(picker.render()).find((el) => el.props.role === "alert")?.props.children).toBe(en.errors.csrfStale);
      await click();
      expect(setItem).toHaveBeenCalledWith("hp-company", expect.stringMatching(/^\d+$/));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(2));
      expect(replace).toHaveBeenCalledWith("/apps");
      picker.unmount();
      show(false);
      expect(reload).not.toHaveBeenCalled();
      show(true);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      picker.unmount();
      other.unmount();
    }
    show(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
