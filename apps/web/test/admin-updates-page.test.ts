// The Updates page (/admin/updates) after the restyle of the Server and Updates pages: a page header over four or five panels.
// The panel's version is three facts and its two buttons sit in the panel's header; the containers and the sites are tables whose
// rows act through the three-dot menu (the progress line in the state cell); the packages panel holds its two buttons and the
// log link in a toolbar, the first line of its body (a panel's header takes two buttons at most). Every request, confirmation and
// poll is as it was: admin-updates and m5d-web-qa pin those.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OsPackagesDtoSchema,
  PANEL_CHECK_STATES,
  PANEL_CONTAINERS,
  UpdatesDtoSchema,
  type OsPackagesDto,
  type UpdatesDto,
} from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { formatZonedDate } from "@/lib/admin-alerts";
import { classesOf, unescape } from "./markup-helpers";

const fetchUpstream = vi.fn();
const mockLocale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf", user: { id: "usr_admin" } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => mockLocale.current }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/updates",
}));

import AdminUpdatesPage, { dynamic, generateMetadata } from "@/app/admin/updates/page";

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;
type Msgs = typeof en;

const T = "2026-11-14T10:00:00Z";
const updates = (over: Partial<UpdatesDto["panel"]> = {}, rest: Partial<UpdatesDto> = {}): UpdatesDto =>
  UpdatesDtoSchema.parse({
    panel: { installedVersion: "1.4.0", check: { state: "newer", latestVersion: "1.5.0", checkedAt: T }, running: null, last: null, ...over },
    components: PANEL_CONTAINERS.map((component) => ({
      component,
      expected: component === "phpmyadmin" ? false : true,
      imageCurrent: component === "sftp" ? false : component === "mail_relay" ? null : true,
      runningOperationId: null,
    })),
    sites: [
      { siteId: "s1", siteName: "wp-a.example.test", organizationName: "Acme", phpVersion: "8.3", stopped: false },
      { siteId: "s2", siteName: "wp-b.example.test", organizationName: null, phpVersion: "8.4", stopped: true },
    ],
    sitesTotal: 2,
    ...rest,
  });
const pkgs = (over: Partial<OsPackagesDto> = {}): OsPackagesDto =>
  OsPackagesDtoSchema.parse({
    packages: [
      { name: "libexample1", installedVersion: "1.0-1", newVersion: "1.0-2", origin: "security" },
      { name: "toolexample", installedVersion: "2.0", newVersion: "2.1", origin: "distribution" },
      { name: "thirdexample", installedVersion: "3.0", newVersion: "3.1", origin: "other" },
    ],
    rebootRequired: false,
    canUpgrade: true,
    listsReadAt: T,
    running: null,
    ...over,
  });
const serve = (u: UpdatesDto | null, p: OsPackagesDto | null) =>
  fetchUpstream.mockImplementation(async (path: string) => {
    const data = path === "v1/admin/updates" ? u : path === "v1/admin/os-packages" ? p : null;
    return data ? { ok: true, status: 200, data: { data } } : { ok: false, status: 503, error: { error: { code: "HOST_AGENT_UNAVAILABLE" } } };
  });

const markup = (child: ReactNode, m: Msgs) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const page = async (u: UpdatesDto | null, p: OsPackagesDto | null, m: Msgs = en) => {
  serve(u, p);
  mockLocale.current = m === en ? "en" : "it";
  return markup(await AdminUpdatesPage(), m);
};

