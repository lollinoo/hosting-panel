import * as React from "react";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_STACK_COMPONENT_HEALTH, APP_STACK_STATUSES, type AppStackSummaryDto, type CustomerAppTemplateSummaryDto } from "@hosting-panel/contracts";

const nav = vi.hoisted(() => ({ pathname: "/apps", params: {} as Record<string, string> }));
const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSites: vi.fn() }));
const fetchUpstream = vi.hoisted(() => vi.fn());

vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf", user: { isServerAdmin: false } }) }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => nav.params,
  usePathname: () => nav.pathname,
}));

import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import type { Messages } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import CustomerGroupLayout from "@/app/(customer)/layout";
import AppsNotFound from "@/app/(customer)/apps/not-found";
import AppsPage from "@/app/(customer)/apps/page";
import NewAppPage from "@/app/(customer)/apps/new/page";
import SitesLayout from "@/app/(customer)/sites/layout";
import { CustomerSearchProvider } from "@/components/customer/customer-search";
import { AppsUnavailable, appsGate } from "@/components/app-stacks/apps-unavailable";
import { AppCatalog, categoryLabel, filterCatalog } from "@/components/app-stacks/app-catalog";
import { HealthBadge, StackStatusBadge } from "@/components/app-stacks/app-stack-status";
import { WIZARD_STEPS, WizardSteps } from "@/components/app-stacks/wizard-steps";

const NOW = "2026-11-22T10:00:00.000Z";
const ORG = "org_a1";
const ON = { applicationStacksAvailable: true };
const visit = { organizationId: ORG, organizationName: "Customer A", expiresAt: NOW };
const context = (over: Record<string, unknown> = {}) => ({
  session: { csrfToken: "csrf", user: { name: "Someone" } },
  orgId: ORG,
  loadError: false,
  capabilities: ON,
  support: null,
  ...over,
});

const NOTES: CustomerAppTemplateSummaryDto = {
  id: "atpl_notes",
  name: "Notes",
  description: "Shared notes for the team.",
  category: "content",
  versionId: "atv_notes_2",
  versionNumber: 2,
  componentCount: 2,
  cpuMilli: 500,
  memoryBytes: String(256 * 2 ** 20),
  volumeCount: 1,
  hasIngress: true,
};
const WORKER: CustomerAppTemplateSummaryDto = {
  ...NOTES,
  id: "atpl_worker",
  name: "Worker",
  description: null,
  category: "odd-kind",
  versionId: "atv_worker_1",
  versionNumber: 1,
  componentCount: 1,
  cpuMilli: 2000,
  memoryBytes: String(1.5 * 2 ** 30),
  volumeCount: 0,
  hasIngress: false,
};
const STACK: AppStackSummaryDto = {
  id: "stk_a1",
  name: "team-notes",
  status: "running",
  templateId: "atpl_notes",
  templateName: "Notes",
  templateVersionNumber: 2,
  installed: null,
  componentCount: 2,
  unhealthyCount: 0,
  primaryHostname: "notes.example.test",
  updatedAt: NOW,
};

const html = (node: ReactNode, m: Messages = en) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node }))
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const fail = (status: number, code: string) => ({ ok: false, status, error: { error: { code } } });
const answer = (byPath: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (path: string) => byPath[path] ?? fail(404, "NOT_FOUND"));
const appReads = () => fetchUpstream.mock.calls.map(([p]) => String(p)).filter((p) => p.includes("app-"));
const render = async (page: () => Promise<ReactNode>) => html(await page());

// Calls a client component once with stand-in hooks; `state` presets useState slots by index.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useContext: () => ({ locale: "en", messages: en }),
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
  if (!React.isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};

beforeEach(() => {
  vi.clearAllMocks();
  nav.pathname = "/apps";
  nav.params = {};
  mockData.getSites.mockResolvedValue([]);
  mockData.getCustomerContext.mockResolvedValue(context());
});

