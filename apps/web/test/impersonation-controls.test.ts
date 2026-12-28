import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUserDto, ImpersonationDto } from "@hosting-panel/contracts";
import { ImpersonationDialog } from "@/components/admin/impersonation-dialog";
import { DetailsForm } from "@/components/account/details-form";
import { UsersTable } from "@/components/admin/users-table";
import { ImpersonationBanner } from "@/components/customer/impersonation-banner";
import { Button } from "@/components/ui/button";
import { en } from "@/i18n/en";
import { it as italian } from "@/i18n/it";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { menusOf } from "./menu-helpers";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const org = { organizationId: "org_1", organizationName: "Example" };
const user: AdminUserDto = {
  locale: "en",
  id: "usr_1", name: "Anna", email: "anna@example.test", status: "active", role: "customer",
  lockedUntil: null, mustChangePassword: true, totpEnabled: false, createdAt: "2026-01-01T10:00:00.000Z",
  memberships: [org, { organizationId: "org_2", organizationName: "Second" }],
};
const visit: ImpersonationDto = {
  ...org, id: "imp_" + "a".repeat(32), userId: user.id, name: user.name, email: user.email,
  expiresAt: "2026-01-01T11:00:00.000Z",
};
const adminUrl = "/api/admin/impersonation";
const delegatedUrl = `/as/${visit.id}/api/impersonation/${visit.id}`;
const send = vi.fn<typeof fetch>();
const replace = vi.fn();
const tab = { opener: {} as unknown, location: { replace: vi.fn() }, close: vi.fn() };
const open = vi.fn((): typeof tab | null => tab);
const form = { organizationId: org.organizationId, reason: "setup", code: "012345", note: "  Ticket 42  " };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));
  tab.opener = {};
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { hash: "", replace }, open }));
  vi.stubGlobal("fetch", send);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  send.mockReset();
});

const end = (tree: unknown) => (els(tree).find((el) => el.type === Button)!.props.onClick as () => Promise<void>)();

async function submit(tree: unknown, fields = form) {
  vi.stubGlobal("FormData", class {
    get(key: keyof typeof fields) { return fields[key]; }
  });
  const handler = els(tree).find((el) => el.type === "form")!.props.onSubmit;
  await (handler as (event: unknown) => Promise<void>)({ preventDefault() {} });
}