const header = (out: string) => /<header[\s\S]*?<\/header>/.exec(out)![0];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The markup of the panel (the `section`) whose h2 says this title, up to the start of the next one. */
const section = (out: string, title: string) => {
  const found = out.split("<section").slice(1).find((s) => new RegExp(`<h2[^>]*>${esc(title)}</h2>`).test(s));
  expect(found, `a panel titled "${title}"`).toBeDefined();
  return found!;
};
const classList = (attrs: string) => (/class="([^"]*)"/.exec(attrs)?.[1] ?? "").split(/\s+/).filter(Boolean);
const tagText = (inner: string) => inner.replace(/<[^>]+>/g, "");
/** The buttons of the markup in order, as their classes, their inner markup and their text. */
const buttons = (chunk: string) =>
  [...chunk.matchAll(/<button((?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/button>/g)].map((b) => ({ attrs: b[1]!, classes: classList(b[1]!), inner: b[2]!, text: tagText(b[2]!) }));
const rowsOf = (chunk: string) => [...chunk.matchAll(/<tr(?:[^>"]|"[^"]*")*>([\s\S]*?)<\/tr>/g)].map((r) => r[1]!);
const cellsOf = (row: string) =>
  [...row.matchAll(/<(td|th)((?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/\1>/g)].map((c) => ({ classes: classList(c[2]!), inner: c[3]!, text: tagText(c[3]!) }));
/** The table of a panel: its head cells and its body rows, each as cells. */
const tableOf = (chunk: string) => {
  const [head, ...body] = rowsOf(chunk).map(cellsOf);
  return { head: head!, body };
};
/** The responsive classes of each cell: `hidden`, and the breakpoint that shows it again. */
const visibility = (cells: ReturnType<typeof cellsOf>) =>
  cells.map((c) => c.classes.filter((k) => k === "hidden" || k.endsWith(":table-cell")).join(" "));
/** Whether an alert (`role="alert"`) in the markup starts with this text; an alert's classes hold `>`, so the tag is read whole. */
const alertSaying = (chunk: string, text: string) =>
  new RegExp(`role="alert"(?:[^>"]|"[^"]*")*>(?:<(?:[^>"]|"[^"]*")*>)*${esc(text)}`).test(chunk);
/** Every status pill of the markup, as its tone and its word. */
const pills = (out: string) =>
  [...out.matchAll(/<span(?=[\s>])[^>]*data-tone="(\w+)"[^>]*><span[^>]*><\/span>([^<]*)<\/span>/g)].map((p) => ({ tone: p[1]!, text: p[2]! }));

beforeEach(() => {
  fetchUpstream.mockReset();
  mockLocale.current = "en";
});

describe("the Updates page's header and panels", () => {
  const t = en.admin.updates;

  it("opens with one page header (the title at the title size and the one-sentence subtitle), not a hand-made h1", async () => {
    for (const [, m] of LOCALES) {
      const out = await page(updates(), pkgs(), m);
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(classesOf(out, "h1")).toContain("text-title");
      expect(header(out)).toContain(`>${m.admin.updates.title}</h1>`);
      expect(header(out)).toContain(m.admin.updates.subtitle);
      expect(out).not.toContain("text-2xl");
    }
  });

  it("is panels one after another and no panel in a panel: panel, containers, sites, packages, the packages left to SSH", async () => {
    const out = await page(updates(), pkgs());
    expect([...out.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((h) => h[1])).toEqual([
      t.panel.title,
      t.components.title,
      t.sites.title,
      t.packages.title,
      t.packages.otherTitle,
    ]);
    // A nested section would leave the first one's piece without its closing tag.
    for (const s of out.split("<section").slice(1)) expect(s).toContain("</section>");
    expect(out).not.toMatch(/<h3[^>]*>(?!Latest lines)/);
  });

  it("puts the pins sentence under the title of the containers' panel, once, before its table", async () => {
    const out = await page(updates(), pkgs());
    expect(out.split(t.pins)).toHaveLength(2);
    const containers = section(out, t.components.title);
    expect(containers).toContain(`<p class="text-caption text-muted">${t.pins}</p>`);
    expect(containers.indexOf(t.pins)).toBeLessThan(containers.indexOf("<table"));
    expect(out.indexOf(t.pins)).toBeGreaterThan(out.indexOf(`>${t.components.title}</h2>`));
  });

  it("keeps that description to one sentence, and says the second as the body's first line, above the table", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      // One sentence each: the description ends at its full stop, and the second is not part of it.
      expect(x.pins.match(/\./g), x.pins).toHaveLength(1);
      expect(x.pins.endsWith(".")).toBe(true);
      expect(x.pinsNewer.match(/\./g), x.pinsNewer).toHaveLength(1);
      const containers = section(await page(updates(), pkgs(), m), x.components.title);
      const bodyAt = containers.indexOf('<div class="[&_tr');
      expect(containers.slice(0, bodyAt)).not.toContain(x.pinsNewer);
      expect(containers.slice(bodyAt)).toMatch(new RegExp(`^<div class="[^"]*"><p class="px-5 py-4 text-body text-muted">${esc(x.pinsNewer)}</p>`));
      expect(containers.indexOf(x.pinsNewer)).toBeLessThan(containers.indexOf("<table"));
      expect(containers.split(x.pinsNewer)).toHaveLength(2);
    }
  });

  it("titles the tab Updates in both languages, then the panel's name", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } });
    expect(await generateMetadata()).toEqual({ title: { absolute: "Updates - Studio Rossi" } });
    mockLocale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Aggiornamenti - Studio Rossi" } });
    expect(dynamic).toBe("force-dynamic");
  });
});

describe("the panel's own panel", () => {
  const t = en.admin.updates;

  it("holds the check and the update in its header: default-size buttons with an icon, the update the primary one, before the facts", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      const out = section(await page(updates(), pkgs(), m), x.panel.title);
      const [check, update] = buttons(out);
      expect(check!.text).toBe(x.panel.check);
      expect(update!.text).toBe(x.panel.update);
      for (const b of [check!, update!]) {
        expect(b.classes).toContain("h-8.5");
        expect(b.classes).not.toContain("h-7.5");
        expect(b.inner).toContain("<svg");
      }
      expect(check!.classes).toContain("border-border-strong");
      expect(update!.classes).toContain("bg-accent");
      expect(out.indexOf(`>${x.panel.update}</button>`)).toBeLessThan(out.indexOf("<dl"));
    }
  });

  it("offers the update only while a newer release is found or one runs, and the check is held while one runs", async () => {
    for (const state of PANEL_CHECK_STATES) {
      const out = section(await page(updates({ check: { state, latestVersion: state === "never_checked" ? null : "1.5.0", checkedAt: state === "never_checked" ? null : T } }), pkgs()), t.panel.title);
      expect(buttons(out).some((b) => b.text === t.panel.update), state).toBe(state === "newer");
      expect(buttons(out)[0]!.text).toBe(t.panel.check);
    }
    const running = section(await page(updates({ running: { operationId: "op7" } }), pkgs()), t.panel.title);
    expect(buttons(running).slice(0, 2).map((b) => b.attrs)).toEqual([expect.stringContaining('disabled=""'), expect.stringContaining('disabled=""')]);
    expect(running).toContain(`<p role="status" class="text-caption text-muted-foreground">${t.panel.running}</p>`);
  });

  it("shows the installed version, the latest release and the last check as three facts, the check's sentence under the release", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      const out = section(await page(updates(), pkgs(), m), x.panel.title);
      expect([...out.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((d) => d[1])).toEqual([x.panel.factInstalled, x.panel.factLatest, x.panel.factChecked]);
      expect([...out.matchAll(/<dd[^>]*>([^<]*)<\/dd>/g)].map((d) => d[1])).toEqual(["1.4.0", "1.5.0", x.panel.states.newer, formatZonedDate(T, m.common.dateLocale)]);
    }
  });

  it("says a word, not a dash, for a version and a time it does not have", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      const out = section(
        await page(updates({ installedVersion: null, check: { state: "never_checked", latestVersion: null, checkedAt: null } }), pkgs(), m),
        x.panel.title,
      );
      expect([...out.matchAll(/<dd[^>]*>([^<]*)<\/dd>/g)].map((d) => d[1])).toEqual([x.panel.noValue, x.panel.noValue, x.panel.states.never_checked, x.panel.never]);
      expect(out).not.toContain("—");
    }
  });

  it("says each check state in one sentence that repeats neither the version nor the time the facts show", () => {
    for (const [, m] of LOCALES) {
      for (const state of PANEL_CHECK_STATES) expect(m.admin.updates.panel.states[state], state).not.toMatch(/\{(latest|time)\}/);
    }
  });

  it("puts the last update's result under the facts, then its lines in the log view under their heading", async () => {
    const out = section(await page(updates({ last: { operationId: "op0", result: "failed", endedAt: T } }), pkgs()), t.panel.title);
    const last = out.indexOf(t.panel.results.failed.split("{")[0]!);
    expect(last).toBeGreaterThan(out.indexOf("</dl>"));
    expect(out.indexOf(`>${t.panel.linesTitle}</h3>`)).toBeGreaterThan(last);
    expect(out.indexOf(`aria-label="${t.panel.linesTitle}"`)).toBeGreaterThan(out.indexOf(`>${t.panel.linesTitle}</h3>`));
    expect(out.match(/<h3/g)).toHaveLength(1);
  });

  it("draws the lines' heading and the reload button in one row, and the frame under them has no second title", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      const out = section(await page(updates(), pkgs(), m), x.panel.title);
      const row = /<div class="flex items-center justify-between gap-3">([\s\S]*?)<\/div>/.exec(out)![1]!;
      expect(row).toMatch(new RegExp(`^<h3 [^>]*>${esc(x.panel.linesTitle)}</h3><button`));
      // At first render the viewer is still loading, so its button says so; the word it takes afterwards is pinned in admin-logs-audit.
      expect(row).toContain("lucide-refresh-cw");
      expect(row).toContain(m.admin.logs.viewer.loading);
      expect(out).not.toContain(`>${m.admin.logs.viewer.journal}</span>`);
      expect(out).not.toContain("bg-term-chrome");
      // The screen is named by the heading above it.
      expect(out).toContain(`role="region" aria-label="${x.panel.linesTitle}"`);
      expect(out).not.toContain(`aria-label="${m.admin.logs.viewer.journal}"`);
    }
  });

  it("has no second card around the lines: the log view is the only framed thing after the heading", async () => {
    const out = section(await page(updates(), pkgs()), t.panel.title);
    const after = out.slice(out.indexOf(`>${t.panel.linesTitle}</h3>`));
    expect(after.match(/<section/g)).toBeNull();
    expect(after).not.toContain("shadow");
  });
});

