import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CUSTOMER_REMOVAL_BLOCKERS, type AdminUserDto } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const keyedSend = vi.fn();
const refresh = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: () => refresh() }),
  usePathname: () => "/admin/users",
}));

// Radix renders its content through a portal, which static markup skips: a stand-in that honours `open`.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? children : null),
    DialogTrigger: part("span"),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

// The dialog's own trigger is hidden by the stand-in above: a marker tells whether the page offers it.
vi.mock("@/components/admin/create-customer-dialog", async () => {
  const { createElement: h } = await import("react");
  return { CreateCustomerDialog: () => h("i", { "data-create-customer": "" }) };
});

import { DELETE as removeRoute } from "@/app/api/admin/customer-account/[organizationId]/route";
import AdminUsersPage from "@/app/admin/users/page";
import { CustomerSiteLimits, type SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { callHooks as menuHooks, menusOf } from "./menu-helpers";
import { Dialog } from "@/components/ui/dialog";
import { RemoveCustomerDialog, RemoveCustomerForm } from "@/components/admin/remove-customer-dialog";
import { customerNameMatches, removeCustomerErrorMessage } from "@/lib/customer-removal";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: node })).replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

const NAME = "Hotel Mario";
const HOTEL: SiteLimitCustomer = {
  organizationId: "org_hotel",
  name: NAME,
  ownerEmail: "mario@example.test",
  maxSites: 5,
  siteCount: 0,
  maxAppStacks: null,
  appStackCount: 0,
  maxCpuMilli: null,
  maxMemoryBytes: null,
  usedCpuMilli: null,
  usedMemoryBytes: null,
};

describe("customerNameMatches", () => {
  it("wants the exact name: the case counts, the spaces around it do not", () => {
    expect(customerNameMatches("Hotel Mario", NAME)).toBe(true);
    expect(customerNameMatches("  Hotel Mario ", NAME)).toBe(true);
    for (const typed of ["", " ", "hotel mario", "Hotel", "Hotel  Mario", "Hotel Mario 2", "Hotel Luigi"]) {
      expect(customerNameMatches(typed, NAME), typed).toBe(false);
    }
  });
});

describe("removeCustomerErrorMessage", () => {
  it("says what to remove first, in both languages, for each thing the customer still holds", () => {
    for (const [, m] of locales) {
      const t = m.admin.customerRemoval;
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED", "has_sites")).toBe(t.blocked.has_sites);
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED", "has_applications")).toBe(t.blocked.has_applications);
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED", "has_certificates")).toBe(t.blocked.has_certificates);
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED", "operation_open")).toBe(t.blocked.operation_open);
    }
    expect(en.admin.customerRemoval.blocked.has_sites).toMatch(/delete the sites first/i);
    expect(itMsgs.admin.customerRemoval.blocked.has_sites).toMatch(/elimina prima i siti/i);
    expect(en.admin.customerRemoval.blocked.has_applications).toMatch(/applications first/i);
    expect(itMsgs.admin.customerRemoval.blocked.has_applications).toMatch(/prima le applicazioni/i);
  });

  it("has a sentence for every reason the contract lists, and no other", () => {
    for (const [, m] of locales) {
      expect(Object.keys(m.admin.customerRemoval.blocked).sort()).toEqual([...CUSTOMER_REMOVAL_BLOCKERS].sort());
    }
  });

  it("a customer that is gone says so; any other refusal keeps the text of its code", () => {
    for (const [, m] of locales) {
      expect(removeCustomerErrorMessage(m, "NOT_FOUND")).toBe(m.admin.customerRemoval.gone);
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED")).toBe(m.errors.RESOURCE_LOCKED);
      expect(removeCustomerErrorMessage(m, "RESOURCE_LOCKED", "something_else")).toBe(m.errors.RESOURCE_LOCKED);
      expect(removeCustomerErrorMessage(m, "VALIDATION_ERROR", "has_sites")).toBe(m.errors.VALIDATION_ERROR);
      expect(removeCustomerErrorMessage(m, "PERMISSION_DENIED")).toBe(m.errors.PERMISSION_DENIED);
      expect(removeCustomerErrorMessage(m, "")).toBe(m.errors.generic);
    }
  });
});

