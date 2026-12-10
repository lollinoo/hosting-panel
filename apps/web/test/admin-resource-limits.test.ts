import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MAX_CPU_MILLI_CEILING, MAX_MEMORY_BYTES_CEILING } from "@hosting-panel/contracts";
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
import { CustomerResourceLimitsDialog, cpuFieldText, memoryFieldText, parseResourceLimits, resourceUsageText } from "@/components/admin/customer-resource-limits";
import { CustomerSiteLimits, type SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { callHooks as menuHooks, menusOf } from "./menu-helpers";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: node })).replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

const MIB = 1_048_576;
const GIB = 1_073_741_824;
const customer = (over: Partial<SiteLimitCustomer> & { name: string }): SiteLimitCustomer => ({
  organizationId: `org_${over.name.toLowerCase()}`,
  ownerEmail: `${over.name.toLowerCase()}@example.test`,
  maxSites: 5,
  siteCount: 3,
  maxAppStacks: null,
  appStackCount: 2,
  maxCpuMilli: 4000,
  maxMemoryBytes: 8 * GIB,
  usedCpuMilli: 500,
  usedMemoryBytes: 256 * MIB,
  ...over,
});

const ACME = customer({ name: "Acme" });
// A server whose memory is not a whole number of MiB, as a real machine's is.
const ODD = customer({ name: "Oddco", maxCpuMilli: 1234, maxMemoryBytes: 8_326_918_144, usedCpuMilli: 1234, usedMemoryBytes: 8_326_918_144 });
const OVER = customer({ name: "Overco", maxCpuMilli: 1000, usedCpuMilli: 3000, maxMemoryBytes: 2 * GIB, usedMemoryBytes: 3 * GIB });
const NOQUOTA = customer({ name: "Noquota", maxCpuMilli: null, maxMemoryBytes: null, usedCpuMilli: null, usedMemoryBytes: null });