describe("the containers' table", () => {
  const t = en.admin.updates;
  const colActions = en.admin.health.colActions;
  const nameOf = (c: (typeof PANEL_CONTAINERS)[number]) => en.admin.health.components[c];

  it("has a name, a state and the actions column, whose head only a screen reader sees", async () => {
    const { head } = tableOf(section(await page(updates(), pkgs()), t.components.title));
    expect(head.map((c) => c.text)).toEqual([t.components.colComponent, t.components.colState, colActions]);
    expect(head[2]!.classes).toEqual(expect.arrayContaining(["w-12", "text-right"]));
    expect(head[2]!.inner).toContain("sr-only");
    for (const c of head.slice(0, 2)) expect(c.classes.join(" ")).not.toContain("hidden");
  });

  it("says each container's state as a pill: not in use idle, up to date ok, behind warn, not checked idle", async () => {
    const out = section(await page(updates(), pkgs()), t.components.title);
    const { body } = tableOf(out);
    expect(body).toHaveLength(PANEL_CONTAINERS.length);
    const tone = (c: (typeof PANEL_CONTAINERS)[number]) => pills(body[PANEL_CONTAINERS.indexOf(c)]![1]!.inner)[0];
    expect(tone("phpmyadmin")).toEqual({ tone: "idle", text: en.admin.health.states.not_in_use });
    expect(tone("sftp")).toEqual({ tone: "warn", text: t.components.behind });
    expect(tone("mail_relay")).toEqual({ tone: "idle", text: t.components.unknown });
    expect(tone("ingress_proxy")).toEqual({ tone: "ok", text: t.components.current });
  });

  it("gives a container that is behind the three dots, and no button of its own in any cell", async () => {
    const out = section(await page(updates(), pkgs()), t.components.title);
    const { body } = tableOf(out);
    const actions = (c: (typeof PANEL_CONTAINERS)[number]) => body[PANEL_CONTAINERS.indexOf(c)]![2]!;
    expect(actions("sftp").inner).toContain(`aria-label="${t.actionsFor.replace("{name}", nameOf("sftp"))}"`);
    expect(actions("sftp").classes).toEqual(expect.arrayContaining(["w-12", "text-right"]));
    for (const c of PANEL_CONTAINERS.filter((c) => c !== "sftp")) expect(actions(c).inner, c).toBe("");
    // The one button of the table is the three dots; the old "Apply" button is gone.
    expect(buttons(out)).toHaveLength(1);
    expect(out).not.toContain(`>${t.components.apply}</button>`);
  });

  it("shows a running operation's line in the row's state cell, and the three dots beside it", async () => {
    const u = updates({}, { components: PANEL_CONTAINERS.map((component) => ({ component, expected: true, imageCurrent: true, runningOperationId: component === "shared_database" ? "op_c" : null })) });
    const { body } = tableOf(section(await page(u, pkgs()), t.components.title));
    const row = body[PANEL_CONTAINERS.indexOf("shared_database")]!;
    expect(row[1]!.inner).toContain(`<p role="status" class="text-caption text-muted-foreground">${t.components.running}</p>`);
    expect(row[2]!.inner).not.toContain("role=\"status\"");
    expect(row[2]!.inner).toContain("aria-haspopup=\"menu\"");
  });
});

