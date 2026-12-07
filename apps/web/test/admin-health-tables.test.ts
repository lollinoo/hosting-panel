// The three tables of the Health page and the part of the top bar it fills (DESIGN.md, "Health"): which columns a table shows
// and which it drops, what the menu of each row holds, and the restart dialog that an item of the menu opens. The tables are
// client components: the markup the server writes is read for the columns, and the row is called with stand-in hooks to read
// its menu and to drive its dialog (the menu's items are not in the markup, a menu draws them only once it is open).
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  HOST_SERVICES,
  HOST_SERVICE_UNIT,
  PANEL_COMPONENTS,
  PANEL_CONTAINERS,
  SITE_CONTAINER_STATES,
  type AdminHealthDto,
} from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
  usePathname: () => "/admin/health",
}));

import { HealthTopBar } from "@/components/admin/health-top-bar";
import { PartRow, PartsTable, ServiceRow, ServicesTable, SiteRow, SitesTable, siteTone } from "@/components/admin/health-tables";
import { RestartForm } from "@/components/admin/restart-dialog";
import { TopBarActions } from "@/components/layout/top-bar-actions";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { TableCell } from "@/components/ui/table";
import { formatZonedDate, formatZonedTime } from "@/lib/admin-alerts";
import { canOpenTerminal, canRestartPart } from "@/lib/admin-restart";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";

type Part = AdminHealthDto["components"][number];
type Service = NonNullable<AdminHealthDto["hostServices"]>[number];
type Site = AdminHealthDto["siteContainers"][number];

const T = "2026-11-14T10:00:00Z";
const CSRF = "csrf";
const part = (component: Part["component"], over: Partial<Part> = {}): Part => ({ component, state: "ok", reason: null, observedAt: T, ...over });
const service = (name: Service["service"], over: Partial<Service> = {}): Service => ({ service: name, active: true, activeState: "active", since: T, restarts: 0, ...over });
const site = (over: Partial<Site> = {}): Site => ({
  siteId: "s1", siteName: "wp-a.example.test", organizationName: "Studio Rossi", desired: "running", observed: "running",
  driftReason: null, restartCount: 0, observedAt: T, stale: false, ...over,
});

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })).replaceAll("&#x27;", "'");

/** A head or a cell of a table as the server writes it: its classes, its inner markup and its text. */
type Cell = { classes: string[]; html: string; text: string };
const cellsOf = (markup: string, tag: "th" | "td"): Cell[] =>
  [...markup.matchAll(new RegExp(`<${tag}(?:\\s([^>]*))?>([\\s\\S]*?)</${tag}>`, "g"))].map((found) => ({
    classes: (/class="([^"]*)"/.exec(found[1] ?? "")?.[1] ?? "").replaceAll("&gt;", ">").split(/\s+/),
    html: found[2]!,
    text: found[2]!.replace(/<[^>]*>/g, ""),
  }));
/** The table's head cells and, for each row of its body, the cells. */
function readTable(markup: string) {
  const head = cellsOf(/<thead[\s\S]*?<\/thead>/.exec(markup)![0], "th");
  const body = /<tbody[\s\S]*?<\/tbody>/.exec(markup)![0];
  const rows = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((row) => cellsOf(row[1]!, "td"));
  return { head, rows, titles: head.map((c) => c.text) };
}
const visibleOnAPhone = (c: Cell) => !c.classes.includes("hidden");

/** The menu a row holds: the label of its three dots and its items in order, or null when the row has no menu. */
function menuOf(row: ReactNode) {
  const menu = els(row).find((e) => e.type === RowActions);
  if (!menu) return null;
  const items = els(menu.props.children).filter((e) => e.type === RowActionsItem || e.type === RowActionsSeparator);
  return {
    label: menu.props.label as string,
    items: items.map((i) => ({
      separator: i.type === RowActionsSeparator,
      label: textOf(i.props.children),
      href: i.props.href as string | undefined,
      icon: i.props.icon,
      disabled: Boolean(i.props.disabled),
      onSelect: i.props.onSelect as (() => void) | undefined,
      tone: i.props.tone as string | undefined,
    })),
  };
}
const restartItemOf = (row: ReactNode) => menuOf(row)!.items.find((i) => i.label === en.admin.health.restart.button)!;