describe("Enter as customer", () => {
  it("offers the action before first login, excludes locked, disabled and admin accounts and requires an active membership", async () => {
    send.mockImplementation(async () => Response.json({ data: null }));
    const users: AdminUserDto[] = [
      user,
      { ...user, id: "usr_2", status: "disabled" },
      { ...user, id: "usr_3", lockedUntil: visit.expiresAt },
      { ...user, id: "usr_4", role: "server_admin" },
      { ...user, id: "usr_5", memberships: [] },
      { ...user, id: "usr_6", memberships: undefined },
    ];
    const table = mountWithHooks(UsersTable, { users, csrfToken: "admin", currentUserId: "me" }, italian);
    await vi.advanceTimersByTimeAsync(0);
    const menus = menusOf(table.render());
    const links = menus[0]!.items.filter((item) => item.href?.startsWith("/admin/branding?"));
    expect(links.map((link) => [link.label, link.href])).toEqual([
      ["Marchio · Example", "/admin/branding?orgId=org_1"],
      ["Marchio · Second", "/admin/branding?orgId=org_2"],
    ]);
    expect(menus[3]!.items.some((item) => item.href?.startsWith("/admin/branding?"))).toBe(false);
    const actions = menus.map((menu) => menu.items.find((item) => item.label === "Entra come cliente"));
    expect(actions.map(Boolean)).toEqual([true, false, false, false, false, false]);
    expect(actions[0]?.disabled).toBe(false);
    actions[0]!.onSelect!();
    expect(els(table.render()).find((e) => e.type === ImpersonationDialog)?.props.user).toEqual(user);
    table.unmount();
  });

  it("edits all associated active companies separately and keeps suspended ones read-only", async () => {
    send.mockImplementation(async () => Response.json({ data: null }));
    const organizations = [
      { ...org, active: true },
      { organizationId: "org_2", organizationName: "Other", active: true },
      { organizationId: "org_3", organizationName: "Suspended Co", active: false },
    ];
    const customer = { ...user, organizationId: org.organizationId, organizations, memberships: [] };
    const table = mountWithHooks(UsersTable, { users: [customer], csrfToken: "admin", currentUserId: "me" }, en);
    await vi.advanceTimersByTimeAsync(0);
    menusOf(table.tree)[0]!.items.find((item) => item.label === en.account.details.edit)!.onSelect!();
    const drawer = els(table.render());
    const sections = drawer.map((e) => e.props.title);
    expect(sections.indexOf(en.account.requests.organizations)).toBeGreaterThan(sections.indexOf(en.account.details.profile));
    expect(sections.indexOf(en.account.requests.organizations)).toBeLessThan(sections.indexOf(en.account.details.change));
    const forms = drawer.filter((e) => e.type === DetailsForm);
    expect(forms.map((e) => e.props.orgId)).toEqual([undefined, "org_1", "org_2"]);
    expect(textOf(table.tree)).toContain("Suspended Co");
    table.unmount();
  });

  it("shows a single organization, requires a deliberate choice for multiple and never defaults the reason", () => {
    for (const [m, memberships, selected] of [[italian, [org], org.organizationId], [en, user.memberships, ""]] as const) {
      const dialog = mountWithHooks(ImpersonationDialog, {
        user: { ...user, memberships: [...memberships!] }, csrfToken: "admin", onClose: vi.fn(),
      }, m);
      const field = (name: string) => els(dialog.tree).find((e) => e.props.name === name)!.props;
      expect(field("organizationId")).toMatchObject({ required: true, defaultValue: selected });
      expect(field("reason")).toMatchObject({ required: true, defaultValue: "" });
      expect(field("code")).toMatchObject({ required: true, pattern: "[0-9]{6}" });
      expect(field("note").maxLength).toBe(300);
      for (const shown of [user.email, org.organizationName, "60", ...Object.values(m.admin.users.impersonation.reasons)]) {
        expect(textOf(dialog.tree)).toContain(shown);
      }
    }
  });

  it("detaches the new tab before posting the admin code and only navigates to the scoped apps URL", async () => {
    const onClose = vi.fn();
    const dialog = mountWithHooks(ImpersonationDialog, { user, csrfToken: "admin", onClose }, en);
    send.mockImplementation(async () => {
      expect(tab.opener).toBeNull();
      return Response.json({ data: visit });
    });
    await submit(dialog.tree);
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(send).toHaveBeenCalledWith(adminUrl, expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "X-CSRF-Token": "admin" }) }));
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual({ userId: user.id, ...form, note: "Ticket 42" });
    expect(tab.location.replace).toHaveBeenCalledWith(`/as/${visit.id}/apps`);
    expect(onClose).toHaveBeenCalledWith(visit);
    expect(replace).not.toHaveBeenCalled();
  });

  it("sends nothing for invalid input or a blocked tab, and closes the blank tab on refusal", async () => {
    const dialog = mountWithHooks(ImpersonationDialog, { user, csrfToken: "admin", onClose: vi.fn() }, en);
    for (const invalid of [{ code: "12345" }, { code: "12345678" }, { reason: "" }, { organizationId: "" }, { note: "bad\nnote" }]) {
      await submit(dialog.tree, { ...form, ...invalid });
    }
    expect(open).not.toHaveBeenCalled();
    open.mockReturnValueOnce(null);
    await submit(dialog.tree);
    expect(textOf(dialog.render())).toContain(en.site.database.phpmyadmin.popupBlocked);
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(Response.json({ error: { code: "TOTP_INVALID" } }, { status: 401 }));
    await submit(dialog.tree);
    expect(tab.close).toHaveBeenCalledOnce();
    expect(textOf(dialog.render())).toContain(en.admin.terminal.errors.TOTP_INVALID);
    send.mockResolvedValueOnce(Response.json({ error: { code: "RESOURCE_LOCKED" } }, { status: 409 }));
    await submit(dialog.tree);
    expect(textOf(dialog.render())).toContain(en.admin.users.impersonation.conflict);
    expect(tab.location.replace).not.toHaveBeenCalled();
  });
});