describe("the actions column, drawn only when a row has a menu", () => {
  const t = en.admin.updates;
  const colActions = en.admin.health.colActions;
  const allCurrent = (running: (typeof PANEL_CONTAINERS)[number] | null = null) =>
    updates({}, { components: PANEL_CONTAINERS.map((component) => ({ component, expected: true, imageCurrent: true, runningOperationId: component === running ? "op_c" : null })) });

  it("leaves the containers' table with a name and a state, and no empty column, when none is behind or running", async () => {
    for (const [, m] of LOCALES) {
      const out = section(await page(allCurrent(), pkgs(), m), m.admin.updates.components.title);
      const { head, body } = tableOf(out);
      expect(head.map((c) => c.text)).toEqual([m.admin.updates.components.colComponent, m.admin.updates.components.colState]);
      expect(out).not.toContain("sr-only");
      expect(out).not.toContain("w-12");
      expect(body).toHaveLength(PANEL_CONTAINERS.length);
      for (const row of body) expect(row).toHaveLength(2);
      expect(buttons(out)).toEqual([]);
    }
  });

  it("draws the column, its head and one cell in each row, as soon as one container is behind", async () => {
    const { head, body } = tableOf(section(await page(updates(), pkgs()), t.components.title));
    expect(head.map((c) => c.text)).toEqual([t.components.colComponent, t.components.colState, colActions]);
    for (const row of body) expect(row).toHaveLength(3);
  });

  it("draws the column for a container that only runs an update, with nothing behind", async () => {
    const { head, body } = tableOf(section(await page(allCurrent("sftp"), pkgs()), t.components.title));
    expect(head).toHaveLength(3);
    expect(head[2]!.inner).toContain("sr-only");
    for (const row of body) expect(row).toHaveLength(3);
    expect(body[PANEL_CONTAINERS.indexOf("sftp")]![2]!.inner).toContain('aria-haspopup="menu"');
  });

  it("does the same for the sites' table: no column when every site is stopped, the column when one runs", async () => {
    const stopped = updates({}, {
      sites: [
        { siteId: "s1", siteName: "wp-a.example.test", organizationName: "Acme", phpVersion: "8.3", stopped: true },
        { siteId: "s2", siteName: "wp-b.example.test", organizationName: null, phpVersion: "8.4", stopped: true },
      ],
    });
    const none = tableOf(section(await page(stopped, pkgs()), t.sites.title));
    expect(none.head.map((c) => c.text)).toEqual([t.sites.colSite, t.sites.colOwner, t.sites.colPhp, t.sites.colState]);
    expect(visibility(none.head)).toEqual(["", "hidden sm:table-cell", "hidden md:table-cell", ""]);
    for (const row of none.body) {
      expect(row).toHaveLength(4);
      expect(visibility(row)).toEqual(visibility(none.head));
    }
    expect(none.body[0]![3]!.text).toContain(t.sites.stopped);
    const some = tableOf(section(await page(updates(), pkgs()), t.sites.title));
    expect(some.head).toHaveLength(5);
    for (const row of some.body) expect(row).toHaveLength(5);
  });
});