describe("navigation entry", () => {
  /** The first link to the list of applications, whole: the sidebar's row, or its way back inside an application. */
  const appsLink = (h: string) => {
    const a = h.match(/<a[^>]*href="\/apps"[^>]*>.*?<\/a>/)?.[0];
    return { tag: a?.match(/^<a[^>]*>/)?.[0], text: a?.replace(/<[^>]*>/g, "") };
  };
  const STACKS = `v1/organizations/${ORG}/app-stacks?limit=100`;

  it("the apps layout always shows «Your applications», marked on /apps; only the flag on outside a visit reads the stacks", async () => {
    answer({ [STACKS]: ok([STACK]) });
    const on = html(await CustomerGroupLayout({ children: createElement("p", null, "child") }));
    expect(appsLink(on).text).toBe(en.shell.yourSites);
    expect(appsLink(on).tag).toContain('aria-current="page"');
    expect(on).toContain("<p>child</p>");
    expect(appReads()).toEqual([STACKS]);

    for (const over of [{ capabilities: {} }, { capabilities: null }, { capabilities: { applicationStacksAvailable: "true" } }, { support: visit }]) {
      fetchUpstream.mockClear();
      mockData.getCustomerContext.mockResolvedValue(context(over));
      const h = html(await CustomerGroupLayout({ children: null }));
      // a visit is to the customer's applications, not "yours": the list reads «Applications» there
      expect(appsLink(h).text, JSON.stringify(over)).toBe("support" in over ? en.apps.nav : en.shell.yourSites);
      expect(appsLink(h).tag, JSON.stringify(over)).toContain('aria-current="page"');
      expect(appReads(), JSON.stringify(over)).toEqual([]);
    }
  });

  it("the layout tells the search whether it is a visit, so its list row reads «Applications» there and «Your applications» otherwise", async () => {
    for (const [over, visitFlag] of [[{}, false], [{ support: visit }, true]] as const) {
      mockData.getCustomerContext.mockResolvedValue(context(over));
      const root = (await CustomerGroupLayout({ children: null })) as ReactElement<{ visit?: boolean; notifications?: boolean }>;
      expect(root.type).toBe(CustomerSearchProvider);
      expect(root.props.visit, JSON.stringify(over)).toBe(visitFlag);
      expect(root.props.notifications, JSON.stringify(over)).toBe(!visitFlag);
    }
  });

  it("the frame around a site's page (the shared layout, past the sites layout) leads back to the list (the way back, not marked); with the flag off it still shows it, reads nothing and the switcher's mark is no link", async () => {
    nav.pathname = "/sites/s1";
    nav.params = { siteId: "s1" };
    answer({ [STACKS]: ok([STACK]) });
    const on = html(await CustomerGroupLayout({ children: await SitesLayout({ children: null }) }));
    expect(appsLink(on).text).toBe(en.shell.yourSites);
    expect(appsLink(on).tag).not.toContain("aria-current");

    fetchUpstream.mockClear();
    mockData.getCustomerContext.mockResolvedValue(context({ capabilities: {} }));
    const off = html(await CustomerGroupLayout({ children: await SitesLayout({ children: null }) }));
    expect(appsLink(off).text).toBe(en.shell.yourSites);
    // the switcher's mark (the name falls back to the product's): hidden from assistive technology, and not inside a link
    expect(off).toMatch(/<span aria-hidden="true"[^>]*>HP<\/span>/);
    expect(off.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, "")).toMatch(/<span aria-hidden="true"[^>]*>HP<\/span>/);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("deleted application recovery", () => {
  const path = `v1/organizations/${ORG}/app-stacks/deleted-backups`;
  const source = { id: "sbak_a1", stackName: "Original notes", templateVersionId: "atv_a1", startedAt: NOW, volumeKeys: ["notes"], sizeBytes: null };
  const catalog = { [`v1/organizations/${ORG}/app-templates`]: ok({ templates: [], categories: [] }) };

  it("offers a restorable copy even if there are no other application choices", async () => {
    answer({ ...catalog, [path]: ok([source]) });
    const h = await render(NewAppPage);
    expect(h).toContain(en.apps.recovery.title);
    expect(h).toContain(source.stackName);
    expect(h).not.toContain(source.templateVersionId);
    expect(h).toContain(en.apps.recovery.steps);
  });

  it("preserves the WordPress shortcut for an empty list and reports a failed read", async () => {
    answer({ ...catalog, [path]: ok([]) });
    await expect(NewAppPage()).rejects.toThrow("REDIRECT /sites/new");
    for (const result of [fail(500, "INTERNAL_ERROR"), ok([{ ...source, id: "../bad" }])]) {
      answer({ ...catalog, [path]: result });
      expect(await render(NewAppPage)).toContain(en.apps.recovery.loadError);
    }
  });
});

describe("gate", () => {
  it("appsGate: a support visit first, then the strict flag", () => {
    expect(appsGate({ capabilities: ON as never, support: visit })).toBe("support");
    expect(appsGate({ capabilities: null, support: null })).toBe("off");
    expect(appsGate({ capabilities: { applicationStacksAvailable: false } as never, support: null })).toBe("off");
    expect(appsGate({ capabilities: ON as never, support: null })).toBeNull();
  });

  it("/apps with the flag off or in a support visit shows the list without a notice and reads no application", async () => {
    for (const over of [{ capabilities: {} }, { capabilities: null }, { support: visit }]) {
      mockData.getCustomerContext.mockResolvedValue(context(over));
      const h = await render(AppsPage);
      expect(h).not.toContain(en.apps.unavailable.off);
      // a visit is to the customer's applications, not "yours": the title reads «Applications» there, as the sidebar does
      const title = "support" in over ? en.apps.nav : en.apps.list.title;
      expect(h, JSON.stringify(over)).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
      expect(h).not.toContain(`>${"support" in over ? en.apps.list.title : en.apps.nav}</h1>`);
      expect(h).toContain('href="/apps/new"');
    }
    expect(appReads()).toEqual([]);
  });

  it("/apps/new with the flag off or in a support visit goes to the WordPress form and reads no application", async () => {
    for (const over of [{ capabilities: {} }, { capabilities: null }, { support: visit }]) {
      mockData.getCustomerContext.mockResolvedValue(context(over));
      await expect(NewAppPage()).rejects.toThrow("REDIRECT /sites/new");
    }
    expect(appReads()).toEqual([]);
  });

  it("/apps: no organisation → load error; 422 NOT_SUPPORTED → the list without a notice; 500 → the partial warning", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null }));
    expect(await render(AppsPage)).toContain(en.shell.loadErrorTitle);
    expect(appReads()).toEqual([]);

    mockData.getCustomerContext.mockResolvedValue(context());
    fetchUpstream.mockResolvedValue(fail(422, "NOT_SUPPORTED"));
    const off = await render(AppsPage);
    expect(off).toContain(en.apps.list.title);
    expect(off).not.toContain(en.apps.unavailable.off);
    expect(off).not.toContain(en.apps.list.partial);
    fetchUpstream.mockResolvedValue(fail(500, "INTERNAL_ERROR"));
    const broken = await render(AppsPage);
    expect(broken).toContain(en.apps.list.partial);
    expect(broken).not.toContain(en.shell.loadErrorTitle);
    expect(broken).not.toContain(en.apps.unavailable.off);
  });

  it("/apps/new: no organisation → load error; 422 NOT_SUPPORTED → the WordPress form; 500 → the partial warning and WordPress", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null }));
    expect(await render(NewAppPage)).toContain(en.shell.loadErrorTitle);
    expect(appReads()).toEqual([]);

    mockData.getCustomerContext.mockResolvedValue(context());
    fetchUpstream.mockResolvedValue(fail(422, "NOT_SUPPORTED"));
    await expect(NewAppPage()).rejects.toThrow("REDIRECT /sites/new");
    fetchUpstream.mockResolvedValue(fail(500, "INTERNAL_ERROR"));
    const broken = await render(NewAppPage);
    expect(broken).toContain(en.apps.list.partial);
    expect([...broken.matchAll(/<a[^>]*href="([^"]*)"/g)].map((a) => a[1])).toEqual(["/sites/new"]);
    expect(broken).not.toContain(en.shell.loadErrorTitle);
    expect(broken).not.toContain(en.apps.unavailable.off);
  });

  it.each([
    ["/apps", AppsPage],
    ["/apps/new", NewAppPage],
  ])("%s: a failed session read is the load error, not the «off» notice, and reads nothing", async (_path, Page) => {
    mockData.getCustomerContext.mockResolvedValue(context({ loadError: true, orgId: null, capabilities: null }));
    const h = await render(Page);
    expect(h).toContain(en.shell.loadErrorTitle);
    expect(h).not.toContain(en.apps.unavailable.off);
    expect(appReads()).toEqual([]);
  });

  it("the notice reads in Italian too", () => {
    const h = html(createElement(AppsUnavailable, { m: itMsgs, reason: "support", title: itMsgs.apps.nav }), itMsgs);
    expect(h).toContain(itMsgs.apps.nav);
    expect(h).toContain(itMsgs.apps.unavailable.support);
  });
});

