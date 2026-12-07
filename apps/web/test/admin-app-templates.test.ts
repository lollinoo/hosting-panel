import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  APP_STACK_REASONS,
  appTemplateState,
  type AdminAppTemplateDetailDto,
  type AdminAppTemplateSummaryDto,
  type AdminAppTemplateUsageDto,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const notFound = vi.fn();
const keyedSend = vi.fn();
const refresh = vi.fn();
let pathname = "/admin/templates";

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
  notFound: () => {
    notFound();
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: () => refresh() }),
  usePathname: () => pathname,
}));

import AdminAppTemplatesPage from "@/app/admin/templates/apps/page";
import AdminAppTemplatePage from "@/app/admin/templates/apps/[templateId]/page";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { AppTemplateDetail, appTemplateCategoryOptions, canArchiveAppTemplate } from "@/components/admin/app-template-detail";
import { appTemplateRefusalText, isStoredVersionRefusal } from "@/components/admin/app-template-text";
import Link from "next/link";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";

const NOW = "2026-11-21T10:00:00.000Z";
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

function summary(over: Partial<AdminAppTemplateSummaryDto> & { id: string }): AdminAppTemplateSummaryDto {
  const base = {
    slug: over.id.replace("atpl_", ""),
    name: "Custom",
    category: "productivity",
    description: null,
    builtIn: false,
    enabled: true,
    archivedAt: null,
    defaultVersionId: `${over.id.replace("atpl_", "atv_")}_2`,
    defaultVersionNumber: 2,
    installations: 3,
    componentCount: 2,
    hasIngress: true,
    hasVolumes: true,
    updatedAt: NOW,
    ...over,
  };
  return { ...base, state: appTemplateState(base) } as AdminAppTemplateSummaryDto;
}

const BUILT_IN = summary({
  id: "atpl_http_cache",
  name: "Http cache",
  category: "web",
  builtIn: true,
  hasVolumes: false,
  installations: 7,
  defaultVersionId: "atv_http_cache_1",
  defaultVersionNumber: 1,
});
const BOARD = summary({ id: "atpl_board", name: "Board", category: "collaboration", description: "A team board" });
const DRAFT = summary({
  id: "atpl_draft",
  name: "Alpha",
  category: "mystery",
  enabled: false,
  defaultVersionId: null,
  defaultVersionNumber: null,
  installations: 0,
  hasIngress: false,
  hasVolumes: false,
});
const ARCHIVED = summary({ id: "atpl_old", name: "Aardvark", enabled: false, archivedAt: NOW, hasIngress: false });

function detail(base: AdminAppTemplateSummaryDto, over: Partial<AdminAppTemplateDetailDto> = {}): AdminAppTemplateDetailDto {
  return {
    ...base,
    createdAt: NOW,
    versions: [
      { id: base.defaultVersionId ?? "atv_head_2", versionNumber: 2, specHash: "a".repeat(64), createdAt: NOW, installations: 2 },
      { id: "atv_prev_1", versionNumber: 1, specHash: "b".repeat(64), createdAt: "2026-11-01T09:30:00.000Z", installations: 1 },
    ],
    ...over,
  };
}

const USAGE: AdminAppTemplateUsageDto = {
  templateId: "atpl_board",
  stacks: [
    { id: "stk_a", name: "team-board", organizationId: "org_acme", organizationName: "Acme Srl", versionNumber: 2, status: "running" },
    { id: "stk_b", name: "old-board", organizationId: "org_beta", organizationName: "Beta Spa", versionNumber: 1, status: "degraded" },
  ],
  truncated: false,
};

const wrap = (m: Messages, node: ReactElement) =>
  createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node });