describe("the sites' table", () => {
  const t = en.admin.updates;

  it("keeps the site, its state and the actions on a phone: the owner joins at sm and the PHP version at md", async () => {
    const { head, body } = tableOf(section(await page(updates(), pkgs()), t.sites.title));
    expect(head.map((c) => c.text)).toEqual([t.sites.colSite, t.sites.colOwner, t.sites.colPhp, t.sites.colState, en.admin.health.colActions]);
    expect(visibility(head)).toEqual(["", "hidden sm:table-cell", "hidden md:table-cell", "", ""]);
    for (const row of body) expect(visibility(row)).toEqual(visibility(head));
    expect(head[4]!.inner).toContain("sr-only");
    expect(head[4]!.classes).toEqual(expect.arrayContaining(["w-12", "text-right"]));
  });

  it("gives a site that runs the three dots, and a stopped one its pill and its sentence and no menu", async () => {
    const out = section(await page(updates(), pkgs()), t.sites.title);
    const { body } = tableOf(out);
    const [a, b] = body;
    expect(a![0]!.text).toBe("wp-a.example.test");
    expect(a![1]!.text).toBe("Acme");
    expect(pills(a![3]!.inner)).toEqual([{ tone: "warn", text: t.sites.behind }]);
    expect(a![4]!.inner).toContain(`aria-label="${t.actionsFor.replace("{name}", "wp-a.example.test")}"`);
    expect(b![1]!.text).toBe(en.admin.health.unassigned);
    expect(pills(b![3]!.inner)).toEqual([{ tone: "idle", text: t.sites.stoppedState }]);
    expect(b![3]!.text).toContain(t.sites.stopped);
    expect(b![4]!.inner).toBe("");
    expect(buttons(out)).toHaveLength(1);
    expect(out).not.toContain(`>${t.sites.update}</button>`);
  });

  it("says in the panel's description that nothing updates a site by itself, and that more sites wait below the table", async () => {
    const out = section(await page(updates({}, { sitesTotal: 9 }), pkgs()), t.sites.title);
    expect(out).toContain(`<p class="text-caption text-muted">${t.sites.intro}</p>`);
    expect(out.indexOf(t.sites.more.replace("{count}", "7"))).toBeGreaterThan(out.indexOf("</table>"));
  });

  it("is an empty state, not a table, when every site is current", async () => {
    const out = section(await page(updates({}, { sites: [], sitesTotal: 0 }), pkgs()), t.sites.title);
    expect(out).toContain(t.sites.none);
    expect(out).not.toContain("<table");
    expect(out).not.toContain(t.sites.more.split("{")[0]!);
  });
});