describe("/apps — my applications", () => {
  it("lists each application with its status, version, address and update time", async () => {
    const sick = { ...STACK, id: "stk_b/2", name: "<b>sick</b>", status: "degraded", unhealthyCount: 1, primaryHostname: null } as const;
    answer({ [`v1/organizations/${ORG}/app-stacks?limit=100`]: ok([STACK, sick]) });
    const h = await render(AppsPage);
    expect(fetchUpstream).toHaveBeenCalledWith(`v1/organizations/${ORG}/app-stacks?limit=100`, expect.anything());
    expect(h).toContain(`<h1`);
    expect(h).toContain(en.apps.list.title);
    expect(h).toMatch(new RegExp(`<a[^>]*href="/apps/new"[^>]*>(<svg.*?</svg>)?${en.apps.list.create}</a>`));
    for (const col of Object.values(en.apps.list.col)) expect(h).toContain(`>${col}</th>`);
    expect(h).toContain('href="/apps/stk_a1"');
    expect(h).toContain('href="/apps/stk_b%2F2"');
    expect(h).toContain("&lt;b&gt;sick&lt;/b&gt;");
    expect(h).toContain(`>${en.apps.status.running}<`);
    expect(h).toContain(`>${en.apps.status.degraded}<`);
    expect(h).toContain("Version 2");
    expect(h).toContain("notes.example.test");
    expect(h).toContain(en.apps.list.noAddress);
    expect(h.match(/needs? attention/g)).toEqual(["needs attention"]);
    expect(h).toContain("1 component needs attention");
    expect(h).toContain(`<time dateTime="${NOW}">`);
    expect(h).not.toContain(en.apps.list.empty);
  });

  it("an empty list says so and still offers a new application", async () => {
    answer({ [`v1/organizations/${ORG}/app-stacks?limit=100`]: ok([]) });
    const h = await render(AppsPage);
    expect(h).toContain(en.apps.list.empty);
    expect(h).toContain(en.shell.emptyBody);
    expect(h).toContain('href="/apps/new"');
    expect(h).not.toContain("<table");
  });
});