beforeEach(() => refresh.mockClear());

describe("the Parts table", () => {
  const t = en.admin.health;
  const table = (parts: Part[], m: Messages = en) => readTable(html(m, createElement(PartsTable, { parts, csrfToken: CSRF })));

  it("has no Why column while no part has a reason, and has one, kept off a phone, as soon as one does", () => {
    const quiet = table(PANEL_COMPONENTS.map((c) => part(c)));
    expect(quiet.titles).toEqual([t.colPart, t.colState, t.colSeen, t.colActions]);
    for (const row of quiet.rows) expect(row).toHaveLength(quiet.head.length);

    const parts = PANEL_COMPONENTS.map((c) => part(c, c === "mail_relay" ? { state: "down", reason: "missing" } : {}));
    const why = table(parts);
    expect(why.titles).toEqual([t.colPart, t.colState, t.colWhy, t.colSeen, t.colActions]);
    expect(why.head[2]!.classes).toEqual(expect.arrayContaining(["hidden", "md:table-cell"]));
    const relay = PANEL_COMPONENTS.indexOf("mail_relay");
    expect(why.rows[relay]![2]!.text).toBe(t.reasons.missing);
    expect(why.rows[relay]![2]!.classes).toEqual(expect.arrayContaining(["hidden", "md:table-cell"]));
    // The rows with no reason keep the cell, empty, so the columns stay in line.
    expect(why.rows[0]!).toHaveLength(why.head.length);
    expect(why.rows[0]![2]!.text).toBe("");
  });

  it("in both languages, with the names, the states and the date of last seen, which is never for a part that was never seen", () => {
    for (const m of [en, itMsgs]) {
      const x = m.admin.health;
      const parts = [part("api"), part("sftp", { state: "degraded", observedAt: null })];
      const { rows, titles } = table(parts, m);
      expect(titles).toEqual([x.colPart, x.colState, x.colSeen, x.colActions]);
      expect(rows[0]![0]!.text).toBe(x.components.api);
      expect(rows[0]![1]!.text).toContain(x.states.ok);
      expect(rows[0]![2]!.text).toBe(formatZonedDate(T, m.common.dateLocale));
      expect(rows[1]![1]!.text).toContain(x.states.degraded);
      expect(rows[1]![2]!.text).toBe(x.never);
    }
  });

  it("keeps on a phone the name, the state and the menu, and writes the date right-aligned in figures of one width", () => {
    const { head, rows } = table([part("api"), part("sftp")]);
    expect(head.filter(visibleOnAPhone).map((c) => c.text)).toEqual([t.colPart, t.colState, t.colActions]);
    expect(rows[0]!.filter(visibleOnAPhone)).toHaveLength(3);
    const seen = head.findIndex((c) => c.text === t.colSeen);
    expect(head[seen]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right"]));
    expect(rows[0]![seen]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right", "tabular-nums"]));
  });

  it("ends in a column of the menu, named for a screen reader, 48 px wide and to the right", () => {
    const { head, rows } = table([part("sftp")]);
    const last = head.at(-1)!;
    expect(last.html).toBe(`<span class="sr-only">${t.colActions}</span>`);
    expect(last.classes).toEqual(expect.arrayContaining(["w-12", "text-right"]));
    expect(rows[0]!.at(-1)!.classes).toEqual(expect.arrayContaining(["w-12", "text-right"]));
    expect(rows[0]!.at(-1)!.html).toContain(`aria-label="Actions for ${t.components.sftp}"`);
  });

  it("gives a part with no action an empty cell of the same classes, and no three dots", () => {
    const { rows } = table([part("api"), part("sftp")]);
    const [none, some] = rows.map((r) => r.at(-1)!);
    expect(none!.html).toBe("");
    expect(none!.classes).toEqual(some!.classes);
    expect(some!.html).not.toBe("");
  });

  it("keeps a status line only in the rows that can restart, where what became of the restart is announced", () => {
    const { rows } = table(PANEL_COMPONENTS.map((c) => part(c)));
    for (const [i, c] of PANEL_COMPONENTS.entries()) {
      const state = rows[i]![1]!.html;
      expect(state.includes('role="status"'), c).toBe((PANEL_CONTAINERS as readonly string[]).includes(c));
    }
  });
});

describe("the menu of a part", () => {
  const t = en.admin.health;
  const menu = (p: Part) => menuOf(callHooks(PartRow, { part: p, csrfToken: CSRF, showWhy: false }, en).tree);

  it("holds Open log and Restart on a container that is in use, and is named for the part", () => {
    for (const c of PANEL_CONTAINERS) {
      const m = menu(part(c))!;
      expect(m.label, c).toBe(`Actions for ${t.components[c]}`);
      expect(m.items.map((i) => i.label), c).toEqual([t.openLog, t.restart.button]);
      expect(m.items[0]).toMatchObject({ href: `/admin/logs?source=${c}`, icon: ACTION_ICON.logs, onSelect: undefined });
      expect(m.items[1]).toMatchObject({ href: undefined, icon: ACTION_ICON.restart, disabled: false });
      expect(m.items[1]!.onSelect, c).toBeTypeOf("function");
    }
  });

  it("holds only Open log on a container that cannot be restarted: not in use, missing, or a server without Docker", () => {
    for (const p of [
      part("phpmyadmin", { state: "not_in_use" }),
      part("mail_relay", { state: "down", reason: "missing" }),
      part("sftp", { state: "unknown", reason: "runtime_disabled" }),
    ]) {
      expect(canRestartPart(p)).toBe(false);
      expect(menu(p)!.items.map((i) => i.label), p.component).toEqual([t.openLog]);
      expect(menu(p)!.items[0]!.href).toBe(`/admin/logs?source=${p.component}`);
    }
  });

  it("has no menu on a part that is not a container: it has no log source of its own and no restart on this page", () => {
    for (const c of PANEL_COMPONENTS.filter((x) => !(PANEL_CONTAINERS as readonly string[]).includes(x))) {
      expect(menu(part(c)), c).toBeNull();
    }
  });

  it("offers Restart exactly where canRestartPart allows it, for every state and reason, and Open log always", () => {
    for (const c of PANEL_CONTAINERS) {
      for (const state of ["ok", "degraded", "down", "not_in_use", "unknown"] as const) {
        for (const reason of [null, "stopped", "restarting", "missing", "runtime_disabled", "not_reporting"] as const) {
          const p = part(c, { state, reason });
          expect(menu(p)!.items.map((i) => i.label)).toEqual(canRestartPart(p) ? [t.openLog, t.restart.button] : [t.openLog]);
        }
      }
    }
  });
});

describe("the menu of a server service", () => {
  const t = en.admin.health;
  it("always holds Open log (the journal of its unit) and Restart", () => {
    for (const s of HOST_SERVICES) {
      for (const over of [{}, { active: false, activeState: "failed" }]) {
        const m = menuOf(callHooks(ServiceRow, { service: service(s, over), csrfToken: CSRF }, en).tree)!;
        expect(m.label).toBe(`Actions for ${t.components[s]}`);
        expect(m.items.map((i) => i.label)).toEqual([t.openLog, t.restart.button]);
        expect(m.items[0]).toMatchObject({ href: `/admin/logs?source=${HOST_SERVICE_UNIT[s]}`, icon: ACTION_ICON.logs });
        expect(m.items[1]).toMatchObject({ icon: ACTION_ICON.restart, disabled: false });
      }
    }
  });
});

describe("the menu of a site", () => {
  const t = en.admin.health;
  const menu = (s: Site) => menuOf(callHooks(SiteRow, { site: s, csrfToken: CSRF, showDrift: false, showRestarts: false }, en).tree)!;

  it("holds Open log, Open terminal only while the container runs, and Restart last", () => {
    for (const observed of SITE_CONTAINER_STATES) {
      const m = menu(site({ observed }));
      expect(m.label).toBe("Actions for wp-a.example.test");
      expect(m.items.map((i) => i.label), observed).toEqual(
        canOpenTerminal(observed) ? [t.openLog, t.openTerminal, t.restart.button] : [t.openLog, t.restart.button],
      );
      expect(m.items[0]).toMatchObject({ href: "/admin/logs?source=site:s1", icon: ACTION_ICON.logs });
      expect(m.items.at(-1)).toMatchObject({ icon: ACTION_ICON.restart, tone: undefined });
      if (canOpenTerminal(observed)) expect(m.items[1]).toMatchObject({ href: "/admin/sites/s1/terminal", icon: ACTION_ICON.terminal, onSelect: undefined });
    }
    expect(SITE_CONTAINER_STATES.filter(canOpenTerminal)).toEqual(["running", "degraded"]);
  });

  it("offers Restart on a site that should be stopped too: the dialog says that it starts it again", () => {
    expect(menu(site({ desired: "stopped", observed: "stopped" })).items.map((i) => i.label)).toEqual([t.openLog, t.restart.button]);
  });

  it("has no separator and no destructive item: a restart is not a removal", () => {
    for (const observed of SITE_CONTAINER_STATES) {
      expect(menu(site({ observed })).items.some((i) => i.separator || i.tone === "destructive")).toBe(false);
    }
  });

  it("names the three dots for the site as the page writes it, hostile text included, and in Italian", () => {
    const evil = site({ siteName: "<script>alert(1)</script>.test" });
    expect(menu(evil).label).toBe("Actions for <script>alert(1)</script>.test");
    const m = menuOf(callHooks(SiteRow, { site: site(), csrfToken: CSRF, showDrift: false, showRestarts: false }, itMsgs).tree)!;
    expect(m.label).toBe("Azioni per wp-a.example.test");
    expect(m.items.map((i) => i.label)).toEqual([itMsgs.admin.health.openLog, itMsgs.admin.health.openTerminal, itMsgs.admin.health.restart.button]);
  });
});

describe("the restart opened from the menu", () => {
  const rows = [
    { name: "a part", Row: PartRow, props: { part: part("sftp"), csrfToken: CSRF, showWhy: false }, target: { kind: "part", component: "sftp" } },
    { name: "a service", Row: ServiceRow, props: { service: service("executor"), csrfToken: CSRF }, target: { kind: "service", service: "executor" } },
    {
      name: "a site",
      Row: SiteRow,
      props: { site: site({ desired: "stopped", observed: "stopped" }), csrfToken: CSRF, showDrift: false, showRestarts: false },
      target: { kind: "site", siteId: "s1", siteName: "wp-a.example.test", desired: "stopped" },
    },
  ] as const;

  it.each(rows)("$name: the item opens the dialog, which is not in the menu and gives focus back to the three dots", ({ Row, props, target }) => {
    const mounted = mountWithHooks(Row as (p: unknown) => ReactNode, props, en);
    const closed = els(mounted.tree).find((e) => e.type === Dialog)!;
    expect(closed.props.open).toBe(false);

    restartItemOf(mounted.tree).onSelect!();
    const after = mounted.render();
    const dialog = els(after).find((e) => e.type === Dialog)!;
    expect(dialog.props.open).toBe(true);
    expect(els(after).find((e) => e.type === DialogContent)!.props.onCloseAutoFocus).toBe(returnFocusToRowActions);
    expect(els(after).find((e) => e.type === RestartForm)!.props.target).toEqual(target);
    // Outside the menu, so that the dialog stays when the menu closes.
    const menu = els(after).find((e) => e.type === RowActions)!;
    expect(els(menu.props.children).some((e) => e.type === Dialog)).toBe(false);
  });

  it.each(rows)("$name: Cancel in the dialog closes it", ({ Row, props }) => {
    const mounted = mountWithHooks(Row as (p: unknown) => ReactNode, props, en);
    restartItemOf(mounted.tree).onSelect!();
    const form = els(mounted.render()).find((e) => e.type === RestartForm)!;
    (form.props.onCancel as () => void)();
    expect(els(mounted.render()).find((e) => e.type === Dialog)!.props.open).toBe(false);
  });

  it.each(rows)("$name: the item is disabled while a restart that was accepted is followed, and the state cell says so", ({ Row, props }) => {
    const idle = callHooks(Row as (p: unknown) => ReactNode, props, en);
    expect(restartItemOf(idle.tree).disabled).toBe(false);
    const busy = callHooks(Row as (p: unknown) => ReactNode, props, en, { 1: "accepted" });
    expect(restartItemOf(busy.tree).disabled).toBe(true);
    expect(textOf(busy.tree)).toContain(en.admin.health.restart.accepted);
    expect(textOf(idle.tree)).not.toContain(en.admin.health.restart.accepted);
  });

  it("a part that cannot be restarted has no dialog and no status line to carry", () => {
    const tree = callHooks(PartRow, { part: part("phpmyadmin", { state: "not_in_use" }), csrfToken: CSRF, showWhy: false }, en).tree;
    expect(els(tree).some((e) => e.type === Dialog)).toBe(false);
    expect(renderToStaticMarkup(createElement("table", null, createElement("tbody", null, tree)))).not.toContain("role=\"status\"");
  });
});

describe("the Services table", () => {
  const t = en.admin.health;
  const table = (services: Service[], m: Messages = en) => readTable(html(m, createElement(ServicesTable, { services, csrfToken: CSRF })));

  it("shows the part, its state, since when and how often it restarted, then the menu", () => {
    const { titles, rows, head } = table([service("executor", { restarts: 7 }), service("api", { active: false, activeState: "failed", since: null, restarts: 2 })]);
    expect(titles).toEqual([t.colPart, t.colState, t.services.colSince, t.colRestarts, t.colActions]);
    expect(rows[0]![0]!.text).toBe(t.components.executor);
    expect(rows[0]![1]!.text).toContain(t.services.running);
    expect(rows[0]![1]!.html).toContain('data-tone="ok"');
    expect(rows[0]![2]!.text).toBe(formatZonedDate(T, "en-GB"));
    expect(rows[0]![3]!.text).toBe("7");
    expect(rows[1]![1]!.text).toContain("Not running (failed)");
    expect(rows[1]![1]!.html).toContain('data-tone="down"');
    expect(rows[1]![2]!.text).toBe(t.never);
    expect(rows[1]![3]!.text).toBe("2");
    for (const col of [2, 3]) {
      expect(head[col]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right"]));
      expect(rows[0]![col]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right", "tabular-nums"]));
    }
    expect(head.filter(visibleOnAPhone).map((c) => c.text)).toEqual([t.colPart, t.colState, t.colActions]);
  });

  it("is in Italian when the page is", () => {
    const { titles } = table([service("web")], itMsgs);
    expect(titles).toEqual([itMsgs.admin.health.colPart, itMsgs.admin.health.colState, itMsgs.admin.health.services.colSince, itMsgs.admin.health.colRestarts, itMsgs.admin.health.colActions]);
  });
});

describe("the Sites table", () => {
  const t = en.admin.health;
  const table = (sites: Site[], m: Messages = en) => readTable(html(m, createElement(SitesTable, { sites, csrfToken: CSRF })));

  it("shows what is needed and no more while no site differs and none was counted", () => {
    const { titles, rows } = table([site({ restartCount: null })]);
    expect(titles).toEqual([t.colSite, t.colOwner, t.colWanted, t.colObserved, t.colSeen, t.colActions]);
    expect(rows[0]).toHaveLength(titles.length);
  });

  it("adds Difference when one site differs and Restarts when one was counted, each in its place", () => {
    const some = [site(), site({ siteId: "s2", siteName: "wp-b.example.test", driftReason: "out_of_band_modified", restartCount: 3 })];
    const { titles, rows, head } = table(some);
    expect(titles).toEqual([t.colSite, t.colOwner, t.colWanted, t.colObserved, t.colDrift, t.colRestarts, t.colSeen, t.colActions]);
    expect(rows[1]![4]!.text).toBe(t.drift.out_of_band_modified);
    expect(rows[0]![4]!.text).toBe(t.noDrift);
    expect(rows[1]![5]!.text).toBe("3");
    expect(head[5]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right"]));
    expect(rows[1]![5]!.classes).toEqual(expect.arrayContaining(["tabular-nums", "text-right"]));
    // Restarts is a column of figures: a site with none counted gets a dash.
    const only = table([site({ restartCount: 0 }), site({ siteId: "s2", restartCount: null })]);
    expect(only.titles).toContain(t.colRestarts);
    expect(only.rows[1]![only.titles.indexOf(t.colRestarts)]!.text).toBe("—");
    expect(only.rows[0]![only.titles.indexOf(t.colRestarts)]!.text).toBe("0");
    expect(only.titles).not.toContain(t.colDrift);
  });

  it("keeps on a phone the site, what it is and the menu; the customer, what it should be and the difference wait for a wider screen", () => {
    const { head } = table([site({ driftReason: "status_mismatch" })]);
    expect(head.filter(visibleOnAPhone).map((c) => c.text)).toEqual([t.colSite, t.colObserved, t.colActions]);
    for (const title of [t.colOwner, t.colWanted, t.colDrift]) {
      expect(head.find((c) => c.text === title)!.classes).toEqual(expect.arrayContaining(["hidden", "md:table-cell"]));
    }
  });

  it("writes the site's name as text, since the administrator has no page of a site to link it to; the customer or Unassigned; and the date in figures of one width", () => {
    const { rows, titles } = table([site(), site({ siteId: "s2", organizationName: null, observedAt: null })]);
    expect(rows[0]![0]!.html).not.toContain("<a ");
    expect(rows[0]![0]!.html).toBe("wp-a.example.test");
    expect(rows[0]![0]!.classes).toContain("font-medium");
    expect(rows[0]![1]!.text).toBe("Studio Rossi");
    expect(rows[1]![1]!.text).toBe(t.unassigned);
    expect(rows[0]![2]!.text).toBe(t.wanted.running);
    expect(rows[0]![3]!.text).toContain(t.seen.running);
    const seen = titles.indexOf(t.colSeen);
    expect(rows[0]![seen]!.text).toBe(formatZonedDate(T, "en-GB"));
    expect(rows[1]![seen]!.text).toBe(t.never);
    expect(rows[0]![seen]!.classes).toEqual(expect.arrayContaining(["hidden", "sm:table-cell", "text-right", "tabular-nums"]));
  });

  it("writes the warning that a state may be old under the state, where a phone shows it, and not in the date", () => {
    const { rows, titles } = table([site({ stale: true }), site({ siteId: "s2", stale: false })]);
    const observed = titles.indexOf(t.colObserved);
    const seen = titles.indexOf(t.colSeen);
    expect(rows[0]![observed]!.text).toContain(t.stale);
    expect(visibleOnAPhone(rows[0]![observed]!)).toBe(true);
    expect(rows[0]![seen]!.text).not.toContain(t.stale);
    expect(rows[1]![observed]!.text).not.toContain(t.stale);
  });

  it("escapes what a site's name and customer say", () => {
    const h = html(en, createElement(SitesTable, { sites: [site({ siteName: "<img src=x onerror=alert(1)>", organizationName: "<b>x</b>" })], csrfToken: CSRF }));
    expect(h).not.toContain("<img src=x");
    expect(h).not.toContain("<b>x</b>");
    expect(h).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("the tone of a site's container", () => {
  it("is ok when it runs as wanted, and at rest when it is stopped as wanted", () => {
    expect(siteTone("running", "running")).toBe("ok");
    expect(siteTone("stopped", "stopped")).toBe("idle");
    expect(siteTone("stopped", "missing")).toBe("idle");
  });
  it("is down when it should run and does not, and a warning when it runs against the wish or is not well", () => {
    expect(siteTone("running", "stopped")).toBe("down");
    expect(siteTone("running", "missing")).toBe("down");
    expect(siteTone("stopped", "running")).toBe("warn");
    for (const desired of ["running", "stopped"] as const) {
      expect(siteTone(desired, "degraded")).toBe("warn");
      expect(siteTone(desired, "unknown")).toBe("warn");
    }
  });
  it("is set for every pair, and the pill of a row carries it", () => {
    for (const desired of ["running", "stopped"] as const) {
      for (const observed of SITE_CONTAINER_STATES) {
        const { rows, titles } = readTable(html(en, createElement(SitesTable, { sites: [site({ desired, observed })], csrfToken: CSRF })));
        expect(rows[0]![titles.indexOf(en.admin.health.colObserved)]!.html).toContain(`data-tone="${siteTone(desired, observed)}"`);
      }
    }
  });
});

// The tables are client components that the server renders and the browser hydrates, and a date is written in the zone of the side
// that formats it, so the two texts differ for an administrator whose zone is not the server's. React accepts that only on an
// element that says so, and only when the date is the element's one text child (as the support banner's time does).
describe("the dates that the server and the browser may write differently", () => {
  const dated = (row: ReactNode) => els(row).filter((e) => e.type === TableCell && e.props.suppressHydrationWarning === true);
  const L = en.common.dateLocale;

  it("carry suppressHydrationWarning on the cell of last seen of a part, with the date as its only child", () => {
    const row = callHooks(PartRow, { part: part("api"), csrfToken: CSRF, showWhy: false }, en).tree;
    expect(dated(row).map((e) => e.props.children)).toEqual([formatZonedDate(T, L)]);
    // A part never seen has no date to differ, and still keeps its cell as it was.
    const never = callHooks(PartRow, { part: part("api", { observedAt: null }), csrfToken: CSRF, showWhy: false }, en).tree;
    expect(dated(never).map((e) => e.props.children)).toEqual([en.admin.health.never]);
  });

  it("carry it on the cell of since of a service", () => {
    const row = callHooks(ServiceRow, { service: service("api"), csrfToken: CSRF }, en).tree;
    expect(dated(row).map((e) => e.props.children)).toEqual([formatZonedDate(T, L)]);
  });

  it("carry it on the cell of last seen of a site", () => {
    const row = callHooks(SiteRow, { site: site(), csrfToken: CSRF, showDrift: false, showRestarts: false }, en).tree;
    expect(dated(row).map((e) => e.props.children)).toEqual([formatZonedDate(T, L)]);
  });

  it("are not on the time of the check in the top bar: the bar draws only in the browser, so the server never wrote it", () => {
    const nodes = els(callHooks(HealthTopBar, { checkedAt: T }, en).tree);
    expect(nodes.filter((e) => e.props.suppressHydrationWarning !== undefined)).toEqual([]);
    expect(html(en, createElement(HealthTopBar, { checkedAt: T }))).toBe("");
  });

  it("are the only places of the three tables that write a date", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/components/admin/health-tables.tsx"), "utf8");
    expect(src.match(/formatZonedDate\(/g)).toHaveLength(3);
    expect(src.match(/<TableCell suppressHydrationWarning [^>]*>\{[^}]*formatZonedDate\(/g)).toHaveLength(3);
  });
});

describe("the top bar of Health", () => {
  const props = { checkedAt: T };
  const tree = (m: Messages, p: { checkedAt: string | null } = props) => callHooks(HealthTopBar, p, m).tree;

  it("draws nothing by itself on the server: the part carries it to the bar once the page has mounted", () => {
    expect(html(en, createElement(HealthTopBar, props))).toBe("");
    expect(els(tree(en))[0]!.type).toBe(TopBarActions);
  });

  it("says when the server was checked, with the zone, and hides it from the eye below lg without taking it from a screen reader", () => {
    for (const m of [en, itMsgs]) {
      const time = els(tree(m)).find((e) => e.type === "span")!;
      expect(textOf(time)).toBe(m.admin.health.checkedAt.replace("{time}", formatZonedTime(T, m.common.dateLocale)));
      expect(textOf(time)).toMatch(/\d{2}[:.]\d{2}\s+\S+/);
      // From lg and not from sm: the customer's search is 280 px wide from sm, and the crumb needs the room that is left.
      const classes = String(time.props.className).split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(["sr-only", "lg:not-sr-only", "tabular-nums"]));
      expect(classes).not.toContain("sm:not-sr-only");
    }
  });

  it("has a button that checks again, named in both languages, that asks the page to be read again", () => {
    for (const m of [en, itMsgs]) {
      const button = els(tree(m)).find((e) => e.type === Button)!;
      expect(button.props["aria-label"]).toBe(m.admin.health.checkAgain);
      expect(button.props).toMatchObject({ variant: "ghost", size: "icon", type: "button" });
      expect(els(button).some((e) => e.type === ACTION_ICON.refresh && e.props["aria-hidden"])).toBe(true);
      (button.props.onClick as () => void)();
    }
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(en.admin.health.checkAgain).toBe("Check again");
    expect(itMsgs.admin.health.checkAgain).toBe("Controlla di nuovo");
  });

  it("shows that it is reading again while the page is read: the button is aria-disabled and busy, and is neither otherwise", () => {
    const at = (pending: boolean) => els(callHooks(HealthTopBar, props, en, {}, pending).tree).find((e) => e.type === Button)!.props;
    expect(at(true)).toMatchObject({ "aria-disabled": true, "aria-busy": true });
    expect(at(false)["aria-disabled"]).toBeFalsy();
    expect(at(false)["aria-busy"]).toBeFalsy();
    // Never the native `disabled`: on the button that has the keyboard's focus it would send the focus to the page's body.
    expect(at(true).disabled).toBeUndefined();
    expect(at(false).disabled).toBeUndefined();
    // It looks disabled all the same, as the Button's own `disabled:` classes do not read aria-disabled.
    const classes = String(at(true).className).split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["aria-disabled:pointer-events-none", "aria-disabled:opacity-50"]));
    // The name stays the one name, so a screen reader hears "Check again, busy" and not a new name.
    expect(at(true)["aria-label"]).toBe(en.admin.health.checkAgain);
  });

  it("does nothing when it is clicked while the page is read, and asks for a new reading otherwise", () => {
    const click = (pending: boolean) => (els(callHooks(HealthTopBar, props, en, {}, pending).tree).find((e) => e.type === Button)!.props.onClick as () => void)();
    click(true);
    expect(refresh).not.toHaveBeenCalled();
    click(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks for the new reading inside a transition, so the page reports when it is done", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/components/admin/health-top-bar.tsx"), "utf8");
    expect(src).toMatch(/useTransition\(\)/);
    expect(src).toMatch(/startTransition\(\(\) => router\.refresh\(\)\)/);
  });

  it("keeps the button when the state could not be loaded, and has no time then", () => {
    const nodes = els(tree(en, { checkedAt: null }));
    expect(nodes.some((e) => e.type === Button)).toBe(true);
    expect(nodes.some((e) => e.type === "span")).toBe(false);
  });
});

describe("formatZonedTime", () => {
  it("is the time of day with its zone, with no date, in the language of the page", () => {
    for (const locale of ["en-GB", "it-IT"]) {
      const text = formatZonedTime(T, locale);
      expect(text).toMatch(/^\d{2}[:.]\d{2}\s+\S+$/);
      expect(text).not.toMatch(/2026|Nov|nov/);
      expect(text).toBe(new Date(T).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" }));
    }
  });
  it("gives back a date it cannot read, as it came", () => {
    expect(formatZonedTime("not a date", "en-GB")).toBe("not a date");
  });
});