describe("the packages' panels", () => {
  const t = en.admin.updates;

  it("holds the refresh, the log link and the install in a toolbar, the body's first line: default-size controls, each with its icon, the primary last", async () => {
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      const out = section(await page(updates(), pkgs(), m), x.packages.title);
      const bodyAt = out.indexOf('<div class="[&_tr');
      expect(bodyAt).toBeGreaterThan(-1);
      const [head, body] = [out.slice(0, bodyAt), out.slice(bodyAt)];
      // None of the three is in the header: it holds the title and the count.
      expect(buttons(head)).toEqual([]);
      expect(head).not.toContain("<a ");
      const bar = /<div class="space-y-3 p-5"><div class="flex flex-wrap items-center gap-2">([\s\S]*?)<\/div>(?=<p )/.exec(body);
      expect(bar, "a toolbar as the first line of the body").not.toBeNull();
      const [refresh, install] = buttons(bar![1]!);
      expect(refresh!.text).toBe(x.packages.check);
      expect(refresh!.inner).toContain("lucide-refresh-cw");
      expect(install!.text).toBe(x.packages.install);
      for (const b of [refresh!, install!]) {
        expect(b.classes).toContain("h-8.5");
        expect(b.inner).toContain("<svg");
      }
      expect(install!.classes).toContain("bg-accent");
      const link = /<a((?:[^>"]|"[^"]*")*href="\/admin\/logs\?source=hp-os-upgrade"(?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/a>/.exec(bar![1]!)!;
      expect(link).not.toBeNull();
      expect(classList(link[1]!)).toContain("h-8.5");
      expect(link[2]).toContain("<svg");
      expect(tagText(link[2]!)).toBe(x.packages.logLink);
      // The primary one is last, and the sentence about the lists is under the bar.
      const at = (needle: string) => bar![1]!.indexOf(needle);
      expect(at(x.packages.check)).toBeLessThan(at(x.packages.logLink));
      expect(at(x.packages.logLink)).toBeLessThan(at(x.packages.install));
      expect(body.indexOf(x.packages.install)).toBeLessThan(body.indexOf(x.packages.listsAt.split("{")[0]!));
    }
  });

  it("words the list's button as a reload, so \"Refresh\" / \"Aggiorna\" stays the word of the updates alone", async () => {
    expect(en.admin.updates.packages.check).toBe("Reload the package list");
    expect(itMsgs.admin.updates.packages.check).toBe("Ricarica l'elenco dei pacchetti");
    for (const [, m] of LOCALES) {
      const x = m.admin.updates;
      // The sentence that points at the button names it the same way.
      expect(x.packages.listsNever).not.toMatch(/\b(?:refresh|aggiorn\w*)\b/i);
      const out = section(await page(updates(), pkgs({ packages: [], listsReadAt: null }), m), x.packages.title);
      expect(out).not.toMatch(/>\s*(?:Refresh|Aggiorna)\b[^<]*</);
    }
  });

  it("leaves the toolbar with the refresh and the log link alone when there is nothing to install", async () => {
    const out = section(await page(updates(), pkgs({ canUpgrade: false })), en.admin.updates.packages.title);
    expect(buttons(out).map((b) => b.text)).toEqual([en.admin.updates.packages.check]);
    expect(out).toContain('href="/admin/logs?source=hp-os-upgrade"');
    expect(out).not.toContain(en.admin.updates.packages.install);
  });

  it("puts at most two buttons in any panel's header, and a status pill does not count", async () => {
    for (const [, m] of LOCALES) {
      const out = await page(updates(), pkgs(), m);
      const sections = out.split("<section").slice(1);
      expect(sections).toHaveLength(5);
      for (const sec of sections) {
        const bodyAt = sec.indexOf('<div class="[&_tr');
        const head = bodyAt === -1 ? sec : sec.slice(0, bodyAt);
        // A button, or a link drawn as one (the 34 px height); the panel's own plain-text link is not an action.
        const asButtons = [...head.matchAll(/<a((?:[^>"]|"[^"]*")*)>/g)].filter((a) => classList(a[1]!).includes("h-8.5"));
        const controls = buttons(head).length + asButtons.length;
        expect(controls, tagText(head).slice(0, 40)).toBeLessThanOrEqual(2);
      }
    }
  });

  it("says the count under the title, then the lists' date, and the install only when the server can and a security update waits", async () => {
    const out = section(await page(updates(), pkgs({ rebootRequired: true })), t.packages.title);
    expect(out).toContain(`<p class="text-caption text-muted">${t.packages.count.replace("{count}", "3").replace("{security}", "1")}</p>`);
    expect(out).toContain(t.packages.listsAt.split("{")[0]!);
    expect(alertSaying(out, t.packages.reboot)).toBe(true);
    const cannot = section(await page(updates(), pkgs({ canUpgrade: false })), t.packages.title);
    expect(cannot).toContain(t.packages.cannotUpgrade);
    expect(buttons(cannot).map((b) => b.text)).toEqual([t.packages.check]);
    const none = section(await page(updates(), pkgs({ packages: [], listsReadAt: null })), t.packages.title);
    expect(none).toContain(`<p class="text-caption text-muted">${t.packages.none}</p>`);
    expect(none).toContain(t.packages.listsNever);
    expect(none).not.toContain("<table");
  });

  it("lists the packages with the name, the new version and, from sm, the installed one; a security one has its pill", async () => {
    const out = section(await page(updates(), pkgs()), t.packages.title);
    const { head, body } = tableOf(out);
    expect(head.map((c) => c.text)).toEqual([t.packages.colName, t.packages.colInstalled, t.packages.colNew]);
    expect(visibility(head)).toEqual(["", "hidden sm:table-cell", ""]);
    expect(body.map((r) => r.map((c) => c.text))).toEqual([
      ["libexample1" + t.packages.security, "1.0-1", "1.0-2"],
      ["toolexample", "2.0", "2.1"],
    ]);
    expect(body[0]![1]!.classes).toContain("hidden");
    expect(pills(body[0]![0]!.inner)).toEqual([{ tone: "warn", text: t.packages.security }]);
  });

  it("puts the packages the panel does not update in a panel of their own, the intro under its title", async () => {
    const out = section(await page(updates(), pkgs()), t.packages.otherTitle);
    expect(out).toContain(`<p class="text-caption text-muted">${t.packages.otherIntro}</p>`);
    expect(tableOf(out).body.map((r) => r[0]!.text)).toEqual(["thirdexample"]);
    const none = await page(updates(), pkgs({ packages: [{ name: "libexample1", installedVersion: "1", newVersion: "2", origin: "security" }] }));
    expect(none).not.toContain(t.packages.otherTitle);
  });

  it("says the list is unreadable in a warning, with no button and no table, when it cannot be read", async () => {
    const out = section(await page(updates(), null), t.packages.title);
    expect(alertSaying(out, t.packages.unreadable)).toBe(true);
    expect(buttons(out)).toEqual([]);
    expect(out).not.toContain("<table");
  });
});

describe("a read that failed", () => {
  const t = en.admin.updates;

  it("says so in an alert and leaves out the panels it has nothing for, keeping the packages' panel", async () => {
    const out = await page(null, pkgs());
    expect(alertSaying(out, t.loadFailed)).toBe(true);
    expect([...out.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((h) => h[1])).toEqual([t.packages.title, t.packages.otherTitle]);
    expect(out).not.toContain(t.pins);
    expect(out).not.toContain(t.pinsNewer);
  });

  it("says both when neither can be read", async () => {
    const out = await page(null, null);
    expect(out).toContain(t.loadFailed);
    expect(out).toContain(t.packages.unreadable);
    expect(out).not.toContain(t.sites.title);
  });
});