describe("/apps/new — the catalog", () => {
  const CATALOG = { templates: [NOTES, WORKER], categories: ["content", "odd-kind"] };

  it("shows WordPress first, then the filter and one card per entry with resources, data, web and isolation; no step strip", async () => {
    answer({ [`v1/organizations/${ORG}/app-templates`]: ok(CATALOG) });
    const h = await render(NewAppPage);
    expect(fetchUpstream).toHaveBeenCalledWith(`v1/organizations/${ORG}/app-templates`, expect.anything());
    expect(h).not.toContain(en.apps.wizard.stepsLabel);
    expect(h).toMatch(new RegExp(`<h1[^>]*>${en.apps.catalog.title}</h1>`));
    const wordpress = h.match(/<a[^>]*href="\/sites\/new"[^>]*>(.*?)<\/a>/)!;
    expect(wordpress[1]).toContain(en.apps.list.wordpress);
    expect(wordpress[0]).toContain('aria-label="Choose WordPress"');
    expect(h.indexOf('href="/sites/new"')).toBeLessThan(h.indexOf('href="/apps/new/atpl_notes"'));
    expect(h).toContain(`role="group" aria-label="${en.apps.catalog.filterLabel}"`);
    expect(h).toMatch(new RegExp(`aria-pressed="true"[^>]*>${en.apps.catalog.all}<`));
    expect(h).toMatch(new RegExp(`aria-pressed="false"[^>]*>${en.apps.category.content}<`));
    expect(h).toMatch(/aria-pressed="false"[^>]*>odd-kind</);

    expect(h).toMatch(/<span[^>]*>Notes<\/span>/);
    expect(h).toMatch(/<span[^>]*>Worker<\/span>/);
    expect(h).toContain("Shared notes for the team.");
    expect(h).toContain("2 components");
    expect(h).toContain("CPU 0.5 vCPU · Memory 256 MiB");
    expect(h).toContain("CPU 2 vCPU · Memory 1.5 GiB");
    expect(h).toContain(en.apps.catalog.keepsData);
    expect(h).toContain(en.apps.catalog.noData);
    expect(h).toContain(en.apps.catalog.web);
    expect(h).toContain(en.apps.catalog.noWeb);
    // The sentence is the page's subtitle, said once, not on every card.
    expect(h.split(en.apps.catalog.isolation)).toHaveLength(2);
    expect(h).toContain("Version 2");
    const choose = h.match(/<a[^>]*href="\/apps\/new\/atpl_notes"[^>]*>(.*?)<\/a>/)!;
    expect(choose[0]).toContain('aria-label="Choose Notes"');
    expect(choose[1]).toContain("Notes");
    expect(h).toContain('href="/apps/new/atpl_worker"');
  });

  it("each entry is one card that is the link to its wizard: no button and no second link inside it", async () => {
    answer({ [`v1/organizations/${ORG}/app-templates`]: ok(CATALOG) });
    const h = await render(NewAppPage);
    expect(h).not.toContain(">Choose<");
    const cards = [...h.matchAll(/<a\s[^>]*href="(\/(?:apps|sites)\/new[^"]*)"[^>]*>(.*?)<\/a>/g)];
    expect(cards.map((c) => c[1])).toEqual(["/sites/new", "/apps/new/atpl_notes", "/apps/new/atpl_worker"]);
    for (const c of cards) {
      expect(c[2]).not.toMatch(/<(a|button)\b/);
    }
  });

  it("a card's short name is its label, and its description and facts are its accessible description", async () => {
    answer({ [`v1/organizations/${ORG}/app-templates`]: ok(CATALOG) });
    const h = await render(NewAppPage);
    const cards = [...h.matchAll(/<a\s[^>]*href="\/apps\/new\/[^"]*"[^>]*>.*?<\/a>/g)].map((c) => c[0]);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card).toMatch(/aria-label="Choose [^"]+"/);
      const ids = card.match(/aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? [];
      expect(ids.length).toBeGreaterThanOrEqual(1);
      const described = ids.map((id) => card.match(new RegExp(`id="${id}"[^>]*>(.*?)</span>(?:</span>)*`))?.[1] ?? "").join(" ").replace(/<[^>]*>/g, "");
      // a fact is described too (the resources line), not only the one line about the template
      expect(described).toMatch(/component/);
    }
  });

  it("an empty catalog with WordPress the only choice goes to the WordPress form", async () => {
    answer({ [`v1/organizations/${ORG}/app-templates`]: ok({ templates: [], categories: [] }) });
    await expect(NewAppPage()).rejects.toThrow("REDIRECT /sites/new");
  });

  it("the catalog alone still says when it is empty", () => {
    expect(html(callHooks(AppCatalog, { entries: [], categories: [] }).tree)).toContain(en.apps.catalog.empty);
  });

  it.each([
    ["en", en, /\b1 components\b/, "1 component ·"],
    ["it", itMsgs, /\b1 componenti\b/, "1 componente ·"],
  ] as const)("%s: a template of one component says so in the singular (#108)", (_n, m, plural, singular) => {
    const h = html(createElement(AppCatalog, { entries: [WORKER], categories: ["odd-kind"] }), m);
    expect(h).toContain(singular);
    expect(h).not.toMatch(plural);
    expect(html(createElement(AppCatalog, { entries: [NOTES], categories: ["content"] }), m)).toContain(`${m.apps.catalog.components.replace("{n}", "2")} ·`);
  });

  it("filterCatalog keeps one category, or all of them on null", () => {
    expect(filterCatalog([NOTES, WORKER], null)).toEqual([NOTES, WORKER]);
    expect(filterCatalog([NOTES, WORKER], "content")).toEqual([NOTES]);
    expect(filterCatalog([NOTES, WORKER], "games")).toEqual([]);
  });

  it("categoryLabel names a known category and shows any other as given", () => {
    expect(categoryLabel(en, "game-servers")).toBe(en.apps.category["game-servers"]);
    expect(categoryLabel(itMsgs, "content")).toBe(itMsgs.apps.category.content);
    expect(categoryLabel(en, "odd-kind")).toBe("odd-kind");
    expect(categoryLabel(en, "toString")).toBe("toString");
  });

  it("a filter button presses its category; the chosen one is pressed and filters the cards", () => {
    const props = { entries: [NOTES, WORKER], categories: CATALOG.categories };
    const { tree, sets } = callHooks(AppCatalog, props);
    const content = els(tree).find((e) => e.props["aria-pressed"] === false && e.props.children === en.apps.category.content)!;
    (content.props.onClick as () => void)();
    expect(sets).toEqual([[0, "content"]]);

    const chosen = html(callHooks(AppCatalog, props, { 0: "content" }).tree);
    expect(chosen).toMatch(new RegExp(`aria-pressed="true"[^>]*>${en.apps.category.content}<`));
    expect(chosen).toMatch(new RegExp(`aria-pressed="false"[^>]*>${en.apps.catalog.all}<`));
    expect(chosen).toContain(">Notes<");
    expect(chosen).not.toContain(">Worker<");

    expect(html(callHooks(AppCatalog, props, { 0: "games" }).tree)).toContain(en.apps.catalog.noMatch);
  });
});

describe("shared pieces", () => {
  it("WizardSteps marks the done steps with ✓ and words, and the current one with aria-current", () => {
    expect(WIZARD_STEPS).toEqual(["choose", "configure", "domains", "review", "install"]);
    for (const m of [en, itMsgs]) {
      const h = html(createElement(WizardSteps, { current: "domains" }), m);
      const items = [...h.matchAll(/<li([^>]*)>(.*?)<\/li>/g)];
      expect(h).toContain(`<ol aria-label="${m.apps.wizard.stepsLabel}"`);
      expect(items.map((i) => i[2]!.includes(m.apps.wizard.step[WIZARD_STEPS[items.indexOf(i)]!]))).toEqual([true, true, true, true, true]);
      expect(items.map((i) => i[1]!.includes('aria-current="step"'))).toEqual([false, false, true, false, false]);
      expect(items.map((i) => i[2]!.includes("✓") && i[2]!.includes(`<span class="sr-only">${m.apps.wizard.done}</span>`))).toEqual([true, true, false, false, false]);
    }
  });

  it("status and health badges are words from the catalog", () => {
    for (const status of APP_STACK_STATUSES) expect(html(createElement(StackStatusBadge, { status, m: en }))).toContain(`>${en.apps.status[status]}<`);
    for (const health of APP_STACK_COMPONENT_HEALTH) expect(html(createElement(HealthBadge, { health, m: itMsgs }), itMsgs)).toContain(`>${itMsgs.apps.health[health]}<`);
  });

  it("the not-found page links back to the applications", async () => {
    const h = html(await AppsNotFound());
    expect(h).toContain(en.apps.notFound.title);
    expect(h).toContain(en.apps.notFound.body);
    expect(h).toMatch(new RegExp(`<a[^>]*href="/apps"[^>]*>(<svg.*</svg>)?${en.apps.notFound.back}</a>`));
  });
});