// Calls a client component once with stand-in hooks so its handlers can run without a DOM; `state` fixes the slots a visitor would have filled.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const effects: Array<() => unknown> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: (fn: () => unknown) => void effects.push(fn),
    useContext: () => ctx,
  };
  try {
    return { tree: C(props), sets, effects };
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

describe("parseResourceLimits", () => {
  const orig = { maxCpuMilli: 4000, maxMemoryBytes: 8 * GIB };

  it("reads cores with up to three decimals and whole megabytes (MiB)", () => {
    expect(parseResourceLimits("4", "8192", orig)).toEqual({ maxCpuMilli: 4000, maxMemoryBytes: 8192 * MIB });
    expect(parseResourceLimits(" 0.5 ", " 256 ", orig)).toEqual({ maxCpuMilli: 500, maxMemoryBytes: 256 * MIB });
    expect(parseResourceLimits("1.234", "1", orig)).toEqual({ maxCpuMilli: 1234, maxMemoryBytes: MIB });
    expect(parseResourceLimits("0.001", "1", orig)).toEqual({ maxCpuMilli: 1, maxMemoryBytes: MIB });
    expect(parseResourceLimits("1024", String(MAX_MEMORY_BYTES_CEILING / MIB), orig)).toEqual({
      maxCpuMilli: MAX_CPU_MILLI_CEILING,
      maxMemoryBytes: MAX_MEMORY_BYTES_CEILING,
    });
  });

  it("sends the exact bytes of a memory that was not touched", () => {
    const odd = { maxCpuMilli: 1234, maxMemoryBytes: 8_326_918_144 };
    // The box shows the memory rounded to the MiB; read back as it is, that would lose 176128 bytes.
    expect(memoryFieldText(odd.maxMemoryBytes)).toBe("7941");
    expect(parseResourceLimits(cpuFieldText(odd.maxCpuMilli), memoryFieldText(odd.maxMemoryBytes), odd)).toEqual(odd);
    expect(parseResourceLimits("2", "7941", odd)).toEqual({ maxCpuMilli: 2000, maxMemoryBytes: odd.maxMemoryBytes });
    expect(parseResourceLimits("2", "7942", odd)).toEqual({ maxCpuMilli: 2000, maxMemoryBytes: 7942 * MIB });
    expect(parseResourceLimits("2", "7940", odd)).toEqual({ maxCpuMilli: 2000, maxMemoryBytes: 7940 * MIB });
  });

  it("shows the processor as the cores it is made of", () => {
    expect(cpuFieldText(4000)).toBe("4");
    expect(cpuFieldText(500)).toBe("0.5");
    expect(cpuFieldText(1234)).toBe("1.234");
    expect(cpuFieldText(1)).toBe("0.001");
    expect(cpuFieldText(MAX_CPU_MILLI_CEILING)).toBe("1024");
  });

  it("anything else is invalid, including what the contract refuses", () => {
    for (const cpu of ["", "  ", "0", "0.0", "0.0004", "1.2345", "-1", "1e2", "abc", "1,5", ".5", "5.", "+2", "1025", "99999", "0x10"]) {
      expect(parseResourceLimits(cpu, "1024", orig), `cpu ${cpu}`).toBe("invalid");
    }
    const ceiling = String(MAX_MEMORY_BYTES_CEILING / MIB);
    for (const mem of ["", "  ", "0", "-1", "1.5", "abc", "1e3", "+3", "0x10", String(MAX_MEMORY_BYTES_CEILING / MIB + 1), "99999999999999999999", ceiling + "0"]) {
      expect(parseResourceLimits("2", mem, orig), `memory ${mem}`).toBe("invalid");
    }
  });
});

describe("resourceUsageText", () => {
  it("shows the processor and the memory, each as used of the maximum", () => {
    expect(resourceUsageText(en.admin.sites.customers, 500, 4000, 256 * MIB, 8 * GIB, "en")).toBe(
      "Processor: 0.5 vCPU of 4 vCPU in use · memory: 256 MiB of 8 GiB in use",
    );
    expect(resourceUsageText(en.admin.sites.customers, 0, 1, 0, 1, "en")).toContain("0 vCPU of 0 vCPU");
  });

  it("writes the decimal comma in the Italian console, and the dot in the English one (#340)", () => {
    expect(resourceUsageText(itMsgs.admin.sites.customers, 500, 4000, 256 * MIB, 8 * GIB, "it")).toBe(
      "Processore: 0,5 vCPU su 4 vCPU in uso · memoria: 256 MiB su 8 GiB in uso",
    );
    expect(resourceUsageText(itMsgs.admin.sites.customers, 1500, 2500, 1536 * MIB, 2560 * MIB, "it")).toBe(
      "Processore: 1,5 vCPU su 2,5 vCPU in uso · memoria: 1,5 GiB su 2,5 GiB in uso",
    );
    expect(resourceUsageText(en.admin.sites.customers, 1500, 2500, 1536 * MIB, 2560 * MIB, "en")).toBe(
      "Processor: 1.5 vCPU of 2.5 vCPU in use · memory: 1.5 GiB of 2.5 GiB in use",
    );
  });
});

describe("the processor and memory maxima in the customer row", () => {
  const table = (m: Messages, customers: SiteLimitCustomer[], locale: "en" | "it", applications = true) =>
    html(m, createElement(CustomerSiteLimits, { customers, csrfToken: "csrf", applications }), locale);

  it("shows the use and the maxima of each customer, in both languages", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.sites.customers;
      const out = table(m, [ACME, ODD], locale);
      expect(out).toContain(t.colResources);
      expect(out).toContain(resourceUsageText(t, 500, 4000, 256 * MIB, 8 * GIB, locale));
      expect(out).toContain(resourceUsageText(t, 1234, 1234, 8_326_918_144, 8_326_918_144, locale));
      expect(out).toContain(t.resourceIntro);
      // The site and application limits of the same row are still there.
      expect(out).toContain(t.colSites);
      expect(out).toContain(t.colApps);
    }
  });

  it("says a customer with no quota has none, and offers nothing to edit", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.sites.customers;
      const out = table(m, [NOQUOTA], locale);
      expect(out).toContain(t.resourceNone);
      const items = menusOf(menuHooks(CustomerSiteLimits as never, { customers: [NOQUOTA], csrfToken: "csrf", applications: true }, m).tree)[0]!.items;
      expect(items.map((i) => i.label)).not.toContain(t.editResources);
      expect(out).not.toContain("NaN");
      expect(out).not.toContain("null");
    }
  });

  it("offers the processor and memory as an item of the menu of each customer that has a quota", () => {
    for (const [, m] of locales) {
      const t = m.admin.sites.customers;
      const menus = menusOf(menuHooks(CustomerSiteLimits as never, { customers: [ACME, OVER, NOQUOTA], csrfToken: "csrf", applications: true }, m).tree);
      const has = menus.map((x) => x.items.some((i) => i.label === t.editResources));
      expect(has).toEqual([true, true, false]);
      expect(menus[0]!.label).toBe(format(t.actionsFor, { name: "Acme" }));
    }
  });

  it("selecting the item opens the customer's editor", () => {
    const { tree, sets } = menuHooks(CustomerSiteLimits as never, { customers: [ACME], csrfToken: "csrf", applications: true }, en);
    menusOf(tree)[0]!.items.find((i) => i.label === en.admin.sites.customers.editResources)!.onSelect!();
    expect(sets).toContainEqual([7, ACME]);
  });

  it("keeps the form closed until a customer is picked", () => {
    const out = table(en, [ACME], "en");
    expect(out).not.toContain("resource-limit-cpu");
    expect(out).not.toContain("resource-limit-memory");
  });

  it("shows nothing about processor and memory when applications are not turned on", () => {
    for (const [locale, m] of locales) {
      const t = m.admin.sites.customers;
      const out = table(m, [ACME], locale, false);
      expect(out).not.toContain(t.colResources);
      expect(out).not.toContain(t.resourceIntro);
      expect(out).not.toContain(resourceUsageText(t, 500, 4000, 256 * MIB, 8 * GIB, locale));
      expect(out).not.toContain(t.editResources);
    }
    const bare = html(en, createElement(CustomerSiteLimits, { customers: [ACME], csrfToken: "csrf" }));
    expect(bare).not.toContain(en.admin.sites.customers.colResources);
  });
});

