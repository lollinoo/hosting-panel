import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MAX_APP_STACKS_CEILING } from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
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
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: () => refresh() }),
  usePathname: () => "/admin/sites",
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

import AdminSitesPage from "@/app/admin/sites/page";
import { CustomerAppLimitDialog, appStackUsageText, parseAppStackLimit } from "@/components/admin/customer-app-limit";
import { CustomerSiteLimits, type SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { callHooks as menuHooks, menusOf } from "./menu-helpers";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: node })).replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

const customer = (over: Partial<SiteLimitCustomer> & { name: string }): SiteLimitCustomer => ({
  organizationId: `org_${over.name.toLowerCase()}`,
  ownerEmail: `${over.name.toLowerCase()}@example.test`,
  maxSites: 5,
  siteCount: 3,
  maxAppStacks: null,
  appStackCount: 2,
  maxCpuMilli: null,
  maxMemoryBytes: null,
  usedCpuMilli: null,
  usedMemoryBytes: null,
  ...over,
});

const ACME = customer({ name: "Acme", maxAppStacks: 5, appStackCount: 2 });
const FULL = customer({ name: "Fullco", maxAppStacks: 2, appStackCount: 2 });
const OVER = customer({ name: "Overco", maxAppStacks: 1, appStackCount: 3 });
const NONE = customer({ name: "Zeroco", maxAppStacks: 0, appStackCount: 0 });
const SOLO = customer({ name: "Soloco", maxAppStacks: 0, appStackCount: 1 });
const FREE = customer({ name: "Freeco", maxAppStacks: null, appStackCount: 2 });

// Calls a client component once with stand-in hooks so its handlers can run without a DOM; `state` fixes the slots a visitor would have filled.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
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
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("parseAppStackLimit", () => {
  it("reads a whole number from 0 up to the ceiling", () => {
    expect(parseAppStackLimit("5", false)).toBe(5);
    expect(parseAppStackLimit("0", false)).toBe(0);
    expect(parseAppStackLimit(" 12 ", false)).toBe(12);
    expect(parseAppStackLimit(String(MAX_APP_STACKS_CEILING), false)).toBe(MAX_APP_STACKS_CEILING);
  });

  it("unlimited is null whatever the field holds", () => {
    expect(parseAppStackLimit("", true)).toBeNull();
    expect(parseAppStackLimit("abc", true)).toBeNull();
  });

  it("anything else is invalid, including what the contract refuses", () => {
    for (const input of ["", "  ", "-1", "1.5", "abc", "1e2", "+3", "0x10", String(MAX_APP_STACKS_CEILING + 1), "99999999999999999999"]) {
      expect(parseAppStackLimit(input, false), input).toBe("invalid");
    }
  });
});

describe("appStackUsageText", () => {
  it("shows the count and the limit, or the count with no limit", () => {
    for (const [, m] of locales) {
      const t = m.admin.sites.customers;
      expect(appStackUsageText(t, 2, 5)).toBe(format(t.appUsage, { used: 2, max: 5 }));
      expect(appStackUsageText(t, 2, null)).toBe(format(t.appUsageUnlimited, { used: 2 }));
      expect(appStackUsageText(t, 0, 0)).toBe(format(t.appUsage, { used: 0, max: 0 }));
    }
    expect(appStackUsageText(en.admin.sites.customers, 2, null)).toBe("2 applications, no limit");
    expect(appStackUsageText(en.admin.sites.customers, 2, 5)).toBe("2 applications, limit 5");
    expect(appStackUsageText(itMsgs.admin.sites.customers, 2, null)).toBe("2 applicazioni, nessun limite");
    expect(appStackUsageText(itMsgs.admin.sites.customers, 2, 5)).toBe("2 applicazioni, limite 5");
  });
});