describe("Active customer access", () => {
  it("restores the admin control after reload and reacts to termination in another tab", async () => {
    send.mockImplementation(async () => Response.json({ data: visit }));
    const table = mountWithHooks(UsersTable, { users: [user], csrfToken: "admin", currentUserId: "me" }, en);
    await vi.advanceTimersByTimeAsync(0);
    const control = () => els(table.render()).find((e) => e.type === ImpersonationBanner);
    expect(control()?.props).toMatchObject({ visit, csrfToken: "admin" });
    expect(menusOf(table.tree)[0]!.items[0]!.disabled).toBe(true);
    send.mockImplementation(async () => Response.json({ data: null }));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(control()).toBeUndefined();
    expect(menusOf(table.tree)[0]!.items[0]!.disabled).toBe(false);
    table.unmount();
  });

  it("keeps revocation in Users distinct from ending the delegated session", async () => {
    send.mockImplementation(async () => new Response(null, { status: 204 }));
    const onRevoke = vi.fn();
    const admin = mountWithHooks(ImpersonationBanner, { visit, csrfToken: "admin", onRevoke }, en);
    await end(admin.tree);
    expect(send).toHaveBeenCalledWith(`${adminUrl}/${visit.id}`, { method: "DELETE", headers: { "X-CSRF-Token": "admin" } });
    expect(onRevoke).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    admin.unmount();
    const banner = mountWithHooks(ImpersonationBanner, { visit, csrfToken: "delegated" }, italian);
    for (const word of [user.name, user.email, org.organizationName, "60:00", "Termina accesso"]) expect(textOf(banner.tree)).toContain(word);
    await vi.advanceTimersByTimeAsync(1000);
    expect(textOf(banner.render())).toContain("59:59");
    await end(banner.tree);
    expect(send).toHaveBeenCalledWith(delegatedUrl, { method: "DELETE", headers: { "X-CSRF-Token": "delegated" } });
    expect(replace).toHaveBeenCalledWith("/admin/users");
    banner.unmount();
  });

  it.each([401, 403, 404])("leaves on a revoked session (%i) but keeps the banner on network errors", async (status) => {
    send.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status }));
    const banner = mountWithHooks(ImpersonationBanner, { visit, csrfToken: "delegated" }, en);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledWith(delegatedUrl, expect.objectContaining({ cache: "no-store" }));
    expect(replace).toHaveBeenCalledWith("/admin/users");
    banner.unmount();
  });

  it("keeps a failed exit visible and leaves at the original deadline without renewal", async () => {
    vi.setSystemTime(Date.parse(visit.expiresAt) - 2000);
    send.mockResolvedValueOnce(Response.json({ error: { code: "PERMISSION_DENIED", details: [{ reason: "csrf_token_stale" }] } }, { status: 403 }));
    const banner = mountWithHooks(ImpersonationBanner, { visit, csrfToken: "delegated" }, en);
    await end(banner.tree);
    expect(textOf(banner.render())).toContain(en.errors.csrfStale);
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(replace).toHaveBeenCalledWith("/admin/users");
    banner.unmount();
  });

  it("returns immediately if the administrator revoked access just before the user clicked End", async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const banner = mountWithHooks(ImpersonationBanner, { visit, csrfToken: "delegated" }, en);
    await end(banner.tree);
    expect(replace).toHaveBeenCalledWith("/admin/users");
    banner.unmount();
  });
});