describe("CustomerResourceLimitsDialog", () => {
  const URL = (id: string) => `/api/admin/organizations/${id}/resource-limits`;
  const CPU = 0;
  const MEMORY = 1;
  const ERROR = 3;
  const onClose = vi.fn();

  const submit = async (tree: ReactNode) => {
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} });
  };
  const open = (c: SiteLimitCustomer, m: Messages, cpu: string, memory: string) =>
    callHooks(CustomerResourceLimitsDialog, { customer: c, csrfToken: "csrf", open: true, onClose }, m, { [CPU]: cpu, [MEMORY]: memory });

  beforeEach(() => {
    keyedSend.mockReset();
    refresh.mockClear();
    onClose.mockClear();
  });

  it("opens the form with the customer's own maxima in it", () => {
    const { sets, effects } = callHooks(CustomerResourceLimitsDialog, { customer: ODD, csrfToken: "csrf", open: true, onClose }, en);
    for (const run of effects) run();
    expect(sets).toContainEqual([CPU, "1.234"]);
    expect(sets).toContainEqual([MEMORY, "7941"]);
  });

  it("sends both maxima to the resource-limits route and refreshes the page", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree } = open(ACME, en, "6", "16384");
    await submit(tree);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "resource-limits:org_acme", "PATCH", URL("org_acme"), {
      maxCpuMilli: 6000,
      maxMemoryBytes: 16384 * MIB,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("sends the exact bytes of a memory the administrator did not change", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    await submit(open(ODD, en, "2", memoryFieldText(ODD.maxMemoryBytes!)).tree);
    expect(keyedSend.mock.calls[0]![5]).toEqual({ maxCpuMilli: 2000, maxMemoryBytes: 8_326_918_144 });
  });

  it.each(locales)("a value the contract refuses is not sent and says why, with the contract's ceilings (%s)", async (_l, m) => {
    for (const [cpu, memory] of [["", "1024"], ["0", "1024"], ["2", ""], ["2", "0"], ["1.5555", "1024"], ["2", "1.5"], ["1025", "1024"], ["2", String(MAX_MEMORY_BYTES_CEILING / MIB + 1)]]) {
      const { tree, sets } = open(ACME, m, cpu!, memory!);
      await submit(tree);
      expect(sets.filter(([k]) => k === ERROR).at(-1), `${cpu} ${memory}`).toEqual([
        ERROR,
        format(m.admin.sites.customers.resourceInvalid, { cpu: MAX_CPU_MILLI_CEILING / 1000, memory: MAX_MEMORY_BYTES_CEILING / MIB }),
      ]);
    }
    expect(keyedSend).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("a refusal keeps the form open and shows its sentence (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    const { tree, sets } = open(ACME, m, "2", "1024");
    await submit(tree);
    expect(sets.filter(([k]) => k === ERROR).at(-1)).toEqual([ERROR, errorMessage(m, "NOT_FOUND")]);
    expect(onClose).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("warns when a maximum is set below what the customer already uses (%s)", (locale, m) => {
    const t = m.admin.sites.customers;
    const closed = html(m, createElement(CustomerResourceLimitsDialog, { customer: OVER, csrfToken: "csrf", open: false, onClose }), locale);
    expect(closed).not.toContain("resource-limit-cpu");
    // The processor below its use (3 vCPU used, 2 allowed), the memory not.
    const cpuBelow = textOf(open(OVER, m, "2", "4096").tree);
    expect(cpuBelow).toContain(format(t.resourceBelowUsage, { name: "Overco" }));
    // The memory below its use (3 GiB used, 2 GiB allowed), the processor not.
    expect(textOf(open(OVER, m, "4", "2048").tree)).toContain(format(t.resourceBelowUsage, { name: "Overco" }));
    // Both at the use or above: no warning.
    expect(textOf(open(OVER, m, "3", "3072").tree)).not.toContain(format(t.resourceBelowUsage, { name: "Overco" }));
    // A value that cannot be read warns of nothing.
    expect(textOf(open(OVER, m, "abc", "").tree)).not.toContain(format(t.resourceBelowUsage, { name: "Overco" }));
    const ids = els(open(OVER, m, "2", "4096").tree).map((e) => e.props.id);
    expect(ids).toContain("resource-limit-cpu");
    expect(ids).toContain("resource-limit-memory");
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
    // CustomerSiteLimits is passed to SitesCatalog's limitsContent prop (rendered inside the limits Drawer).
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

  it("shows the processor and memory of each customer when applications are on", async () => {
    const out = await render([ACME, NOQUOTA], true);
    expect(out).toContain(en.admin.sites.customers.colResources);
    expect(out).toContain("Processor: 0.5 vCPU of 4 vCPU in use · memory: 256 MiB of 8 GiB in use");
    expect(out).toContain(en.admin.sites.customers.resourceNone);
  });

  it("shows none of it when applications are off or the flag is missing", async () => {
    for (const flag of [false, undefined]) {
      const out = await render([ACME], flag);
      expect(out).toContain(en.admin.sites.customers.title);
      expect(out).not.toContain(en.admin.sites.customers.colResources);
      expect(out).not.toContain("Processor: 0.5 vCPU");
    }
  });
});

describe("processor and memory copy", () => {
  it("has the sentences in both languages, with the placeholders the code fills", () => {
    for (const [, m] of locales) {
      const t = m.admin.sites.customers;
      for (const key of ["{cpuUsed}", "{cpuMax}", "{memoryUsed}", "{memoryMax}"]) expect(t.resourceUsage).toContain(key);
      expect(t.resourceEditTitle).toContain("{name}");
      expect(t.resourceBelowUsage).toContain("{name}");
      for (const key of ["colResources", "resourceIntro", "resourceNone", "resourceCpuLabel", "resourceMemoryLabel", "resourceInvalid"] as const) {
        expect(t[key].length, key).toBeGreaterThan(0);
      }
      // The ceilings in the sentence are the contract's, not a copy of them.
      expect(t.resourceInvalid).toContain("{cpu}");
      expect(t.resourceInvalid).toContain("{memory}");
    }
  });

  it("leaves the refusals of the customer's own page as they were", () => {
    expect(en.apps.reasons.cpu_limit_reached).toBe(
      "Your applications would use more processor than you have on this server. Delete an application you no longer need, or ask your administrator.",
    );
    expect(en.apps.reasons.memory_limit_reached).toBe(
      "Your applications would use more memory than you have on this server. Delete an application you no longer need, or ask your administrator.",
    );
    expect(itMsgs.apps.reasons.cpu_limit_reached).toBe(
      "Le tue applicazioni userebbero più processore di quello che hai a disposizione su questo server. Elimina un'applicazione che non ti serve o chiedi all'amministratore.",
    );
    expect(itMsgs.apps.reasons.memory_limit_reached).toBe(
      "Le tue applicazioni userebbero più memoria di quella che hai a disposizione su questo server. Elimina un'applicazione che non ti serve o chiedi all'amministratore.",
    );
  });
});