const html = (m: Messages, node: ReactElement) =>
  renderToStaticMarkup(wrap(m, node)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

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
// `PageHeader` and `Panel` hold their buttons in `actions`, so the walk follows those too.
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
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

/** The header's button that offers the template to customers or takes the offer back. */
const offerButton = (tree: unknown) =>
  els(tree).find(
    (e) => e.type === Button && [en, itMsgs].some((m) => [m.admin.appTemplates.detail.offer, m.admin.appTemplates.detail.withdraw].includes(textOf(e))),
  )!;
/** The items of each version row's menu, by the row's label (a closed menu draws only its trigger, so the tree is read). */
const rowItems = (tree: unknown) =>
  Object.fromEntries(
    els(tree)
      .filter((e) => e.type === RowActions)
      .map((row) => [
        row.props.label as string,
        els(row.props.children)
          .filter((e) => e.type === RowActionsItem)
          .map((i) => ({ label: textOf(i), href: i.props.href as string | undefined, onSelect: i.props.onSelect as (() => void) | undefined })),
      ]),
  );
/** The field of the details dialog that the label points at, with the help and the error it carries. */
const fieldOf = (tree: unknown, htmlFor: string) => els(tree).find((e) => e.type === FieldRowField && e.props.htmlFor === htmlFor);
/** A button's tag in static markup, found by the label it holds after its icon. */
const buttonTag = (out: string, label: string) =>
  out.match(new RegExp(`<button[^>]*>(?:<svg[^>]*>(?:(?!</svg>).)*</svg>)?${label}</button>`))?.[0].match(/^<button[^>]*>/)?.[0];
const isOff = (tag: string) => / disabled=""/.test(tag);

const envelope = (data: unknown, page?: unknown) => ({ ok: true, status: 200, data: { data, ...(page ? { page } : {}) } });
const failure = (status: number, code?: string) => ({ ok: false, status, data: null, error: code ? { error: { code } } : null });
const route = (over: Record<string, unknown> = {}) => {
  const table: Record<string, unknown> = {
    "v1/me": envelope({ platformCapabilities: { applicationTemplatesAvailable: true } }),
    "v1/admin/app-templates": envelope([BOARD, BUILT_IN, ARCHIVED, DRAFT]),
    "v1/admin/app-templates/atpl_board": envelope(detail(BOARD)),
    "v1/admin/app-templates/atpl_board/usage": envelope(USAGE),
    ...over,
  };
  fetchUpstream.mockImplementation(async (path: string) => table[path] ?? failure(404));
};
const paths = () => fetchUpstream.mock.calls.map((c) => c[0]);

beforeEach(() => {
  fetchUpstream.mockReset();
  getServerSession.mockReset();
  getRequestLocale.mockReset();
  notFound.mockReset();
  keyedSend.mockReset();
  refresh.mockReset();
  getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  getRequestLocale.mockResolvedValue("en");
  pathname = "/admin/templates";
  route();
});

describe("list page", () => {
  it("/admin/templates/apps redirects to the one list without any read", () => {
    expect(() => AdminAppTemplatesPage()).toThrow("REDIRECT:/admin/templates");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("the detail page redirects to /login without a session before any upstream call", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(AdminAppTemplatePage({ params: Promise.resolve({ templateId: "atpl_board" }) })).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("canArchiveAppTemplate", () => {
  it("is false for a built-in or an archived template, true otherwise", () => {
    expect(canArchiveAppTemplate(BUILT_IN)).toBe(false);
    expect(canArchiveAppTemplate(ARCHIVED)).toBe(false);
    expect(canArchiveAppTemplate({ ...BUILT_IN, archivedAt: NOW })).toBe(false);
    expect(canArchiveAppTemplate(BOARD)).toBe(true);
    expect(canArchiveAppTemplate(DRAFT)).toBe(true);
  });
});

describe("AppTemplateDetail", () => {
  const mount = (template: AdminAppTemplateDetailDto, usage: AdminAppTemplateUsageDto | null = USAGE, m: Messages = en) =>
    html(m, createElement(AppTemplateDetail, { template, usage, csrfToken: "csrf" }));
  it.each(locales)("the header offers the template to customers, or takes the offer back, with a labelled button (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const live = mount(detail(BOARD), USAGE, m);
    expect(isOff(buttonTag(live, t.withdraw)!)).toBe(false);
    expect(live).not.toContain(`>${t.offer}<`);
    expect(live).not.toContain('role="switch"');
    expect(live).toContain(t.enabledHint);
    const withheld = mount(detail(summary({ id: "atpl_board", name: "Board", enabled: false })), USAGE, m);
    expect(isOff(buttonTag(withheld, t.offer)!)).toBe(false);
    expect(withheld).not.toContain(`>${t.withdraw}<`);
  });

  it("the offer button is off without a default version, and absent when archived", () => {
    const t = en.admin.appTemplates.detail;
    expect(isOff(buttonTag(mount(detail(DRAFT)), t.offer)!)).toBe(true);
    const archived = mount(detail(ARCHIVED));
    expect(archived).not.toContain(`>${t.offer}<`);
    expect(archived).not.toContain(`>${t.withdraw}<`);
  });

  it.each(locales)("opens with the page header: the name as the one h1, its state beside it, the description under it (%s)", (_l, m) => {
    const out = mount(detail(BOARD), USAGE, m);
    expect(out.match(/<h1/g)).toHaveLength(1);
    expect(out).toMatch(/^<div class="space-y-6"><header /);
    expect(out).toMatch(/<h1[^>]*>Board<\/h1>/);
    expect(out.indexOf(m.admin.appTemplates.state.published)).toBeGreaterThan(out.indexOf("</h1>"));
    expect(out.indexOf("A team board")).toBeGreaterThan(out.indexOf(m.admin.appTemplates.state.published));
    expect(out).not.toContain(m.admin.appTemplates.back);
    expect(out).not.toContain('href="/admin/templates"');
    expect(mount(detail(BUILT_IN), USAGE, m).split("</header>")[0]).toContain(`>${m.admin.appTemplates.builtIn}<`);
  });

  it.each(locales)("puts the edit content link last in the header, as the primary action (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const header = mount(detail(BOARD), USAGE, m).split("</header>")[0]!;
    expect(header).toMatch(new RegExp(`<a[^>]*href="/admin/templates/apps/atpl_board/edit"[^>]*><svg[^>]*>.*?</svg>${t.editContent}</a>`));
    expect(header.indexOf(t.withdraw)).toBeLessThan(header.indexOf(t.editContent));
    expect(mount(detail(ARCHIVED), USAGE, m).split("</header>")[0]).not.toContain("<button");
  });

  it("lists the versions in a panel: a link to each version, the default mark, a <time> and the installations", () => {
    const t = en.admin.appTemplates.detail;
    const out = mount(detail(BOARD));
    expect(out).toContain(`>${t.versions}<`);
    expect(out).toContain(`>${t.createdAt}<`);
    expect(out).toContain(t.editContentHint);
    expect(out.match(new RegExp(`>${t.isDefault}<`, "g"))).toHaveLength(1);
    expect(out).toContain(`<time dateTime="${NOW}">`);
    expect(out).toContain(
      `<time dateTime="2026-11-01T09:30:00.000Z">${new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date("2026-11-01T09:30:00.000Z"))}<`,
    );
    const rows = out.split("<tr");
    const head = rows.find((r) => r.includes("edit?version=atv_board_2"))!;
    const prev = rows.find((r) => r.includes("edit?version=atv_prev_1"))!;
    expect(head).toMatch(/<a[^>]*href="\/admin\/templates\/apps\/atpl_board\/edit\?version=atv_board_2"[^>]*>v2<\/a>/);
    expect(head).toContain(`>${t.isDefault}<`);
    expect(prev).toMatch(/<a[^>]*href="\/admin\/templates\/apps\/atpl_board\/edit\?version=atv_prev_1"[^>]*>v1<\/a>/);
    expect(prev).not.toContain(`>${t.isDefault}<`);
    // the table keeps the version and the menu on a phone; the date and the count come back from `sm`
    const cells = (row: string) => [...row.matchAll(/<t[dh]\b([^>]*)>/g)].map((c) => c[1]!);
    expect(cells(head)[0]).not.toContain("hidden");
    expect(cells(head)[1]).toContain("hidden");
    expect(cells(head)[1]).toContain("sm:table-cell");
    expect(cells(head)[2]).toContain("hidden");
    // the date is a number-like column: right-aligned with tabular digits, head and cells
    expect(cells(head)[1]).toContain("text-right");
    expect(cells(head)[1]).toContain("tabular-nums");
    expect(cells(prev)[1]).toContain("text-right tabular-nums");
    const thead = out.match(/<thead.*?<\/thead>/)![0];
    expect(thead).toMatch(new RegExp(`<th class="[^"]*text-right[^"]*"[^>]*>${t.createdAt}</th>`));
    expect(cells(head)[3]).toContain("w-12 text-right");
  });

  it("gives a version's link the focus ring beside the underline", () => {
    const out = mount(detail(BOARD));
    const links = [...out.matchAll(/<a\b[^>]*href="\/admin\/templates\/apps\/atpl_board\/edit\?version=[^"]*"[^>]*>v\d<\/a>/g)].map((x) => x[0]);
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toContain("hover:underline");
      expect(link).toContain("focus-visible:outline-2");
      expect(link).not.toContain("outline-none");
    }
  });

  it("formats the date in the browser and says so to React, since the server's time zone may differ", () => {
    const { tree } = callHooks(AppTemplateDetail, { template: detail(BOARD), usage: USAGE, csrfToken: "csrf" }, en);
    const times = els(tree).filter((e) => e.type === "time");
    expect(times).toHaveLength(2);
    for (const time of times) {
      expect(time.props.suppressHydrationWarning).toBe(true);
      expect(typeof time.props.dateTime).toBe("string");
    }
    const italian = els(callHooks(AppTemplateDetail, { template: detail(BOARD), usage: USAGE, csrfToken: "csrf" }, itMsgs).tree).filter((e) => e.type === "time");
    expect(textOf(italian[0])).toBe(new Intl.DateTimeFormat("it", { dateStyle: "medium", timeStyle: "short" }).format(new Date(NOW)));
  });

  it.each(locales)("gives each version's menu its actions: new version from it, make default only if it is not; none destructive (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const rows = rowItems(callHooks(AppTemplateDetail, { template: detail(BOARD), usage: USAGE, csrfToken: "csrf" }, m).tree);
    expect(Object.keys(rows)).toEqual([`${m.admin.templates.detail.actionsFor.replace("{name}", "v2")}`, `${m.admin.templates.detail.actionsFor.replace("{name}", "v1")}`]);
    const [head, prev] = Object.values(rows);
    expect(head!.map((i) => i.label)).toEqual([t.newFrom]);
    expect(prev!.map((i) => i.label)).toEqual([t.newFrom, t.makeDefault]);
    expect(prev![0]!.href).toBe("/admin/templates/apps/atpl_board/edit?version=atv_prev_1");
    expect(prev![1]!.onSelect).toBeTypeOf("function");
    // an archived template keeps no make-default
    const archived = rowItems(callHooks(AppTemplateDetail, { template: detail(ARCHIVED), usage: USAGE, csrfToken: "csrf" }, m).tree);
    expect(Object.values(archived).flat().map((i) => i.label)).not.toContain(t.makeDefault);
  });

  it("archive is offered for a custom template and absent for a built-in or archived one", () => {
    const t = en.admin.appTemplates.detail;
    expect(mount(detail(BOARD))).toContain(`>${t.archive}<`);
    // Archive is the `archive` verb (FolderArchive): the template stays, nothing new uses it. It is not `delete`.
    const board = mount(detail(BOARD));
    expect(board).toMatch(new RegExp(`<button[^>]*><svg[^>]*lucide-folder-archive[^>]*>.*?</svg>${t.archive}</button>`));
    expect(board).not.toContain("lucide-trash");
    expect(mount(detail(BUILT_IN))).not.toContain(`>${t.archive}<`);
    const archived = mount(detail(ARCHIVED));
    expect(archived).not.toContain(`>${t.archive}<`);
  });

  it.each(locales)("the usage table names each stack, its customer, version and status in words (%s)", (_l, m) => {
    const t = m.admin.appTemplates;
    const out = mount(detail(BOARD), USAGE, m);
    expect(out).toContain(`>${t.detail.usage}<`);
    expect(out).toContain(`>${t.detail.usageCustomer}<`);
    const rows = out.split("<tr");
    const a = rows.find((r) => r.includes(">team-board<"))!;
    expect(a).toContain(">Acme Srl<");
    expect(a).toContain(">v2<");
    expect(a).toContain(`>${t.stackStatus.running}<`);
    const b = rows.find((r) => r.includes(">old-board<"))!;
    expect(b).toContain(">Beta Spa<");
    expect(b).toContain(`>${t.stackStatus.degraded}<`);
    expect(out).not.toContain(t.detail.usageTruncated);
  });

  it("the usage table links each stack's name to its page, with the same link classes as the other name links", () => {
    const out = mount(detail(BOARD), USAGE);
    for (const [id, name] of [["stk_a", "team-board"], ["stk_b", "old-board"]] as const) {
      const link = out.match(new RegExp(`<a\\b[^>]*href="/admin/apps/${id}"[^>]*>${name}</a>`))?.[0];
      expect(link, name).toBeDefined();
      expect(link).toContain("hover:underline");
      expect(link).toContain("focus-visible:outline-2");
    }
    // The link is in the name cell, which is the table's first column.
    const row = out.split("<tr").find((r) => r.includes(">team-board<"))!;
    expect(row.indexOf('href="/admin/apps/stk_a"')).toBeLessThan(row.indexOf(">Acme Srl<"));
    // A stack id with a reserved character is encoded, so it stays one path segment.
    const odd = mount(detail(BOARD), { ...USAGE, stacks: [{ ...USAGE.stacks[0]!, id: "stk a/1" }] });
    expect(odd).toContain('href="/admin/apps/stk%20a%2F1"');
  });

  it("usage: error, empty and truncated states", () => {
    const t = en.admin.appTemplates.detail;
    expect(mount(detail(BOARD), null)).toMatch(new RegExp(`role="alert"[^]*${t.usageError}`));
    const empty = mount(detail(BOARD), { ...USAGE, stacks: [] });
    expect(empty).toContain(t.usageEmpty);
    expect(empty).not.toContain(">team-board<");
    expect(mount(detail(BOARD), { ...USAGE, truncated: true })).toContain(t.usageTruncated);
  });

  describe("actions (callHooks)", () => {
    const props = (template = detail(BOARD)) => ({ template, usage: USAGE, csrfToken: "csrf" });
    const send = (url: string, method: string, body: unknown) => [expect.any(Object), "csrf", expect.any(String), method, url, body];

    it("the withdraw button PATCHes enabled, then refreshes and says so", async () => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const { tree, sets } = callHooks(AppTemplateDetail, props(), en);
      await (offerButton(tree).props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(keyedSend).toHaveBeenCalledWith(...send("/api/admin/app-templates/atpl_board", "PATCH", { enabled: false }));
      expect(sets).toContainEqual([1, { ok: true, text: en.admin.appTemplates.detail.saved }]);
    });

    it("make default PATCHes the version id", async () => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const { tree } = callHooks(AppTemplateDetail, props(), en);
      const item = els(tree).find((e) => e.type === RowActionsItem && textOf(e) === en.admin.appTemplates.detail.makeDefault)!;
      await (item.props.onSelect as () => Promise<void>)();
      await vi.waitFor(() => expect(keyedSend).toHaveBeenCalledTimes(1));
      expect(keyedSend).toHaveBeenCalledWith(...send("/api/admin/app-templates/atpl_board", "PATCH", { defaultVersionId: "atv_prev_1" }));
    });

    it("archive opens a dialog whose confirm names the action and POSTs {} to the archive route", async () => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const t = en.admin.appTemplates.detail;
      const { tree, sets } = callHooks(AppTemplateDetail, props(), en);
      const all = els(tree);
      const open = all.find((e) => e.type === Button && textOf(e) === t.archive)!;
      expect(open.props.variant).toBe("destructive");
      (open.props.onClick as () => void)();
      expect(sets).toContainEqual([2, true]);
      expect(all.some((e) => textOf(e) === t.archiveBody)).toBe(true);
      const confirm = all.find((e) => e.type === Button && textOf(e) === t.archiveConfirm)!;
      expect(t.archiveConfirm).toContain(t.archive);
      await (confirm.props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(keyedSend).toHaveBeenCalledWith(...send("/api/admin/app-templates/atpl_board/archive", "POST", {}));
      expect(sets).toContainEqual([1, { ok: true, text: t.archived }]);
    });

    it.each(locales)("a refusal becomes the reason's sentence in an alert and nothing is refreshed (%s)", async (_l, m) => {
      keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" });
      const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
      await (offerButton(tree).props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text: m.admin.appTemplates.reasons.template_archived }]));
      expect(refresh).not.toHaveBeenCalled();
    });

    // The API checks the stored default version again when a template is offered and when another default is chosen.
    // A refusal then carries one of the stack reasons in its first detail, the line that fails in its field.
    describe("a stored version that no longer passes the checks", () => {
      const REFUSED = { ok: false, code: "VALIDATION_ERROR", reason: "STACK_IMAGE_NOT_ALLOWED", field: "services.web.image" };
      const NOT_OFFERED = () => detail(summary({ id: "atpl_board", name: "Board", enabled: false }));
      const ENDPOINT = "/api/admin/app-templates/atpl_board";
      const editHref = (versionId: string) => `/admin/templates/apps/atpl_board/edit?version=${versionId}`;
      const noticeFor = (m: Messages, n: number, versionId: string) => ({
        ok: false,
        text: format(m.admin.appTemplates.detail.versionInvalid, { n }),
        link: { href: editHref(versionId), text: format(m.admin.appTemplates.detail.versionInvalidOpen, { n }) },
      });
      // The header's button offers a template that is off, and takes the offer back from one that is on.
      const offer = async (tree: ReactNode) => {
        await (offerButton(tree).props.onClick as () => Promise<void>)();
      };
      const makeDefault = async (tree: ReactNode, m: Messages) => {
        const item = els(tree).find((e) => e.type === RowActionsItem && textOf(e) === m.admin.appTemplates.detail.makeDefault)!;
        await (item.props.onSelect as () => Promise<void>)();
      };

      // The API checks the default stored in the database, which another tab or administrator may have changed since
      // this page was read: the page is read again, and the notice names the default the page holds when it is shown.
      const VERSIONS = [
        { id: "atv_board_2", versionNumber: 2, specHash: "a".repeat(64), createdAt: NOW, installations: 2 },
        { id: "atv_prev_1", versionNumber: 1, specHash: "b".repeat(64), createdAt: "2026-11-01T09:30:00.000Z", installations: 1 },
      ];
      const HOLDING = (defaultVersionId: string, versionNumber: number) =>
        detail(summary({ id: "atpl_board", name: "Board", enabled: false, defaultVersionId, defaultVersionNumber: versionNumber }), { versions: VERSIONS });
      const lastNotice = (sets: Array<[number, unknown]>) => sets.filter(([k]) => k === 1).at(-1)![1];
      const openLink = (tree: unknown, m: Messages, n: number) =>
        els(tree).find((e) => e.type === Link && textOf(e) === format(m.admin.appTemplates.detail.versionInvalidOpen, { n }));
      const alertText = (tree: unknown) => textOf(els(tree).find((e) => e.type === Alert && e.props.role === "alert"));

      it.each(locales)("offering refreshes the page, and the notice names the default the page holds when it is shown (%s)", async (_l, m) => {
        keyedSend.mockResolvedValue(REFUSED);
        const d = m.admin.appTemplates.detail;
        const clicked = callHooks(AppTemplateDetail, props(HOLDING("atv_prev_1", 1)), m);
        await offer(clicked.tree);
        expect(keyedSend).toHaveBeenCalledWith(...send(ENDPOINT, "PATCH", { enabled: true }));
        expect(refresh).toHaveBeenCalledTimes(1);

        // Shown with the page as it was: the default it holds is v1.
        const notice = lastNotice(clicked.sets);
        const before = callHooks(AppTemplateDetail, props(HOLDING("atv_prev_1", 1)), m, { 1: notice });
        expect(alertText(before.tree)).toContain(format(d.versionInvalid, { n: 1 }));
        expect(openLink(before.tree, m, 1)?.props.href).toBe(editHref("atv_prev_1"));

        // The refresh brought the server's default, v2: the same notice now names and links v2, not the version clicked on.
        const after = callHooks(AppTemplateDetail, props(HOLDING("atv_board_2", 2)), m, { 1: notice });
        expect(alertText(after.tree)).toContain(format(d.versionInvalid, { n: 2 }));
        expect(alertText(after.tree)).not.toContain(format(d.versionInvalid, { n: 1 }));
        expect(openLink(after.tree, m, 2)?.props.href).toBe(editHref("atv_board_2"));
        expect(openLink(after.tree, m, 1)).toBeUndefined();
      });

      it.each(locales)("the notice is an alert with the sentence and a real link to the version's page (%s)", (_l, m) => {
        const notice = noticeFor(m, 2, "atv_board_2");
        const shown = callHooks(AppTemplateDetail, props(NOT_OFFERED()), m, { 1: notice });
        const link = els(shown.tree).find((e) => e.type === Link && textOf(e) === notice.link.text);
        expect(link?.props.href).toBe(notice.link.href);
        const out = html(m, shown.tree as ReactElement);
        const lit = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        expect(out).toMatch(new RegExp(`role="alert"[^>]*>[^]*${lit(notice.text)}[^]*<a [^>]*href="${lit(notice.link.href)}"[^>]*>${lit(notice.link.text)}</a>`));
      });

      it.each(locales)("making another version the default names the chosen version, not the current default (%s)", async (_l, m) => {
        keyedSend.mockResolvedValue(REFUSED);
        const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
        await makeDefault(tree, m);
        expect(keyedSend).toHaveBeenCalledWith(...send(ENDPOINT, "PATCH", { defaultVersionId: "atv_prev_1" }));
        expect(sets).toContainEqual([1, noticeFor(m, 1, "atv_prev_1")]);
        expect(refresh).not.toHaveBeenCalled();
      });

      it.each(locales)("the refusal of an unknown default version (INVALID_DEFAULT) keeps the reason's sentence (%s)", async (_l, m) => {
        keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "unknown_version", field: "defaultVersionId" });
        const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
        await makeDefault(tree, m);
        await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text: appTemplateRefusalText(m, "VALIDATION_ERROR", "unknown_version") }]));
        expect(sets.filter(([k]) => k === 1).every(([, v]) => !(v as { link?: unknown } | null)?.link)).toBe(true);
      });

      it.each([
        ["another code", { ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" }],
        ["a validation error with no detail (the proxy's or the framework's own)", { ok: false, code: "VALIDATION_ERROR" }],
        ["a validation error of the request body", { ok: false, code: "VALIDATION_ERROR", reason: "invalid_type", field: "enabled" }],
        ["a refusal of the template's id", { ok: false, code: "VALIDATION_ERROR", reason: "invalid_type", field: "templateId" }],
        ["an unknown answer", { ok: false, code: "" }],
      ])("%s keeps today's text, with no link", async (_name, refusal) => {
        keyedSend.mockResolvedValue(refusal);
        const { tree, sets } = callHooks(AppTemplateDetail, props(NOT_OFFERED()), en);
        await offer(tree);
        await makeDefault(tree, en);
        const text = appTemplateRefusalText(en, refusal.code, (refusal as { reason?: string }).reason);
        expect(sets.filter(([k, v]) => k === 1 && v !== null && (v as { ok?: boolean }).ok === false)).toEqual([[1, { ok: false, text }], [1, { ok: false, text }]]);
      });

      it("unoffering is never this case: it checks nothing", async () => {
        keyedSend.mockResolvedValue(REFUSED);
        const { tree, sets } = callHooks(AppTemplateDetail, props(), en);
        await offer(tree);
        expect(sets).toContainEqual([1, { ok: false, text: en.admin.appTemplates.reasons.STACK_IMAGE_NOT_ALLOWED }]);
        // Only the notice slot: the busy slot holds a string, and a string has a legacy `.link` method.
        expect(sets.filter(([k]) => k === 1).some(([, v]) => v !== null && typeof v === "object" && "link" in v)).toBe(false);
      });

      it("a page that holds no default version, or one it has no row for, shows today's text with no link", async () => {
        keyedSend.mockResolvedValue(REFUSED);
        const clicked = callHooks(AppTemplateDetail, props(NOT_OFFERED()), en);
        await offer(clicked.tree);
        const notice = lastNotice(clicked.sets);
        for (const held of [
          detail(summary({ id: "atpl_board", name: "Board", enabled: false }), { versions: [] }),
          detail(summary({ id: "atpl_board", name: "Board", enabled: false, defaultVersionId: null, defaultVersionNumber: null })),
        ]) {
          const shown = callHooks(AppTemplateDetail, props(held), en, { 1: notice });
          expect(alertText(shown.tree)).toBe(en.admin.appTemplates.reasons.STACK_IMAGE_NOT_ALLOWED);
          expect(els(shown.tree).some((e) => e.type === Link && textOf(e).startsWith("Open version"))).toBe(false);
        }
      });
    });
  });
});