describe("the application limit in the customer row", () => {
  const table = (m: Messages, customers: SiteLimitCustomer[], locale: "en" | "it", applications = true) =>
    html(m, createElement(CustomerSiteLimits, { customers, csrfToken: "csrf", applications }), locale);

  it("shows how many applications a customer has and the limit, in both languages", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.sites.customers;
      const out = table(m, [ACME, FREE], locale);
      expect(out).toContain(t.colApps);
      expect(out).toContain(appStackUsageText(t, 2, 5));
      expect(out).toContain(appStackUsageText(t, 2, null));
      // The site limit of the same row is still there.
      expect(out).toContain(t.colSites);
      expect(out).toContain(format(t.usage, { used: 3, max: 5 }));
    }
    expect(table(en, [FREE], "en")).toContain("2 applications, no limit");
  });

  it("marks only the customers whose count has reached the limit", () => {
    for (const [locale, m] of locales) {
      const full = m.admin.sites.customers.full;
      // The site limit of each customer here (3 of 5) is not full: every badge counted belongs to the application limit.
      expect(count(table(m, [ACME, FREE], locale), full)).toBe(0);
      expect(count(table(m, [ACME, FULL, FREE], locale), full)).toBe(1);
      expect(count(table(m, [OVER, NONE, ACME], locale), full)).toBe(2);
    }
  });

  it("offers the application limit as an item of the customer's menu, named after the customer, only when applications are on", () => {
    const itemsOf = (customers: SiteLimitCustomer[], applications: boolean) =>
      menusOf(menuHooks(CustomerSiteLimits as never, { customers, csrfToken: "csrf", applications }, en).tree);
    for (const [, m] of locales) {
      const t = m.admin.sites.customers;
      const menus = menusOf(menuHooks(CustomerSiteLimits as never, { customers: [ACME, FULL], csrfToken: "csrf", applications: true }, m).tree);
      expect(menus.map((x) => x.label)).toEqual([format(t.actionsFor, { name: "Acme" }), format(t.actionsFor, { name: "Fullco" })]);
      for (const menu of menus) expect(menu.items.map((i) => i.label)).toContain(t.editApps);
    }
    for (const menu of itemsOf([ACME], false)) expect(menu.items.map((i) => i.label)).not.toContain(en.admin.sites.customers.editApps);
  });

  it("selecting the item opens the customer's editor", () => {
    const { tree, sets } = menuHooks(CustomerSiteLimits as never, { customers: [ACME], csrfToken: "csrf", applications: true }, en);
    const item = menusOf(tree)[0]!.items.find((i) => i.label === en.admin.sites.customers.editApps)!;
    item.onSelect!();
    expect(sets).toContainEqual([6, ACME]);
  });

  it("keeps the form closed until a customer is picked", () => {
    const out = table(en, [ACME], "en");
    expect(out).not.toContain("app-limit-max");
    expect(out).not.toContain("app-limit-unlimited");
  });

  it("shows nothing about applications when they are not turned on", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.sites.customers;
      const out = table(m, [ACME, FREE], locale, false);
      expect(out).not.toContain(t.colApps);
      expect(out).not.toContain(appStackUsageText(t, 2, 5));
      expect(out).not.toContain(appStackUsageText(t, 2, null));
      expect(out).not.toContain(t.editApps);
    }
    // The prop has no default that turns it on.
    const bare = html(en, createElement(CustomerSiteLimits, { customers: [ACME], csrfToken: "csrf" }));
    expect(bare).not.toContain(en.admin.sites.customers.colApps);
  });
});

