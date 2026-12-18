import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminAppStacksDto, AdminSiteDto } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({ getServerSession: (...args: unknown[]) => getServerSession(...args) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/sites",
}));

import AdminSitesPage from "@/app/admin/sites/page";
import { SitesTable } from "@/components/admin/sites-table";
import { callHooks, menusOf } from "./menu-helpers";

type Stack = AdminAppStacksDto["stacks"][number];

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, node: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node }));

const site = (id: string, over: Partial<AdminSiteDto> = {}) =>
  ({
    id,
    name: `wp-${id}`,
    status: "ready",
    siteType: "wordpress",
    primaryDomain: `${id}.example.test`,
    owner: { organizationId: "org_acme", name: "Acme" },
    phpVersion: "8.4",
    template: null,
    ...over,
  }) as unknown as AdminSiteDto;

const stack = (id: string, over: Partial<Stack> = {}): Stack => ({
  id,
  name: `notes-${id}`,
  organizationName: "Beta",
  templateId: "atpl_notes",
  templateName: "Notes",
  versionNumber: 3,
  status: "running",
  primaryHostname: `${id}.apps.example.test`,
  olderSettings: false,
  ...over,
});

const heads = (out: string) => [...out.matchAll(/<th[^>]*>([^]*?)<\/th>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));
const rows = (out: string) => out.split("<tr").slice(1);
const rowOf = (out: string, name: string) => rows(out).find((r) => r.includes(`>${name}<`)) ?? "";
const cells = (row: string) => [...row.matchAll(/<td[^>]*>([^]*?)<\/td>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));
const count = (s: string, needle: string) => s.split(needle).length - 1;

const table = (m: Messages, sites: AdminSiteDto[], stacks?: Stack[]) =>
  html(m, createElement(SitesTable, { sites, ...(stacks ? { stacks } : {}), customers: [], csrfToken: "csrf" }));

