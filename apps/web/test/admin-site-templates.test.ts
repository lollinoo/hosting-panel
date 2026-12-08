import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminSiteTemplateDetailDto, AdminSiteTemplateSummaryDto } from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const notFound = vi.fn();
const keyedSend = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("@/lib/branding", () => ({ getBranding: async () => ({ name: "Studio Rossi", accent: "blue" }) }));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    notFound();
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/templates/stpl_wordpress",
}));

import AdminTemplatesPage from "@/app/admin/templates/page";
import AdminTemplatePage, { generateMetadata } from "@/app/admin/templates/[templateId]/page";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { groupByModule, templateStatusKeys } from "@/components/admin/site-template-list";
import { SiteTemplateDetail, canArchive } from "@/components/admin/site-template-detail";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";

const NOW = "2026-11-21T10:00:00.000Z";

function summary(over: Partial<AdminSiteTemplateSummaryDto> & { id: string }): AdminSiteTemplateSummaryDto {
  return {
    module: "wordpress",
    name: "Custom",
    description: null,
    builtIn: false,
    enabled: true,
    archivedAt: null,
    defaultVersionId: "stv_custom_2",
    defaultVersionNumber: 2,
    versionCount: 2,
    siteCount: 3,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  } as AdminSiteTemplateSummaryDto;
}

const BUILT_IN = summary({
  id: "stpl_wordpress",
  name: "WordPress",
  builtIn: true,
  defaultVersionId: "stv_wordpress_1",
  defaultVersionNumber: 1,
  versionCount: 1,
  siteCount: 7,
});
const CUSTOM = summary({ id: "stpl_custom", name: "Blog", description: "A tuned blog", siteCount: 3 });
const DISABLED = summary({ id: "stpl_off", name: "Alpha", enabled: false, versionCount: 1, defaultVersionNumber: 1 });
const ARCHIVED = summary({ id: "stpl_old", name: "Aardvark", archivedAt: NOW, enabled: false });

function detail(base: AdminSiteTemplateSummaryDto, over: Partial<AdminSiteTemplateDetailDto> = {}): AdminSiteTemplateDetailDto {
  return {
    ...base,
    versions: [
      { id: base.defaultVersionId, versionNumber: base.defaultVersionNumber, createdAt: NOW, siteCount: 2, isDefault: true },
      { id: "stv_prev_1", versionNumber: 1, createdAt: "2026-11-01T09:30:00.000Z", siteCount: 1, isDefault: false },
    ],
    ...over,
  };
}