describe("CustomerAppLimitDialog", () => {
  const URL = (id: string) => `/api/admin/organizations/${id}/app-stack-limit`;
  const UNLIMITED = 0;
  const VALUE = 1;
  const ERROR = 3;
  const onClose = vi.fn();
  const dialog = (customer: SiteLimitCustomer, m: Messages, state: Record<number, unknown> = {}, open = true) =>
    callHooks(CustomerAppLimitDialog, { customer, csrfToken: "csrf", open, onClose }, m, state);

  const submit = async (tree: ReactNode) => {
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} });
  };

  beforeEach(() => {
    keyedSend.mockReset();
    refresh.mockClear();
    onClose.mockClear();
  });

  it("starts from the customer's own limit", () => {
    const field = (tree: ReactNode, id: string) => els(tree).find((e) => e.props.id === id)!;
    const acme = dialog(ACME, en).tree;
    expect(field(acme, "app-limit-unlimited").props.checked).toBe(false);
    expect(field(acme, "app-limit-max").props.value).toBe("5");
    const free = dialog(FREE, en).tree;
    expect(field(free, "app-limit-unlimited").props.checked).toBe(true);
    expect(field(free, "app-limit-max").props.value).toBe("");
  });

  it("draws nothing of the form while closed", () => {
    const out = html(en, createElement(CustomerAppLimitDialog, { customer: ACME, csrfToken: "csrf", open: false, onClose }));
    expect(out).not.toContain("app-limit-max");
  });

  it("sends the new limit to the application-limit route and refreshes the page", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree } = dialog(FREE, en, { [UNLIMITED]: false, [VALUE]: "7" });
    await submit(tree);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "app-limit:org_freeco", "PATCH", URL("org_freeco"), { maxAppStacks: 7 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("sends null for No limit, and 0 for a limit of none", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    await submit(dialog(ACME, en, { [UNLIMITED]: true, [VALUE]: "5" }).tree);
    expect(keyedSend.mock.calls[0]![5]).toEqual({ maxAppStacks: null });
    await submit(dialog(ACME, en, { [UNLIMITED]: false, [VALUE]: "0" }).tree);
    expect(keyedSend.mock.calls[1]![5]).toEqual({ maxAppStacks: 0 });
  });

  it.each(locales)("a value the contract refuses is not sent and says why (%s)", async (_l, m) => {
    for (const value of ["", "-1", "1.5", "abc", String(MAX_APP_STACKS_CEILING + 1)]) {
      const { tree, sets } = dialog(ACME, m, { [UNLIMITED]: false, [VALUE]: value });
      await submit(tree);
      expect(sets.filter(([k]) => k === ERROR).at(-1), value).toEqual([ERROR, m.admin.sites.customers.invalid]);
    }
    expect(keyedSend).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("writes a count of one in the singular, never \"1 applications\"", () => {
    expect(appStackUsageText(en.admin.sites.customers, 1, 5)).toBe("1 application, limit 5");
    expect(appStackUsageText(en.admin.sites.customers, 1, null)).toBe("1 application, no limit");
    expect(appStackUsageText(itMsgs.admin.sites.customers, 1, 5)).toBe("1 applicazione, limite 5");
    expect(appStackUsageText(itMsgs.admin.sites.customers, 1, null)).toBe("1 applicazione, nessun limite");
    // Zero and the counts above one keep the plural.
    expect(appStackUsageText(en.admin.sites.customers, 0, null)).toBe("0 applications, no limit");
    expect(appStackUsageText(itMsgs.admin.sites.customers, 11, 12)).toBe("11 applicazioni, limite 12");
  });

  it.each(locales)("a refusal keeps the form open and shows its sentence (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "PERMISSION_DENIED" });
    const { tree, sets } = dialog(ACME, m, { [UNLIMITED]: false, [VALUE]: "4" });
    await submit(tree);
    expect(sets.filter(([k]) => k === ERROR).at(-1)).toEqual([ERROR, errorMessage(m, "PERMISSION_DENIED")]);
    expect(onClose).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("warns when the limit is set below what the customer already has (%s)", (locale, m) => {
    const t = m.admin.sites.customers;
    const below = html(m, createElement(CustomerAppLimitDialog, { customer: OVER, csrfToken: "csrf", open: false, onClose }), locale);
    // Closed: no form, so no warning yet.
    expect(below).not.toContain("app-limit-max");
    const { tree } = dialog(OVER, m, { [UNLIMITED]: false, [VALUE]: "1" });
    const text = textOf(tree);
    expect(text).toContain(format(t.appBelowUsage, { name: "Overco", used: 3, max: 1 }));
    const fine = dialog(OVER, m, { [UNLIMITED]: false, [VALUE]: "3" });
    expect(textOf(fine.tree)).not.toContain(format(t.appBelowUsage, { name: "Overco", used: 3, max: 3 }));
    const ids = els(tree).map((e) => e.props.id);
    expect(ids).toContain("app-limit-unlimited");
    expect(ids).toContain("app-limit-max");
  });

  it("warns about one application in the singular", () => {
    const warning = (m: Messages) =>
      textOf(dialog(SOLO, m, { [UNLIMITED]: false, [VALUE]: "0" }).tree);
    expect(warning(en)).toContain("Soloco already has 1 multi-service application: it keeps running, but no new one can be installed until the count is below 0.");
    expect(warning(en)).not.toContain("1 multi-service applications");
    expect(warning(itMsgs)).toContain("Soloco ha già 1 applicazione multi-servizio: resta attiva, ma non potrà installarne altre finché non scende sotto 0.");
    expect(warning(itMsgs)).not.toContain("1 applicazioni");
  });
});

describe("/admin/sites page", () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    getServerSession.mockResolvedValue({ csrfToken: "csrf", user: { isServerAdmin: true } });
    getRequestLocale.mockResolvedValue("en");
  });

  const render = async (customers: SiteLimitCustomer[], applicationStacksAvailable: boolean | undefined) => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/me") return { ok: true, status: 200, data: { data: { platformCapabilities: { applicationStacksAvailable } } } };
      if (path === "v1/admin/app-stacks") return { ok: true, status: 200, data: { data: { stacks: [], truncated: false } } };
      return { ok: true, status: 200, data: { data: { sites: [], customers, certificateAlerts: [] } } };
    });
    const tree = (await AdminSitesPage({ searchParams: Promise.resolve({}) })) as ReactElement;
    const findLimits = (node: unknown): ReactElement | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findLimits(item);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as ReactElement<Record<string, unknown>>;
      if (el.type === CustomerSiteLimits) return el;
      const props = el.props ?? {};
      for (const key of ["children", "limitsContent"]) {
        if (key in props) {
          const hit = findLimits(props[key]);
          if (hit) return hit;
        }
      }
      return null;
    };
    const limitsEl = findLimits(tree);
    return html(en, tree) + (limitsEl ? html(en, limitsEl) : "");
  };

  it("shows the application limit of each customer when applications are on", async () => {
    const out = await render([ACME, FREE], true);
    expect(out).toContain(en.admin.sites.customers.colApps);
    expect(out).toContain("2 applications, limit 5");
    expect(out).toContain("2 applications, no limit");
  });

  it("shows a customer with one application as \"1 application\"", async () => {
    const out = await render([SOLO, customer({ name: "Oneco", maxAppStacks: null, appStackCount: 1 })], true);
    expect(out).toContain("1 application, limit 0");
    expect(out).toContain("1 application, no limit");
    expect(out).not.toContain("1 applications");
  });

  it("shows no application limit when applications are off or the flag is missing", async () => {
    for (const flag of [false, undefined]) {
      const out = await render([ACME, FREE], flag);
      expect(out).toContain(en.admin.sites.customers.title);
      expect(out).not.toContain(en.admin.sites.customers.colApps);
      expect(out).not.toContain("2 applications, no limit");
    }
  });
});

describe("application limit copy", () => {
  it("has the sentences in both languages, with the placeholders the code fills", () => {
    for (const [, m] of locales) {
      const t = m.admin.sites.customers;
      expect(t.appUsage).toContain("{used}");
      expect(t.appUsage).toContain("{max}");
      expect(t.appUsageUnlimited).toContain("{used}");
      expect(t.appEditTitle).toContain("{name}");
      expect(t.appBelowUsage).toContain("{name}");
      expect(t.appBelowUsage).toContain("{used}");
      expect(t.appBelowUsage).toContain("{max}");
      // The sentences for a count of one carry the same placeholders as the others.
      expect(t.appUsageOne).toContain("{used}");
      expect(t.appUsageOne).toContain("{max}");
      expect(t.appUsageUnlimitedOne).toContain("{used}");
      expect(t.appBelowUsageOne).toContain("{name}");
      expect(t.appBelowUsageOne).toContain("{used}");
      expect(t.appBelowUsageOne).toContain("{max}");
      for (const key of ["colApps", "appIntro", "appMaxLabel"] as const) expect(t[key].length, key).toBeGreaterThan(0);
    }
  });
});
