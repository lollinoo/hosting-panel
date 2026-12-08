import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APP_STACK_STATUSES, type AdminAppStacksDto, type AdminSiteDto } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { callHooks, menusOf } from "./menu-helpers";

// QA-A2 (ux-admin §10): edge cases of the administrator's «Applicazioni» page that
// test/admin-applications.test.ts does not cover.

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
import { AppStackUnavailable } from "@/components/admin/app-stack-unavailable";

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

const rows = (out: string) => out.split("<tr").slice(1);
const rowOf = (out: string, name: string) => rows(out).find((r) => r.includes(`>${name}<`)) ?? "";
const cells = (row: string) => [...row.matchAll(/<td[^>]*>([^]*?)<\/td>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));
const count = (s: string, needle: string) => s.split(needle).length - 1;

const table = (m: Messages, sites: AdminSiteDto[], stacks?: Stack[]) =>
  html(m, createElement(SitesTable, { sites, ...(stacks ? { stacks } : {}), customers: [], csrfToken: "csrf" }));

describe("every stack status has a label", () => {
  const labelsOf = (m: Messages) => m.admin.appTemplates.stackStatus as Record<string, string>;

  it("the contract lists 14 statuses", () => {
    expect(APP_STACK_STATUSES).toHaveLength(14);
  });

  it.each(APP_STACK_STATUSES.flatMap((s) => locales.map(([l, m]) => [s, l, m] as const)))("%s has a non-blank %s label that is shown in its row", (status, _l, m) => {
    const label = labelsOf(m)[status];
    expect(typeof label).toBe("string");
    expect((label ?? "").trim()).not.toBe("");
    const out = table(m, [], [stack("s1", { status })]);
    const row = cells(rowOf(out, "notes-s1"));
    expect(row.at(-1)).toBe(label); // the status: no WordPress row, so no column of menus
  });

  it.each(locales)("no label of the table is a raw status key (%s)", (_l, m) => {
    for (const status of APP_STACK_STATUSES) expect(labelsOf(m)[status]).not.toBe(status);
  });

  it.each(locales)("the labels of two statuses never collide (%s)", (_l, m) => {
    const all = APP_STACK_STATUSES.map((s) => labelsOf(m)[s]);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("hostile and odd values render as text", () => {
  const evil = `<script>alert("x")</script>`;
  const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;";

  it.each([
    ["name", { name: evil }],
    ["organizationName", { organizationName: evil }],
    ["templateName", { templateName: evil }],
    ["primaryHostname", { primaryHostname: evil }],
  ] as const)("a script-like stack %s is escaped", (_field, over) => {
    const out = table(en, [site("a")], [stack("s1", over)]);
    expect(out).not.toContain("<script");
    expect(out).toContain(escaped);
  });

  it("a script-like WordPress name and customer name are escaped too", () => {
    const out = table(en, [site("a", { name: evil, owner: { organizationId: "o", name: evil } })], [stack("s1")]);
    expect(out).not.toContain("<script");
    expect(count(out, escaped)).toBeGreaterThanOrEqual(2);
  });

  it("a stack name holding markup characters or a quote does not break the row", () => {
    const out = table(en, [], [stack("s1", { name: `a"b'c&d`, organizationName: "R&D <Lab>" })]);
    expect(out).not.toContain("<Lab>");
    expect(out).toContain("R&amp;D &lt;Lab&gt;");
    expect(rows(out)).toHaveLength(2); // header + one row
  });

  it.each(locales)("a null primaryHostname shows a dash and never the word null (%s)", (_l, m) => {
    const out = table(m, [], [stack("s1", { primaryHostname: null })]);
    const row = cells(rowOf(out, "notes-s1"));
    expect(row[2]).toBe("-");
    expect(row.join("|")).not.toMatch(/null|undefined/);
  });

  it("every stack row has as many cells as the header has columns", () => {
    const out = table(en, [site("a")], [stack("s1"), stack("s2", { primaryHostname: null })]);
    const head = [...out.matchAll(/<th[ >]/g)].length;
    expect(head).toBe(8);
    expect(cells(rowOf(out, "notes-s1"))).toHaveLength(head);
    expect(cells(rowOf(out, "notes-s2"))).toHaveLength(head);
    expect(cells(rowOf(out, "wp-a"))).toHaveLength(head);
  });
});

// Static markup does not draw the items of a closed menu: they are read from the element tree.
const menuItems = (m: Messages, sites: AdminSiteDto[], stacks: Stack[] = []) =>
  menusOf(callHooks(SitesTable, { sites, stacks, customers: [], csrfToken: "csrf" }, m).tree);

describe("a WordPress row keeps every action, in its menu", () => {
  const t = en.admin.sites;

  it.each([
    ["owner: null", { owner: null }],
    ["an owner", {}],
  ] as const)("a ready site with %s shows every action", (_label, over) => {
    const [menu] = menuItems(en, [site("a", over)], [stack("s1"), stack("s2")]);
    expect(menu!.label).toBe(format(t.actionsFor, { name: "wp-a" }));
    const items = menu!.items.filter((i) => !i.separator);
    expect(items.map((i) => i.label)).toEqual([t.domains, en.admin.terminal.linkLabel, t.support.open, t.changeOwner, t.delete]);
    expect(items.find((i) => i.label === t.domains)!.href).toBe("/admin/sites/a/domains");
    expect(items.find((i) => i.label === en.admin.terminal.linkLabel)!.href).toBe("/admin/sites/a/terminal");
    expect(items.at(-1)!.tone).toBe("destructive");
    expect(items.map((i) => i.label)).not.toContain(t.retry);
  });

  it("the menus are one per WordPress row: a stack row has none", () => {
    expect(menuItems(en, [site("a")], [stack("s1"), stack("s2")])).toHaveLength(1);
    expect(menuItems(en, [], [stack("s1")])).toHaveLength(0);
  });

  it("an unassigned site says so and has the same actions as an owned one", () => {
    const unowned = rowOf(table(en, [site("a", { owner: null })]), "wp-a");
    const owned = rowOf(table(en, [site("a")]), "wp-a");
    expect(cells(unowned)[3]).toBe(t.unassigned);
    expect(cells(owned)[3]).toBe("Acme");
    expect(unowned.replace(t.unassigned, "Acme")).toBe(owned);
    expect(menuItems(en, [site("a", { owner: null })])[0]!.items.map((i) => i.label)).toEqual(menuItems(en, [site("a")])[0]!.items.map((i) => i.label));
  });

  it("a degraded site with owner: null also shows Retry", () => {
    const [menu] = menuItems(en, [site("a", { owner: null, status: "degraded" })], [stack("s1")]);
    const labels = menu!.items.map((i) => i.label);
    expect(labels).toContain(t.retry);
    expect(labels).toContain(t.changeOwner);
    expect(labels).toContain(en.admin.terminal.linkLabel);
  });

  it("the retry follows what the API says when it says it, the status when it does not", () => {
    const has = (over: Partial<AdminSiteDto>) => menuItems(en, [site("a", over)])[0]!.items.some((i) => i.label === t.retry);
    expect(has({ status: "degraded" })).toBe(true);
    expect(has({ status: "degraded", retryable: false })).toBe(false);
    expect(has({ status: "degraded", retryable: true })).toBe(true);
    expect(has({ status: "ready" })).toBe(false);
  });

  it.each(["deploying", "stopped", "maintenance"] as const)("a %s site has no terminal link, with or without stacks", (status) => {
    for (const stacks of [undefined, [stack("s1")]]) {
      const labels = menuItems(en, [site("a", { status })], stacks)[0]!.items.map((i) => i.label);
      expect(labels).not.toContain(en.admin.terminal.linkLabel);
      expect(labels).toContain(t.delete);
    }
  });
});

describe("stack rows add one link, to the application's page (ADR-0041), and no other control", () => {
  const controls = (m: Messages) => [m.admin.sites.support.open, m.admin.sites.changeOwner, m.admin.sites.domains, m.admin.terminal.linkLabel, m.admin.sites.delete, m.admin.sites.retry, m.admin.sites.upgrade];
  const many = (n: number) => Array.from({ length: n }, (_, i) => stack(`s${i}`, { status: APP_STACK_STATUSES[i % APP_STACK_STATUSES.length]! }));

  const hrefs = (out: string) => [...out.matchAll(/<a [^>]*href="([^"]*)"/g)].map((x) => x[1]);

  it.each([0, 1, 5, 40])("%i stacks leave the controls of the WordPress rows unchanged and add one link each", (n) => {
    const sites = [site("a"), site("b", { owner: null, status: "degraded" })];
    const base = table(en, sites);
    const out = table(en, sites, many(n));
    for (const label of controls(en)) expect(count(out, `>${label}<`)).toBe(count(base, `>${label}<`));
    expect(count(out, "<button")).toBe(count(base, "<button"));
    expect(count(out, "<a ")).toBe(count(base, "<a ") + n);
    expect(count(out, `aria-label="${format(en.admin.appStack.linkAria, { name: "notes-s0" })}"`)).toBe(n > 0 ? 1 : 0);
  });

  it.each(APP_STACK_STATUSES.map((s) => [s] as const))("a stack in %s has no button and one link, to its own page", (status) => {
    const row = rowOf(table(en, [site("a")], [stack("s1", { status })]), "notes-s1");
    expect(row).not.toContain("<button");
    expect(hrefs(row)).toEqual(["/admin/apps/s1"]);
    expect(count(row, "href=")).toBe(1);
    expect(cells(row)[0]).toBe("notes-s1"); // the name is the link
  });

  it.each(locales)("the link is named after the application for a screen reader (%s)", (_l, m) => {
    const row = rowOf(table(m, [], [stack("s1")]), "notes-s1");
    expect(row).toContain(`aria-label="${format(m.admin.appStack.linkAria, { name: "notes-s1" })}"`);
  });

  it("a stack row links to no site page, no customer page and no terminal", () => {
    const out = table(en, [site("a")], many(3));
    for (const id of ["s0", "s1", "s2"]) {
      expect(out).not.toContain(`/admin/sites/${id}`);
      expect(out).not.toContain(`/sites/${id}`);
      expect(out).not.toContain(`"/apps/${id}`);
      expect(rowOf(out, `notes-${id}`)).not.toContain("/terminal");
    }
  });

  it("stacks alone (no WordPress site) show only the links to their own pages", () => {
    const out = table(en, [], many(3));
    expect(count(out, "<button")).toBe(0);
    expect(hrefs(out)).toEqual(["/admin/apps/s0", "/admin/apps/s1", "/admin/apps/s2"]);
    for (const label of controls(en)) expect(out).not.toContain(`>${label}<`);
  });

  it.each(locales)("shows the template's name and version in the template column, not the stack id (%s)", (_l, m) => {
    const row = cells(rowOf(table(m, [site("a")], [stack("s1", { templateName: "Board", versionNumber: 12 })]), "notes-s1"));
    expect(row[1]).toBe("Board");
    expect(row[5]).toBe(format(m.admin.sites.templateVersion, { name: "Board", version: 12 }));
    expect(row[4]).toBe("-");
  });
});

describe("/admin/sites: sites read × stacks read", () => {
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
    answers = {};
    fetchUpstream.mockImplementation(async (path: string) => answers[path] ?? fail(404));
  });

  type StacksCase = {
    name: string;
    flag: boolean;
    answer: unknown;
    stackRow: boolean;
    stacksLoadError: boolean;
    truncated: boolean;
  };
  const STACKS: StacksCase[] = [
    { name: "ok", flag: true, answer: ok({ stacks: [stack("s1")], truncated: false }), stackRow: true, stacksLoadError: false, truncated: false },
    { name: "ok but empty", flag: true, answer: ok({ stacks: [], truncated: false }), stackRow: false, stacksLoadError: false, truncated: false },
    { name: "500", flag: true, answer: fail(500), stackRow: false, stacksLoadError: true, truncated: false },
    { name: "403 FORBIDDEN", flag: true, answer: fail(403, "FORBIDDEN"), stackRow: false, stacksLoadError: true, truncated: false },
    { name: "422 NOT_SUPPORTED", flag: true, answer: fail(422, "NOT_SUPPORTED"), stackRow: false, stacksLoadError: false, truncated: false },
    { name: "422 other code", flag: true, answer: fail(422, "VALIDATION_ERROR"), stackRow: false, stacksLoadError: true, truncated: false },
    { name: "not read (flag off)", flag: false, answer: ok({ stacks: [stack("s1")], truncated: false }), stackRow: false, stacksLoadError: false, truncated: false },
    { name: "truncated", flag: true, answer: ok({ stacks: [stack("s1")], truncated: true }), stackRow: true, stacksLoadError: false, truncated: true },
  ];

  const matrix = [true, false].flatMap((sitesOk) => STACKS.map((c) => [sitesOk, c] as const));

  it.each(matrix)("sites ok=%s × stacks %o", async (sitesOk, c) => {
    answers["v1/me"] = me(c.flag);
    answers["v1/admin/sites"] = sitesOk ? ok(SITES) : fail(500);
    answers["v1/admin/app-stacks"] = c.answer;
    const out = await render();
    const t = en.admin.sites;

    // The stack read is made exactly when the flag is on, whatever the sites read says.
    expect(paths().includes("v1/admin/app-stacks")).toBe(c.flag);

    expect(out).toContain(`<h1 class="text-title font-semibold text-foreground">${t.title}</h1>`);
    expect(out.includes("<table")).toBe(sitesOk);
    expect(out.includes(">wp-a<")).toBe(sitesOk);
    expect(out.includes(t.loadError)).toBe(!sitesOk);
    // With the sites read failed only the load error shows: no stack row, no stack notice.
    expect(out.includes(">notes-s1<")).toBe(sitesOk && c.stackRow);
    expect(out.includes(t.stacksLoadError)).toBe(sitesOk && c.stacksLoadError);
    expect(out.includes(t.stacksTruncated)).toBe(sitesOk && c.truncated);
    // Exactly one alert at most: the sites error or the stacks error, never both.
    expect(count(out, 'role="alert"')).toBe(!sitesOk || c.stacksLoadError ? 1 : 0);
  });

  it.each(locales)("the truncated note comes after the table and the stacks error before it (%s)", async (locale, m) => {
    answers["v1/me"] = me(true);
    answers["v1/admin/sites"] = ok(SITES);
    answers["v1/admin/app-stacks"] = ok({ stacks: [stack("s1")], truncated: true });
    const out = await render(locale);
    expect(out.indexOf(m.admin.sites.stacksTruncated)).toBeGreaterThan(out.indexOf("</table>"));

    answers["v1/admin/app-stacks"] = fail(500);
    const failed = await render(locale);
    expect(failed.indexOf(m.admin.sites.stacksLoadError)).toBeGreaterThan(-1);
    expect(failed.indexOf(m.admin.sites.stacksLoadError)).toBeLessThan(failed.indexOf("<table"));
  });

  it("a network failure of the stacks read (no status, no body) is an error, not 'off'", async () => {
    answers["v1/me"] = me(true);
    answers["v1/admin/sites"] = ok(SITES);
    answers["v1/admin/app-stacks"] = { ok: false, status: 0, error: null };
    const out = await render();
    expect(out).toContain(en.admin.sites.stacksLoadError);
    expect(out).toContain(">wp-a<");
  });

  it("a stack row and a WordPress row with the same display name both render", async () => {
    answers["v1/me"] = me(true);
    answers["v1/admin/sites"] = ok({ ...SITES, sites: [site("a", { name: "shop" })] });
    answers["v1/admin/app-stacks"] = ok({ stacks: [stack("s1", { name: "shop" })], truncated: false });
    const out = await render();
    expect(count(out, ">shop<")).toBe(2);
  });

  it.each(locales)("a flag-on page with a stack names the status in words (%s)", async (locale, m) => {
    answers["v1/me"] = me(true);
    answers["v1/admin/sites"] = ok(SITES);
    answers["v1/admin/app-stacks"] = ok({ stacks: [stack("s1", { status: "delete_failed" })], truncated: false });
    const out = await render(locale);
    expect(out).toContain(`>${m.admin.appTemplates.stackStatus.delete_failed}<`);
    expect(out).not.toContain(">delete_failed<");
  });
});

describe("the actions column and the unavailable page", () => {
  it.each(locales)("a list of applications alone has no column of menus; with a site it has one (%s)", (_l, m) => {
    const alone = table(m, [], [stack("s1")]);
    expect(alone).not.toContain(m.admin.sites.colActions);
    expect(cells(rowOf(alone, "notes-s1"))).toHaveLength([...alone.matchAll(/<th[ >]/g)].length);
    const mixed = table(m, [site("a")], [stack("s1")]);
    expect(mixed).toContain(m.admin.sites.colActions);
    expect(cells(rowOf(mixed, "notes-s1"))).toHaveLength([...mixed.matchAll(/<th[ >]/g)].length);
  });

  it.each(locales)("with applications off the page has a heading and a plain sentence, and names no flag (%s)", (_l, m) => {
    const out = html(m, createElement(AppStackUnavailable, { m, code: "NOT_SUPPORTED" }));
    expect(out).toContain("<h1");
    expect(out).toContain(m.admin.appStack.title);
    expect(out).toContain(m.admin.appStack.notAvailable);
    expect(out).not.toContain("applicationStacksAvailable");
    expect(out).not.toContain("flag");
  });
});