describe("SitesTable with application stacks", () => {
  it.each(locales)("puts the kind right after the name (%s)", (_l, m) => {
    const t = m.admin.sites;
    expect(heads(table(m, [site("a")]))).toEqual([t.colName, t.colKind, t.colDomain, t.colOwner, t.colPhp, t.colTemplate, t.colStatus, t.colActions]);
  });

  it.each(locales)("shows the conditional Server column between Owner and PHP when any site carries hostHostname (%s)", (_l, m) => {
    const t = m.admin.sites;
    const out = table(
      m,
      [site("a", { hostId: "host_2", hostHostname: "worker-02.example.test", faultDomainName: "EU Milan" }), site("b")],
      [stack("s1")],
    );
    expect(heads(out)).toEqual([t.colName, t.colKind, t.colDomain, t.colOwner, t.colHost, t.colPhp, t.colTemplate, t.colStatus, t.colActions]);
    expect(rowOf(out, "wp-a")).toContain('href="/admin/hosts/host_2"');
    expect(rowOf(out, "wp-a")).toContain("worker-02.example.test");
    expect(rowOf(out, "wp-a")).toContain("EU Milan");
    expect(cells(rowOf(out, "wp-b"))[4]).toBe("-");
    expect(cells(rowOf(out, "notes-s1"))).toHaveLength(9);
    expect(cells(rowOf(out, "notes-s1"))[4]).toBe("-");
  });

  it("shows the site type's name as the kind of a WordPress row, a dash for a site without one", () => {
    const out = table(en, [site("a"), site("b", { siteType: null })]);
    expect(cells(rowOf(out, "wp-a"))[1]).toBe("WordPress");
    expect(cells(rowOf(out, "wp-b"))[1]).toBe("-");
  });

  it.each(locales)("appends stack rows, each with the link to its page and no menu, after the WordPress rows (%s)", (_l, m) => {
    const out = table(m, [site("a")], [stack("s1"), stack("s2", { primaryHostname: null, status: "degraded", templateName: "Board", versionNumber: 1 })]);
    expect(out.indexOf(">wp-a<")).toBeLessThan(out.indexOf(">notes-s1<"));
    expect(out.indexOf(">notes-s1<")).toBeLessThan(out.indexOf(">notes-s2<"));
    expect(cells(rowOf(out, "notes-s1"))).toEqual([
      "notes-s1",
      "Notes",
      "s1.apps.example.test",
      "Beta",
      "-",
      format(m.admin.sites.templateVersion, { name: "Notes", version: 3 }),
      m.admin.appTemplates.stackStatus.running,
      "",
    ]);
    expect(cells(rowOf(out, "notes-s2"))).toEqual([
      "notes-s2",
      "Board",
      "-",
      "Beta",
      "-",
      format(m.admin.sites.templateVersion, { name: "Board", version: 1 }),
      m.admin.appTemplates.stackStatus.degraded,
      "",
    ]);
  });

  it("a stack row has no button and no menu, one link to the application's own page (the name), and adds no support action", () => {
    const out = table(en, [site("a"), site("b", { owner: null })], [stack("s1"), stack("s2")]);
    for (const id of ["s1", "s2"]) {
      const row = rowOf(out, `notes-${id}`);
      expect(row).not.toBe("");
      expect(row).not.toContain("<button");
      expect(count(row, "<a ")).toBe(1);
      expect(row).toContain(`href="/admin/apps/${id}"`);
      expect(row).toContain(`aria-label="${format(en.admin.appStack.linkAria, { name: `notes-${id}` })}"`);
    }
    // The support action is an item of the WordPress rows' menus only.
    const menus = menusOf(callHooks(SitesTable as never, { sites: [site("a"), site("b", { owner: null })], stacks: [stack("s1"), stack("s2")], customers: [], csrfToken: "csrf" }, en).tree);
    expect(menus.map((x) => x.label)).toEqual([format(en.admin.sites.actionsFor, { name: "wp-a" }), format(en.admin.sites.actionsFor, { name: "wp-b" })]);
    for (const menu of menus) expect(menu.items.filter((i) => i.label === en.admin.sites.support.open)).toHaveLength(1);
  });

  it("a stack row's name is the link to the page, and nothing else on the row opens it", () => {
    const out = table(en, [], [stack("s1")]);
    expect(rowOf(out, "notes-s1")).toMatch(/<a [^>]*href="\/admin\/apps\/s1"[^>]*>notes-s1<\/a>/);
  });

  it.each(locales)("a stack row says its settings are from an earlier release, and only then (#172, %s)", (_l, m) => {
    const out = table(m, [], [stack("s1"), stack("s2", { olderSettings: true })]);
    expect(cells(rowOf(out, "notes-s1"))[5]).toBe(m.admin.appTemplates.stackStatus.running);
    expect(cells(rowOf(out, "notes-s2"))[5]).toBe(`${m.admin.appTemplates.stackStatus.running}${m.admin.sites.olderBadge}`);
    expect(count(out, m.admin.sites.olderBadge)).toBe(1);
    // A neutral word for the operator: no Docker name, label or id.
    expect(out).not.toMatch(/io\.hostingpanel|body_?version|bodyCurrent/i);
  });

  it.each(locales)("an empty list of the older applications says so, not that there are none (#172, %s)", (_l, m) => {
    const t = m.admin.sites;
    const out = html(m, createElement(SitesTable, { sites: [], stacks: [], customers: [], csrfToken: "csrf", olderOnly: true }));
    expect(out).toContain(t.olderEmpty);
    expect(out).not.toContain(t.empty);
    expect(out).not.toContain("<table");
    expect(table(m, [], [])).toContain(t.empty);
    expect(table(m, [], [])).not.toContain(t.olderEmpty);
  });

  it.each(locales)("is empty only when both lists are (%s)", (_l, m) => {
    const t = m.admin.sites;
    const empty = table(m, [], []);
    expect(empty).toContain(t.empty);
    expect(empty).not.toContain("<table");
    expect(table(m, [])).toContain(t.empty);
    const onlyStacks = table(m, [], [stack("s1")]);
    expect(onlyStacks).toContain("<table");
    expect(onlyStacks).toContain(">notes-s1<");
    expect(onlyStacks).not.toContain(t.empty);
  });
});