describe("detail page", () => {
  const page = (templateId = "atpl_board") => AdminAppTemplatePage({ params: Promise.resolve({ templateId }) });

  it.each(locales)("reads the template and its usage, shows name, slug, state and the detail (%s)", async (locale, m) => {
    getRequestLocale.mockResolvedValue(locale);
    const t = m.admin.appTemplates;
    const out = html(m, await page());
    expect(paths()).toEqual(["v1/admin/app-templates/atpl_board", "v1/admin/app-templates/atpl_board/usage"]);
    expect(out).toMatch(/<h1[^>]*>Board</);
    expect(out).toContain(`>${t.state.published}<`);
    expect(out).toContain("A team board");
    expect(out).not.toContain(t.back);
    expect(out).toContain(`>${t.detail.withdraw}<`);
    expect(out).toMatch(/class="[^"]*font-mono[^"]*">board</);
    expect(out).toContain(">team-board<");
  });

  it("an id that is not one path segment is notFound() with no template read", async () => {
    await expect(page("a/b")).rejects.toThrow("NOT_FOUND");
    expect(paths().filter((p) => p.includes("a%2Fb") || p.includes("a/b"))).toEqual([]);
  });

  it("renders notFound() for a 404", async () => {
    await expect(page("atpl_missing")).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it("shows the load error (and not notFound) when the API fails", async () => {
    route({ "v1/admin/app-templates/atpl_board": failure(500) });
    const out = html(en, await page());
    expect(notFound).not.toHaveBeenCalled();
    expect(out).toContain(en.shell.loadErrorTitle);
    // the header still names the section, and the page draws none of the template's controls
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.appTemplates.title}</h1>`));
    expect(out).not.toContain(en.admin.appTemplates.detail.withdraw);
  });

  it("a 422 NOT_SUPPORTED says the feature is off, under the page's header, and offers no controls", async () => {
    route({ "v1/admin/app-templates/atpl_board": failure(422, "NOT_SUPPORTED") });
    const out = html(en, await page());
    expect(out).toContain(en.admin.appTemplates.notAvailable);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.appTemplates.title}</h1>`));
    expect(out.indexOf(en.admin.appTemplates.notAvailable)).toBeGreaterThan(out.indexOf("</header>"));
    expect(out).toMatch(/role="status"/);
    expect(out).not.toContain("<input");
    expect(out).not.toContain("<button");
  });

  it("a failed usage read still renders the template with the usage error", async () => {
    route({ "v1/admin/app-templates/atpl_board/usage": failure(500) });
    const out = html(en, await page());
    expect(out).toContain(`>${en.admin.appTemplates.detail.withdraw}<`);
    expect(out).toContain(en.admin.appTemplates.detail.usageError);
  });
});