describe("RemoveCustomerForm", () => {
  it("names the customer, asks for its name, and keeps the button disabled until it is typed", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.customerRemoval;
      const out = html(m, createElement(RemoveCustomerForm, { customerName: NAME, onConfirm: async () => null, onCancel: () => undefined }), locale);
      expect(out).toContain(format(t.title, { name: NAME }));
      expect(out).toContain(format(t.typeName, { name: NAME }));
      expect(out).toContain(format(t.body, { name: NAME }));
      expect(out).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>${t.confirm}</button>`));
      expect(out).toContain(t.cancel);
    }
  });

  it("tells what stays: the activity log and the backups of what was deleted", () => {
    expect(en.admin.customerRemoval.body).toMatch(/activity log/i);
    expect(en.admin.customerRemoval.body).toMatch(/backups/i);
    expect(itMsgs.admin.customerRemoval.body).toMatch(/registro delle attività/i);
    expect(itMsgs.admin.customerRemoval.body).toMatch(/backup/i);
  });
});

describe("CustomerSiteLimits", () => {
  it("offers to remove each customer, naming it, in both languages", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.customerRemoval;
      const menu = menusOf(menuHooks(CustomerSiteLimits as never, { customers: [HOTEL], csrfToken: "csrf" }, m).tree)[0]!;
      expect(menu.label).toBe(format(m.admin.sites.customers.actionsFor, { name: NAME }));
      expect(menu.items.map((i) => i.label)).toContain(t.action);
    }
  });
});

// Calls a client component once with stand-in hooks so its handlers can run without a DOM; `state` fixes the slots a visitor would have filled.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => React.ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let slot = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = slot++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: () => {},
    useContext: () => ctx,
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};

describe("RemoveCustomerDialog", () => {
  const onOpenChange = vi.fn();
  const confirmOf = (m: Messages, state: Record<number, unknown>) => {
    const { tree, sets } = callHooks(RemoveCustomerDialog, { customer: HOTEL, csrfToken: "csrf", open: true, onOpenChange }, m, state);
    const form = els(tree).find((e) => e.type === RemoveCustomerForm);
    return { sets, onConfirm: form?.props.onConfirm as ((name: string) => Promise<string | null>) | undefined };
  };

  beforeEach(() => {
    keyedSend.mockReset();
    refresh.mockClear();
    onOpenChange.mockClear();
  });

  it("sends the typed name to the customer's route, then closes and refreshes the page", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { sets, onConfirm } = confirmOf(en, {});
    expect(await onConfirm!(NAME)).toBeNull();
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", `remove-customer:org_hotel:${NAME}`, "DELETE", "/api/admin/customer-account/org_hotel", {
      confirmName: NAME,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("answers a refusal with the sentence of its reason, in the language of the page, and stays open", async () => {
    for (const [, m] of locales) {
      keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "has_sites" });
      const { sets, onConfirm } = confirmOf(m, {});
      expect(await onConfirm!(NAME)).toBe(m.admin.customerRemoval.blocked.has_sites);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    }
  });

  it("a customer that is already gone, or a refusal without a reason, gets the sentence of its code", async () => {
    keyedSend.mockResolvedValueOnce({ ok: false, code: "NOT_FOUND" });
    expect(await confirmOf(en, {}).onConfirm!(NAME)).toBe(en.admin.customerRemoval.gone);
    keyedSend.mockResolvedValueOnce({ ok: false, code: "" });
    expect(await confirmOf(itMsgs, {}).onConfirm!(NAME)).toBe(itMsgs.errors.generic);
  });

  it("is closed while the caller says so, and the removal is an item of the customer's menu that opens it", () => {
    const closed = callHooks(RemoveCustomerDialog, { customer: HOTEL, csrfToken: "csrf", open: false, onOpenChange }, en);
    expect(els(closed.tree).find((e) => e.type === Dialog)!.props.open).toBe(false);
    for (const [, m] of locales) {
      const { tree, sets } = menuHooks(CustomerSiteLimits as never, { customers: [HOTEL], csrfToken: "csrf" }, m);
      const menu = menusOf(tree)[0]!;
      const item = menu.items.filter((i) => !i.separator).at(-1)!;
      expect(item.label).toBe(m.admin.customerRemoval.action);
      expect(item.tone).toBe("destructive");
      item.onSelect!();
      expect(sets).toContainEqual([8, HOTEL]);
    }
    expect(keyedSend).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/admin/customer-account/{organizationId}", () => {
  beforeEach(() => fetchUpstream.mockReset());

  const call = (headers: Record<string, string> = {}, body: unknown = { confirmName: NAME }, id = "org_hotel") =>
    removeRoute(
      new Request(`http://localhost:3000/api/admin/customer-account/${id}`, {
        method: "DELETE",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "X-CSRF-Token": "csrf",
          "Content-Type": "application/json",
          "Idempotency-Key": "key-1",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ organizationId: id }) },
    );

  it("forwards the name and the key to the API with the session's token", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { organizationId: "org_hotel" } } });
    const res = await call();
    expect(res.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/customer-account/org_hotel",
      expect.objectContaining({ method: "DELETE", accessToken: "tok", idempotencyKey: "key-1", body: { confirmName: NAME } }),
    );
  });

  it("passes a refusal through with its status and its reason", async () => {
    fetchUpstream.mockResolvedValue({
      ok: false,
      status: 409,
      error: { error: { code: "RESOURCE_LOCKED", message: "x", details: [{ field: "organizationId", message: "x", reason: "has_sites" }] } },
    });
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).error.details[0].reason).toBe("has_sites");
  });

  it("refuses before the API a bad token, a missing key, a body with no name and an id that is not a path segment", async () => {
    expect((await call({ "X-CSRF-Token": "bad" })).status).toBe(403);
    expect((await call({ "Idempotency-Key": "" })).status).toBe(400);
    expect((await call({}, {})).status).toBe(400);
    expect((await call({}, { confirmName: 3 })).status).toBe(400);
    expect((await call({}, { confirmName: NAME }, "../x")).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("the users page offers a new customer when the customer is gone", () => {
  const OFFER = "data-create-customer";
  const user = (over: Partial<AdminUserDto> & { id: string }): AdminUserDto => ({
    email: `${over.id}@example.test`,
    name: over.id,
    role: "customer",
    status: "active",
    totpEnabled: false,
    mustChangePassword: false,
    lockedUntil: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });
  const admin = user({ id: "usr_admin", role: "server_admin", organizationId: null });
  const render = async (users: AdminUserDto[], m: Messages = en, locale: "en" | "it" = "en") => {
    getServerSession.mockResolvedValue({ csrfToken: "csrf", user: { id: "usr_admin" } });
    getRequestLocale.mockResolvedValue(locale);
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: users } });
    return html(m, (await AdminUsersPage()) as ReactElement, locale);
  };

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
  });

  it("does not offer it while a person belongs to a live customer, and does once every one of them was removed", async () => {
    for (const [locale, m] of locales) {
      expect(await render([admin, user({ id: "usr_owner", organizationId: "org_hotel" })], m, locale)).not.toContain(OFFER);
      expect(await render([admin, user({ id: "usr_owner", status: "disabled", organizationId: null })], m, locale)).toContain(OFFER);
      expect(await render([admin], m, locale)).toContain(OFFER);
    }
  });

  it("keeps the old behaviour with an answer that does not say it (a release without the field)", async () => {
    expect(await render([admin, user({ id: "usr_owner" })])).not.toContain(OFFER);
  });
});