describe("/admin/sites page", () => {
  const SITES = { sites: [site("a")], customers: [], certificateAlerts: [] };
  const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const fail = (status: number, code?: string) => ({ ok: false, status, error: code ? { error: { code } } : null });
  const me = (flag: unknown) => ok({ user: { id: "u1" }, platformCapabilities: { applicationStacksAvailable: flag } });

  let answers: Record<string, unknown>;
  const paths = () => fetchUpstream.mock.calls.map((c) => c[0] as string).sort();
  const render = async (locale: "en" | "it" = "en") => {
    getRequestLocale.mockResolvedValue(locale);
    return html(locale === "en" ? en : itMsgs, (await AdminSitesPage({ searchParams: Promise.resolve({}) })) as ReactElement);
  };

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf", user: { isServerAdmin: true } });
    answers = { "v1/admin/sites": ok(SITES), "v1/me": me(true), "v1/admin/app-stacks": ok({ stacks: [stack("s1")], truncated: false }) };
    fetchUpstream.mockImplementation(async (path: string) => answers[path] ?? fail(404));
  });

  it.each([false, undefined, "true", 1])("with the flag %s reads only the sites and the capability, and shows no stack", async (flag) => {
    answers["v1/me"] = me(flag);
    const out = await render();
    expect(paths()).toEqual(["v1/admin/sites", "v1/me"]);
    expect(out).toContain(">wp-a<");
    expect(out).not.toContain("notes-s1");
    expect(out).not.toContain('role="alert"');
  });

  it("without the capability (a failed /v1/me) reads no stack", async () => {
    answers["v1/me"] = fail(500);
    const out = await render();
    expect(paths()).toEqual(["v1/admin/sites", "v1/me"]);
    expect(out).not.toContain(en.admin.sites.stacksLoadError);
  });

  it("with the flag on also lists the stacks after the WordPress rows", async () => {
    const out = await render();
    expect(paths()).toEqual(["v1/admin/app-stacks", "v1/admin/sites", "v1/me"]);
    expect(out.indexOf(">wp-a<")).toBeLessThan(out.indexOf(">notes-s1<"));
    expect(out).not.toContain(en.admin.sites.stacksTruncated);
    expect(out).not.toContain('role="alert"');
  });

  describe("the filter on the applications with settings of an earlier release (#172)", () => {
    const renderWith = async (olderSettings: string | undefined, locale: "en" | "it" = "en") => {
      getRequestLocale.mockResolvedValue(locale);
      const searchParams = Promise.resolve(olderSettings === undefined ? {} : { olderSettings });
      return html(locale === "en" ? en : itMsgs, (await AdminSitesPage({ searchParams })) as ReactElement);
    };
    const hrefOfFilter = (out: string, label: string) =>
      [...out.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].find((m) => m[2]!.endsWith(label))?.[1];

    it.each(locales)("offers it, reads the whole list and shows the sites without the parameter (%s)", async (locale, m) => {
      const out = await renderWith(undefined, locale);
      expect(paths()).toEqual(["v1/admin/app-stacks", "v1/admin/sites", "v1/me"]);
      expect(hrefOfFilter(out, m.admin.sites.olderFilterOff)).toBe("/admin/sites?olderSettings=true");
      expect(out).toContain(">wp-a<");
      expect(out).not.toContain(m.admin.sites.olderFilterNote);
    });

    it.each(locales)("with olderSettings=true asks the API for it, hides the sites and offers the way back (%s)", async (locale, m) => {
      answers["v1/admin/app-stacks?olderSettings=true"] = ok({ stacks: [stack("s9", { olderSettings: true })], truncated: false });
      const out = await renderWith("true", locale);
      expect(paths()).toEqual(["v1/admin/app-stacks?olderSettings=true", "v1/admin/sites", "v1/me"]);
      expect(out).toContain(">notes-s9<");
      expect(out).not.toContain(">wp-a<");
      expect(out).not.toContain(">notes-s1<");
      expect(out).toContain(m.admin.sites.olderFilterNote);
      expect(hrefOfFilter(out, m.admin.sites.olderFilterOn)).toBe("/admin/sites");
      expect(out).toContain(m.admin.sites.olderBadge);
    });

    it("with no older application says so, keeps the way back, and does not say there are no applications", async () => {
      answers["v1/admin/app-stacks?olderSettings=true"] = ok({ stacks: [], truncated: false });
      const out = await renderWith("true");
      expect(out).toContain(en.admin.sites.olderEmpty);
      expect(out).not.toContain(`>${en.admin.sites.empty}<`);
      expect(hrefOfFilter(out, en.admin.sites.olderFilterOn)).toBe("/admin/sites");
    });

    it("when the applications cannot be read, says so and does not say that none runs older settings", async () => {
      answers["v1/admin/app-stacks?olderSettings=true"] = fail(500);
      const out = await renderWith("true");
      expect(out).toContain(en.admin.sites.stacksLoadError);
      expect(out).not.toContain(en.admin.sites.olderEmpty);
      expect(out).not.toContain(">wp-a<");
      expect(hrefOfFilter(out, en.admin.sites.olderFilterOn)).toBe("/admin/sites");
    });

    it.each(["false", "1", "TRUE", ""])("any other value (%j) is the whole list", async (value) => {
      const out = await renderWith(value);
      expect(paths()).toEqual(["v1/admin/app-stacks", "v1/admin/sites", "v1/me"]);
      expect(out).toContain(">wp-a<");
      expect(out).toContain(">notes-s1<");
    });

    it("with applications off, the parameter changes nothing and no control is offered", async () => {
      answers["v1/me"] = me(false);
      const out = await renderWith("true");
      expect(paths()).toEqual(["v1/admin/sites", "v1/me"]);
      expect(out).toContain(">wp-a<");
      expect(out).not.toContain(en.admin.sites.olderFilterOff);
      expect(out).not.toContain(en.admin.sites.olderFilterNote);
    });
  });

  it("treats a 422 from the stacks read as the flag off", async () => {
    answers["v1/admin/app-stacks"] = fail(422, "NOT_SUPPORTED");
    const out = await render();
    expect(out).toContain(">wp-a<");
    expect(out).not.toContain("notes-s1");
    expect(out).not.toContain(en.admin.sites.stacksLoadError);
  });

  it("a failed stacks read keeps the WordPress rows and says so", async () => {
    answers["v1/admin/app-stacks"] = fail(500);
    const out = await render();
    expect(out).toContain(en.admin.sites.stacksLoadError);
    expect(out).toContain(">wp-a<");
    expect(out).not.toContain("notes-s1");
  });

  it("says when only the first stacks are shown", async () => {
    answers["v1/admin/app-stacks"] = ok({ stacks: [stack("s1")], truncated: true });
    const out = await render();
    expect(out).toContain(">notes-s1<");
    expect(out).toContain(en.admin.sites.stacksTruncated);
  });

  it("a failed sites read shows the load error and no table, even with stacks", async () => {
    answers["v1/admin/sites"] = fail(500);
    const out = await render();
    expect(out).toContain(en.admin.sites.loadError);
    expect(out).not.toContain("<table");
  });

  it.each(locales)("titles the page with the section's name (%s)", async (locale, m) => {
    const out = await render(locale);
    expect(out).toContain(`<h1 class="text-title font-semibold text-foreground">${m.admin.sites.title}</h1>`);
    expect(out).toContain(m.admin.sites.colKind);
  });
});