describe("editing the details", () => {
  const mount = (template: AdminAppTemplateDetailDto, m: Messages) =>
    html(m, createElement(AppTemplateDetail, { template, usage: USAGE, csrfToken: "csrf" }));
  const props = (template = detail(BOARD)) => ({ template, usage: USAGE, csrfToken: "csrf" });
  const button = (tree: unknown, text: string) => els(tree).find((e) => e.type === Button && textOf(e) === text)!;

  it.each(locales)("the category options are the known ones in catalog order; an unknown stored one comes first, raw (%s)", (_l, m) => {
    const known = Object.entries(m.admin.appTemplates.category).map(([value, label]) => ({ value, label }));
    expect(known).toHaveLength(9);
    expect(appTemplateCategoryOptions(m, "content")).toEqual(known);
    expect(appTemplateCategoryOptions(m, "mystery")).toEqual([{ value: "mystery", label: "mystery" }, ...known]);
  });

  it.each(locales)("a custom template offers both entries and says that saving content makes a new version (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const out = mount(detail(BOARD), m);
    expect(buttonTag(out, t.editDetailsButton)).toBeDefined();
    expect(out).toMatch(new RegExp(`<a[^>]*href="/admin/templates/apps/atpl_board/edit"[^>]*><svg[^>]*>.*?</svg>${t.editContent}</a>`));
    expect(out).toContain(t.editContentHint);
    expect(out).toContain(`>${t.archive}<`);
    expect(buttonTag(out, t.archive)).toContain("bg-down");
    expect(out).not.toContain(m.admin.templates.detail.builtInNotice);
    expect(out).not.toContain('role="note"');
  });

  it.each(locales)("a built-in template has its note and both entries, but no archive (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const out = mount(detail(BUILT_IN), m);
    // the offer's hint is the panel's description; the note is a second sentence, so it is the body's first line, above the facts
    const panel = out.split("<section").find((x) => x.includes(`>${m.admin.templates.detail.detailsTitle}</h2>`))!;
    expect(panel).toContain(`<p class="text-caption text-muted">${t.enabledHint}</p>`);
    expect(panel).toContain(`<p class="px-5 py-4 text-body text-muted">${m.admin.templates.detail.builtInNotice}</p>`);
    expect(panel.indexOf(t.enabledHint)).toBeLessThan(panel.indexOf(m.admin.templates.detail.builtInNotice));
    expect(panel.indexOf(m.admin.templates.detail.builtInNotice)).toBeLessThan(panel.indexOf("<dl"));
    expect(out).toContain(m.admin.templates.detail.builtInNotice);
    expect(out).toContain(`>${t.editDetailsButton}<`);
    expect(out).toContain('href="/admin/templates/apps/atpl_http_cache/edit"');
    expect(out).not.toContain(`>${t.archive}<`);
  });

  it.each(locales)("an archived template shows its notice and offers neither entry (%s)", (_l, m) => {
    const t = m.admin.appTemplates.detail;
    const out = mount(detail(ARCHIVED), m);
    expect(out).toMatch(new RegExp(`role="note"[^]*?${m.admin.templates.detail.archivedNotice}`));
    expect(out).not.toContain(t.editDetailsButton);
    expect(out).not.toContain(t.editContent);
    expect(out).not.toContain('href="/admin/templates/apps/atpl_old/edit"');
  });

  it("the button opens the dialog with bounded fields and the 9 categories", () => {
    const t = en.admin.appTemplates.detail;
    const { tree, sets } = callHooks(AppTemplateDetail, props(), en);
    (button(tree, t.editDetailsButton).props.onClick as () => void)();
    expect(sets).toContainEqual([3, true]);
    expect(sets).toEqual(expect.arrayContaining([[4, "Board"], [5, "A team board"], [6, "collaboration"]]));
    const all = els(tree);
    expect(all.some((e) => e.props.id === "app-template-details-hint" && textOf(e) === t.detailsHint)).toBe(true);
    expect(all.find((e) => e.props.id === "app-template-name")!.props.maxLength).toBe(80);
    expect(all.find((e) => e.props.id === "app-template-description")!.props.maxLength).toBe(500);
    const select = all.find((e) => e.props.id === "app-template-category")!;
    expect(select.type).toBe(NativeSelect);
    expect(select.props.value).toBe("collaboration");
    expect(els(select.props.children).filter((e) => e.type === "option")).toHaveLength(9);
  });

  it("save PATCHes name, description and category, then refreshes, says so and closes", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree, sets } = callHooks(AppTemplateDetail, props(), en);
    await (button(tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "details", "PATCH", "/api/admin/app-templates/atpl_board", {
      name: "Board",
      description: "A team board",
      category: "collaboration",
    });
    expect(sets).toContainEqual([1, { ok: true, text: en.admin.appTemplates.detail.saved }]);
    expect(sets).toContainEqual([3, false]);
  });

  it("a template without a description sends null; a name of spaces cannot be saved", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree } = callHooks(AppTemplateDetail, props(detail(BUILT_IN)), en);
    await (button(tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    await vi.waitFor(() => expect(keyedSend).toHaveBeenCalledTimes(1));
    expect(keyedSend.mock.calls[0]![5]).toEqual({ name: "Http cache", description: null, category: "web" });
    const blank = callHooks(AppTemplateDetail, props(detail({ ...BOARD, name: "   " })), en);
    expect(button(blank.tree, en.admin.templates.detail.save).props.disabled).toBe(true);
  });

  it.each(locales)("a refusal keeps the dialog open with the reason's sentence and refreshes nothing (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" });
    const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
    await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text: m.admin.appTemplates.reasons.template_archived }]));
    expect(sets).not.toContainEqual([3, false]);
    expect(refresh).not.toHaveBeenCalled();
  });

  const detailsDialog = (tree: unknown) =>
    els(tree).find((e) => e.type === DialogContent && els(e.props.children).some((c) => c.props.id === "app-template-name"))!;

  it.each([
    ["template_archived, en", en, { ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" }, en.admin.appTemplates.reasons.template_archived],
    ["template_archived, it", itMsgs, { ok: false, code: "RESOURCE_LOCKED", reason: "template_archived" }, itMsgs.admin.appTemplates.reasons.template_archived],
    ["network failure, en", en, { ok: false, code: "" }, errorMessage(en, "")],
  ] as const)("a refused save (%s) shows its alert inside the dialog, before the footer, and keeps it open", async (_l, m, refusal, text) => {
    keyedSend.mockResolvedValue(refusal);
    const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
    await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text }]));
    expect(sets).not.toContainEqual([3, false]);
    const open = callHooks(AppTemplateDetail, props(), m, { 1: { ok: false, text }, 3: true });
    const inside = els(detailsDialog(open.tree).props.children);
    const alert = inside.findIndex((e) => e.props.role === "alert" && textOf(e) === text);
    expect(alert).toBeGreaterThanOrEqual(0);
    expect(alert).toBeLessThan(inside.findIndex((e) => e.type === DialogFooter));
  });

  it("no alert in the dialog without a refusal; closing or reopening clears an old one", () => {
    const t = en.admin.appTemplates.detail;
    const ok = callHooks(AppTemplateDetail, props(), en, { 1: { ok: true, text: t.saved }, 3: true });
    expect(els(detailsDialog(ok.tree).props.children).some((e) => e.props.role === "alert")).toBe(false);
    const refused = { 1: { ok: false, text: "No" }, 3: true };
    const reopen = callHooks(AppTemplateDetail, props(), en, refused);
    (button(reopen.tree, t.editDetailsButton).props.onClick as () => void)();
    expect(reopen.sets).toContainEqual([1, null]);
    const cancel = callHooks(AppTemplateDetail, props(), en, refused);
    (button(cancel.tree, en.common.cancel).props.onClick as () => void)();
    expect(cancel.sets).toEqual(expect.arrayContaining([[3, false], [1, null]]));
    const outside = callHooks(AppTemplateDetail, props(), en, refused);
    (els(outside.tree).find((e) => e.type === Dialog && e.props.open === true)!.props.onOpenChange as (o: boolean) => void)(false);
    expect(outside.sets).toEqual(expect.arrayContaining([[3, false], [1, null]]));
  });

  it.each([
    ["line1\r\nline2\tend", "line1 line2 end"],
    ["\r\n\n\t", null],
    ["soft\u000bbreak\u000cpage\u0085next", "soft break page next"],
  ])("a description %j is sent as %j", async (description, sent) => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree } = callHooks(AppTemplateDetail, props(), en, { 5: description });
    await (button(tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    expect(keyedSend.mock.calls[0]![5]).toEqual({ name: "Board", description: sent, category: "collaboration" });
  });

  it("a pasted tab or line break in the name is sent as one space", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    const { tree } = callHooks(AppTemplateDetail, props(), en, { 4: " Board\tTeam\n" });
    await (button(tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
    expect(keyedSend.mock.calls[0]![5]).toMatchObject({ name: "Board Team" });
  });

  describe("the slug (issue #350)", () => {
    const slugField = (tree: unknown) => els(tree).find((e) => e.props.id === "app-template-slug");

    it.each(locales)("a template that is not built-in has a slug field with its current slug and a hint (%s)", (_l, m) => {
      const t = m.admin.appTemplates.detail;
      const { tree, sets } = callHooks(AppTemplateDetail, props(), m);
      const field = slugField(tree)!;
      expect(field.type).toBe(Input);
      expect(field.props.value).toBe("board");
      expect(field.props.maxLength).toBe(48);
      const row = fieldOf(tree, "app-template-slug")!;
      expect(row.props.label).toBe(t.slug);
      expect(row.props.help).toBe(t.slugHint);
      expect(row.props.helpId).toBe("app-template-slug-hint");
      expect(row.props.error).toBeUndefined();
      expect(field.props["aria-describedby"]).toBe("app-template-slug-hint");
      (button(tree, t.editDetailsButton).props.onClick as () => void)();
      expect(sets).toContainEqual([7, "board"]);
    });

    it.each(locales)("a built-in template has no slug field, and its dialog sends none (%s)", async (_l, m) => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const { tree } = callHooks(AppTemplateDetail, props(detail(BUILT_IN)), m, { 7: "http-cache-two" });
      expect(slugField(tree)).toBeUndefined();
      expect(fieldOf(tree, "app-template-slug")).toBeUndefined();
      expect(els(tree).some((e) => e.props.htmlFor === "app-template-slug" || e.props.id === "app-template-slug-hint")).toBe(false);
      await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      expect(keyedSend.mock.calls[0]![5]).toEqual({ name: "Http cache", description: null, category: "web" });
    });

    it("typing sets the slug; a changed slug is sent with the other fields, an unchanged one is not", async () => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const typed = callHooks(AppTemplateDetail, props(), en);
      (slugField(typed.tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "board-two" } });
      expect(typed.sets).toContainEqual([7, "board-two"]);
      const changed = callHooks(AppTemplateDetail, props(), en, { 7: "board-two" });
      await (button(changed.tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      expect(keyedSend.mock.calls[0]![5]).toEqual({ name: "Board", description: "A team board", category: "collaboration", slug: "board-two" });
      keyedSend.mockClear();
      const same = callHooks(AppTemplateDetail, props(), en, { 7: "board" });
      await (button(same.tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      expect(keyedSend.mock.calls[0]![5]).toEqual({ name: "Board", description: "A team board", category: "collaboration" });
    });

    it.each(locales)("a slug of a built-in or out of the pattern cannot be saved, and the dialog says why (%s)", (_l, m) => {
      const save = (slug: string) => {
        const { tree } = callHooks(AppTemplateDetail, props(), m, { 7: slug });
        return { disabled: button(tree, m.admin.templates.detail.save).props.disabled, field: slugField(tree)!, tree };
      };
      expect(save("board-two").disabled).toBe(false);
      expect(save("board").disabled).toBe(false);
      for (const slug of ["valkey", "mariadb", "postgresql", "http-cache", "worker-storage", "wordpress-mariadb"]) {
        const reserved = save(slug);
        expect(reserved.disabled, slug).toBe(true);
        expect(reserved.field.props["aria-invalid"], slug).toBe(true);
        // the reserved slug's sentence takes the help's place, as a live region, and the field points at it alone
        const row = fieldOf(reserved.tree, "app-template-slug")!;
        const error = row.props.error as ReactElement<Record<string, unknown>>;
        expect(textOf(error), slug).toBe(m.admin.appTemplates.reasons.slug_taken);
        expect(error.props.role, slug).toBe("alert");
        expect(reserved.field.props["aria-describedby"], slug).toBe("app-template-slug-error");
        expect(row.props.errorId, slug).toBe("app-template-slug-error");
      }
      for (const slug of ["", "B", "Board", "1board", "board_two", "a"]) {
        const invalid = save(slug);
        expect(invalid.disabled, slug).toBe(true);
        expect(invalid.field.props["aria-invalid"], slug).toBe(true);
        // a pattern the slug breaks repeats the rule in the error colour, in the help's place, with no alert
        expect(fieldOf(invalid.tree, "app-template-slug")!.props.error, slug).toBe(m.admin.appTemplates.detail.slugHint);
      }
      expect(fieldOf(save("board-two").tree, "app-template-slug")!.props.error).toBeUndefined();
      expect(els(save("board-two").tree).some((e) => e.props.role === "alert")).toBe(false);
    });

    it.each(locales)("a refusal for a slug another template holds shows its sentence in the dialog (%s)", async (_l, m) => {
      keyedSend.mockResolvedValue({ ok: false, code: "ALREADY_EXISTS", reason: "slug_taken" });
      const { tree, sets } = callHooks(AppTemplateDetail, props(), m, { 7: "board-two" });
      await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text: m.admin.appTemplates.reasons.slug_taken }]));
      expect(sets).not.toContainEqual([3, false]);
    });
  });

  describe("an archived template changes its slug and nothing else (issue #350)", () => {
    const archived = () => props(detail(ARCHIVED)); // its slug is "old"
    const slugDialog = (tree: unknown) =>
      els(tree).find((e) => e.type === DialogContent && els(e.props.children).some((c) => c.props.id === "app-template-slug"))!;
    const slugField = (tree: unknown) => els(slugDialog(tree).props.children).find((e) => e.props.id === "app-template-slug")!;
    const other = ["app-template-name", "app-template-description", "app-template-category"];

    it.each(locales)("the page offers the slug change, and neither the details nor the content entry (%s)", (_l, m) => {
      const t = m.admin.appTemplates.detail;
      const out = mount(detail(ARCHIVED), m);
      expect(out).toContain(`>${t.editSlug}<`);
      expect(out).not.toContain(t.editDetailsButton);
      expect(out).not.toContain(t.editContent);
      expect(out).not.toContain('href="/admin/templates/apps/atpl_old/edit"');
      expect(out).not.toContain(`>${t.archive}<`);
    });

    it.each(locales)("the button opens a dialog with the slug field and none of the other fields (%s)", (_l, m) => {
      const t = m.admin.appTemplates.detail;
      const { tree, sets } = callHooks(AppTemplateDetail, archived(), m);
      (button(tree, t.editSlug).props.onClick as () => void)();
      expect(sets).toEqual(expect.arrayContaining([[3, true], [1, null], [7, "old"]]));

      const open = callHooks(AppTemplateDetail, archived(), m, { 3: true });
      const dialog = slugDialog(open.tree);
      expect(slugField(open.tree).props.value).toBe("old");
      expect(textOf(els(dialog.props.children).find((e) => e.type === DialogTitle))).toBe(t.editSlug);
      expect(els(dialog.props.children).some((e) => textOf(e) === t.slugOnlyHint)).toBe(true);
      for (const id of other) expect(els(dialog.props.children).some((e) => e.props.id === id || e.props.htmlFor === id), id).toBe(false);
      expect(els(dialog.props.children).some((e) => textOf(e) === t.detailsHint)).toBe(false);
    });

    it.each(locales)("saving sends the slug alone, with no name, description or category (%s)", async (_l, m) => {
      keyedSend.mockResolvedValue({ ok: true, data: {} });
      const { tree, sets } = callHooks(AppTemplateDetail, archived(), m, { 3: true, 7: "old-two" });
      await (button(tree, m.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      expect(keyedSend.mock.calls).toHaveLength(1);
      expect(keyedSend.mock.calls[0]![3]).toBe("PATCH");
      expect(keyedSend.mock.calls[0]![4]).toBe("/api/admin/app-templates/atpl_old");
      expect(keyedSend.mock.calls[0]![5]).toEqual({ slug: "old-two" });
      await vi.waitFor(() => expect(sets).toContainEqual([3, false]));
    });

    it.each(locales)("nothing to save while the slug is unchanged, and a built-in's slug or one out of the pattern is refused (%s)", (_l, m) => {
      const saveDisabled = (slug: string) =>
        button(callHooks(AppTemplateDetail, archived(), m, { 3: true, 7: slug }).tree, m.admin.templates.detail.save).props.disabled;
      expect(saveDisabled("old-two")).toBe(false);
      for (const slug of ["old", "valkey", "postgresql", "", "Old", "o", "old_two"]) expect(saveDisabled(slug), slug).toBe(true);
      const { tree } = callHooks(AppTemplateDetail, archived(), m, { 3: true, 7: "mariadb" });
      expect(textOf(fieldOf(slugDialog(tree).props.children, "app-template-slug")!.props.error)).toBe(m.admin.appTemplates.reasons.slug_taken);
    });

    it("a refusal of the slug shows its sentence in the dialog and keeps it open", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "ALREADY_EXISTS", reason: "slug_taken" });
      const { tree, sets } = callHooks(AppTemplateDetail, archived(), en, { 3: true, 7: "board" });
      await (button(tree, en.admin.templates.detail.save).props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(sets).toContainEqual([1, { ok: false, text: en.admin.appTemplates.reasons.slug_taken }]));
      expect(sets).not.toContainEqual([3, false]);
    });

    it("a live template offers the details entry, not the slug-only one, and a built-in still has no slug field", () => {
      const t = en.admin.appTemplates.detail;
      expect(mount(detail(BOARD), en)).not.toContain(`>${t.editSlug}<`);
      expect(mount(detail(BUILT_IN), en)).not.toContain(`>${t.editSlug}<`);
      const { tree } = callHooks(AppTemplateDetail, props(detail(BUILT_IN)), en, { 3: true });
      expect(els(tree).some((e) => e.props.id === "app-template-slug")).toBe(false);
    });
  });

  it.each(locales)("the details panel lists the slug, the category (an unknown one raw), the default version and the installations (%s)", async (locale, m) => {
    getRequestLocale.mockResolvedValue(locale);
    const t = m.admin.appTemplates;
    const facts = async () => {
      const out = html(m, await AdminAppTemplatePage({ params: Promise.resolve({ templateId: "atpl_board" }) }));
      return out.split(`>${m.admin.templates.detail.detailsTitle}<`)[1]!.split("</section>")[0]!;
    };
    const known = await facts();
    expect(known).toContain(`>${t.col.category}<`);
    expect(known).toContain(`>${t.category.collaboration}<`);
    expect(known).toContain(`>${t.detail.slug}<`);
    expect(known).toMatch(/class="[^"]*font-mono[^"]*">board</);
    expect(known).toContain(`>${t.col.version}<`);
    expect(known).toContain(">v2<");
    expect(known).toContain(`>${t.col.installations}<`);
    route({ "v1/admin/app-templates/atpl_board": envelope(detail({ ...BOARD, category: "mystery", defaultVersionId: null, defaultVersionNumber: null })) });
    const unknown = await facts();
    expect(unknown).toContain(">mystery<");
    expect(unknown).toContain(`>${t.noVersion}<`);
  });
});