const wrap = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  createElement(I18nProvider, { locale, messages: m, children: node });
const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(wrap(m, node, locale)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("groupByModule", () => {
  it("lists known modules first in SITE_TYPE_KEYS order, then unknown ones alphabetically; empty input gives no groups", () => {
    const odd = (id: string, module: string) => ({ ...CUSTOM, id, module }) as unknown as AdminSiteTemplateSummaryDto;
    const groups = groupByModule([odd("a", "zeta"), CUSTOM, odd("b", "alpha")]);
    expect(groups.map((g) => g.module)).toEqual(["wordpress", "alpha", "zeta"]);
    expect(groupByModule([])).toEqual([]);
  });

  it("puts the built-in first, then live templates by name, and archived ones last", () => {
    const [group] = groupByModule([ARCHIVED, CUSTOM, DISABLED, BUILT_IN]);
    expect(group!.templates.map((t) => t.name)).toEqual(["WordPress", "Alpha", "Blog", "Aardvark"]);
  });
});

describe("templateStatusKeys", () => {
  it("combines built-in and enabled/disabled, and an archived template is only archived", () => {
    expect(templateStatusKeys(BUILT_IN)).toEqual(["builtIn", "enabled"]);
    expect(templateStatusKeys({ ...BUILT_IN, enabled: false })).toEqual(["builtIn", "disabled"]);
    expect(templateStatusKeys(CUSTOM)).toEqual(["enabled"]);
    expect(templateStatusKeys(DISABLED)).toEqual(["disabled"]);
    expect(templateStatusKeys(ARCHIVED)).toEqual(["archived"]);
  });
});

describe("canArchive", () => {
  it("is false for a built-in or an archived template, true otherwise", () => {
    expect(canArchive(detail(BUILT_IN))).toBe(false);
    expect(canArchive(detail(ARCHIVED))).toBe(false);
    expect(canArchive(detail(CUSTOM))).toBe(true);
  });
});

describe("SiteTemplateDetail", () => {
  const mount = (template: AdminSiteTemplateDetailDto, m: Messages = en, locale: "en" | "it" = "en") =>
    html(m, createElement(SiteTemplateDetail, { template, csrfToken: "csrf" }), locale);
  const tree = (template: AdminSiteTemplateDetailDto, m: Messages = en) => callHooks(SiteTemplateDetail, { template, csrfToken: "csrf" }, m).tree;
  /** The items of the three-dot menu of each version's row, by the row's label, as [label, href, onSelect]. */
  const rowItems = (template: AdminSiteTemplateDetailDto, m: Messages = en) =>
    Object.fromEntries(
      els(tree(template, m))
        .filter((e) => e.type === RowActions)
        .map((row) => [
          row.props.label as string,
          els(row.props.children)
            .filter((e) => e.type === RowActionsItem)
            .map((i) => ({ label: textOf(i), href: i.props.href as string | undefined, onSelect: i.props.onSelect as (() => void) | undefined })),
        ]),
    );

  it("opens with the page header: the name as the one h1, its states beside it, the description under it", () => {
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const out = mount(detail(CUSTOM), m, locale);
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(out).toMatch(/^<div class="space-y-6"><header /);
      expect(out).toMatch(/<h1[^>]*>Blog<\/h1>/);
      expect(out.indexOf(m.admin.templates.status.enabled)).toBeGreaterThan(out.indexOf("</h1>"));
      expect(out.indexOf("A tuned blog")).toBeGreaterThan(out.indexOf(m.admin.templates.status.enabled));
      expect(out).not.toContain(m.admin.templates.back);
      expect(out).not.toContain('href="/admin/templates"');
    }
  });

  it("puts the page's actions in the header: withdraw the offer, duplicate, and the new version last as the primary", () => {
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const t = m.admin.templates.detail;
      const header = mount(detail(CUSTOM), m, locale).split("</header>")[0]!;
      expect(header).toContain(t.withdraw);
      expect(header).not.toContain(`>${t.enabledLabel}<`);
      expect(header).not.toContain("switch");
      expect(header).toContain('href="/admin/templates/new?from=stpl_custom"');
      expect(header).toContain('href="/admin/templates/stpl_custom/edit"');
      expect(header.indexOf(t.withdraw)).toBeLessThan(header.indexOf(t.duplicate));
      expect(header.indexOf(t.duplicate)).toBeLessThan(header.indexOf(t.newVersion));
      expect(header).toMatch(new RegExp(`<a[^>]*href="/admin/templates/stpl_custom/edit"[^>]*><svg[^>]*>.*?</svg>${t.newVersion}</a>`));
    }
  });

  it("offers to customers a template that is switched off, and the offer sends the change", async () => {
    keyedSend.mockReset();
    keyedSend.mockResolvedValue({ ok: true });
    const t = en.admin.templates.detail;
    const header = mount(detail(DISABLED)).split("</header>")[0]!;
    expect(header).toContain(`${t.enabledLabel}</button>`);
    expect(header).not.toContain(t.withdraw);
    const { tree: node } = callHooks(SiteTemplateDetail, { template: detail(DISABLED), csrfToken: "csrf" }, en);
    const offer = els(node).find((e) => e.type === Button && textOf(e) === t.enabledLabel)!;
    await (offer.props.onClick as () => Promise<void>)();
    expect(keyedSend).toHaveBeenCalledWith(expect.anything(), "csrf", "enabled:true", "PATCH", "/api/admin/site-templates/stpl_off", { enabled: true });
  });

  it("puts the details in a panel: the facts, the hint under its title, and the edit and archive buttons", () => {
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const t = m.admin.templates.detail;
      const out = mount(detail(CUSTOM), m, locale);
      const panel = out.split("<section").find((x) => x.includes(`>${t.detailsTitle}</h2>`))!;
      expect(panel).toContain(t.enabledHint);
      expect(panel).not.toContain(t.builtInNotice);
      expect(panel).toContain("<dl");
      for (const [label, value] of [
        [m.admin.templates.editor.module, m.admin.templates.modules.wordpress],
        [m.admin.templates.col.defaultVersion, "v2"],
        [m.admin.templates.col.versions, "2"],
        [m.admin.templates.col.sites, "3"],
      ])
        expect(panel).toMatch(new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>${value}</dd>`));
      expect(panel).toMatch(new RegExp(`<button[^>]*>.*?</svg>${t.editDetailsButton}</button>`));
      expect(panel).toMatch(new RegExp(`<button[^>]*>.*?</svg>${t.archive}</button>`));
      // Archive is the `archive` verb (FolderArchive): the template stays, nothing new uses it. It is not `delete`.
      expect(panel).toMatch(new RegExp(`<button[^>]*><svg[^>]*lucide-folder-archive[^>]*>.*?</svg>${t.archive}</button>`));
      expect(panel).not.toContain("lucide-trash");
      expect(panel.indexOf(t.editDetailsButton)).toBeLessThan(panel.indexOf(t.archive));
      expect(out).not.toContain(t.builtInNotice);
      expect(out).not.toContain(t.archivedNotice);
    }
  });

  it("keeps the dialogs out of the page until they are asked for", () => {
    const out = mount(detail(CUSTOM));
    expect(out).not.toContain('id="template-name"');
    expect(out).not.toContain(format(en.admin.templates.detail.archiveTitle, { name: "Blog" }));
  });

  it("lists the versions in a panel: the version links to its page, the default is a tag, the date is a time element, one menu a row", () => {
    const t = en.admin.templates.detail;
    const out = mount(detail(CUSTOM));
    const panel = out.split("<section").find((x) => x.includes(`>${t.versionsTitle}</h2>`))!;
    expect(panel).toContain(format(t.sitesTotal, { count: 3 }));
    for (const col of [en.admin.templates.col.version, en.admin.templates.col.created, en.admin.templates.col.sites])
      expect(panel).toContain(`>${col}<`);
    expect(panel).toMatch(new RegExp(`<th[^>]*><span class="sr-only">${en.admin.templates.col.actions}</span></th>`));
    expect(panel).toMatch(/<a[^>]*href="\/admin\/templates\/stpl_custom\/edit\?version=stv_custom_2"[^>]*>v2<\/a>/);
    expect(panel).toMatch(/<a[^>]*href="\/admin\/templates\/stpl_custom\/edit\?version=stv_prev_1"[^>]*>v1<\/a>/);
    expect(panel).toContain(new Date("2026-11-01T09:30:00.000Z").toLocaleString("en"));
    // The default is a kind of version, so a tag and not a status pill: no dot, no tone.
    expect(panel.match(new RegExp(`<span class="[^"]*rounded-md border border-border[^"]*">${t.default}</span>`, "g"))).toHaveLength(1);
    expect(panel.match(new RegExp(`>${t.default}<`, "g"))).toHaveLength(1);
    expect(panel).toContain('aria-label="Actions for v2"');
    expect(panel).toContain('aria-label="Actions for v1"');
    // No button of a row's own: the menu is the row's only control besides the link.
    for (const button of panel.match(/<button[^>]*>/g) ?? []) expect(button).toContain('aria-haspopup="menu"');
  });

  it("keeps the phone's columns to the version and its menu: the date and the count wait for sm", () => {
    const out = mount(detail(CUSTOM));
    const head = out.match(/<thead.*?<\/thead>/)![0];
    const cells = [...head.matchAll(/<th class="([^"]*)"[^>]*>/g)].map((x) => x[1]);
    expect(cells[0]).not.toContain("hidden");
    expect(cells[1]).toContain("hidden");
    expect(cells[1]).toContain("sm:table-cell");
    expect(cells[2]).toContain("hidden");
    expect(cells[2]).toContain("sm:table-cell");
    expect(cells[3]).toContain("w-12 text-right");
  });

  it("gives a version's link the focus ring beside the underline", () => {
    const out = mount(detail(CUSTOM));
    const links = [...out.matchAll(/<a\b[^>]*href="\/admin\/templates\/stpl_custom\/edit\?version=[^"]*"[^>]*>v\d<\/a>/g)].map((x) => x[0]);
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toContain("hover:underline");
      expect(link).toContain("focus-visible:outline-2");
      expect(link).not.toContain("outline-none");
    }
  });

  it("right-aligns the date column, head and cells, with tabular digits", () => {
    const out = mount(detail(CUSTOM));
    const created = [...out.matchAll(/<th class="([^"]*)"[^>]*>Created<\/th>/g)].map((x) => x[1]!);
    expect(created).toHaveLength(1);
    expect(created[0]).toContain("text-right");
    const dateCells = [...out.matchAll(/<td class="([^"]*)"[^>]*>\s*<time /g)].map((x) => x[1]!);
    expect(dateCells).toHaveLength(2);
    for (const cell of dateCells) {
      expect(cell).toContain("text-right");
      expect(cell).toContain("tabular-nums");
      expect(cell).toContain("hidden");
      expect(cell).toContain("sm:table-cell");
    }
  });

  it("formats the date in the browser and says so to React, since the server's time zone may differ", () => {
    const times = els(tree(detail(CUSTOM))).filter((e) => e.type === "time");
    expect(times).toHaveLength(2);
    for (const time of times) {
      expect(time.props.suppressHydrationWarning).toBe(true);
      expect(typeof time.props.dateTime).toBe("string");
      expect(textOf(time)).toBe(new Date(time.props.dateTime as string).toLocaleString("en"));
    }
    const italian = els(tree(detail(CUSTOM), itMsgs)).filter((e) => e.type === "time");
    expect(textOf(italian[0])).toBe(new Date(NOW).toLocaleString("it"));
  });

  it("gives each version's menu its actions: open in the editor, make default only if it is not, duplicate; none destructive", () => {
    const t = en.admin.templates.detail;
    const rows = rowItems(detail(CUSTOM));
    expect(Object.keys(rows)).toEqual(["Actions for v2", "Actions for v1"]);
    expect(rows["Actions for v2"]!.map((i) => i.label)).toEqual([t.open, t.duplicate]);
    expect(rows["Actions for v1"]!.map((i) => i.label)).toEqual([t.open, t.makeDefault, t.duplicate]);
    expect(rows["Actions for v1"]![0]!.href).toBe("/admin/templates/stpl_custom/edit?version=stv_prev_1");
    expect(rows["Actions for v1"]![2]!.href).toBe("/admin/templates/new?from=stpl_custom&version=stv_prev_1");
    expect(rows["Actions for v2"]![1]!.href).toBe("/admin/templates/new?from=stpl_custom&version=stv_custom_2");
  });

  it("makes a version the default through the menu, with the keyed request the page used before", async () => {
    keyedSend.mockReset();
    keyedSend.mockResolvedValue({ ok: true });
    const item = rowItems(detail(CUSTOM))["Actions for v1"]!.find((i) => i.label === en.admin.templates.detail.makeDefault)!;
    item.onSelect!();
    await vi.waitFor(() => expect(keyedSend).toHaveBeenCalled());
    expect(keyedSend).toHaveBeenCalledWith(expect.anything(), "csrf", "default:stv_prev_1", "PATCH", "/api/admin/site-templates/stpl_custom", { defaultVersionId: "stv_prev_1" });
  });

  it("a built-in template says what it allows as the first line of its details, under the offer's hint, and has no archive button", () => {
    const out = mount(detail(BUILT_IN));
    const panel = out.split("<section").find((x) => x.includes(`>${en.admin.templates.detail.detailsTitle}</h2>`))!;
    // the hint is the panel's description (one sentence under the title); the notice is a second sentence, so it is the body's first line
    expect(panel).toContain(`<p class="text-caption text-muted">${en.admin.templates.detail.enabledHint}</p>`);
    expect(panel).toContain(`<p class="px-5 py-4 text-body text-muted">${en.admin.templates.detail.builtInNotice}</p>`);
    expect(panel.indexOf(en.admin.templates.detail.enabledHint)).toBeLessThan(panel.indexOf(en.admin.templates.detail.builtInNotice));
    expect(panel.indexOf(en.admin.templates.detail.builtInNotice)).toBeLessThan(panel.indexOf("<dl"));
    expect(out).not.toContain(`</svg>${en.admin.templates.detail.archive}</button>`);
    expect(out).toContain(`</svg>${en.admin.templates.detail.editDetailsButton}</button>`);
    expect(out).toContain(en.admin.templates.status.builtIn);
  });

  it("an archived template is read-only: a note, no offer, no new version, no edit or archive, no default; consulting remains", () => {
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const t = m.admin.templates.detail;
      const out = mount(detail(ARCHIVED), m, locale);
      expect(out).toMatch(new RegExp(`<div role="note"[^>]*><div[^>]*>${t.archivedNotice}</div></div>`));
      for (const label of [t.archive, t.editDetailsButton, t.newVersion, t.enabledLabel, t.withdraw]) expect(out).not.toContain(`>${label}<`);
      expect(out).not.toContain('href="/admin/templates/stpl_old/edit"');
      // The only buttons left are the three dots of a row.
      for (const button of out.match(/<button[^>]*>/g) ?? []) expect(button).toContain('aria-haspopup="menu"');
      expect(out).toContain('href="/admin/templates/new?from=stpl_old"');
      const rows = rowItems(detail(ARCHIVED), m);
      for (const items of Object.values(rows)) expect(items.map((i) => i.label)).toEqual([t.open, t.duplicate]);
    }
  });

  it("a template that is switched off is offered by its button, and the header says it is not offered", () => {
    const out = mount(detail(DISABLED));
    expect(out).toContain(en.admin.templates.status.disabled);
    expect(out).toContain(`</svg>${en.admin.templates.detail.enabledLabel}</button>`);
  });
});

// Calls a client component once with stand-in hooks so its handlers can run without a DOM.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, init: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in init ? init[k] : v, (x: unknown) => void sets.push([k, x])];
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
  // The page header and the panels hold their buttons in `actions`, which is a prop of its own.
  const props = node.props as Record<string, unknown>;
  return [node as El, ...els(props.children), ...els(props.actions)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";

describe("SiteTemplateDetail details dialog", () => {
  // useState order in the component: 0 busy, 1 notice, 2 editing, 3 name, 4 description, 5 archiving.
  const props = () => ({ template: detail(CUSTOM), csrfToken: "csrf" });
  const button = (tree: unknown, text: string) => els(tree).find((e) => e.type === Button && textOf(e) === text)!;
  const detailsDialog = (tree: unknown) =>
    els(tree).find((e) => e.type === DialogContent && els(e.props.children).some((c) => c.props.id === "template-name"))!;
  beforeEach(() => keyedSend.mockReset());

  it.each([
    ["template_archived, en", en, { ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" }, en.admin.templates.detail.archivedNotice],
    ["template_archived, it", itMsgs, { ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" }, itMsgs.admin.templates.detail.archivedNotice],
    ["network failure, en", en, { ok: false, code: "" }, errorMessage(en, "")],
  ] as const)("a refused save (%s) shows its alert inside the dialog, before the footer, and keeps it open", async (_l, m, refusal, text) => {
    keyedSend.mockResolvedValue(refusal);
    const { tree, sets } = callHooks(SiteTemplateDetail, props(), m);
    await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text }]));
    expect(sets).not.toContainEqual([2, false]);
    const open = callHooks(SiteTemplateDetail, props(), m, { 1: { ok: false, text }, 2: true });
    const inside = els(detailsDialog(open.tree).props.children);
    const alert = inside.findIndex((e) => e.props.role === "alert" && textOf(e) === text);
    expect(alert).toBeGreaterThanOrEqual(0);
    expect(alert).toBeLessThan(inside.findIndex((e) => e.type === DialogFooter));
  });

  it("no alert in the dialog without a refusal; closing or reopening clears an old one", () => {
    const t = en.admin.templates.detail;
    const ok = callHooks(SiteTemplateDetail, props(), en, { 1: { ok: true, text: t.saved }, 2: true });
    expect(els(detailsDialog(ok.tree).props.children).some((e) => e.props.role === "alert")).toBe(false);
    const refused = { 1: { ok: false, text: "No" }, 2: true };
    const reopen = callHooks(SiteTemplateDetail, props(), en, refused);
    (button(reopen.tree, t.editDetailsButton).props.onClick as () => void)();
    expect(reopen.sets).toEqual(expect.arrayContaining([[1, null], [2, true]]));
    const cancel = callHooks(SiteTemplateDetail, props(), en, refused);
    (button(detailsDialog(cancel.tree), t.cancel).props.onClick as () => void)();
    expect(cancel.sets).toEqual(expect.arrayContaining([[2, false], [1, null]]));
    const outside = callHooks(SiteTemplateDetail, props(), en, refused);
    (els(outside.tree).find((e) => e.type === Dialog && e.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);
    expect(outside.sets).toEqual(expect.arrayContaining([[2, false], [1, null]]));
  });
});

describe("admin template pages", () => {
  const envelope = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const route = (over: Record<string, unknown> = {}) => {
    const table: Record<string, unknown> = {
      "v1/admin/site-templates": envelope({ templates: [BUILT_IN, CUSTOM], modules: [{ key: "wordpress", phpVersions: ["8.3"] }] }),
      "v1/admin/site-templates/stpl_custom": envelope(detail(CUSTOM)),
      ...over,
    };
    fetchUpstream.mockImplementation(async (path: string) => table[path] ?? { ok: false, status: 404, data: null, error: null });
  };

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    notFound.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
    route();
  });

  const render = async (node: Promise<ReactElement>, m: Messages = en) => html(m, await node, m === en ? "en" : "it");

  it("redirects to /login without a session (list and detail) before any upstream call", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(AdminTemplatesPage()).rejects.toThrow("REDIRECT:/login");
    await expect(AdminTemplatePage({ params: Promise.resolve({ templateId: "stpl_custom" }) })).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("list page reads exactly the templates and renders title, subtitle, the 'new' link and the list", async () => {
    const out = await render(AdminTemplatesPage());
    expect([...fetchUpstream.mock.calls.map((c) => c[0])].sort()).toEqual(["v1/admin/site-templates", "v1/me"]);
    expect(out).toContain(en.admin.templates.title);
    expect(out).toContain(en.admin.templates.subtitle);
    expect(out).toMatch(/href="\/admin\/templates\/new"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?[^<]*New template/);
    expect(out).toContain('href="/admin/templates/stpl_custom"');
    expect(out).toContain(en.admin.templates.modules.wordpress);
  });

  it("list page says it could not load when the API fails", async () => {
    route({ "v1/admin/site-templates": { ok: false, status: 500, data: null, error: null } });
    const out = await render(AdminTemplatesPage());
    expect(out).toContain(en.admin.templates.loadError);
    expect(out).not.toContain("<table");
  });

  it("list page speaks Italian when the locale is Italian", async () => {
    getRequestLocale.mockResolvedValue("it");
    const out = await render(AdminTemplatesPage(), itMsgs);
    expect(out).toContain(itMsgs.admin.templates.title);
    expect(out).toContain(itMsgs.admin.templates.create);
  });

  it("detail page loads the template and opens with its header: no back link, the name, its states and description, then the detail", async () => {
    const out = await render(AdminTemplatePage({ params: Promise.resolve({ templateId: "stpl_custom" }) }));
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual(["v1/admin/site-templates/stpl_custom"]);
    expect(out.match(/<h1/g)).toHaveLength(1);
    expect(out).toMatch(/<h1[^>]*>Blog<\/h1>/);
    expect(out).not.toContain('href="/admin/templates"');
    expect(out).not.toContain(en.admin.templates.back);
    expect(out).toContain("A tuned blog");
    expect(out).toContain(en.admin.templates.status.enabled);
    expect(out).toContain(format(en.admin.templates.detail.sitesTotal, { count: 3 }));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(en.admin.templates.detail.versionsTitle));
  });

  it("titles the tab by the section's name, the same for every template, then the panel's name", async () => {
    getRequestLocale.mockResolvedValue("en");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${en.admin.templates.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.templates.title} - Studio Rossi` } });
  });

  it("detail page encodes the id it sends upstream", async () => {
    await expect(AdminTemplatePage({ params: Promise.resolve({ templateId: "a/b" }) })).rejects.toThrow("NOT_FOUND");
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual(["v1/admin/site-templates/a%2Fb"]);
  });

  it("detail page renders notFound() for a 404", async () => {
    await expect(AdminTemplatePage({ params: Promise.resolve({ templateId: "stpl_missing" }) })).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("detail page shows the load error (and not notFound) when the API fails", async () => {
    route({ "v1/admin/site-templates/stpl_custom": { ok: false, status: 500, data: null, error: null } });
    const out = await render(AdminTemplatePage({ params: Promise.resolve({ templateId: "stpl_custom" }) }));
    expect(notFound).not.toHaveBeenCalled();
    expect(out).toContain(en.shell.loadErrorTitle);
    // The page is still named: the section's header comes first.
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.templates.title}</h1>`));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(en.shell.loadErrorTitle));
  });
});

describe("sidebar", () => {
  it("lists the templates entry right after Sites, in both languages", () => {
    for (const m of [en, itMsgs]) {
      const out = renderToStaticMarkup(wrap(m, createElement(SidebarNav)));
      const hrefs = [...out.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
      expect(hrefs).toContain("/admin/templates");
      expect(hrefs.indexOf("/admin/templates")).toBe(hrefs.indexOf("/admin/sites") + 1);
      expect(out).toContain(`>${m.admin.nav.templates}<`);
    }
    expect(en.admin.nav.templates).not.toBe(itMsgs.admin.nav.templates);
  });

  it("marks the templates entry active on a template page", () => {
    const out = renderToStaticMarkup(wrap(en, createElement(SidebarNav)));
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toMatch(/href="\/admin\/templates"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/admin\/templates"/);
  });
});