describe("appTemplateRefusalText", () => {
  it.each(locales)("has its own sentence for every APP_STACK_REASONS member (%s)", (_l, m) => {
    const generic = errorMessage(m, "VALIDATION_ERROR");
    for (const reason of APP_STACK_REASONS) {
      const text = appTemplateRefusalText(m, "VALIDATION_ERROR", reason);
      expect(text).toBe(m.admin.appTemplates.reasons[reason]);
      expect(text).not.toBe(generic);
      expect(text).not.toBe("");
    }
  });
});

describe("isStoredVersionRefusal", () => {
  it("is true for a validation error whose first detail carries a stack reason, whatever line it names", () => {
    for (const reason of APP_STACK_REASONS) {
      expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason, field: "services.web.image" })).toBe(true);
      expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason, field: "source" })).toBe(true);
      expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason })).toBe(true);
    }
  });

  it("is false for the answers the same request can get that are not about the stored version", () => {
    // INVALID_DEFAULT: the chosen version is not a version of this template.
    expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason: "unknown_version", field: "defaultVersionId" })).toBe(false);
    // The body's own schema (zod codes), the proxy's and the framework's answers with no detail.
    expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason: "invalid_type", field: "enabled" })).toBe(false);
    expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason: "invalid_type", field: "templateId" })).toBe(false);
    expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR" })).toBe(false);
    expect(isStoredVersionRefusal({ code: "" })).toBe(false);
    // Another code, even with a stack reason; and the version the administrator chose that does not exist.
    expect(isStoredVersionRefusal({ code: "NOT_SUPPORTED", reason: "STACK_UNSUPPORTED_FEATURE" })).toBe(false);
    expect(isStoredVersionRefusal({ code: "VALIDATION_ERROR", reason: "STACK_IMAGE_NOT_ALLOWED", field: "defaultVersionId" })).toBe(false);
  });
});

describe("sidebar", () => {
  it("still has exactly one templates entry, also on an application template page", () => {
    for (const path of ["/admin/templates", "/admin/templates/apps/atpl_board"]) {
      pathname = path;
      for (const m of [en, itMsgs]) {
        const out = renderToStaticMarkup(wrap(m, createElement(SidebarNav)));
        const hrefs = [...out.matchAll(/href="([^"]+)"/g)].map((x) => x[1]!);
        expect(hrefs.filter((h) => h.startsWith("/admin/templates"))).toEqual(["/admin/templates"]);
        expect(out).not.toContain(m.admin.appTemplates.tabs.apps);
      }
    }
    expect(format(en.admin.appTemplates.versionLabel, { n: 2 })).toBe("v2");
  });
});
