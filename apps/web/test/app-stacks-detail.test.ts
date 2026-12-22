import { inOneRequest } from "./request-cache";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_STACK_BUSY_STATUSES,
  UpdateAppStackDomainInputSchema,
  appRoutePasswordProblem,
  generateAppRoutePassword,
  type AppStackBackupsDto,
  type AppStackDeploymentDto,
  type AppStackDetailDto,
  type AppStackDomainDto,
  type AppStackLinkDto,
  type AppStackLinksDto,
  type AppStackTaskDto,
  type AppStackTasksDto,
  type AppStackTaskRunDto,
  type AppStackTaskSchedule,
} from "@hosting-panel/contracts";

const loc = vi.hoisted(() => ({ value: "en" as "en" | "it" }));
const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn() }));
const fetchUpstream = vi.hoisted(() => vi.fn());
const keyedSend = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("react", async (importOriginal) => (await import("./request-cache")).requestScopedReact(importOriginal));
vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf" }) }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => loc.value }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => router,
  usePathname: () => "/apps/stk_a1",
}));
// Radix renders its content through a portal, which static markup skips: a stand-in that honours `open`.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? children : null),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { RowActionsItem } from "@/components/ui/row-actions";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Panel } from "@/components/ui/panel";
import { TableRow } from "@/components/ui/table";
import { menusOf } from "./menu-helpers";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import AppStackPage from "./app-stack-pages";
import AppStackLayout from "@/app/(customer)/apps/[stackId]/layout";
import AppStackOverviewPage, { generateMetadata as overviewTitle } from "@/app/(customer)/apps/[stackId]/page";
import AppStackLogsPage, { generateMetadata as logsTitle } from "@/app/(customer)/apps/[stackId]/logs/page";
import AppStackDomainsPage, { generateMetadata as domainsTitle } from "@/app/(customer)/apps/[stackId]/domains/page";
import AppStackDataPage, { generateMetadata as dataTitle } from "@/app/(customer)/apps/[stackId]/data/page";
import AppStackTasksPage, { generateMetadata as tasksTitle } from "@/app/(customer)/apps/[stackId]/tasks/page";
import AppStackSettingsPage, { generateMetadata as settingsTitle } from "@/app/(customer)/apps/[stackId]/settings/page";
import {
  AppStackComponents,
  AppStackData,
  AppStackHistory,
  AppStackResources,
  AppStackSettings,
} from "@/components/app-stacks/app-stack-sections";
import { AppStackBackups } from "@/components/app-stacks/app-stack-backups";
import { AppStackSecrets } from "@/components/app-stacks/app-stack-secrets";
import { appStackRefusalText } from "@/components/app-stacks/app-stack-view";
import { APP_STACK_LOG_TAIL, AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { AppStackDomains } from "@/components/app-stacks/app-stack-domains";
import { AppStackDomainOptions, buildDomainOptions } from "@/components/app-stacks/app-stack-domain-options";
import { AppStackLinks } from "@/components/app-stacks/app-stack-links";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { RoutePasswordSuggest } from "@/components/app-stacks/route-password-suggest";
import { AppStackProgress } from "@/components/app-stacks/app-stack-progress";
import { AppStackOperation } from "@/components/app-stacks/app-stack-operation";
import { AppStackTasks, appStackTaskScheduleOf, appStackTaskScheduleText } from "@/components/app-stacks/app-stack-tasks";
import { formatTime } from "@/components/shared/local-time";

const NOW = "2026-11-22T10:00:00.000Z";
const ORG = "org_a1";
const BASE = "/api/bff/orgs/org_a1/app-stacks/stk_a1";
const UP = "v1/organizations/org_a1/app-stacks/stk_a1";
const PLANTED = "S3cr3t-planted";
const visit = { organizationId: ORG, organizationName: "Customer A", expiresAt: NOW };
const context = (over: Record<string, unknown> = {}) => ({
  session: { csrfToken: "csrf", user: { name: "Someone" } },
  orgId: ORG,
  loadError: false,
  capabilities: { applicationStacksAvailable: true },
  support: null,
  ...over,
});

const MIB = 2 ** 20;
const DETAIL: AppStackDetailDto = {
  id: "stk_a1",
  name: "team-notes",
  status: "degraded",
  templateId: "atpl_notes",
  templateName: "Notes",
  templateVersionNumber: 2,
  componentCount: 2,
  unhealthyCount: 1,
  primaryHostname: "notes.example.test",
  updatedAt: NOW,
  templateVersionId: "atv_notes_2",
  createdAt: NOW,
  activeOperationId: null,
  platformWork: null,
  allowedActions: ["stack.deploy", "stack.stop", "stack.restart", "stack.upgrade", "stack.rollback", "stack.delete", "stack.backup", "stack.restore"],
  outcomeUnknown: false,
  olderSettings: false,
  isDatabase: false,
  readsAddress: false,
  can: { update: true, control: true },
  revisionNumber: 3,
  installed: null,
  components: [
    { key: "web", health: "healthy", healthObservedAt: NOW, dependsOn: ["cache"], ingress: true, cpuMilli: 500, memoryBytes: String(256 * MIB) },
    { key: "cache", health: "unhealthy", healthObservedAt: null, dependsOn: [], ingress: false, cpuMilli: 250, memoryBytes: String(128 * MIB) },
  ],
  parameters: [
    { key: "SITE_TITLE", label: "Site title", value: "Team notes" },
    { key: "MAX_USERS", label: "Max users", value: 25 },
  ],
  secretParameters: [
    { key: "ADMIN_PASSWORD", label: "Admin password", required: true, isSet: true, version: 2, setAt: NOW, value: PLANTED } as never,
    { key: "MAIL_KEY", label: "Mail key", required: false, isSet: false, version: null, setAt: null },
  ],
  volumes: [{ key: "notes", status: "present", retentionPolicy: "retain" }],
  ingress: [{ componentKey: "web", port: 8080 }],
  pathTargets: [{ componentKey: "web", port: 8080 }],
  routesPending: false,
  cpuMilli: 750,
  memoryBytes: String(384 * MIB),
  upgrade: null,
  rollback: null,
};
const DEPLOYMENTS: AppStackDeploymentDto[] = [
  { id: "sdep_2", operationId: "op_2", kind: "stack.upgrade", revisionNumber: 3, status: "failed", problem: "STACK_HEALTH_TIMEOUT", startedAt: NOW, endedAt: NOW },
  { id: "sdep_1", operationId: "op_1", kind: "stack.deploy", revisionNumber: 1, status: "succeeded", problem: null, startedAt: NOW, endedAt: null },
];
const DOMAIN: AppStackDomainDto = {
  id: "sdom_1",
  hostname: "notes.example.test",
  componentKey: "web",
  port: 8080,
  status: "active",
  certificateStatus: "active",
  certificateProblem: null,
  certificateExpiresAt: "2027-02-20T10:00:00.000Z",
  checkedAt: NOW,
  redirectToDomainId: null,
  compression: false,
  protection: null,
  pathRoutes: [],
  removing: false,
  isPrimary: true,
};
const BACKUPS: AppStackBackupsDto = {
  backups: [
    {
      id: "sbak_0123456789abcdef01234567",
      kind: "manual",
      status: "succeeded",
      problem: null,
      sizeBytes: 5 * MIB,
      volumeKeys: ["notes"],
      copies: [{ priority: 1, status: "succeeded", problem: null }],
      startedAt: NOW,
      finishedAt: NOW,
      restore: null,
      restorable: true,
      incompleteData: false,
      lacksCurrentData: false,
    },
  ],
  unavailableReason: null,
  goBackTo: null,
};
const LINK: AppStackLinkDto = {
  id: "slnk_1",
  state: "active",
  createdAt: NOW,
  databaseStackId: "stk_db1",
  databaseName: "orders-db",
  databaseKind: "Database MariaDB",
  applicationStackId: "stk_a1",
  applicationName: "team-notes",
  connection: { host: "stk-db1-0123456789abcdef0123456789", port: 3306, database: "orders", user: "orders_app" },
};
const LINKS: AppStackLinksDto = {
  stackId: "stk_a1",
  role: "application",
  connection: null,
  links: [LINK],
  candidates: [
    { stackId: "stk_db2", name: "cache", kind: "Archivio Valkey" },
    { stackId: "stk_db3", name: "reports-db", kind: "Database PostgreSQL" },
  ],
  limit: 4,
  acceptsLinks: true,
};
const DATABASE_LINKS: AppStackLinksDto = { stackId: "stk_db1", role: "database", connection: LINK.connection, links: [LINK], candidates: [], limit: 8, acceptsLinks: false };

const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const html = (node: ReactNode, m: Messages = en) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));
const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const fail = (status: number, code: string) => ({ ok: false, status, error: { error: { code } } });
const answer = (byPath: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (p: string) => byPath[p] ?? fail(404, "NOT_FOUND"));
const reads = () => fetchUpstream.mock.calls.map(([p]) => String(p));
const page = async () => html(await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) }), loc.value === "en" ? en : itMsgs);
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
/**
 * Calls a client component once with stand-in hooks; `state` presets useState slots by index, `refs` keeps useRef slots across calls (a re-render).
 * `deps` holds the dependency list each effect was given (undefined: it asked for none), in the order of `effects`.
 */
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages = en, state: Record<number, unknown> = {}, refs: Array<{ current: unknown }> = []) {
  let s = 0;
  let r = 0;
  const sets: Array<[number, unknown]> = [];
  const effects: Array<() => unknown> = [];
  const deps: Array<readonly unknown[] | undefined> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => (refs[r++] ??= { current: v }),
    useEffect: (f: () => unknown, d?: readonly unknown[]) => void (effects.push(f), deps.push(d)),
    useContext: () => ctx,
  };
  try {
    return { out: C(props), sets, effects, deps };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node as El).props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
/** A button by its text, or a row-menu item by its text (its `onSelect` stands for the click). */
const buttons = (tree: unknown, text: string): El[] =>
  els(tree)
    .filter((e) => (e.type === Button || e.type === RowActionsItem) && textOf(e) === text)
    .map((e) => (e.type === RowActionsItem ? ({ ...e, props: { ...e.props, onClick: e.props.onSelect } } as El) : e));
const byId = (tree: unknown, id: string) => els(tree).find((e) => e.props.id === id);
const submit = (tree: unknown) => (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
/** The "Suggest a password" part of a form, and the click on one of its buttons. */
const suggestionOf = (tree: unknown) => els(tree).find((e) => e.type === RoutePasswordSuggest);
const clickOn = (tree: unknown, text: string) => buttons(tree, text)[0]!.props.onClick as () => unknown;
/** A button of the markup by its text, past the icon it now starts with; `disabled` asks for the one that is off. */
const btn = (label: string, disabled = false) => new RegExp(`<button[^>]*${disabled ? '\\sdisabled=""[^>]*' : ""}>(?:<svg[^>]*>(?:(?!</svg>).)*</svg>)?${label}<`);
/** The client components of a page that hold a row menu. */
const MENU_PARTS: unknown[] = [AppStackDomains, AppStackSecrets, AppStackBackups, AppStackLinks, AppStackTasks];
/** Every row-menu item of the page tree (a closed menu draws none in static markup): its text and whether it is off. */
const menuOf = (tree: unknown, m: Messages = en) =>
  els(tree)
    .filter((e) => MENU_PARTS.includes(e.type))
    .flatMap((e) => els(callHooks(e.type as (p: unknown) => ReactNode, e.props, m).out).filter((i) => i.type === RowActionsItem))
    .map((i) => ({ label: textOf(i), disabled: Boolean(i.props.disabled) }));
const pageTree = () => AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
const h2s = (h: string) => [...h.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((x) => x[1]);

beforeEach(() => {
  vi.clearAllMocks();
  loc.value = "en";
  mockData.getCustomerContext.mockResolvedValue(context());
  answer({
    [UP]: ok(DETAIL),
    [`${UP}/deployments?limit=20`]: ok(DEPLOYMENTS),
    [`${UP}/domains`]: ok([DOMAIN]),
    [`${UP}/backups`]: ok(BACKUPS),
    [`${UP}/backup-schedule`]: ok({ enabled: true, lastSkip: { night: "2026-11-20", reason: "no_space" }, canChange: true }),
    [`${UP}/links`]: ok(LINKS),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("detail page", () => {
  it("a foreign or deleted application is the not-found page; 500 → load error; NOT_SUPPORTED → notice", async () => {
    answer({});
    await expect(page()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(reads()).toEqual([UP]);

    answer({ [UP]: fail(500, "INTERNAL") });
    expect(await page()).toContain(en.shell.loadErrorTitle);
    expect(await page()).toMatch(new RegExp(`<h1[^>]*>${en.apps.list.title}</h1>`));
    answer({ [UP]: fail(422, "NOT_SUPPORTED") });
    const off = await page();
    expect(off).toContain(en.apps.unavailable.off);
    expect(off).toMatch(new RegExp(`<h1[^>]*>${en.apps.list.title}</h1>`));
  });

  it("with the flag off, in a support visit or without an organisation it reads no application", async () => {
    for (const [over, text] of [
      [{ capabilities: {} }, en.apps.unavailable.off],
      [{ support: visit }, en.apps.unavailable.support],
      [{ orgId: null }, en.shell.loadErrorTitle],
    ] as const) {
      mockData.getCustomerContext.mockResolvedValue(context(over));
      const out = await page();
      expect(out).toContain(text);
      // the failed read and the notices share the one header of the applications list
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(out).toMatch(new RegExp(`<h1[^>]*>${"support" in over ? en.apps.nav : en.apps.list.title}</h1>`));
    }
    expect(reads()).toEqual([]);
  });

  it("a failed session read is the load error, not the «off» notice, and reads no application", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ loadError: true, orgId: null, capabilities: null }));
    const h = await page();
    expect(h).toContain(en.shell.loadErrorTitle);
    expect(h).toMatch(new RegExp(`<h1[^>]*>${en.apps.list.title}</h1>`));
    expect(h).not.toContain(en.apps.unavailable.off);
    expect(reads()).toEqual([]);
  });

  it("an id that is not one path segment is not found and nothing is read", async () => {
    for (const stackId of ["..", ".", "a/b", "stk_a1%2F.."]) {
      await expect(AppStackPage({ params: Promise.resolve({ stackId }) }), stackId).rejects.toThrow("NEXT_NOT_FOUND");
    }
    expect(reads()).toEqual([]);
  });

  it("the delete button is offered only while a delete may be queued", async () => {
    const open = btn(en.apps.delete.open, true);
    expect(await page()).not.toMatch(open);
    answer({ [UP]: ok({ ...DETAIL, status: "deleting", allowedActions: [] }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    expect(await page()).toMatch(open);
    // The list decides, not the status: a degraded application held by an operation offers no delete.
    answer({ [UP]: ok({ ...DETAIL, allowedActions: [] }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    expect(await page()).toMatch(open);
  });

  it("an application being removed offers no change of its private values, connections or addresses, and shows them all (#381)", async () => {
    let items: string[] = [];
    const writes = (h: string) => ({
      secret: items.includes(en.apps.secrets.replace),
      disconnect: items.includes(en.apps.links.disconnect),
      connect: h.includes('id="app-link-database"'),
      options: items.includes(en.apps.domains.options.open),
      remove: items.includes(en.apps.domains.remove),
      add: h.includes('id="app-domain-hostname"'),
    });
    const read = async (status: AppStackDetailDto["status"]) => {
      answer({
        [UP]: ok({ ...DETAIL, status }),
        [`${UP}/deployments?limit=20`]: ok([]),
        [`${UP}/domains`]: ok([DOMAIN]),
        [`${UP}/links`]: ok(LINKS),
      });
      const tree = await pageTree();
      items = menuOf(tree).map((i) => i.label);
      return html(tree);
    };
    const all = { secret: true, disconnect: true, connect: true, options: true, remove: true, add: true };
    const none = { secret: false, disconnect: false, connect: false, options: false, remove: false, add: false };
    expect(writes(await read("running"))).toEqual(all);
    for (const status of ["deleting", "delete_failed"] as const) {
      const h = await read(status);
      expect(writes(h), status).toEqual(none);
      // What exists stays readable: the private value, the connection and its database, the address.
      expect(h, status).toContain("Admin password");
      expect(h, status).toContain(LINK.databaseName);
      expect(h, status).toContain(DOMAIN.hostname);
      // «Check now» only reads the address (app.read, and the API refuses it in no state): it stays, as it does for a reader.
      expect(items.includes(en.apps.domains.check), status).toBe(true);
    }
    // A caller who may not change the application sees none either, as before.
    answer({ [UP]: ok({ ...DETAIL, can: { update: false, control: true } }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([DOMAIN]), [`${UP}/links`]: ok(LINKS) });
    const readOnly = await pageTree();
    items = menuOf(readOnly).map((i) => i.label);
    expect(writes(html(readOnly))).toEqual(none);
  });

  it("the page tells the addresses panel the status it shows, so a stopped application that reads its address offers no change of it (#380)", async () => {
    const other: AppStackDomainDto = { ...DOMAIN, id: "sdom_2", hostname: "notes2.example.test", isPrimary: false };
    const P = en.apps.domains.primary;
    const read = async (status: AppStackDetailDto["status"], readsAddress: boolean) => {
      answer({
        [UP]: ok({ ...DETAIL, status, readsAddress }),
        [`${UP}/deployments?limit=20`]: ok([]),
        [`${UP}/domains`]: ok([DOMAIN, other]),
        [`${UP}/links`]: ok(LINKS),
      });
      const tree = await pageTree();
      return { shown: els(tree).find((e) => e.type === AppStackDomains)!.props.status, h: html(tree), items: menuOf(tree).map((i) => i.label) };
    };
    const stopped = await read("stopped", true);
    expect(stopped.shown).toBe("stopped");
    expect(stopped.h).toContain(P.startFirst);
    expect(stopped.items).not.toContain(P.make);
    const running = await read("running", true);
    expect(running.shown).toBe("running");
    expect(running.h).not.toContain(P.startFirst);
    expect(running.items).toContain(P.make);
    // Stopped, but the application does not read its address: nothing of it is said.
    const plain = await read("stopped", false);
    expect(plain.h).not.toContain(P.startFirst);
    expect(plain.items).not.toContain(P.make);
  });

  it("issue #106: a crashed application reads «Non riuscita» and offers restart, never a start the API refuses", async () => {
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      // What the API answers for a component that crashed: shown failed, the stored running's actions.
      answer({ [UP]: ok({ ...DETAIL, status: "failed" }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      const h = await page();
      expect(h).toContain(m.apps.status.failed);
      // An action the state does not allow is not drawn, as on a site's Overview.
      expect(h).not.toContain(`</svg>${m.apps.actions.start}</button>`);
      expect(h).toContain(`</svg>${m.apps.actions.restart}</button>`);
      expect(h).not.toMatch(btn(m.apps.actions.restart, true));
      expect(h).not.toContain(m.apps.detail.unknownBody);
    }
  });

  it("issue #106: «to be verified» from a stale reading says the state could not be read, not that an outcome is unknown", async () => {
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      answer({ [UP]: ok({ ...DETAIL, status: "unknown" }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      const stale = await page();
      expect(stale).toContain(m.apps.detail.staleBody);
      expect(stale).not.toContain(m.apps.detail.unknownBody);
      // The badge too: no recent reading, never «outcome to be verified».
      expect(stale).toContain(`>${m.apps.detail.staleBadge}<`);
      expect(stale).not.toContain(m.apps.status.unknown);
      answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      const doubt = await page();
      // No operation holds the application any more: the panel stopped checking (issue #212).
      expect(doubt).toContain(m.apps.detail.unconfirmedBody);
      expect(doubt).not.toContain(m.apps.detail.unknownBody);
      expect(doubt).not.toContain(m.apps.detail.staleBody);
      expect(doubt).toContain(`>${m.apps.status.unknown}<`);
      expect(doubt).not.toContain(m.apps.detail.staleBadge);
    }
    for (const m of [en, itMsgs]) {
      expect(m.apps.detail.staleBody).not.toBe(m.apps.detail.unknownBody);
      expect(m.apps.detail.staleBadge).not.toBe(m.apps.status.unknown);
    }
  });

  it("issue #212: while an operation still holds the application the page says it is not known yet; after the panel gave up it says what to do", async () => {
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      const routes = { [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) };
      answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true, activeOperationId: "op_parked" }), ...routes });
      const checking = await page();
      expect(checking).toContain(m.apps.detail.unknownBody);
      expect(checking).not.toContain(m.apps.detail.unconfirmedBody);
      answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true, activeOperationId: null }), ...routes });
      const gaveUp = await page();
      expect(gaveUp).toContain(m.apps.detail.unconfirmedBody);
      expect(gaveUp).not.toContain(m.apps.detail.unknownBody);
      // The reading that went stale is another text again, with or without an operation.
      answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: false, activeOperationId: null }), ...routes });
      const stale = await page();
      expect(stale).toContain(m.apps.detail.staleBody);
      expect(stale).not.toContain(m.apps.detail.unconfirmedBody);
      expect(stale).not.toContain(m.apps.detail.unknownBody);
      // It names the actions (a reader without the buttons is not told to press them) and promises no repeat.
      expect(m.apps.detail.unconfirmedBody).not.toBe(m.apps.detail.unknownBody);
    }
    expect(en.apps.detail.unconfirmedBody).toMatch(/nothing is repeated automatically/i);
    expect(en.apps.detail.unconfirmedBody).toMatch(/start, restart or stop/i);
    expect(en.apps.detail.unconfirmedBody).not.toMatch(/button|below|press/i);
    expect(itMsgs.apps.detail.unconfirmedBody).not.toMatch(/pulsant|sotto|premi/i);
  });

  it("issue #106: the backups section follows the list, not the status shown", async () => {
    const disabled = (label: string) => btn(label, true);
    const routes = { [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: ok(LINKS) };
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      const t = m.apps.backups;
      // A stale reading shows unknown while the stored running takes a backup and a restore.
      answer({ [UP]: ok({ ...DETAIL, status: "unknown" }), ...routes });
      const staleTree = await pageTree();
      const stale = html(staleTree, m);
      expect(stale).toContain(`>${t.create}<`);
      expect(stale).not.toMatch(disabled(t.create));
      expect(menuOf(staleTree, m).find((i) => i.label === t.restore)?.disabled).toBe(false);
      // An operation of the customer holds the application: the list is empty, and the line says it is busy.
      answer({ [UP]: ok({ ...DETAIL, status: "running", activeOperationId: "op_1", allowedActions: [] }), ...routes });
      const heldTree = await pageTree();
      const held = html(heldTree, m);
      expect(held).toMatch(disabled(t.create));
      expect(menuOf(heldTree, m).find((i) => i.label === t.restore)?.disabled).toBe(true);
      expect(held).toContain(t.busy);
    }
  });

  it("issue #106: a task run that waits is followed while every listed action stays offered, with no busy line", async () => {
    const disabled = (label: string) => btn(label, true);
    const routes = { [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: ok(LINKS) };
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      // The run waits under a lock of its own (ADR-0042): the detail names it and lists what the stored running allows.
      answer({ [UP]: ok({ ...DETAIL, status: "running", activeOperationId: "op_9" }), ...routes });
      const tree = await pageTree();
      const h = html(tree, m);
      expect(h).toContain(m.apps.progress.title.deploy);
      for (const label of [m.apps.actions.stop, m.apps.actions.restart, m.apps.actions.reinstall, m.apps.backups.create, m.apps.delete.open]) {
        expect(h, label).toContain(`>${label}<`);
        expect(h, label).not.toMatch(disabled(label));
      }
      expect(menuOf(tree, m).find((i) => i.label === m.apps.backups.restore)?.disabled).toBe(false);
      expect(h).not.toContain(m.apps.backups.busy);
      expect(h).not.toContain(m.apps.backups.notAllowed);
    }
  });

  it("issue #106: a detail without the list (an API older than the page) renders with every action off", async () => {
    const disabled = (label: string) => btn(label, true);
    const { allowedActions: _, ...older } = DETAIL;
    answer({ [UP]: ok(older), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: ok(LINKS) });
    const tree = await pageTree();
    const h = html(tree);
    expect(h).toMatch(/<h1[^>]*>team-notes<\/h1>/);
    for (const label of [en.apps.actions.start, en.apps.actions.stop, en.apps.actions.restart, en.apps.actions.reinstall]) {
      expect(h, label).not.toContain(`</svg>${label}</button>`);
    }
    for (const label of [en.apps.backups.create, en.apps.delete.open]) {
      expect(h, label).toMatch(disabled(label));
    }
    expect(menuOf(tree).find((i) => i.label === en.apps.backups.restore)?.disabled).toBe(true);
    expect(h).toContain(en.apps.backups.notAllowed);
  });

  it("the backups section shows the nightly switch as the API read it, with the last skipped night, and none when that read failed", async () => {
    const t = en.apps.backups.schedule;
    const h = await page();
    expect(h).toContain(t.label);
    expect(h).toMatch(/id="app-backup-schedule"[^>]*role="switch"[^>]*aria-checked="true"/);
    expect(h).toContain(format(t.on, { kept: 3 }));
    expect(h).toContain(format(t.lastSkip, { night: "November 20, 2026", reason: t.skip.no_space }));
    answer({
      [UP]: ok(DETAIL),
      [`${UP}/deployments?limit=20`]: ok(DEPLOYMENTS),
      [`${UP}/domains`]: ok([DOMAIN]),
      [`${UP}/backups`]: ok(BACKUPS),
      [`${UP}/links`]: ok(LINKS),
    });
    const without = await page();
    expect(without).not.toContain(t.label);
    expect(without).toMatch(btn(en.apps.backups.create));
  });

  it("reads the application, its history, its addresses, its backups and its databases and renders every section in order", async () => {
    const h = await page();
    // The application once for every page; the links for the overview and the data page, which both show them.
    expect(reads()).toEqual([
      UP,
      `${UP}/links`,
      `${UP}/domains`,
      `${UP}/backups`,
      `${UP}/backup-schedule`,
      `${UP}/links`,
      `v1/organizations/${ORG}/managed-services`,
      `${UP}/managed-services`,
      `${UP}/deployments?limit=20`,
      `${UP}/tasks`,
      `${UP}/replicas`,
    ]);
    expect(h).toMatch(/<h1[^>]*>team-notes<\/h1>/);
    expect(h).toContain(en.apps.status.degraded);
    expect(h).toContain(format(en.apps.detail.versionLine, { name: "Notes", n: 2 }));
    expect(h).toContain(format(en.apps.detail.releaseLine, { n: 3 }));
    const s = en.apps.detail.section;
    expect(h2s(h)).toEqual([
      s.status,
      s.components,
      s.links,
      s.resources,
      s.domains,
      s.data,
      en.apps.secrets.title,
      s.backups,
      s.managedServices,
      s.tasks,
      s.history,
      s.settings,
      s.ha,
      s.danger,
      s.logs,
    ]);
    expect(h).toContain("orders-db");
    for (const id of [...h.matchAll(/aria-labelledby="([^"]+)"/g)].map((x) => x[1])) expect(h).toContain(`id="${id}"`);
    // the backups section: its explanation once, the button, one row with a restore button, no address of a route
    expect(h.split(en.apps.backups.intro)).toHaveLength(2);
    expect(h).toMatch(btn(en.apps.backups.create));
    expect(menuOf(await pageTree()).map((i) => i.label)).toContain(en.apps.backups.restore);
    expect(h).toContain(en.apps.backups.kind.manual);
    expect(h).toContain(en.apps.delete.open);
    expect(h).toContain("notes.example.test");
    expect(h).toContain(en.apps.history.kind.upgrade);
    expect(h).not.toContain(PLANTED);
    expect(h).not.toMatch(/\/ports|\/backups|\/git/);
    expect(h).not.toContain(en.apps.status.unknown);
  });

  it("a degraded application names the unhealthy component in words, row by row", async () => {
    const h = await page();
    expect(h).toContain(format(en.apps.components.summary, { healthy: 1, total: 2 }));
    expect(h).toMatch(new RegExp(`web</span><span[^>]*>(?:<span[^>]*></span>)?${en.apps.health.healthy}<`));
    expect(h).toMatch(new RegExp(`cache</span><span[^>]*>(?:<span[^>]*></span>)?${en.apps.health.unhealthy}<`));
  });

  it("unknown reads «Esito da verificare» and never «Non riuscita»; a draft explains what to do", async () => {
    loc.value = "it";
    answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    const h = await page();
    expect(h).toContain("Esito da verificare");
    expect(h).toContain(itMsgs.apps.detail.unconfirmedBody);
    expect(h).not.toContain(itMsgs.apps.status.failed);
    expect(h).not.toContain(itMsgs.apps.detail.draftBody);

    answer({ [UP]: ok({ ...DETAIL, status: "draft", revisionNumber: null }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    const d = await page();
    expect(d).toContain(itMsgs.apps.detail.draftBody);
    expect(d).toContain(itMsgs.apps.actions.install);
    expect(d).not.toContain(itMsgs.apps.detail.releaseLine.replace(" {n}", ""));
  });

  it("an application made from the built-in WordPress template says it sends no mail; one made from another template does not (#176)", async () => {
    const wordpress = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "wordpress-mariadb")!;
    const others = [...APP_BUILT_IN_TEMPLATES.filter((t) => t !== wordpress).map((t) => t.templateId), "atpl_notes", "atpl_wordpress_copy"];
    const reads = (templateId: string) =>
      answer({ [UP]: ok({ ...DETAIL, templateId }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    for (const [l, m] of [
      ["en", en],
      ["it", itMsgs],
    ] as const) {
      loc.value = l;
      reads(wordpress.templateId);
      const h = await page();
      expect(h, `${l}: the note`).toContain(m.apps.detail.wordpressMail);
      expect(h.split(m.apps.detail.wordpressMail), `${l}: once`).toHaveLength(2);
      // The note sits with the application's name and state, before the sections.
      expect(h.indexOf(m.apps.detail.wordpressMail), l).toBeLessThan(h.indexOf(m.apps.detail.section.components));
      for (const templateId of others) {
        reads(templateId);
        expect(await page(), `${l}: ${templateId}`).not.toContain(m.apps.detail.wordpressMail);
      }
    }
  });

  it("the page of an application made from the built-in WordPress template asks for its first address behind a password; one from another template does not (#51)", async () => {
    const wordpress = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "wordpress-mariadb")!;
    const others = [...APP_BUILT_IN_TEMPLATES.filter((t) => t !== wordpress).map((t) => t.templateId), "atpl_notes", "atpl_wordpress_copy"];
    const reads = (templateId: string) =>
      answer({ [UP]: ok({ ...DETAIL, templateId }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    for (const [l, m] of [
      ["en", en],
      ["it", itMsgs],
    ] as const) {
      loc.value = l;
      reads(wordpress.templateId);
      const h = await page();
      expect(h, l).toContain(m.apps.domains.firstRun.why);
      expect(h, l).toContain('id="app-domain-add-protect"');
      for (const templateId of others) {
        reads(templateId);
        const other = await page();
        expect(other, `${l}: ${templateId}`).not.toContain(m.apps.domains.firstRun.why);
        expect(other, `${l}: ${templateId}`).not.toContain("app-domain-add-protect");
      }
    }
  });

  it("the page tells the list of addresses whether the template reads the address, from its detail (#46)", async () => {
    loc.value = "en";
    for (const readsAddress of [true, false]) {
      answer({
        [UP]: ok({ ...DETAIL, readsAddress }),
        [`${UP}/deployments?limit=20`]: ok([]),
        [`${UP}/domains`]: ok([DOMAIN, { ...DOMAIN, id: "sdom_9", hostname: "other.example.test", isPrimary: false }]),
      });
      const h = await page();
      expect(h.includes(en.apps.domains.primary.hint), String(readsAddress)).toBe(readsAddress);
      expect(h.includes(en.apps.domains.primary.badge), String(readsAddress)).toBe(readsAddress);
    }
  });

  it("a failed history, address, backup or database read shows the section error and the page still renders", async () => {
    answer({ [UP]: ok(DETAIL) });
    const h = await page();
    expect(h.split(en.apps.detail.sectionError)).toHaveLength(6);
    expect(h2s(h)).toContain(en.apps.detail.section.links);
    expect(h).not.toContain(en.apps.backups.create);
    expect(h).toContain(en.apps.detail.section.danger);
  });

  it("an address whose saved options are not published yet says so on the page", async () => {
    const shown = [{ ...DOMAIN, protection: { username: "guest" } }];
    answer({ [UP]: ok({ ...DETAIL, routesPending: true }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok(shown) });
    expect(await page()).toContain(en.apps.domains.options.summary.pending);
    answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok(shown) });
    const published = await page();
    expect(published).toContain(en.apps.domains.options.summary.protected);
    expect(published).not.toContain(en.apps.domains.options.summary.pending);
  });

  it("a change that failed once its components were created: the page names the version installed and the one that was not", async () => {
    const failed: AppStackDetailDto = { ...DETAIL, status: "failed", installed: { revisionNumber: 1, templateVersionNumber: 1 } };
    for (const m of [en, itMsgs]) {
      loc.value = m === en ? "en" : "it";
      answer({ [UP]: ok(failed), [`${UP}/deployments?limit=20`]: ok(DEPLOYMENTS), [`${UP}/domains`]: ok([DOMAIN]) });
      const h = await page();
      expect(h).toContain(format(m.apps.detail.versionLine, { name: "Notes", n: 1 }));
      expect(h).toContain(format(m.apps.detail.releaseLine, { n: 1 }));
      expect(h).toContain(format(m.apps.detail.notInstalledLine, { version: 2, release: 3 }));
      expect(h).not.toContain(format(m.apps.detail.versionLine, { name: "Notes", n: 2 }));
    }
    // While a change runs, the page names what is installed and says nothing failed.
    loc.value = "en";
    answer({ [UP]: ok({ ...failed, status: "updating", activeOperationId: "op_8" }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    const busy = await page();
    expect(busy).toContain(format(en.apps.detail.versionLine, { name: "Notes", n: 1 }));
    expect(busy).not.toContain(format(en.apps.detail.notInstalledLine, { version: 2, release: 3 }));
    // With what is installed being the current version, there is nothing to say.
    answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    expect(await page()).not.toContain(format(en.apps.detail.notInstalledLine, { version: 2, release: 3 }));
  });

  it("the line about a version that was not installed follows the status, not the open operation (#205)", async () => {
    const line = format(en.apps.detail.notInstalledLine, { version: 2, release: 3 });
    const after = { ...DETAIL, installed: { revisionNumber: 1, templateVersionNumber: 1 } };
    const shows = async (overrides: Partial<AppStackDetailDto>) => {
      answer({ [UP]: ok({ ...after, ...overrides }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      return (await page()).includes(line);
    };
    loc.value = "en";
    // A run of a task, a backup or a restore holds an operation and changes no version: the line stays.
    expect(await shows({ status: "running", activeOperationId: "op_task" })).toBe(true);
    expect(await shows({ status: "degraded", activeOperationId: "op_backup" })).toBe(true);
    expect(await shows({ status: "stopped", activeOperationId: "op_restore" })).toBe(true);
    expect(await shows({ status: "failed", activeOperationId: null })).toBe(true);
    // A change in progress hides it, whichever status it is in, and with the operation not named as well.
    for (const status of APP_STACK_BUSY_STATUSES) {
      expect(await shows({ status, activeOperationId: "op_change" }), status).toBe(false);
      expect(await shows({ status, activeOperationId: null }), `${status} without an operation`).toBe(false);
    }
    // A change whose outcome is in doubt keeps the stack in `unknown`, with the operation still open.
    expect(await shows({ status: "unknown", outcomeUnknown: true, activeOperationId: "op_change" })).toBe(false);
    expect(await shows({ status: "unknown", outcomeUnknown: true, activeOperationId: null })).toBe(false);
    // `unknown` only because the components could not be read lately: no change, so the line stays.
    expect(await shows({ status: "unknown", outcomeUnknown: false, activeOperationId: null })).toBe(true);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: an application that runs settings of an earlier version says so, and says to reinstall it (#172)", async (locale, m) => {
    loc.value = locale;
    const shown = async (overrides: Partial<AppStackDetailDto>) => {
      answer({ [UP]: ok({ ...DETAIL, ...overrides }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      return page();
    };
    const older = await shown({ olderSettings: true, status: "running" });
    expect(older.split(m.apps.detail.olderSettings)).toHaveLength(2);
    // It points at the button the page has, by its own name.
    expect(m.apps.detail.olderSettings).toContain(m.apps.actions.reinstall);
    expect(older).toContain(`>${m.apps.actions.reinstall}<`);
    // The line sits before the actions, with the other notices of the head of the page.
    expect(older.indexOf(m.apps.detail.olderSettings)).toBeLessThan(older.indexOf(`>${m.apps.actions.reinstall}<`));
    // No engine name, label or id comes with it.
    expect(older).not.toMatch(/io\.hostingpanel|body_?version|bodyCurrent|body_current/i);

    expect(await shown({ olderSettings: false, status: "running" })).not.toContain(m.apps.detail.olderSettings);
    expect(await shown({ olderSettings: true, status: "stopped" })).toContain(m.apps.detail.olderSettings);
    expect(await shown({ olderSettings: true, status: "degraded" })).toContain(m.apps.detail.olderSettings);
    // A failed delete can only be deleted again: the page does not ask for a Reinstall it cannot do.
    expect(await shown({ olderSettings: true, status: "delete_failed" })).not.toContain(m.apps.detail.olderSettings);
  });

  it("the line about older settings is not shown while a change runs, nor while its outcome is in doubt (#172)", async () => {
    loc.value = "en";
    const shows = async (overrides: Partial<AppStackDetailDto>) => {
      answer({ [UP]: ok({ ...DETAIL, olderSettings: true, ...overrides }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
      return (await page()).includes(en.apps.detail.olderSettings);
    };
    for (const status of APP_STACK_BUSY_STATUSES) {
      expect(await shows({ status, activeOperationId: "op_change" }), status).toBe(false);
      expect(await shows({ status, activeOperationId: null }), `${status} without an operation`).toBe(false);
    }
    expect(await shows({ status: "unknown", outcomeUnknown: true, activeOperationId: "op_change" })).toBe(false);
    expect(await shows({ status: "unknown", outcomeUnknown: true, activeOperationId: null })).toBe(false);
    // A run of a task, a backup or a restore changes no container of the application: the line stays.
    expect(await shows({ status: "running", activeOperationId: "op_task" })).toBe(true);
    // `unknown` only because the components could not be read lately: nothing changes, so the line stays.
    expect(await shows({ status: "unknown", outcomeUnknown: false, activeOperationId: null })).toBe(true);
  });

  it("an operation in progress is followed on the page", async () => {
    answer({ [UP]: ok({ ...DETAIL, status: "deploying", activeOperationId: "op_7" }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    expect(await page()).toContain(en.apps.progress.title.deploy);
    expect(await page()).not.toContain(en.apps.detail.platformWork.backups_cleanup);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: work of the platform on the application says what it is, with nothing to follow", async (locale, m) => {
    loc.value = locale;
    answer({ [UP]: ok({ ...DETAIL, platformWork: "backups_cleanup" }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });
    const h = await page();
    expect(h.split(m.apps.detail.platformWork.backups_cleanup)).toHaveLength(2);
    expect(h).not.toContain(m.apps.progress.title.prune);
    // Whatever the work is (the clean-up, or an administrator reading a backup, issue #61), it is no operation of the
    // customer's: no progress panel, not even the one a kind the page does not know falls back to ("Installation").
    expect(h).not.toContain(m.apps.progress.title.deploy);
    expect(h).not.toMatch(/op_|stack\.prune|stack\.download|org_platform/);
  });
});

describe("sections", () => {
  it.each([
    ["en", en, /\b1 components\b/, "1 of 1 component is working"],
    ["it", itMsgs, /\b1 componenti\b/, "1 di 1 componente funziona"],
  ] as const)("%s: one component is counted in the singular (#108)", (_n, m, plural, singular) => {
    const h = html(AppStackComponents({ components: [{ ...DETAIL.components[0]! }], m, locale: m === en ? "en" : "it" }), m);
    expect(h).toContain(singular);
    expect(h).not.toMatch(plural);
  });

  it("components: health exactly as given, last check, dependencies, web, resources", () => {
    const unknown = [{ ...DETAIL.components[0]!, health: "unknown" as const }];
    expect(html(AppStackComponents({ components: unknown, m: itMsgs, locale: "it" }), itMsgs)).toContain("Non verificato");
    const h = html(AppStackComponents({ components: DETAIL.components, m: en, locale: "en" }));
    expect(h).toContain(`<time dateTime="${NOW}">`);
    expect(h).toContain(format(en.apps.components.lastCheck, { time: "" }).trim());
    expect(h).toContain(en.apps.components.neverChecked);
    expect(h).toContain(format(en.apps.components.dependsOn, { list: "cache" }));
    expect(h).toContain(en.apps.components.noDependencies);
    expect(h.split(en.apps.components.web)).toHaveLength(2);
    expect(h).toContain(format(en.apps.components.resources, { cpu: "0.5 vCPU", memory: "256 MiB" }));
  });

  it("settings show the public values only; none → the empty line", () => {
    const h = html(AppStackSettings({ parameters: DETAIL.parameters, m: en }));
    expect(h).toMatch(/<dt[^>]*>Site title<\/dt><dd[^>]*>Team notes<\/dd>/);
    expect(h).toMatch(/<dt[^>]*>Max users<\/dt><dd[^>]*>25<\/dd>/);
    expect(html(AppStackSettings({ parameters: [], m: en }))).toContain(en.apps.settings.none);
  });

  it("data: a word per status and the keep note; none → the empty line", () => {
    const h = html(AppStackData({ volumes: DETAIL.volumes, m: en }));
    expect(h).toContain("notes");
    expect(h).toContain(en.apps.data.status.present);
    expect(h).toContain(en.apps.data.keptNote);
    const none = html(AppStackData({ volumes: [], m: en }));
    for (const t of [en.apps.data.none, en.apps.data.keptNote]) expect(none).toContain(t);
  });

  it("resources: the total and one line per component", () => {
    const h = html(AppStackResources({ cpuMilli: 750, memoryBytes: String(384 * MIB), components: DETAIL.components, m: en, locale: "en" }));
    expect(h).toContain(format(en.apps.resources.total, { cpu: "0.75 vCPU", memory: "384 MiB" }));
    expect(h).toContain(format(en.apps.components.resources, { cpu: "0.25 vCPU", memory: "128 MiB" }));
  });

  it("resources: the Italian console writes the decimal comma, in the total and on each component line (#340)", () => {
    const h = html(
      AppStackResources({ cpuMilli: 750, memoryBytes: String(1536 * MIB), components: DETAIL.components, m: itMsgs, locale: "it" }),
    );
    expect(h).toContain(format(itMsgs.apps.resources.total, { cpu: "0,75 vCPU", memory: "1,5 GiB" }));
    expect(h).toContain(format(itMsgs.apps.components.resources, { cpu: "0,25 vCPU", memory: "128 MiB" }));
    expect(h).not.toContain("0.75");
    expect(h).not.toContain("0.25");
  });

  it("history: kind, status, release and the reason in words; null → section error; empty → the empty line", () => {
    const h = html(AppStackHistory({ deployments: DEPLOYMENTS, m: en, locale: "en" }));
    for (const t of [
      en.apps.history.kind.upgrade,
      en.apps.history.status.failed,
      format(en.apps.detail.releaseLine, { n: 3 }),
      en.apps.reasons.STACK_HEALTH_TIMEOUT,
      en.apps.history.kind.deploy,
      en.apps.history.status.succeeded,
    ])
      expect(h).toContain(t);
    expect(h).not.toContain("STACK_HEALTH_TIMEOUT");
    expect(html(AppStackHistory({ deployments: null, m: en, locale: "en" }))).toContain(en.apps.detail.sectionError);
    expect(html(AppStackHistory({ deployments: [], m: en, locale: "en" }))).toContain(en.apps.history.empty);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("history: an outcome to be verified never reads as failed; the generic failure line is for a failed entry only (%s)", (locale, m) => {
    const base = DEPLOYMENTS[1]!;
    const unknown: AppStackDeploymentDto[] = [
      { ...base, id: "sdep_3", status: "unknown", problem: "OPERATION_AMBIGUOUS" },
      { ...base, id: "sdep_4", status: "unknown", problem: "OPERATION_INTERRUPTED" },
    ];
    const h = html(AppStackHistory({ deployments: unknown, m, locale }), m);
    expect(h).toContain(m.apps.history.status.unknown);
    expect(h).toContain(m.apps.codes.OPERATION_AMBIGUOUS);
    expect(h).not.toContain(m.apps.history.problemGeneric);
    expect(h).not.toContain("text-down");
    const failed = html(AppStackHistory({ deployments: [{ ...unknown[1]!, status: "failed" }], m, locale }), m);
    expect(failed).toMatch(new RegExp(`class="text-down">${m.apps.history.problemGeneric}<`));
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("history: a recreation of one component has its own words, and a missing software says who to contact (#352, %s)", (locale, m) => {
    const recreated: AppStackDeploymentDto = { ...DEPLOYMENTS[1]!, id: "sdep_6", kind: "stack.recreate_component", status: "failed", problem: "STACK_IMAGE_MISSING" };
    const h = html(AppStackHistory({ deployments: [recreated], m, locale }), m);
    expect(h).toContain(m.apps.history.kind.recreate_component);
    expect(h).toContain(m.apps.reasons.STACK_IMAGE_MISSING);
    expect(h).not.toContain("undefined");
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("history: an operation the panel closed because its outcome could not be read says to check before trying again (issue #183, %s)", (locale, m) => {
    const closed: AppStackDeploymentDto = { ...DEPLOYMENTS[1]!, id: "sdep_5", status: "failed", problem: "OPERATION_AMBIGUOUS" };
    const h = html(AppStackHistory({ deployments: [closed], m, locale }), m);
    expect(h).toContain(m.apps.history.unconfirmed);
    // Not the answer to a request ("reload the page shortly"): reloading changes nothing once the operation is closed.
    expect(h).not.toContain(m.apps.codes.OPERATION_AMBIGUOUS);
    expect(h).not.toContain(m.apps.history.problemGeneric);
  });

  const UNFINISHED = {
    en: {
      STACK_NAMESPACE_CONFLICT: "Something else on this server is using a name this application needs",
      STACK_IMAGE_DIGEST_MISMATCH: "The software downloaded for this application is not the one that was approved",
      STACK_PLAN_HASH_MISMATCH: "The settings of this application did not reach the server intact",
      STACK_SAFETY_REFUSED: "This server refused the change for its own safety checks",
    },
    it: {
      STACK_NAMESPACE_CONFLICT: "Qualcos'altro su questo server sta usando un nome di cui l'applicazione ha bisogno",
      STACK_IMAGE_DIGEST_MISMATCH: "Il software scaricato per questa applicazione non è quello che era stato approvato",
      STACK_PLAN_HASH_MISMATCH: "Le impostazioni di questa applicazione non sono arrivate integre al server",
      STACK_SAFETY_REFUSED: "Questo server ha rifiutato la modifica per i propri controlli di sicurezza",
    },
  } as const;
  const UNFINISHED_TAIL = {
    en: ", so the delete did not finish. The application may already be stopped or unreachable. Contact the server administrator: once it is fixed, asking for the delete again finishes it.",
    it: ", quindi l'eliminazione non è stata completata. L'applicazione potrebbe essere già ferma o irraggiungibile. Contatta l'amministratore del server: una volta risolto, chiedere di nuovo l'eliminazione la completa.",
  } as const;

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)(
    "history: a failed delete refused by the server reads as unfinished, never as 'this action was not done'; any other action keeps its sentence (#325, %s)",
    (locale, m) => {
      const base = DEPLOYMENTS[1]!;
      const reasons = m.apps.reasons as Record<string, string>;
      for (const [problem, cause] of Object.entries(UNFINISHED[locale])) {
        const del = html(AppStackHistory({ deployments: [{ ...base, id: "sdep_6", kind: "stack.delete", revisionNumber: null, status: "failed", problem }], m, locale }), m);
        expect(del, problem).toContain(`class="text-down">${cause}${UNFINISHED_TAIL[locale]}<`);
        expect(del, problem).not.toContain(reasons[problem]!);
        // A refused upgrade did nothing: it keeps the sentence that says so.
        const upgrade = html(AppStackHistory({ deployments: [{ ...base, id: "sdep_7", kind: "stack.upgrade", status: "failed", problem }], m, locale }), m);
        expect(upgrade, problem).toContain(reasons[problem]!);
        expect(upgrade, problem).not.toContain(UNFINISHED_TAIL[locale]);
      }
      // A busy refusal already carries the delete line of its own, and a reason of another kind is not reworded.
      const busy = html(AppStackHistory({ deployments: [{ ...base, id: "sdep_8", kind: "stack.delete", revisionNumber: null, status: "failed", problem: "STACK_BUSY" }], m, locale }), m);
      expect(busy).toContain(reasons.STACK_BUSY!);
      const health = html(AppStackHistory({ deployments: [{ ...base, id: "sdep_9", kind: "stack.delete", revisionNumber: null, status: "failed", problem: "STACK_HEALTH_TIMEOUT" }], m, locale }), m);
      expect(health).toContain(reasons.STACK_HEALTH_TIMEOUT!);
    },
  );
});

describe("times on the server (#108)", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: every time the server renders is in UTC and says so, so the browser's first render reads the same", (locale, m) => {
    const secrets = { orgId: ORG, stackId: "stk_a1", csrfToken: "csrf", secrets: DETAIL.secretParameters, canUpdate: true };
    const pages = [
      html(AppStackHistory({ deployments: DEPLOYMENTS, m, locale }), m),
      html(AppStackComponents({ components: DETAIL.components, m, locale }), m),
      html(createElement(AppStackSecrets, secrets), m),
    ];
    for (const h of pages) {
      const times = [...h.matchAll(/<time dateTime="([^"]*)">([^<]*)<\/time>/g)];
      expect(times.length).toBeGreaterThan(0);
      for (const [, , text] of times) expect(text).toMatch(/\bUTC\b/);
    }
  });
});

describe("private values", () => {
  const props = { orgId: ORG, stackId: "stk_a1", csrfToken: "csrf", secrets: DETAIL.secretParameters, canUpdate: true };

  it("rows say set or not set, offer Replace or Set, and never render a value", () => {
    const h = html(createElement(AppStackSecrets, props));
    expect(h).toContain(en.apps.secrets.title);
    for (const t of [en.apps.secrets.set, en.apps.secrets.unset, en.apps.secrets.required]) expect(h).toContain(t);
    // One menu per row, named after it: a set value is replaced, one not set yet is set.
    const menus = menusOf(callHooks(AppStackSecrets, props, en).out);
    expect(menus).toHaveLength(DETAIL.secretParameters.length);
    expect(menus.find((m) => m.label === format(en.apps.secrets.actionsFor, { label: "Admin password" }))!.items.map((i) => i.label)).toEqual([en.apps.secrets.replace]);
    expect(menus.flatMap((m) => m.items.map((i) => i.label))).toContain(en.apps.secrets.setNow);
    expect(h).toContain(`<time dateTime="${NOW}">`);
    expect(h).not.toContain(PLANTED);
    expect(h).not.toMatch(/type="password"/);
  });

  it("a caller who may not update the application reads which values are set and has no button, field or form to change one (#217)", () => {
    // The replace dialog is open in the state given: a caller without the right must not get it either.
    const read = callHooks(AppStackSecrets, { ...props, canUpdate: false }, en, { 0: "ADMIN_PASSWORD" }).out;
    expect(menusOf(read)).toHaveLength(0);
    expect(els(read).filter((e) => e.type === "form")).toHaveLength(0);
    expect(byId(read, "app-secret-value")).toBeUndefined();
    const h = html(read);
    for (const t of [en.apps.secrets.title, en.apps.secrets.set, en.apps.secrets.unset, en.apps.secrets.required, "Admin password", `<time dateTime="${NOW}">`]) expect(h).toContain(t);
    for (const t of [en.apps.secrets.replace, en.apps.secrets.colActions]) expect(h).not.toContain(t);
    // The right to update brings them back, one per row.
    const allowed = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" }).out;
    expect(menusOf(allowed)).toHaveLength(DETAIL.secretParameters.length);
    expect(byId(allowed, "app-secret-value")).toBeDefined();
  });

  it.each([
    ["en", en, "update to version 3"],
    ["it", itMsgs, "aggiornamento alla versione 3"],
  ] as const)("a value kept for the update says which version it is for, and a row of the installed version says nothing of it (issue #193, %s)", (_l, m, words) => {
    const kept = { key: "mail_password", label: "Mail password", required: true, isSet: true, version: 1, setAt: NOW, forUpgradeVersion: 3 };
    const h = html(createElement(AppStackSecrets, { ...props, secrets: [...DETAIL.secretParameters, kept] }), m);
    // One sentence, on the kept row only, and the row is replaced like any other.
    expect(h.split(words)).toHaveLength(2);
    expect(h.indexOf(words)).toBeGreaterThan(h.indexOf("Mail password"));
    const menu = menusOf(callHooks(AppStackSecrets, { ...props, secrets: [...DETAIL.secretParameters, kept] }, m).out).find((x) => x.label === format(m.apps.secrets.actionsFor, { label: "Mail password" }));
    expect(menu!.items.map((i) => i.label)).toEqual([m.apps.secrets.replace]);
    expect(h).not.toContain(PLANTED);
    expect(html(createElement(AppStackSecrets, props), m)).not.toContain(words);
  });

  it("the replace dialog is a write-only password field with its label and help", () => {
    const { out } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
    const h = html(out);
    const input = h.match(/<input[^>]*id="app-secret-value"[^>]*>/)![0];
    for (const a of [/type="password"/, /autocomplete="new-password"/i, /spellcheck="false"/i, /aria-describedby="app-secret-value-note"/])
      expect(input).toMatch(a);
    expect(input).not.toMatch(/\svalue=/);
    expect(input).toMatch(/maxLength="16384"/i);
    expect(h).toMatch(/<label[^>]*for="app-secret-value"/);
    expect(h).toContain(format(en.apps.secrets.newValue, { label: "Admin password" }));
    expect(h).toContain(`id="app-secret-value-note"`);
    expect(h).toContain(en.apps.secrets.writeOnly);
    expect(h).not.toContain(PLANTED);
  });

  it("submit reads the field, sends {parameterKey, value} to the secrets route and empties the field after the call", async () => {
    const { out, sets } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
    const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } | null };
    ref.current = { value: "n3w-V4lue" };
    keyedSend.mockImplementation(async () => {
      expect(ref.current!.value).toBe("n3w-V4lue");
      return { ok: true, data: { data: { key: "ADMIN_PASSWORD", isSet: true, version: 3, setAt: NOW, value: PLANTED } } };
    });
    await submit(out);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "secret:ADMIN_PASSWORD", "POST", `${BASE}/secrets`, {
      parameterKey: "ADMIN_PASSWORD",
      value: "n3w-V4lue",
    });
    expect(ref.current!.value).toBe("");
    expect(sets).toContainEqual([0, null]);
    expect(sets).toContainEqual([4, en.apps.secrets.replaced]);
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(JSON.stringify(sets)).not.toMatch(/n3w-V4lue|S3cr3t/);
  });

  it.each([
    ["en", en, /\breinstall/i, /keeps the password it was created with/],
    ["it", itMsgs, /reinstallazion|reinstall/i, /conserva la password con cui [èe] stato creato/],
  ] as const)(
    "%s: a database does not promise that a replaced value is used at the next reinstall, and says it keeps its password (issue #179)",
    async (_l, m, reinstall, keeps) => {
      const t = m.apps.secrets;
      const database = { ...props, database: true };
      // The note under the field is there before any replacement, only for a database.
      const open = html(callHooks(AppStackSecrets, database, m, { 0: "ADMIN_PASSWORD" }).out);
      expect(open).toContain(t.databaseNote);
      expect(open).toContain(`id="app-secret-database-note"`);
      expect(t.databaseNote).toMatch(keeps);
      expect(html(callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" }).out)).not.toContain(t.databaseNote);
      expect(html(callHooks(AppStackSecrets, { ...props, database: false }, m, { 0: "ADMIN_PASSWORD" }).out)).not.toContain(t.databaseNote);
      // After a replacement the message names the fact, not the reinstall.
      const { out, sets } = callHooks(AppStackSecrets, database, m, { 0: "ADMIN_PASSWORD" });
      (byId(out, "app-secret-value")!.props.ref as { current: unknown }).current = { value: "n3w-V4lue" };
      keyedSend.mockImplementation(async () => ({ ok: true, data: { data: { key: "ADMIN_PASSWORD", isSet: true, version: 3, setAt: NOW } } }));
      await submit(out);
      expect(sets).toContainEqual([4, t.replacedDatabase]);
      expect(sets).not.toContainEqual([4, t.replaced]);
      expect(t.replacedDatabase).toMatch(keeps);
      expect(t.replacedDatabase).not.toMatch(reinstall);
      // An ordinary application keeps its text, byte for byte.
      expect(t.replaced).toBe(
        m === en ? "Value replaced. It will be used at the next reinstall." : "Valore sostituito. Sarà usato alla prossima reinstallazione.",
      );
      const plain = callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" });
      (byId(plain.out, "app-secret-value")!.props.ref as { current: unknown }).current = { value: "n3w-V4lue" };
      await submit(plain.out);
      expect(plain.sets).toContainEqual([4, t.replaced]);
    },
  );

  describe("a password suggested for a database not installed yet (#68)", () => {
    const o = en.apps.domains.options;
    const draft = { ...props, suggest: true };
    const suggestOf = (tree: unknown) => els(tree).find((e) => e.type === RoutePasswordSuggest);
    const field = () => ({ value: "", type: "password" });

    it("the dialog of a database still to install offers it, beside the one field, for any of its private values", () => {
      const { out } = callHooks(AppStackSecrets, draft, en, { 0: "ADMIN_PASSWORD" });
      const suggest = suggestOf(out)!;
      expect(suggest.props.fieldRef).toBe(byId(out, "app-secret-value")!.props.ref);
      expect(suggest.props.id).toBe("app-secret-value");
      const h = html(out);
      expect(h).toContain(o.suggest);
      expect(h).toContain(en.apps.secrets.writeOnly);
      // Still the one write-only field: no value of its own and no state that could hold the password.
      const input = byId(out, "app-secret-value")!;
      expect(input.props.type).toBe("password");
      for (const key of ["value", "defaultValue", "onChange"]) expect(input.props, key).not.toHaveProperty(key);
    });

    it("a suggestion clears the refusal of the value it replaces", () => {
      const { out, sets } = callHooks(AppStackSecrets, draft, en, { 0: "ADMIN_PASSWORD", 2: en.apps.wizard.required });
      expect(byId(out, "app-secret-value")!.props["aria-invalid"]).toBe(true);
      (suggestOf(out)!.props.onSuggest as () => void)();
      expect(sets).toEqual([[2, null]]);
    });

    it("its buttons name the field they fill when the form names one, and keep the names they show otherwise", () => {
      const base = { id: "x", fieldRef: { current: null }, busy: false };
      for (const m of [en, itMsgs]) {
        const named = html(callHooks(RoutePasswordSuggest, { ...base, fieldLabel: "Admin password" } as never, m, { 0: true }).out);
        expect(named).toContain(`aria-label="${format(m.apps.domains.options.suggestFor, { label: "Admin password" })}"`);
        expect(named).toContain(`aria-label="${format(m.apps.domains.options.copyFor, { label: "Admin password" })}"`);
      }
      expect(html(callHooks(RoutePasswordSuggest, base as never, en, { 0: true }).out)).not.toContain("aria-label");
    });

    it("an application, and a database already installed, are offered none: a new value changes nothing in a database that exists", () => {
      for (const over of [{}, { suggest: false }, { database: true }, { database: true, suggest: false }]) {
        const { out } = callHooks(AppStackSecrets, { ...props, ...over }, en, { 0: "ADMIN_PASSWORD" });
        expect(suggestOf(out), JSON.stringify(over)).toBeUndefined();
        expect(html(out), JSON.stringify(over)).not.toContain(o.suggest);
      }
      // Nothing is offered before a value is chosen to be replaced either.
      expect(suggestOf(callHooks(AppStackSecrets, draft).out)).toBeUndefined();
    });

    it("the suggested password is written into the field, and the save reads it from there", async () => {
      const { out, sets } = callHooks(AppStackSecrets, draft, en, { 0: "ADMIN_PASSWORD" });
      const box = field();
      (byId(out, "app-secret-value")!.props.ref as { current: unknown }).current = box;
      const child = callHooks(RoutePasswordSuggest, suggestOf(out)!.props as never);
      clickOn(child.out, o.suggest)();
      expect(box.value).toHaveLength(20);
      expect(appRoutePasswordProblem(box.value, "guest")).toBeNull();
      expect(box.type).toBe("text");
      const password = box.value;
      keyedSend.mockImplementation(async () => ({ ok: true, data: { data: { key: "ADMIN_PASSWORD", isSet: true, version: 2, setAt: NOW } } }));
      await submit(out);
      expect(keyedSend).toHaveBeenCalledTimes(1);
      expect(keyedSend.mock.calls[0]![5]).toEqual({ parameterKey: "ADMIN_PASSWORD", value: password });
      expect(box.value).toBe("");
      // It lives in the field and in the request, and nowhere else.
      expect(JSON.stringify([sets, child.sets])).not.toContain(password);
    });

    it("the page offers it to a draft database only", async () => {
      const read = async (detail: unknown) => {
        answer({ [UP]: ok(detail), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/links`]: ok(DATABASE_LINKS) });
        const tree = await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
        const secrets = els(tree).find((e) => e.type === AppStackSecrets)!.props;
        return { database: secrets.database, suggest: secrets.suggest };
      };
      const never = { revisionNumber: null, installed: null } as const;
      expect(await read({ ...DETAIL, isDatabase: true, status: "draft", ...never })).toEqual({ database: false, suggest: true });
      for (const status of ["running", "degraded", "stopped"] as const)
        expect(await read({ ...DETAIL, isDatabase: true, status, installed: null }), status).toEqual({ database: true, suggest: false });
      expect(await read({ ...DETAIL, isDatabase: false, status: "draft", ...never })).toEqual({ database: false, suggest: false });
      expect(await read(DETAIL)).toEqual({ database: false, suggest: false });
    });
  });

  it("an empty field is a field error and sends nothing", async () => {
    const { out, sets } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
    (byId(out, "app-secret-value")!.props.ref as { current: unknown }).current = { value: "" };
    await submit(out);
    expect(keyedSend).not.toHaveBeenCalled();
    expect(sets).toContainEqual([2, en.apps.wizard.required]);
    const shown = html(callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD", 2: en.apps.wizard.required }).out);
    expect(shown).toMatch(/<input[^>]*aria-invalid="true"/);
    expect(shown).toContain(en.apps.wizard.required);
  });

  it("a value carrying a platform process mark is a field error that says why, and sends nothing (ADR-0041)", async () => {
    for (const m of [en, itMsgs]) {
      const { out, sets } = callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" });
      const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } | null };
      ref.current = { value: "pw HP_TASK_RUN=srun_" };
      await submit(out);
      expect(keyedSend).not.toHaveBeenCalled();
      expect(sets).toContainEqual([2, m.apps.wizard.valueReserved]);
      expect(ref.current.value).toBe("pw HP_TASK_RUN=srun_"); // kept, so the customer can correct it
    }
  });

  it("a configuration pasted as a private value keeps its PHP lines and is sent", async () => {
    const dotenv = "APP_ENV=production\nPHP_CLI_SERVER_WORKERS=4\nHP_HOME=/x\n";
    const { out, sets } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
    (byId(out, "app-secret-value")!.props.ref as { current: unknown }).current = { value: dotenv };
    keyedSend.mockResolvedValue({ ok: true, data: { data: { key: "ADMIN_PASSWORD", isSet: true, version: 3, setAt: NOW } } });
    await submit(out);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "secret:ADMIN_PASSWORD", "POST", `${BASE}/secrets`, {
      parameterKey: "ADMIN_PASSWORD",
      value: dotenv,
    });
    expect(sets).not.toContainEqual([2, en.apps.wizard.valueReserved]);
  });

  it("a status refusal says the status in words and the field keeps what was typed (issue #136)", async () => {
    const { out, sets } = callHooks(AppStackSecrets, props, itMsgs, { 0: "ADMIN_PASSWORD" });
    const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } };
    ref.current = { value: "n3w-V4lue" };
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "stopped" });
    await submit(out);
    expect(ref.current.value).toBe("n3w-V4lue");
    expect(sets).toContainEqual([3, "Non è possibile ora: l'applicazione è nello stato «Ferma»."]);
    expect(sets).not.toContainEqual([0, null]);
    expect(router.refresh).not.toHaveBeenCalled();
    expect(JSON.stringify(sets)).not.toContain("n3w-V4lue");
  });

  it.each([
    ["the application is busy", { ok: false, code: "RESOURCE_LOCKED", reason: "stopped", field: "status" }],
    ["too many requests", { ok: false, code: "RATE_LIMITED" }],
    ["a server error", { ok: false, code: "INTERNAL_ERROR" }],
    ["a lost reply", { ok: false, code: "" }],
  ])("%s: the value stays in its field and the next send carries the same value (issue #136)", async (_name, refusal) => {
    const { out } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
    const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } };
    ref.current = { value: "n3w-V4lue" };
    keyedSend.mockResolvedValueOnce(refusal).mockResolvedValueOnce({ ok: true, data: { data: { key: "ADMIN_PASSWORD", isSet: true, version: 3, setAt: NOW } } });
    await submit(out);
    expect(ref.current.value).toBe("n3w-V4lue");
    await submit(out);
    expect(keyedSend.mock.calls.map((call) => (call[5] as { value: string }).value)).toEqual(["n3w-V4lue", "n3w-V4lue"]);
    expect(ref.current.value).toBe("");
  });

  it("a refusal that names the value as its field empties it, and so does a success; a refusal of anything else does not (issue #136)", async () => {
    const send = async (answer: unknown) => {
      keyedSend.mockReset();
      keyedSend.mockResolvedValue(answer);
      const { out } = callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" });
      const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } };
      ref.current = { value: "n3w-V4lue" };
      await submit(out);
      return ref.current.value;
    };
    expect(await send({ ok: true, data: { data: {} } })).toBe("");
    expect(await send({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_long", field: "value", limit: "store" })).toBe("");
    expect(await send({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_short", field: "value" })).toBe("");
    expect(await send({ ok: false, code: "VALIDATION_ERROR", reason: "too_big", field: "value" })).toBe("");
    expect(await send({ ok: false, code: "VALIDATION_ERROR", reason: "STACK_PARAMETER_INVALID", field: "parameterKey" })).toBe("n3w-V4lue");
    expect(await send({ ok: false, code: "RESOURCE_LOCKED", reason: "stopped", field: "status" })).toBe("n3w-V4lue");
  });

  it("the replace dialog is rendered only while a value is being replaced, so closing it leaves no field behind (issue #136)", () => {
    expect(html(callHooks(AppStackSecrets, props, en, { 0: "ADMIN_PASSWORD" }).out)).toContain("app-secret-value");
    const closed = callHooks(AppStackSecrets, props, en, { 0: null });
    expect(html(closed.out)).not.toContain("app-secret-value");
    expect(byId(closed.out, "app-secret-value")).toBeUndefined();
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a value too long for the application is an error on the field that states the limit", async (_n, m) => {
    const { out, sets } = callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" });
    const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } };
    ref.current = { value: "x".repeat(5_000) };
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_long", field: "value", limit: "environment" });
    await submit(out);
    expect(ref.current.value).toBe(""); // the value itself was refused: the customer types another
    const text = format(m.apps.reasons.value_too_long, { max: 4096 });
    expect(text).toContain("4096");
    expect(text).not.toMatch(/byte|ambiente|environment|variab/i);
    expect(sets).toContainEqual([2, text]);
    expect(sets.filter(([k, v]) => k === 3 && v !== null)).toEqual([]);
    const shown = html(callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD", 2: text }).out);
    expect(shown).toMatch(/<input[^>]*aria-invalid="true"/);
    expect(shown).toContain(text);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a value shorter than six characters is an error on the field that states the minimum, and sends nothing (BUG-43)", async (_n, m) => {
    const text = format(m.apps.reasons.value_too_short, { min: 6 });
    expect(text).toContain("6");
    expect(text).not.toContain("{");
    expect(appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short")).toBe(text);
    const { out, sets } = callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" });
    const ref = byId(out, "app-secret-value")!.props.ref as { current: { value: string } | null };
    ref.current = { value: "Zq9ab" };
    await submit(out);
    expect(keyedSend).not.toHaveBeenCalled();
    expect(sets).toContainEqual([2, text]);
    expect(ref.current.value).toBe("Zq9ab"); // kept, so the customer can lengthen it
    // Six are enough; a refusal by the same reason (from an older page) is still a field error.
    ref.current = { value: "Zq9abc" };
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_short" });
    await submit(out);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(sets.filter(([k, v]) => k === 2 && v === text)).toHaveLength(2);
    expect(sets.filter(([k, v]) => k === 3 && v !== null)).toEqual([]);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a value too long for what the panel keeps is an error on the field that names no number", async (_n, m) => {
    const text = m.apps.reasons.value_too_long_store;
    for (const limit of ["store", undefined]) {
      const { out, sets } = callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD" });
      (byId(out, "app-secret-value")!.props.ref as { current: unknown }).current = { value: "é".repeat(12_289) };
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_long", field: "value", limit });
      await submit(out);
      expect(sets, String(limit)).toContainEqual([2, text]);
      expect(sets.filter(([k, v]) => k === 3 && v !== null)).toEqual([]);
    }
    expect(text).not.toMatch(/\d/);
    expect(text).not.toMatch(/byte|file|ambiente|environment|variab|secret|segret/i);
    expect(text).not.toBe(format(m.apps.reasons.value_too_long, { max: 4096 }));
    const shown = html(callHooks(AppStackSecrets, props, m, { 0: "ADMIN_PASSWORD", 2: text }).out);
    expect(shown).toMatch(/<input[^>]*aria-invalid="true"/);
    expect(shown).toContain(text);
  });
});

describe("logs", () => {
  const props = { orgId: ORG, stackId: "stk_a1", componentKeys: ["web", "cache"] };
  const lines = [
    { at: NOW, stream: "stdout" as const, text: "older line" },
    { at: null, stream: "stderr" as const, text: "<script>alert(1)</script>" },
  ];

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: the lines keep their own time format and the zone's name is said once, not on every line (#108)", (locale, m) => {
    const dated = [
      { at: NOW, stream: "stdout" as const, text: "one" },
      { at: "2026-11-22T10:00:05.000Z", stream: "stdout" as const, text: "two" },
      { at: "2026-11-22T10:00:09.000Z", stream: "stderr" as const, text: "three" },
    ];
    const zone = new Intl.DateTimeFormat(locale, { timeZoneName: "short" })
      .formatToParts(new Date(NOW))
      .find((p) => p.type === "timeZoneName")!.value;
    const h = html(callHooks(AppStackLogs, props, m, { 1: dated }).out, m);
    const note = format(m.apps.logs.zone, { zone });
    expect(h.split(note)).toHaveLength(2);
    // each line is still the short date and the medium time, with no zone name of its own
    const own = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" }).format(new Date(NOW));
    expect(h).toContain(`<time dateTime="${NOW}" class="text-term-dim">${own}</time>`);
    expect(h.split(`${own} ${zone}`)).toHaveLength(1);
    // no line, or no line with a time: nothing to say about a zone
    expect(html(callHooks(AppStackLogs, props, m, { 1: [] }).out, m)).not.toContain(note);
    expect(html(callHooks(AppStackLogs, props, m, { 1: [{ at: null, stream: "stdout" as const, text: "x" }] }).out, m)).not.toContain(note);
  });

  it("loads the chosen component's newest lines first through the logs route", async () => {
    const fetchMock = vi.fn(async () => respond(200, { data: { componentKey: "web", lines } }));
    vi.stubGlobal("fetch", fetchMock);
    const { out, sets } = callHooks(AppStackLogs, props);
    await (buttons(out, en.apps.logs.load)[0]!.props.onClick as () => Promise<void>)();
    expect(APP_STACK_LOG_TAIL).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/components/web/logs?tail=200`, { cache: "no-store" });
    expect(sets).toContainEqual([1, [lines[1], lines[0]]]);
  });

  it.each([
    [503, en.apps.logs.unavailable],
    [404, en.apps.logs.notFound],
    [429, en.apps.logs.busy],
    [500, en.apps.logs.error],
  ])("an answer %i reads as its own sentence", async (status, text) => {
    vi.stubGlobal("fetch", vi.fn(async () => respond(status, { error: { code: "X" } })));
    const { out, sets } = callHooks(AppStackLogs, props);
    await (buttons(out, en.apps.logs.load)[0]!.props.onClick as () => Promise<void>)();
    expect(sets).toContainEqual([2, text]);
  });

  it("renders each line as text with its stream word; the component select is labelled", () => {
    const h = html(callHooks(AppStackLogs, props, en, { 1: lines }).out);
    expect(h).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(h).not.toContain("<script>");
    expect(h).toContain(`<span class="text-term-dim">${en.apps.logs.stream.stderr}</span>`);
    expect(h).toContain(`<time dateTime="${NOW}"`);
    expect(h).toMatch(/<label[^>]*for="app-logs-component"/);
    expect(h).toMatch(/<select[^>]*id="app-logs-component"/);
    expect(h).toContain(en.apps.logs.reload);
    expect(html(callHooks(AppStackLogs, props, en, { 1: [] }).out)).toContain(en.apps.logs.empty);
  });

  const deferred = () => {
    let settle!: (answer: ReturnType<typeof respond>) => void;
    const promise = new Promise<ReturnType<typeof respond>>((resolve) => (settle = resolve));
    return { promise, settle };
  };
  const load = (out: ReactNode) => buttons(out, en.apps.logs.load)[0]!.props.onClick as () => Promise<void>;
  const choose = (out: ReactNode, value: string) => (byId(out, "app-logs-component")!.props.onChange as (e: unknown) => void)({ target: { value } });

  it.each([
    ["lines", respond(200, { data: { componentKey: "web", lines } })],
    ["a refusal", respond(503, { error: { code: "X" } })],
  ])("an answer with %s that arrives after another component was chosen is not shown under it", async (_n, late) => {
    const read = deferred();
    vi.stubGlobal("fetch", vi.fn(() => read.promise));
    const { out, sets } = callHooks(AppStackLogs, props);
    const pending = load(out)();
    choose(out, "cache");
    read.settle(late);
    await pending;
    expect(sets.filter(([k]) => k === 1)).toEqual([[1, null]]);
    expect(sets.filter(([k]) => k === 2)).toEqual([
      [2, null],
      [2, null],
    ]);
    expect(sets.filter(([k]) => k === 3)).toEqual([
      [3, true],
      [3, false],
    ]);
  });

  it("an answer for another component than the one asked is not shown", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => respond(200, { data: { componentKey: "cache", lines } })));
    const { out, sets } = callHooks(AppStackLogs, props);
    await load(out)();
    expect(sets.filter(([k]) => k === 1)).toEqual([]);
    expect(sets.filter(([k, v]) => k === 2 && v !== null)).toEqual([]);
    expect(sets.filter(([k]) => k === 3)).toEqual([
      [3, true],
      [3, false],
    ]);
  });

  it("the late answer of a read does not switch off the loading of the read that replaced it", async () => {
    const first = deferred();
    const second = deferred();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    vi.stubGlobal("fetch", fetchMock);
    const refs: Array<{ current: unknown }> = [];
    const before = callHooks(AppStackLogs, props, en, {}, refs);
    const late = load(before.out)();
    choose(before.out, "cache");
    const after = callHooks(AppStackLogs, props, en, { 0: "cache", 3: true }, refs);
    const current = load(after.out)();
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([`${BASE}/components/web/logs?tail=200`, `${BASE}/components/cache/logs?tail=200`]);
    first.settle(respond(200, { data: { componentKey: "web", lines } }));
    await late;
    expect(before.sets.filter(([k]) => k === 1)).toEqual([[1, null]]);
    expect(before.sets.filter(([k]) => k === 3)).toEqual([[3, true]]);
    second.settle(respond(200, { data: { componentKey: "cache", lines: [] } }));
    await current;
    expect(after.sets.filter(([k]) => k === 1)).toEqual([[1, []]]);
    expect(after.sets.filter(([k]) => k === 3)).toEqual([
      [3, true],
      [3, false],
    ]);
  });

  it("choosing another component asks for its lines again", () => {
    const { out, sets } = callHooks(AppStackLogs, props, en, { 1: lines });
    (byId(out, "app-logs-component")!.props.onChange as (e: unknown) => void)({ target: { value: "cache" } });
    expect(sets).toEqual([
      [0, "cache"],
      [1, null],
      [2, null],
    ]);
  });
});

describe("web addresses", () => {
  const INGRESS = [
    { componentKey: "web", port: 8080 },
    { componentKey: "admin", port: 9000 },
  ];
  const props = (over: Record<string, unknown> = {}) => ({
    orgId: ORG,
    stackId: "stk_a1",
    csrfToken: "csrf",
    initial: [DOMAIN],
    ingress: INGRESS,
    pathTargets: INGRESS,
    pending: false,
    canUpdate: true,
    ...over,
  });
  const SECOND: AppStackDomainDto = { ...DOMAIN, id: "sdom_2", hostname: "notes2.example.test", componentKey: "admin", port: 9000, status: "pending", certificateStatus: "requested", certificateExpiresAt: null, isPrimary: false };

  it("a caller who may not update the application reads its addresses and has no way to add, change or remove one (#217)", () => {
    // The options and the removal are open in the state given: a caller without the right must not get them either.
    const read = callHooks(AppStackDomains, props({ canUpdate: false, initial: [DOMAIN, SECOND] }), en, { 5: "sdom_1", 6: "sdom_2" }).out;
    expect(buttons(read, en.apps.domains.check)).toHaveLength(2);
    // One menu per address, and in it only the check.
    expect(menusOf(read).map((m) => m.items.map((i) => i.label))).toEqual([[en.apps.domains.check], [en.apps.domains.check]]);
    expect(els(read).filter((e) => e.type === "form")).toHaveLength(0);
    expect(els(read).find((e) => e.type === AppStackDomainOptions)).toBeUndefined();
    expect(byId(read, "app-domain-hostname")).toBeUndefined();
    const h = html(read);
    for (const t of ["notes.example.test", "notes2.example.test", en.apps.domains.status.active, en.apps.domains.hint]) expect(h).toContain(t);
    for (const t of [en.apps.domains.remove, en.apps.domains.options.open, en.apps.domains.removeTitle]) expect(h).not.toContain(t);
    // The right to update brings them back.
    const allowed = callHooks(AppStackDomains, props({ initial: [DOMAIN, SECOND] }), en, { 6: "sdom_2" }).out;
    // One per address; the destructive one is the confirmation inside the dialog.
    expect(buttons(allowed, en.apps.domains.remove).filter((b) => b.type === RowActionsItem)).toHaveLength(2);
    expect(byId(allowed, "app-domain-hostname")).toBeDefined();
    expect(els(allowed).find((e) => e.type === AppStackDomainOptions)).toBeDefined();
  });

  describe("the address poll reads the list, not the page (#399)", () => {
    const waiting = { ...DOMAIN, certificateStatus: "requested", certificateExpiresAt: null } as AppStackDomainDto;
    const issued = { ...waiting, certificateStatus: "active", certificateExpiresAt: "2027-02-20T10:00:00.000Z" } as AppStackDomainDto;
    const listOf = (rows: unknown) => ({ ok: true, status: 200, json: async () => ({ data: rows }) });
    const followed = (over: Record<string, unknown> = {}, state: Record<number, unknown> = {}) =>
      callHooks(AppStackDomains, props({ initial: [waiting], watchCertificates: true, ...over }), en, state);
    const tick = (ms = 8_000) => vi.advanceTimersByTimeAsync(ms);
    const stubFetch = (impl: (...a: unknown[]) => unknown) => {
      const f = vi.fn(impl);
      vi.stubGlobal("fetch", f);
      return f;
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("reads the address list every 8 seconds and renders the page again once, when a row's certificate changed", async () => {
      const f = stubFetch(async () => listOf([waiting]));
      const { effects, sets } = followed();
      const cleanup = effects[1]!() as () => void;
      await tick();
      expect(f).toHaveBeenCalledTimes(1);
      expect(f).toHaveBeenCalledWith(`${BASE}/domains`, { cache: "no-store" });
      // The same states: the rows are not touched and the server page is not rendered.
      expect(router.refresh).not.toHaveBeenCalled();
      expect(sets.filter(([k]) => k === 0).every(([, v]) => (v as AppStackDomainDto[])[0]!.certificateStatus === "requested")).toBe(true);

      f.mockImplementation(async () => listOf([issued]));
      await tick();
      expect(f).toHaveBeenCalledTimes(2);
      expect(sets.at(-1)).toEqual([0, [issued]]);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      // The next reads see what the last one set: an unchanged list does not render the page again.
      await tick(24_000);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it("renders the page again when an address appears, vanishes or changes its own status", async () => {
      const second = { ...SECOND, status: "pending" } as AppStackDomainDto;
      const f = stubFetch(async () => listOf([waiting, second]));
      const { effects } = followed();
      const cleanup = effects[1]!() as () => void;
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(1);
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(1);
      f.mockImplementation(async () => listOf([waiting, { ...second, status: "active" }]));
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(2);
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(2);
      f.mockImplementation(async () => listOf([waiting]));
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(3);
      cleanup();
    });

    it("keeps the rows, the page and the timer when a read fails, and reads again at the next tick", async () => {
      const refused = { ok: false, status: 502, json: async () => ({ error: { code: "UPSTREAM_ERROR" } }) };
      const unreadable = { ok: true, status: 200, json: async () => { throw new Error("not json"); } };
      const wrongShape = { ok: true, status: 200, json: async () => ({ data: "no" }) };
      const answers: unknown[] = [refused, unreadable, wrongShape, "network"];
      const f = stubFetch(async () => {
        const next = answers.shift();
        if (next === "network") throw new Error("offline");
        return next ?? listOf([waiting]);
      });
      const { effects, sets } = followed();
      const cleanup = effects[1]!() as () => void;
      for (let read = 1; read <= 4; read++) {
        await tick();
        expect(f).toHaveBeenCalledTimes(read);
        expect(sets, `read ${read}`).toEqual([]);
        expect(router.refresh, `read ${read}`).not.toHaveBeenCalled();
      }
      // A good read after the failures goes on as before.
      f.mockImplementation(async () => listOf([issued]));
      await tick();
      expect(sets).toEqual([[0, [issued]]]);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it("does not start a second read while one is still running, and drops an answer that arrives after the poll stopped", async () => {
      let answer!: (v: unknown) => void;
      const f = stubFetch(() => new Promise((resolve) => { answer = resolve; }));
      const { effects, sets } = followed();
      const cleanup = effects[1]!() as () => void;
      await tick(40_000);
      expect(f).toHaveBeenCalledTimes(1);
      cleanup();
      answer(listOf([issued]));
      await tick(0);
      expect(sets).toEqual([]);
      expect(router.refresh).not.toHaveBeenCalled();
    });

    it("reads nothing when no address is followed, while an action runs, or when the page does not follow", async () => {
      const f = stubFetch(async () => listOf([issued]));
      // Every address is open with a certificate: nothing to follow.
      for (const run of [
        followed({ initial: [DOMAIN] }),
        followed({ initial: [{ ...waiting, removing: true }] }),
        followed({ watchCertificates: false }),
        // An action is running: the poll waits for its answer.
        followed({}, { 3: true }),
      ]) {
        expect(run.effects[1]!()).toBeUndefined();
      }
      await tick(60_000);
      expect(f).not.toHaveBeenCalled();
      expect(router.refresh).not.toHaveBeenCalled();
    });

    it("stops after 12 minutes", async () => {
      const f = stubFetch(async () => listOf([waiting]));
      const { effects } = followed();
      effects[1]!();
      await tick(12 * 60_000);
      // The tick at the 12th minute ends it: 89 reads, one every 8 seconds before that.
      expect(f).toHaveBeenCalledTimes(89);
      await tick(5 * 60_000);
      expect(f).toHaveBeenCalledTimes(89);
      expect(router.refresh).not.toHaveBeenCalled();
    });

    it("renders the page again after every successful read while its routes are still being applied, and only on a change otherwise", async () => {
      const f = stubFetch(async () => listOf([waiting]));
      const applying = followed({ pending: true });
      const stopApplying = applying.effects[1]!() as () => void;
      await tick(24_000);
      expect(f).toHaveBeenCalledTimes(3);
      expect(router.refresh).toHaveBeenCalledTimes(3);
      // A read that fails renders nothing.
      f.mockImplementation(async () => ({ ok: false, status: 502, json: async () => ({}) }));
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(3);
      stopApplying();

      router.refresh.mockClear();
      f.mockImplementation(async () => listOf([waiting]));
      const idle = followed({ pending: false });
      const stopIdle = idle.effects[1]!() as () => void;
      await tick(24_000);
      expect(router.refresh).not.toHaveBeenCalled();
      stopIdle();
    });

    it("takes the page's routes flag of its latest render, not the one the poll started with", async () => {
      // The customer saves password protection while an address is followed: the page then says the routes are being applied.
      const f = stubFetch(async () => listOf([waiting]));
      const refs: Array<{ current: unknown }> = [];
      const first = callHooks(AppStackDomains, props({ initial: [waiting], watchCertificates: true, pending: false }), en, {}, refs);
      const stop = first.effects[1]!() as () => void;
      await tick();
      expect(router.refresh).not.toHaveBeenCalled();
      // The page renders again with the flag set; the poll's effect is not started again (its inputs did not change).
      callHooks(AppStackDomains, props({ initial: [waiting], watchCertificates: true, pending: true }), en, {}, refs);
      await tick();
      expect(router.refresh).toHaveBeenCalledTimes(1);
      // The routes are applied: the flag goes down and an unchanged read renders nothing.
      callHooks(AppStackDomains, props({ initial: [waiting], watchCertificates: true, pending: false }), en, {}, refs);
      await tick(16_000);
      expect(f).toHaveBeenCalledTimes(4);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      stop();
    });

    it("takes the rows the server page gives when it renders again, and keeps the previous ones when they could not be read", () => {
      // The server page rendered again with the certificate issued: the effect on `initial` takes those rows.
      const fresh = callHooks(AppStackDomains, props({ initial: [issued], watchCertificates: true }), en, { 0: [waiting] });
      fresh.effects[0]!();
      expect(fresh.sets).toEqual([[0, [issued]]]);
      // Its read of the list failed (`initial` is null): the rows on screen stay and the poll goes on.
      const failed = callHooks(AppStackDomains, props({ initial: null, watchCertificates: true }), en, { 0: [waiting] });
      failed.effects[0]!();
      expect(failed.sets).toEqual([]);
      expect(html(failed.out)).toContain(en.apps.domains.certificate.requested);
      expect(failed.effects[1]!()).toBeTypeOf("function");
    });
  });

  it("shows HTTP only for an address confirmed published and puts the check on that row", async () => {
    const waiting = { ...DOMAIN, certificateStatus: "requested", certificateExpiresAt: null };
    const { out } = callHooks(AppStackDomains, props({ initial: [waiting, SECOND], httpAddresses: [waiting.hostname] }));
    const rows = els(out).filter((e) => e.type === TableRow && /notes2?\.example\.test/.test(textOf(e.props.children)));
    expect(html(rows[0])).toContain("Currently reachable over HTTP");
    expect(html(rows[1])).not.toContain("Currently reachable over HTTP");
    const check = buttons(rows[1], "Check now")[0]!;
    keyedSend.mockResolvedValueOnce({ ok: true, data: { data: [waiting, { ...SECOND, certificateStatus: "failed" }] } });
    await (check.props.onClick as () => Promise<void>)();
    expect(keyedSend).toHaveBeenCalledWith(
      expect.any(Object), "csrf", "check:sdom_2", "POST", `${BASE}/domains/sdom_2/check`, {},
    );
  });

  it("offers a retry when Check now cannot reach the server", async () => {
    const { out, sets } = callHooks(AppStackDomains, props());
    keyedSend.mockResolvedValueOnce({ ok: false, code: "" });
    await (buttons(out, "Check now")[0]!.props.onClick as () => Promise<void>)();
    expect(sets).toContainEqual([4, en.apps.domains.checkFailed]);
  });

  it("tells the customer what to check if a certificate could not be issued", () => {
    const failed = { ...DOMAIN, certificateStatus: "failed", certificateProblem: "not_pointing", certificateExpiresAt: null };
    const { out } = callHooks(AppStackDomains, props({ initial: [failed] }));
    expect(html(out)).toContain(en.apps.domains.certificateDnsHint);
    const limited = callHooks(AppStackDomains, props({ initial: [{ ...failed, certificateProblem: "rate_limited" }] }));
    expect(html(limited.out)).toContain("try again automatically");
    expect(html(limited.out)).not.toContain(en.apps.domains.certificateDnsHint);
  });

  it("rows show the address, its target, its status and certificate in words; the add form has its labels and hint", () => {
    const h = html(callHooks(AppStackDomains, props()).out);
    for (const t of [
      "notes.example.test",
      format(en.apps.wizard.target, { component: "web", port: 8080 }),
      en.apps.domains.status.active,
      en.apps.domains.certificate.active,
      en.apps.domains.hint,
    ])
      expect(h).toContain(t);
    expect(h).toContain(format(en.apps.domains.expires, { date: "" }).trim());
    expect(h).toContain(`<time dateTime="${DOMAIN.certificateExpiresAt}"`);
    expect(h).toMatch(/<label[^>]*for="app-domain-hostname"/);
    expect(h).toMatch(/<label[^>]*for="app-domain-target"/);
    const one = html(callHooks(AppStackDomains, props({ ingress: INGRESS.slice(0, 1) })).out);
    expect(one).not.toContain(format(en.apps.wizard.target, { component: "web", port: 8080 }));
    expect(one).not.toContain("app-domain-target");
  });

  it("null → section error; no address → the empty line; no web component or 8 addresses → no add form", () => {
    expect(html(callHooks(AppStackDomains, props({ initial: null })).out)).toContain(en.apps.detail.sectionError);
    expect(html(callHooks(AppStackDomains, props({ initial: [] })).out)).toContain(en.apps.domains.none);
    expect(html(callHooks(AppStackDomains, props({ ingress: [] })).out)).not.toContain("app-domain-hostname");
    const eight = Array.from({ length: 8 }, (_, i) => ({ ...DOMAIN, id: `sdom_${i}`, hostname: `n${i}.example.test` }));
    expect(html(callHooks(AppStackDomains, props({ initial: eight })).out)).not.toContain("app-domain-hostname");
  });

  it("add sends the trimmed lower-cased address, its target and compression on; the answered list replaces the rows", async () => {
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 1: "  Notes2.Example.TEST ", 2: 1 });
    keyedSend.mockResolvedValue({ ok: true, data: { data: [DOMAIN, SECOND] } });
    await submit(out);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "add", "POST", `${BASE}/domains`, {
      hostname: "notes2.example.test",
      componentKey: "admin",
      port: 9000,
      compression: true,
    });
    expect(sets).toContainEqual([0, [DOMAIN, SECOND]]);
    expect(sets).toContainEqual([1, ""]);
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("a refresh of the page brings fresh rows: statuses are not kept from the first answer", () => {
    const fresh = { ...SECOND, status: "active", certificateStatus: "active" } as const;
    const { sets, effects } = callHooks(AppStackDomains, props({ initial: [DOMAIN, fresh] }), en, { 0: [DOMAIN, SECOND] });
    for (const f of effects) f();
    expect(sets).toContainEqual([0, [DOMAIN, fresh]]);
    const failed = callHooks(AppStackDomains, props({ initial: null }), en, { 0: [DOMAIN] });
    for (const f of failed.effects) f();
    expect(failed.sets).toEqual([]);
  });

  it("an address in use reads as DOMAIN_CONFLICT", async () => {
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 1: "taken.example.test" });
    keyedSend.mockResolvedValue({ ok: false, code: "DOMAIN_CONFLICT" });
    await submit(out);
    expect(sets).toContainEqual([4, en.apps.codes.DOMAIN_CONFLICT]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("the limit of addresses has its own sentence with the number, not the plan's; the other refusals keep their reason (#222)", async () => {
    // A stale page still offers the form at 8 addresses: the API refuses the ninth as a fixed limit of the application.
    const limit = "An application can have at most 8 web addresses.";
    for (const [refusal, text] of [
      [{ code: "VALIDATION_ERROR", reason: "STACK_QUOTA_EXCEEDED" }, limit],
      [{ code: "DOMAIN_CONFLICT" }, en.apps.codes.DOMAIN_CONFLICT],
      [{ code: "RESOURCE_LOCKED", reason: "deploying" }, format(en.apps.reasons.status, { status: en.apps.status.deploying })],
    ] as const) {
      keyedSend.mockResolvedValue({ ok: false, ...refusal });
      const { out, sets } = callHooks(AppStackDomains, props(), en, { 1: "ninth.example.test" });
      await submit(out);
      expect(sets, refusal.code).toContainEqual([4, text]);
    }
    expect(format(en.apps.domains.limitReached, { max: 8 })).toBe(limit);
    expect(limit).not.toBe(en.apps.reasons.STACK_QUOTA_EXCEEDED);
    expect(format(itMsgs.apps.domains.limitReached, { max: 8 })).toBe("Un'applicazione può avere al massimo 8 indirizzi web.");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("an address being removed reads so, with no button, and leaves its place in the limit (issue #112)", () => {
    const going: AppStackDomainDto = { ...SECOND, id: "sdom_9", hostname: "old.example.test", removing: true };
    const { out } = callHooks(AppStackDomains, props({ initial: [DOMAIN, going] }));
    const h = html(out);
    expect(h).toContain("old.example.test");
    expect(h).toContain(en.apps.domains.removing);
    expect(h).toContain(en.apps.domains.removingHint);
    expect(h).not.toContain(en.apps.domains.status.pending);
    expect(buttons(out, en.apps.domains.remove).filter((b) => b.props.variant !== "destructive")).toHaveLength(1);
    expect(buttons(out, en.apps.domains.options.open)).toHaveLength(1);
    expect(html(callHooks(AppStackDomains, props()).out)).not.toContain(en.apps.domains.removing);
    const seven = Array.from({ length: 7 }, (_, i) => ({ ...DOMAIN, id: `sdom_${i}`, hostname: `n${i}.example.test` }));
    expect(html(callHooks(AppStackDomains, props({ initial: [...seven, going] })).out)).toContain("app-domain-hostname");
  });

  it("remove asks first, then deletes the address and shows the answered list", async () => {
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 5: "sdom_1" });
    const h = html(out);
    expect(h).toContain(en.apps.domains.removeTitle);
    expect(h).toContain(format(en.apps.domains.removeBody, { hostname: "notes.example.test" }));
    keyedSend.mockResolvedValue({ ok: true, data: { data: [] } });
    const confirm = buttons(out, en.apps.domains.remove).find((b) => b.props.variant === "destructive");
    await (confirm!.props.onClick as () => Promise<void>)();
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "remove:sdom_1", "DELETE", `${BASE}/domains/sdom_1`, {});
    expect(sets).toContainEqual([0, []]);
    expect(sets).toContainEqual([5, null]);
  });

  describe("an application that reads its own address shows its main address, lets the customer choose it and warns about the restart (#46)", () => {
    const P = en.apps.domains.primary;
    const withReads = (over: Record<string, unknown> = {}) => props({ readsAddress: true, initial: [DOMAIN, SECOND], ...over });
    const WORDS = [P.badge, P.hint, P.addFirst, P.startFirst, P.makeTitle, P.removeWarning];

    it("a template that does not read it shows none of it, whatever the addresses are", () => {
      for (const initial of [[DOMAIN, SECOND], []]) {
        // The dialogs are open in the state given.
        const out = callHooks(AppStackDomains, props({ initial }), en, { 5: "sdom_1", 12: "sdom_2" }).out;
        const h = html(out);
        for (const t of WORDS) expect(h).not.toContain(t);
        expect(buttons(out, P.make)).toHaveLength(0);
        expect(String(byId(out, "app-domain-hostname")?.props["aria-describedby"] ?? "app-domain-hint")).toBe("app-domain-hint");
      }
    });

    it("the main address is marked, and the other addresses can be chosen, but not one that redirects or is being removed", () => {
      const third: AppStackDomainDto = { ...SECOND, id: "sdom_3", hostname: "notes3.example.test", redirectToDomainId: "sdom_1" };
      const going: AppStackDomainDto = { ...SECOND, id: "sdom_4", hostname: "old.example.test", removing: true };
      const out = callHooks(AppStackDomains, withReads({ initial: [DOMAIN, SECOND, third, going] })).out;
      const h = html(out);
      expect(h.split(P.badge).length - 1).toBe(1);
      expect(h).toContain(P.hint);
      // One button in the list, for the second address: the main one, the redirecting one and the one on its way out have none
      // (the other button of the same words is the confirmation inside the dialog).
      expect(buttons(out, P.make).filter((b) => b.type === RowActionsItem)).toHaveLength(1);
      // Its menu is named after it.
      expect(menusOf(out).filter((m) => m.items.some((i) => i.label === P.make)).map((m) => m.label)).toEqual([format(en.apps.domains.actionsFor, { hostname: "notes2.example.test" })]);
      // A caller who may not update the application chooses nothing, with the dialog open in the state given.
      const read = callHooks(AppStackDomains, withReads({ canUpdate: false }), en, { 12: "sdom_2" }).out;
      expect(buttons(read, P.make)).toHaveLength(0);
      expect(html(read)).not.toContain(P.makeTitle);
    });

    it("choosing asks first and says that the application restarts; it then sends the options as they are with primary on", async () => {
      const closed = callHooks(AppStackDomains, withReads()).out;
      expect(html(closed)).not.toContain(P.makeTitle);
      const { out, sets } = callHooks(AppStackDomains, withReads(), en, { 12: "sdom_2" });
      const h = html(out);
      expect(h).toContain(P.makeTitle);
      expect(h).toContain(format(P.makeBody, { hostname: "notes2.example.test" }));
      keyedSend.mockResolvedValue({ ok: true, data: { data: [{ ...DOMAIN, isPrimary: false }, { ...SECOND, isPrimary: true }] } });
      await (buttons(out, P.make).find((b) => b.type === Button)!.props.onClick as () => Promise<void>)();
      expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "primary:sdom_2", "PATCH", `${BASE}/domains/sdom_2`, {
        redirectToDomainId: null,
        compression: false,
        protection: null,
        pathRoutes: [],
        primary: true,
      });
      expect(sets).toContainEqual([12, null]);
      expect(sets).toContainEqual([7, format(P.saved, { hostname: "notes2.example.test" })]);
    });

    it("the options of the address are kept as they are: its user name (never a password), compression and paths", async () => {
      const kept: AppStackDomainDto = {
        ...SECOND,
        compression: true,
        protection: { username: "owner" },
        pathRoutes: [{ pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true }],
      };
      const { out } = callHooks(AppStackDomains, withReads({ initial: [DOMAIN, kept] }), en, { 12: "sdom_2" });
      keyedSend.mockResolvedValue({ ok: true, data: { data: [DOMAIN, kept] } });
      await (buttons(out, P.make).find((b) => b.type === Button)!.props.onClick as () => Promise<void>)();
      expect(keyedSend.mock.calls.at(-1)?.[5]).toEqual({
        redirectToDomainId: null,
        compression: true,
        protection: { username: "owner" },
        pathRoutes: kept.pathRoutes,
        primary: true,
      });
    });

    it("a refusal closes the question and shows its words, with no notice", async () => {
      const { out, sets } = callHooks(AppStackDomains, withReads(), en, { 12: "sdom_2" });
      keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "task_running" });
      await (buttons(out, P.make).find((b) => b.type === Button)!.props.onClick as () => Promise<void>)();
      expect(sets).toContainEqual([12, null]);
      expect(sets.filter(([i, v]) => i === 7 && typeof v === "string" && v.includes("notes2.example.test"))).toEqual([]);
      expect(sets.some(([i, v]) => i === 4 && typeof v === "string" && v.length > 0)).toBe(true);
    });

    it("removing the main address warns about the restart; removing another one does not", () => {
      const main = html(callHooks(AppStackDomains, withReads(), en, { 5: "sdom_1" }).out);
      expect(main).toContain(en.apps.domains.removeTitle);
      expect(main).toContain(P.removeWarning);
      const other = html(callHooks(AppStackDomains, withReads(), en, { 5: "sdom_2" }).out);
      expect(other).toContain(en.apps.domains.removeTitle);
      expect(other).not.toContain(P.removeWarning);
      expect(html(callHooks(AppStackDomains, props(), en, { 5: "sdom_1" }).out)).not.toContain(P.removeWarning);
    });

    it("the add form says that the first address restarts the application, and says nothing once there is a main one", () => {
      const first = callHooks(AppStackDomains, withReads({ initial: [] })).out;
      expect(html(first)).toContain(P.addFirst);
      expect(byId(first, "app-domain-hostname")!.props["aria-describedby"]).toBe("app-domain-hint app-domain-first-main");
      expect(byId(first, "app-domain-first-main")).toBeDefined();
      const later = callHooks(AppStackDomains, withReads()).out;
      expect(html(later)).not.toContain(P.addFirst);
      expect(byId(later, "app-domain-hostname")!.props["aria-describedby"]).toBe("app-domain-hint");
      // The main address is on its way out: the next one added takes its place.
      const leaving: AppStackDomainDto = { ...DOMAIN, removing: true };
      expect(html(callHooks(AppStackDomains, withReads({ initial: [leaving] })).out)).toContain(P.addFirst);
      // Who may not update has no form, so no sentence about it.
      expect(html(callHooks(AppStackDomains, withReads({ initial: [], canUpdate: false })).out)).not.toContain(P.addFirst);
    });

    describe("a stopped application takes no change of its main address: none is offered, and the way out is said (#380)", () => {
      /** The buttons of one address's row, by text; the destructive ones are the confirmations inside the dialogs. */
      const row = (out: unknown, hostname: string) => els(out).find((e) => e.type === TableRow && textOf(e.props.children).includes(hostname))!;
      const own = (out: unknown, hostname: string, text: string) => buttons(row(out, hostname), text).filter((b) => b.type === RowActionsItem);
      const makeOf = (out: unknown, hostname: string) => own(out, hostname, P.make);
      const MAIN = DOMAIN.hostname;
      const OTHER = "notes2.example.test";

      it("no Make main, no Remove on the main address, the sentence instead of the hint; Remove on the other address stays", () => {
        const out = callHooks(AppStackDomains, withReads({ status: "stopped" })).out;
        const h = html(out);
        expect(makeOf(out, OTHER)).toHaveLength(0);
        expect(own(out, MAIN, en.apps.domains.remove)).toHaveLength(0);
        expect(own(out, OTHER, en.apps.domains.remove)).toHaveLength(1);
        // What does not change the main address stays: the options of both, a second address to add.
        expect(own(out, MAIN, en.apps.domains.options.open)).toHaveLength(1);
        expect(own(out, OTHER, en.apps.domains.options.open)).toHaveLength(1);
        expect(byId(out, "app-domain-hostname")).toBeDefined();
        expect(h).toContain(P.startFirst);
        expect(h).not.toContain(P.hint);
        expect(h).toContain(P.badge);
      });

      it("Check now is a read the API takes in every state: it stays on both addresses, for a caller who may not update too", () => {
        for (const canUpdate of [true, false]) {
          const out = callHooks(AppStackDomains, withReads({ status: "stopped", canUpdate })).out;
          expect(own(out, MAIN, en.apps.domains.check), String(canUpdate)).toHaveLength(1);
          expect(own(out, OTHER, en.apps.domains.check), String(canUpdate)).toHaveLength(1);
        }
      });

      it("the same application running, or in any other state, is as it was: Make main, Remove on both, the old hint", () => {
        for (const status of [undefined, "running", "degraded", "failed", "unknown", "draft"] as const) {
          const out = callHooks(AppStackDomains, withReads({ status })).out;
          const h = html(out);
          expect(makeOf(out, OTHER), String(status)).toHaveLength(1);
          expect(own(out, MAIN, en.apps.domains.remove), String(status)).toHaveLength(1);
          expect(own(out, OTHER, en.apps.domains.remove), String(status)).toHaveLength(1);
          expect(h, String(status)).toContain(P.hint);
          expect(h, String(status)).not.toContain(P.startFirst);
        }
      });

      it("an application that does not read its address, or a caller who may not update it, sees nothing of it", () => {
        const plain = callHooks(AppStackDomains, props({ initial: [DOMAIN, SECOND], status: "stopped" })).out;
        expect(own(plain, MAIN, en.apps.domains.remove)).toHaveLength(1);
        expect(html(plain)).not.toContain(P.startFirst);
        const read = html(callHooks(AppStackDomains, withReads({ status: "stopped", canUpdate: false })).out);
        expect(read).toContain(P.hint);
        expect(read).not.toContain(P.startFirst);
      });

      it("with no main address there is no form to add the first one, and the sentence stands for the hint and the restart note", () => {
        for (const initial of [[], [{ ...DOMAIN, removing: true }]]) {
          const out = callHooks(AppStackDomains, withReads({ status: "stopped", initial })).out;
          const h = html(out);
          expect(byId(out, "app-domain-hostname")).toBeUndefined();
          expect(els(out).filter((e) => e.type === "form")).toHaveLength(0);
          expect(h).toContain(P.startFirst);
          expect(h).not.toContain(P.addFirst);
          expect(h).not.toContain(P.hint);
        }
        // Running, the form and its note are as they were.
        const running = callHooks(AppStackDomains, withReads({ status: "running", initial: [] })).out;
        expect(byId(running, "app-domain-hostname")).toBeDefined();
        expect(html(running)).toContain(P.addFirst);
      });

      it("a refusal for a stopped application from a change of the main address shows the sentence; any other refusal keeps its words", async () => {
        const refuse = (reason: string) => keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason });
        const errorOf = (sets: Array<[number, unknown]>) => sets.filter(([i, v]) => i === 4 && typeof v === "string" && v !== "").map(([, v]) => v);
        const choose = async (reason: string, status?: string) => {
          const { out, sets } = callHooks(AppStackDomains, withReads({ status }), en, { 12: "sdom_2" });
          refuse(reason);
          await (buttons(out, P.make).find((b) => b.type === Button)!.props.onClick as () => Promise<void>)();
          return errorOf(sets);
        };
        // The page was read while the application ran: it was stopped since, and the answer says how to go on.
        expect(await choose("stopped", "running")).toEqual([P.startFirst]);
        expect(await choose("stopped")).toEqual([P.startFirst]);
        // A stop that did not finish, a task, an operation: their own sentences.
        expect(await choose("stop_unfinished", "running")).toEqual([en.apps.reasons.stop_unfinished]);
        expect(await choose("task_running", "running")).toEqual([en.apps.reasons.task_running]);
        // A status the page does not show reads «not now» (the state changed under it), the one it shows is named.
        expect(await choose("failed", "running")).toEqual([en.apps.reasons.notNow]);
        expect(await choose("failed", "failed")).toEqual([format(en.apps.reasons.status, { status: en.apps.status.failed })]);
        // Removing the main address, and adding the first one, are changes of the main address too.
        const removeMain = callHooks(AppStackDomains, withReads({ status: "running" }), en, { 5: "sdom_1" });
        refuse("stopped");
        await (buttons(removeMain.out, en.apps.domains.remove).find((b) => b.props.variant === "destructive")!.props.onClick as () => Promise<void>)();
        expect(errorOf(removeMain.sets)).toEqual([P.startFirst]);
        const addFirst = callHooks(AppStackDomains, withReads({ status: "running", initial: [] }), en, { 1: "blog.example.test" });
        refuse("stopped");
        await submit(addFirst.out);
        expect(errorOf(addFirst.sets)).toEqual([P.startFirst]);
        // Removing another address, or adding one beside a main one, changes no main address: the sentence does not apply.
        const removeOther = callHooks(AppStackDomains, withReads({ status: "running" }), en, { 5: "sdom_2" });
        refuse("stopped");
        await (buttons(removeOther.out, en.apps.domains.remove).find((b) => b.props.variant === "destructive")!.props.onClick as () => Promise<void>)();
        expect(errorOf(removeOther.sets)).toEqual([en.apps.reasons.notNow]);
        const addSecond = callHooks(AppStackDomains, withReads({ status: "running" }), en, { 1: "blog.example.test" });
        refuse("stopped");
        await submit(addSecond.out);
        expect(errorOf(addSecond.sets)).toEqual([en.apps.reasons.notNow]);
      });

      it("the sentence is said in Italian too", () => {
        const out = callHooks(AppStackDomains, withReads({ status: "stopped" }), itMsgs).out;
        const h = html(out, itMsgs);
        expect(h).toContain(itMsgs.apps.domains.primary.startFirst);
        expect(h).not.toContain(itMsgs.apps.domains.primary.hint);
        expect(itMsgs.apps.domains.primary.startFirst).toBe("Avvia l'applicazione per cambiarne l'indirizzo principale.");
        expect(en.apps.domains.primary.startFirst).toBe("Start the application to change its main address.");
      });
    });

    it("both languages have the words, each said in its own", () => {
      const words = itMsgs.apps.domains.primary;
      expect(Object.keys(words)).toEqual(Object.keys(P));
      for (const key of Object.keys(P) as Array<keyof typeof P>) {
        expect(words[key], key).not.toBe("");
        expect(words[key], key).not.toBe(P[key]);
      }
      for (const key of ["makeNamed", "makeBody", "saved"] as const) expect(words[key]).toContain("{hostname}");
      const h = html(callHooks(AppStackDomains, withReads(), itMsgs, { 12: "sdom_2" }).out, itMsgs);
      expect(h).toContain(itMsgs.apps.domains.primary.badge);
      expect(h).toContain(format(itMsgs.apps.domains.primary.makeBody, { hostname: "notes2.example.test" }));
    });
  });

  describe("an application that opens its setup in the browser takes its first address behind a password (#51)", () => {
    const PASSWORD = "Setup-Canary-Pass-0001";
    const open = props({ firstRunInBrowser: true, initial: [] });
    // The refs by call order: the keys of the requests, then the password field.
    const refs = (value: string) => [{ current: {} as unknown }, { current: { value } as unknown }];
    const field = (tree: unknown, id: string) => byId(tree, id)?.props as Record<string, unknown> | undefined;

    it("shows the sentence, a checked box nobody can clear, a suggested user name and a password field; another application shows none of it", () => {
      const out = callHooks(AppStackDomains, open, en, { 1: "blog.example.test" }).out;
      expect(html(out)).toContain(en.apps.domains.firstRun.why);
      expect(field(out, "app-domain-add-protect")).toMatchObject({ type: "checkbox", checked: true, disabled: true });
      expect(field(out, "app-domain-add-username")).toMatchObject({ value: "setup", autoComplete: "off", maxLength: 32 });
      expect(field(out, "app-domain-add-password")).toMatchObject({ type: "password", autoComplete: "new-password", maxLength: 128 });
      expect(html(out)).toMatch(/<label[^>]*for="app-domain-add-password"/);
      // The address has no secure connection yet: the password would travel unprotected until it has.
      expect(html(out)).toContain(en.apps.domains.options.insecure);
      for (const other of [props({ initial: [] }), props({ firstRunInBrowser: false, initial: [] })]) {
        const plain = html(callHooks(AppStackDomains, other).out);
        expect(plain).not.toContain("app-domain-add-");
        expect(plain).not.toContain(en.apps.domains.firstRun.why);
      }
    });

    it("add sends the address with its user name and password, then empties the password field; no state holds the password", async () => {
      const kept = refs(PASSWORD);
      const { out, sets } = callHooks(AppStackDomains, open, en, { 1: "  Blog.Example.TEST ", 9: " setup " }, kept);
      keyedSend.mockResolvedValue({ ok: true, data: { data: [{ ...DOMAIN, hostname: "blog.example.test", protection: { username: "setup" } }] } });
      await submit(out);
      expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "add", "POST", `${BASE}/domains`, {
        hostname: "blog.example.test",
        componentKey: "web",
        port: 8080,
        compression: true,
        protection: { username: "setup", password: PASSWORD },
      });
      expect((kept[1]!.current as { value: string }).value).toBe("");
      expect(JSON.stringify(sets)).not.toContain(PASSWORD);
    });

    it("a refused add keeps what was typed, the password too, and reads in words; nothing is sent for a user name or password the form refuses", async () => {
      const kept = refs(PASSWORD);
      const { out, sets } = callHooks(AppStackDomains, open, en, { 1: "blog.example.test" }, kept);
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "protection_required" });
      await submit(out);
      expect(sets).toContainEqual([4, en.apps.reasons.protection_required]);
      expect((kept[1]!.current as { value: string }).value).toBe(PASSWORD);
      keyedSend.mockClear();
      for (const [state, password, problem] of [
        [{ 9: "bad name" }, PASSWORD, en.apps.domains.options.problems.username],
        [{ 9: "" }, PASSWORD, en.apps.domains.options.problems.username],
        [{}, "short", en.apps.domains.options.problems.password],
        [{}, "é".repeat(12), en.apps.domains.options.problems.password],
        [{}, "", en.apps.domains.options.problems.passwordRequired],
      ] as const) {
        const refused = callHooks(AppStackDomains, open, en, { 1: "blog.example.test", ...state }, refs(password));
        await submit(refused.out);
        expect(refused.sets, `${JSON.stringify(state)} ${password}`).toContainEqual([4, problem]);
      }
      expect(keyedSend).not.toHaveBeenCalled();
    });

    it.each([
      ["en", en],
      ["it", itMsgs],
    ] as const)("refuses a password too easy to guess, or the user name, before anything is sent, and says so in words (%s)", async (_l, m) => {
      const text = m.apps.domains.options.problems.weakPassword;
      for (const [state, password] of [
        [{}, "password1234"],
        [{}, "aaaaaaaaaaaa"],
        [{}, "qwertyuiop12"],
        [{ 9: "team-notes-admin" }, "Team-Notes-Admin"],
      ] as const) {
        const refused = callHooks(AppStackDomains, open, m, { 1: "blog.example.test", ...state }, refs(password));
        await submit(refused.out);
        expect(refused.sets, password).toContainEqual([4, text]);
      }
      expect(keyedSend).not.toHaveBeenCalled();
      // the sentence shows in the form, as an alert
      const h = html(callHooks(AppStackDomains, open, m, { 1: "blog.example.test", 4: text }, refs("")).out, m);
      expect(h).toContain(text);
    });

    it("the refused field is marked invalid and points at the sentence; the other field and a refusal of the server are not", async () => {
      const weak = callHooks(AppStackDomains, open, en, { 1: "blog.example.test" }, refs("password1234"));
      await submit(weak.out);
      expect(weak.sets).toContainEqual([11, "password"]);
      const badName = callHooks(AppStackDomains, open, en, { 1: "blog.example.test", 9: "bad name" }, refs(PASSWORD));
      await submit(badName.out);
      expect(badName.sets).toContainEqual([11, "username"]);
      const marked = (state: Record<number, unknown>) => callHooks(AppStackDomains, open, en, { 1: "blog.example.test", 4: "x", ...state }, refs("")).out;
      const onPassword = marked({ 11: "password" });
      expect(field(onPassword, "app-domain-add-password")).toMatchObject({
        "aria-invalid": true,
        "aria-describedby": "app-domain-add-password-note app-domain-add-problem",
      });
      expect(field(onPassword, "app-domain-add-username")?.["aria-invalid"]).toBeUndefined();
      expect(html(onPassword)).toMatch(/id="app-domain-add-problem"[^>]*role="alert"|role="alert"[^>]*id="app-domain-add-problem"/);
      const onName = marked({ 11: "username" });
      expect(field(onName, "app-domain-add-username")).toMatchObject({ "aria-invalid": true, "aria-describedby": "app-domain-add-problem" });
      expect(field(onName, "app-domain-add-password")).toMatchObject({ "aria-describedby": "app-domain-add-password-note" });
      expect(field(onName, "app-domain-add-password")?.["aria-invalid"]).toBeUndefined();
      // a refusal of the server names no field, and a new request or a suggestion clears the mark
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "protection_required" });
      const server = callHooks(AppStackDomains, open, en, { 1: "blog.example.test", 11: "password" }, refs(PASSWORD));
      await submit(server.out);
      expect(server.sets).toContainEqual([11, null]);
      expect(server.sets.filter(([k, v]) => k === 11 && v !== null)).toEqual([]);
      const suggested = callHooks(AppStackDomains, open, en, { 1: "blog.example.test", 4: "x", 11: "password" }, refs(""));
      (suggestionOf(suggested.out)!.props.onSuggest as () => void)();
      expect(suggested.sets).toEqual([
        [4, null],
        [11, null],
      ]);
    });

    it("offers the suggestion beside its own password field; a good add empties the field, shows it as hidden again and starts the suggestion over", async () => {
      const input = { value: "", type: "password" };
      const kept = [{ current: {} as unknown }, { current: input as unknown }];
      const { out, sets } = callHooks(AppStackDomains, open, en, { 1: "blog.example.test", 4: en.apps.domains.options.problems.weakPassword }, kept);
      const suggest = suggestionOf(out)!;
      expect(suggest.props.fieldRef).toBe(kept[1]);
      expect(suggest.props.busy).toBe(false);
      expect(suggest.key).toBe("0");
      expect(html(out)).toContain(en.apps.domains.options.suggest);
      // the refusal of the password it replaces goes away
      (suggest.props.onSuggest as () => void)();
      expect(sets).toContainEqual([4, null]);
      const child = callHooks(RoutePasswordSuggest, suggest.props as never);
      clickOn(child.out, en.apps.domains.options.suggest)();
      expect(input.value).toHaveLength(20);
      expect(appRoutePasswordProblem(input.value, "setup")).toBeNull();
      expect(input.type).toBe("text");
      const suggested = input.value;
      keyedSend.mockResolvedValue({ ok: true, data: { data: [{ ...DOMAIN, hostname: "blog.example.test", protection: { username: "setup" } }] } });
      await submit(out);
      expect(keyedSend.mock.calls[0]![5]).toMatchObject({ protection: { username: "setup", password: suggested } });
      expect(input).toEqual({ value: "", type: "password" });
      expect(sets).toContainEqual([10, 1]);
      expect(JSON.stringify(sets)).not.toContain(suggested);
      expect(suggestionOf(callHooks(AppStackDomains, open, en, { 1: "x.example.test", 10: 1 }, refs("")).out)!.key).toBe("1");
      // another application, or an address not asked to be protected, has no suggestion
      expect(suggestionOf(callHooks(AppStackDomains, props({ initial: [] }), en, {}, refs("")).out)).toBeUndefined();
      expect(suggestionOf(callHooks(AppStackDomains, props({ firstRunInBrowser: true, initial: [DOMAIN] }), en, {}, refs("")).out)).toBeUndefined();
    });

    it("the box is free, and unchecked, once an address is open to everyone: a protected add is sent only when asked for", async () => {
      const withOpen = props({ firstRunInBrowser: true, initial: [DOMAIN] });
      const plain = callHooks(AppStackDomains, withOpen, en, { 1: "second.example.test" }, refs("")).out;
      expect(field(plain, "app-domain-add-protect")).toMatchObject({ type: "checkbox", checked: false, disabled: false });
      expect(html(plain)).not.toContain("app-domain-add-username");
      expect(html(plain)).not.toContain(en.apps.domains.firstRun.why);
      keyedSend.mockResolvedValue({ ok: true, data: { data: [DOMAIN] } });
      await submit(plain);
      expect(keyedSend.mock.calls[0]![5]).toEqual({ hostname: "second.example.test", componentKey: "web", port: 8080, compression: true });
      keyedSend.mockClear();
      const asked = callHooks(AppStackDomains, withOpen, en, { 1: "second.example.test", 8: true }, refs(PASSWORD));
      expect(field(asked.out, "app-domain-add-username")).toMatchObject({ value: "setup" });
      await submit(asked.out);
      expect(keyedSend.mock.calls[0]![5]).toMatchObject({ protection: { username: "setup", password: PASSWORD } });
    });

    it("an address that is being removed, redirects or is protected is not an open one: the box stays checked", () => {
      const rows: AppStackDomainDto[][] = [
        [{ ...DOMAIN, removing: true }],
        [{ ...DOMAIN, protection: { username: "setup" } }],
        [{ ...DOMAIN, redirectToDomainId: "sdom_2" }, { ...SECOND, protection: { username: "setup" } }],
      ];
      for (const initial of rows) {
        const out = callHooks(AppStackDomains, props({ firstRunInBrowser: true, initial }), en, {}, refs("")).out;
        expect(field(out, "app-domain-add-protect"), JSON.stringify(initial)).toMatchObject({ checked: true, disabled: true });
      }
    });

    it.each([
      ["en", en],
      ["it", itMsgs],
    ] as const)("tells, while every address is protected, to remove the password once the setup is done, and only then (%s)", (_l, m) => {
      const hint = format(m.apps.domains.firstRun.afterSetup, { options: m.apps.domains.options.open, protect: m.apps.domains.options.protect });
      const view = (over: Record<string, unknown>) => html(callHooks(AppStackDomains, props(over), m).out, m);
      const closed = { ...DOMAIN, protection: { username: "setup" } };
      expect(view({ firstRunInBrowser: true, initial: [closed] })).toContain(hint);
      expect(view({ firstRunInBrowser: true, initial: [closed, { ...SECOND, protection: { username: "setup" } }] })).toContain(hint);
      // Open to everyone, none, being removed, or another application: nothing to say.
      for (const over of [
        { firstRunInBrowser: true, initial: [DOMAIN] },
        { firstRunInBrowser: true, initial: [closed, SECOND] },
        { firstRunInBrowser: true, initial: [] },
        { firstRunInBrowser: true, initial: [{ ...closed, removing: true }] },
        { firstRunInBrowser: false, initial: [closed] },
        { initial: [closed] },
      ])
        expect(view(over), JSON.stringify(over)).not.toContain(hint);
      expect(hint).toContain(m.apps.domains.options.open);
    });

    it("a reader of the application, who can neither add an address nor open its options, gets neither the form nor the note", () => {
      const out = html(callHooks(AppStackDomains, props({ firstRunInBrowser: true, canUpdate: false, initial: [{ ...DOMAIN, protection: { username: "setup" } }] })).out);
      expect(out).toContain(en.apps.domains.status.active);
      expect(out).not.toContain("app-domain-add-");
      expect(out).not.toContain(format(en.apps.domains.firstRun.afterSetup, { options: en.apps.domains.options.open, protect: en.apps.domains.options.protect }));
    });
  });
});

describe("databases", () => {
  const props = (over: Record<string, unknown> = {}) => ({ orgId: ORG, stackId: "stk_a1", csrfToken: "csrf", initial: LINKS, canUpdate: true, ...over });
  // The button of a row; the destructive one is the confirmation inside the dialog.
  const rowButtons = (tree: unknown) => buttons(tree, en.apps.links.disconnect).filter((b) => b.props.variant !== "destructive");
  const quota = format(en.apps.links.limitReached, { databases: 4, applications: 8 });

  it("an application lists the databases it uses, where each is reached and its state, and offers the others", () => {
    const h = html(callHooks(AppStackLinks, props()).out);
    for (const t of ["orders-db", "Database MariaDB", "stk-db1-0123456789abcdef0123456789", "3306", en.apps.links.state.active, en.apps.links.connectHint]) {
      expect(h).toContain(t);
    }
    expect(h).toContain('href="/apps/stk_db1"');
    expect(h).toMatch(/<label[^>]*for="app-link-database"/);
    expect(h).toContain(format(en.apps.links.candidate, { name: "cache", kind: "Archivio Valkey" }));
    expect(h).toContain(format(en.apps.links.candidate, { name: "reports-db", kind: "Database PostgreSQL" }));
    expect(rowButtons(callHooks(AppStackLinks, props()).out)).toHaveLength(1);
    for (const absent of [en.apps.links.addressTitle, en.apps.links.usedByTitle, en.apps.links.pendingHint, en.apps.links.limit.replace("{n}", "4")]) {
      expect(h).not.toContain(absent);
    }
    expect(h).not.toMatch(/hp_app|hp_appnet|sha256|password/i);
  });

  it("a caller who may not update the application reads its databases and has no way to connect or disconnect one (#217)", () => {
    // The disconnect dialog is open in the state given: a caller without the right must not get it either.
    for (const [side, over] of [
      ["an application", {}],
      ["a database", { stackId: "stk_db1", initial: DATABASE_LINKS }],
    ] as const) {
      const read = callHooks(AppStackLinks, props({ ...over, canUpdate: false }), en, { 4: "slnk_1" }).out;
      expect(els(read).filter((e) => e.type === Button), side).toHaveLength(0);
      expect(els(read).filter((e) => e.type === "form"), side).toHaveLength(0);
      expect(byId(read, "app-link-database"), side).toBeUndefined();
      const h = html(read);
      for (const t of ["stk-db1-0123456789abcdef0123456789", "3306", en.apps.links.state.active]) expect(h, side).toContain(t);
      for (const t of [en.apps.links.disconnect, en.apps.links.disconnectTitle, en.apps.links.connect, en.apps.links.choose]) expect(h, side).not.toContain(t);
    }
    // On a database page the hint says how to connect an application from that application's page; the caller who may not update
    // cannot, since the candidates leave the database out. The applications that use it stay listed.
    const database = { stackId: "stk_db1", initial: DATABASE_LINKS };
    const dbRead = html(callHooks(AppStackLinks, props({ ...database, canUpdate: false })).out);
    expect(dbRead).toContain("team-notes");
    expect(dbRead).not.toContain(en.apps.links.usedByHint);
    expect(html(callHooks(AppStackLinks, props(database)).out)).toContain(en.apps.links.usedByHint);
    // What the application reads stays: the databases it uses, where each is reached, and the hint of how.
    const app = html(callHooks(AppStackLinks, props({ canUpdate: false })).out);
    for (const t of ["orders-db", "Database MariaDB", en.apps.links.connectHint]) expect(app).toContain(t);
    expect(app).not.toContain(format(en.apps.links.candidate, { name: "cache", kind: "Archivio Valkey" }));
    // Nothing to connect to is not told either: it explains a form this caller does not have, and links to the catalog.
    const alone = html(callHooks(AppStackLinks, props({ canUpdate: false, initial: { ...LINKS, candidates: [] } })).out);
    expect(alone).not.toContain(en.apps.links.noCandidates);
    const full = html(callHooks(AppStackLinks, props({ canUpdate: false, initial: { ...LINKS, links: [1, 2, 3, 4].map((n) => ({ ...LINK, id: `slnk_${n}`, databaseStackId: `stk_db${n}` })) } })).out);
    expect(full).not.toContain(en.apps.links.limit.replace("{n}", "4"));
    // The right to update brings the buttons and the form back.
    const allowed = callHooks(AppStackLinks, props(), en, { 4: "slnk_1" }).out;
    expect(buttons(allowed, en.apps.links.disconnect)).toHaveLength(2);
    expect(buttons(allowed, en.apps.links.connect)).toHaveLength(1);
    expect(byId(allowed, "app-link-database")).toBeDefined();
  });

  it("a database shows where it is reached and the applications that use it, and has no connect form", () => {
    const h = html(callHooks(AppStackLinks, props({ stackId: "stk_db1", initial: DATABASE_LINKS })).out);
    for (const t of [en.apps.links.addressTitle, "stk-db1-0123456789abcdef0123456789", "3306", en.apps.links.addressHint, en.apps.links.usedByTitle, "team-notes", en.apps.links.usedByHint]) {
      expect(h).toContain(t);
    }
    expect(h).toContain('href="/apps/stk_a1"');
    expect(h).not.toContain("app-link-database");
    expect(h).not.toContain(en.apps.links.connect);
    expect(h).not.toContain("Database MariaDB");

    const unused = html(callHooks(AppStackLinks, props({ initial: { ...DATABASE_LINKS, links: [] } })).out);
    expect(unused).toContain(en.apps.links.usedByNone);
    const closed = html(callHooks(AppStackLinks, props({ initial: { ...DATABASE_LINKS, connection: null, links: [] } })).out);
    expect(closed).toContain(en.apps.links.notLinkable);
    expect(closed).not.toContain(en.apps.links.addressHint);
  });

  describe("what to copy (#68)", () => {
    const L = en.apps.links;
    // The section hands the values to a helper component of its own: open each one, as the renderer would, and keep the copy buttons.
    const copies = (tree: unknown) =>
      els(tree)
        .flatMap((e) =>
          typeof e.type === "function" && e.type.name === "Address"
            ? els(callHooks(e.type as (p: unknown) => ReactNode, e.props).out)
            : e.type === Facts
              ? els((e.props.items as Array<{ value: unknown }>).map((f) => f.value))
              : [],
        )
        .filter((e) => e.type === CopyValue);
    const bare = { ...LINK.connection, database: null, user: null };
    // The host and the port are copied too, as the site's SFTP details are; they come first.
    const ADDRESS = [LINK.connection!.host, String(LINK.connection!.port)];

    it("a database names its database and its user, each with a button that copies it, and says the password is the one set at the install", () => {
      const { out } = callHooks(AppStackLinks, props({ stackId: "stk_db1", initial: DATABASE_LINKS }));
      const h = html(out);
      for (const t of [L.database, L.user, "<code class=\"select-all font-mono\">orders</code>", "<code class=\"select-all font-mono\">orders_app</code>", L.addressHint]) expect(h).toContain(t);
      expect(copies(out).map((e) => [e.props.value, e.props.label, e.props.owner])).toEqual([
        [ADDRESS[0], L.host, undefined],
        [ADDRESS[1], L.port, undefined],
        ["orders", L.database, undefined],
        ["orders_app", L.user, undefined],
      ]);
      // The page knows no password, so it shows no field for one and no value that looks like one.
      expect(h).not.toMatch(/<input|type="password"/);
      expect(L.addressHint).toMatch(/password is the one you set when you installed/);
      expect(itMsgs.apps.links.addressHint).toMatch(/password [èe] quella che hai impostato quando hai installato/);
      expect(h).not.toContain(L.addressHintNoNames);
    });

    it("an application shows the same two names under each database it uses", () => {
      const { out } = callHooks(AppStackLinks, props());
      const h = html(out);
      expect(h).toContain(L.database);
      expect(h).toContain(">orders_app<");
      expect(copies(out).map((e) => e.props.value)).toEqual(["orders", "orders_app"]);
      // Several databases can be listed: each button names the database it copies from.
      expect(copies(out).map((e) => e.props.owner)).toEqual([LINK.databaseName, LINK.databaseName]);
      const named = els(callHooks(CopyValue, { value: "orders", label: L.database, owner: "orders-db" }).out).find((e) => e.type === Button)!;
      expect(named.props["aria-label"]).toBe(format(L.copyNamedOf, { label: L.database, name: "orders-db" }));
      expect(itMsgs.apps.links.copyNamedOf).toContain("{name}");
    });

    it("a database with no user or no database name shows only what it has; one with neither (a cache) shows the address alone, with the shorter hint", () => {
      const only = (connection: unknown) => callHooks(AppStackLinks, props({ stackId: "stk_db1", initial: { ...DATABASE_LINKS, connection } })).out;
      const user = only({ ...bare, user: "app" });
      expect(copies(user).map((e) => e.props.value)).toEqual([...ADDRESS, "app"]);
      expect(html(user)).toContain(L.user);
      expect(html(user)).not.toContain(L.database);
      const none = html(only(bare));
      expect(copies(only(bare)).map((e) => e.props.value)).toEqual(ADDRESS);
      for (const gone of [L.database, L.user, L.addressHint]) expect(none).not.toContain(gone);
      expect(none).toContain(L.addressHintNoNames);
      expect(none).toContain("3306");
      for (const m of [en, itMsgs]) expect(m.apps.links.addressHintNoNames).not.toMatch(/password|parola d'ordine/i);
    });

    it("a name is shown as text, never as markup", () => {
      const h = html(callHooks(AppStackLinks, props({ stackId: "stk_db1", initial: { ...DATABASE_LINKS, connection: { ...bare, database: "<b>x</b>" } } })).out);
      expect(h).not.toContain("<b>x</b>");
      expect(h).toContain("&lt;b&gt;x&lt;/b&gt;");
    });

    it("the button copies the name and says so; when the browser refuses, it says that instead; the name is never put in state", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      try {
        const done = callHooks(CopyValue, { value: "orders", label: L.database });
        const button = els(done.out).find((e) => e.type === Button)!;
        expect(button.props["aria-label"]).toBe(format(L.copyNamed, { label: L.database }));
        expect(button.props.type).toBe("button");
        expect(textOf(button)).toBe(L.copy);
        await (button.props.onClick as () => Promise<void>)();
        expect(writeText).toHaveBeenCalledWith("orders");
        expect(done.sets).toEqual([[0, "copied"]]);
        expect(html(callHooks(CopyValue, { value: "orders", label: L.database }, en, { 0: "copied" }).out)).toContain(L.copied);
        writeText.mockRejectedValueOnce(new Error("denied"));
        const refused = callHooks(CopyValue, { value: "orders", label: L.database });
        await (els(refused.out).find((e) => e.type === Button)!.props.onClick as () => Promise<void>)();
        expect(refused.sets).toEqual([[0, "failed"]]);
        expect(html(callHooks(CopyValue, { value: "orders", label: L.database }, en, { 0: "failed" }).out)).toContain(L.copyFailed);
        vi.stubGlobal("navigator", {});
        const absent = callHooks(CopyValue, { value: "orders", label: L.database });
        await (els(absent.out).find((e) => e.type === Button)!.props.onClick as () => Promise<void>)();
        expect(absent.sets).toEqual([[0, "failed"]]);
        // The status line is there before anything is copied, so a screen reader announces what comes into it.
        expect(html(callHooks(CopyValue, { value: "orders", label: L.database }).out)).toMatch(/role="status"/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("the sentences exist in both languages, with the same keys", () => {
      for (const key of ["database", "user", "copy", "copied", "copyFailed", "copyNamed", "addressHint", "addressHintNoNames"] as const) {
        expect(en.apps.links[key], key).toMatch(/\S/);
        expect(itMsgs.apps.links[key], key).toMatch(/\S/);
        expect(itMsgs.apps.links[key], key).not.toBe(en.apps.links[key]);
      }
      expect(format(en.apps.links.copyNamed, { label: "X" })).toContain("X");
      expect(format(itMsgs.apps.links.copyNamed, { label: "X" })).toContain("X");
    });
  });

  it("null → section error; no link → the empty line; four links → the limit and no form; no other database → the catalog", () => {
    expect(html(callHooks(AppStackLinks, props({ initial: null })).out)).toContain(en.apps.detail.sectionError);
    expect(html(callHooks(AppStackLinks, props({ initial: { ...LINKS, links: [] } })).out)).toContain(en.apps.links.none);
    const four = Array.from({ length: 4 }, (_, i) => ({ ...LINK, id: `slnk_${i}`, databaseStackId: `stk_db${i}` }));
    const full = html(callHooks(AppStackLinks, props({ initial: { ...LINKS, links: four } })).out);
    expect(full).toContain(format(en.apps.links.limit, { n: 4 }));
    expect(full).not.toContain("app-link-database");
    const alone = html(callHooks(AppStackLinks, props({ initial: { ...LINKS, candidates: [] } })).out);
    expect(alone).toContain(en.apps.links.noCandidates);
    expect(alone).toMatch(new RegExp(`<a[^>]*href="/apps/new"[^>]*>${en.apps.links.catalog}<`));
    expect(alone).not.toContain("app-link-database");
  });

  it("a link that waits says it becomes active by itself; one being disconnected offers no button; no address reads as a dash", () => {
    const waiting = { ...LINKS, links: [{ ...LINK, state: "pending" as const }] };
    const w = html(callHooks(AppStackLinks, props({ initial: waiting })).out);
    expect(w).toContain(en.apps.links.state.pending);
    expect(w).toContain(en.apps.links.pendingHint);
    const leaving = { ...LINKS, links: [{ ...LINK, state: "removing" as const, connection: null }] };
    const { out } = callHooks(AppStackLinks, props({ initial: leaving }));
    expect(html(out)).toContain(en.apps.links.state.removing);
    expect(html(out)).toContain(`<p class="text-muted">${en.apps.links.noAddress}</p>`);
    expect(rowButtons(out)).toEqual([]);
    expect(html(callHooks(AppStackLinks, props({ initial: leaving }), itMsgs).out, itMsgs)).toContain("Scollegamento in corso");
  });

  it("connect sends the chosen database, the first one when none was chosen; the answer replaces the section", async () => {
    const next = { ...LINKS, links: [LINK, { ...LINK, id: "slnk_2", databaseStackId: "stk_db3", databaseName: "reports-db", databaseKind: "Database PostgreSQL" }], candidates: [LINKS.candidates[0]!] };
    keyedSend.mockResolvedValue({ ok: true, data: { data: next } });
    const chosen = callHooks(AppStackLinks, props(), en, { 1: "stk_db3" });
    await submit(chosen.out);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "connect:stk_db3", "POST", `${BASE}/links`, { databaseStackId: "stk_db3" });
    expect(chosen.sets).toContainEqual([0, next]);
    expect(chosen.sets).toContainEqual([1, ""]);
    expect(router.refresh).toHaveBeenCalledOnce();

    keyedSend.mockClear();
    // A choice that is no longer offered falls back to the first one, like no choice at all.
    for (const state of [{}, { 1: "stk_gone" }]) await submit(callHooks(AppStackLinks, props(), en, state).out);
    expect(keyedSend.mock.calls.map((c) => c[5])).toEqual([{ databaseStackId: "stk_db2" }, { databaseStackId: "stk_db2" }]);
  });

  it("a database that cannot be connected right now has its own sentence in both languages, and does not refresh the page (issue #382)", async () => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "database_busy" });
    for (const [msgs, text] of [
      [en, "This database cannot be connected right now: it is being installed, changed or removed."],
      [itMsgs, "Questo database ora non può essere collegato: è in installazione, in modifica o in rimozione."],
    ] as const) {
      expect(msgs.apps.reasons.database_busy).toBe(text);
      const { out, sets } = callHooks(AppStackLinks, props(), msgs);
      await submit(out);
      expect(sets).toContainEqual([3, text]);
      expect(sets.filter(([slot]) => slot === 0)).toEqual([]);
    }
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("an answer that is not the section is not shown, and nothing is sent while a call is running", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { ...LINKS, role: "proxy" } } });
    const odd = callHooks(AppStackLinks, props());
    await submit(odd.out);
    expect(odd.sets.filter(([slot]) => slot === 0)).toEqual([]);
    expect(router.refresh).toHaveBeenCalledOnce();

    keyedSend.mockClear();
    await submit(callHooks(AppStackLinks, props(), en, { 2: true }).out);
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it("the limit of links has its own sentence; the other refusals read as their reason", async () => {
    for (const [refusal, text] of [
      [{ code: "VALIDATION_ERROR", reason: "STACK_QUOTA_EXCEEDED" }, quota],
      [{ code: "VALIDATION_ERROR", reason: "database_not_linkable" }, en.apps.reasons.database_not_linkable],
      [{ code: "VALIDATION_ERROR", reason: "not_a_database" }, en.apps.reasons.not_a_database],
      [{ code: "VALIDATION_ERROR", reason: "database_as_application" }, en.apps.reasons.database_as_application],
      [{ code: "RESOURCE_LOCKED", reason: "deploying" }, format(en.apps.reasons.status, { status: en.apps.status.deploying })],
    ] as const) {
      keyedSend.mockResolvedValue({ ok: false, ...refusal });
      const { out, sets } = callHooks(AppStackLinks, props());
      await submit(out);
      expect(sets, refusal.reason).toContainEqual([3, text]);
      expect(sets.filter(([slot]) => slot === 0), refusal.reason).toEqual([]);
    }
    expect(quota).not.toBe(en.apps.reasons.STACK_QUOTA_EXCEEDED);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("an answer the web tier made up refreshes the page and says the change may still be being applied; a link that exists refreshes it and says so", async () => {
    for (const [refusal, name, text] of [
      [{ code: "INTERNAL_ERROR" }, "a timeout", en.apps.links.stillApplying],
      [{ code: "OPERATION_AMBIGUOUS" }, "a lost connection", en.apps.links.stillApplying],
      // The link may already be active (a stale tab): only its own sentence is true for pending and active.
      [{ code: "ALREADY_EXISTS", reason: "link_exists" }, "a link that exists", en.apps.reasons.link_exists],
    ] as const) {
      router.refresh.mockClear();
      keyedSend.mockResolvedValue({ ok: false, ...refusal });
      const connecting = callHooks(AppStackLinks, props());
      await submit(connecting.out);
      expect(router.refresh, name).toHaveBeenCalledOnce();
      expect(connecting.sets, name).toContainEqual([3, text]);
      expect(connecting.sets.filter(([slot]) => slot === 0), name).toEqual([]);

      router.refresh.mockClear();
      const { out, sets } = callHooks(AppStackLinks, props(), en, { 4: "slnk_1" });
      await (buttons(out, en.apps.links.disconnect).find((b) => b.props.variant === "destructive")!.props.onClick as () => Promise<void>)();
      expect(router.refresh, name).toHaveBeenCalledOnce();
      expect(sets, name).toContainEqual([3, text]);
    }
    expect(en.apps.links.stillApplying).not.toBe(en.apps.reasons.link_exists);
    expect(itMsgs.apps.links.stillApplying).not.toBe(en.apps.links.stillApplying);
    expect(en.apps.links.stillApplying).toMatch(/\bmay\b/);
    expect(itMsgs.apps.links.stillApplying).toMatch(/\bpotrebbe\b/);
  });

  it("the other refusals do not refresh the page and keep their own sentence", async () => {
    for (const refusal of [
      { code: "VALIDATION_ERROR", reason: "database_not_linkable" },
      { code: "RESOURCE_LOCKED", reason: "deploying" },
      { code: "NOT_FOUND" },
      { code: "" },
    ]) {
      keyedSend.mockResolvedValue({ ok: false, ...refusal });
      const { out, sets } = callHooks(AppStackLinks, props());
      await submit(out);
      expect(sets, refusal.code).not.toContainEqual([3, en.apps.links.stillApplying]);
    }
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("disconnect asks first and names both sides, then deletes the link and shows the answer", async () => {
    const closed = callHooks(AppStackLinks, props());
    (rowButtons(closed.out)[0]!.props.onClick as () => void)();
    expect(closed.sets).toEqual([[4, "slnk_1"]]);
    expect(keyedSend).not.toHaveBeenCalled();

    const { out, sets } = callHooks(AppStackLinks, props(), en, { 4: "slnk_1" });
    const h = html(out);
    expect(h).toContain(en.apps.links.disconnectTitle);
    expect(h).toContain(format(en.apps.links.disconnectBody, { application: "team-notes", database: "orders-db" }));
    const after = { ...LINKS, links: [], candidates: [{ stackId: "stk_db1", name: "orders-db", kind: "Database MariaDB" }, ...LINKS.candidates] };
    keyedSend.mockResolvedValue({ ok: true, data: { data: after } });
    const confirm = buttons(out, en.apps.links.disconnect).find((b) => b.props.variant === "destructive");
    await (confirm!.props.onClick as () => Promise<void>)();
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "disconnect:slnk_1", "DELETE", `${BASE}/links/slnk_1`, {});
    expect(sets).toContainEqual([0, after]);
    expect(sets).toContainEqual([4, null]);
    expect(html(callHooks(AppStackLinks, props()).out)).not.toContain(en.apps.links.disconnectTitle);
  });

  it("a refresh of the page brings the fresh answer; a failed read keeps what is shown", () => {
    const fresh = { ...LINKS, links: [{ ...LINK, state: "active" as const }] };
    const stale = { ...LINKS, links: [{ ...LINK, state: "pending" as const }] };
    const { sets, effects } = callHooks(AppStackLinks, props({ initial: fresh }), en, { 0: stale });
    for (const f of effects) f();
    expect(sets).toContainEqual([0, fresh]);
    const failed = callHooks(AppStackLinks, props({ initial: null }), en, { 0: stale });
    for (const f of failed.effects) f();
    expect(failed.sets).toEqual([]);
  });

  it("the page names the section by what the application is: «External databases» or «Connection», and hides it when external databases are disabled with no links (#540)", async () => {
    expect(h2s(await page())).toContain(en.apps.detail.section.links);
    answer({ [UP]: ok({ ...DETAIL, isDatabase: true }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/links`]: ok(DATABASE_LINKS) });
    const h = await page();
    expect(h2s(h)).toContain(en.apps.detail.section.connection);
    expect(h2s(h)).not.toContain(en.apps.detail.section.links);
    expect(h).toContain(en.apps.links.addressTitle);

    // Self-contained template (externalDatabases: false) with no links: the panel is omitted.
    answer({
      [UP]: ok(DETAIL),
      [`${UP}/deployments?limit=20`]: ok([]),
      [`${UP}/domains`]: ok([]),
      [`${UP}/links`]: ok({ ...LINKS, acceptsLinks: false, links: [], candidates: [] }),
    });
    const hidden = await page();
    expect(h2s(hidden)).not.toContain(en.apps.detail.section.links);
    expect(hidden).not.toContain(en.apps.links.catalog);

    // Upgraded from an older version while a link remained: the panel stays so the user can disconnect it, without a connect form.
    answer({
      [UP]: ok(DETAIL),
      [`${UP}/deployments?limit=20`]: ok([]),
      [`${UP}/domains`]: ok([]),
      [`${UP}/links`]: ok({ ...LINKS, acceptsLinks: false, candidates: [] }),
    });
    const remaining = await page();
    expect(h2s(remaining)).toContain(en.apps.detail.section.links);
    expect(remaining).toContain(LINK.databaseName);
    expect(remaining).toContain(en.apps.links.notAccepted);
    expect(remaining).not.toContain(en.apps.links.catalog);
    expect(remaining).not.toContain(en.apps.links.connect);
  });

  it("issue #269: the backup section is told about linked databases from the links the page already read, with no other request", async () => {
    const NOTE = {
      en: "The data of the databases this application uses are not in these backups: back them up and restore them from each database's page.",
      it: "I dati dei database usati da questa applicazione non sono in questi backup: si salvano e si ripristinano dalla pagina di ciascun database.",
    } as const;
    const read = async (detail: unknown, links: unknown) => {
      answer({ [UP]: ok(detail), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: links });
      const tree = await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
      return els(tree).find((e) => e.type === AppStackBackups)!.props.linkedDatabases;
    };
    expect(await read(DETAIL, ok(LINKS))).toBe(true);
    expect(await read(DETAIL, ok({ ...LINKS, links: [] }))).toBe(false);
    expect(await read(DETAIL, fail(500, "INTERNAL_ERROR"))).toBe(false);
    expect(await read({ ...DETAIL, isDatabase: true }, ok(DATABASE_LINKS))).toBe(false);
    for (const [l, m] of [["en", en], ["it", itMsgs]] as const) {
      loc.value = l;
      answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: ok(LINKS) });
      expect(await page()).toContain(NOTE[l]);
      answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/backups`]: ok(BACKUPS), [`${UP}/links`]: ok({ ...LINKS, links: [] }) });
      expect(await page(), m.apps.detail.section.backups).not.toContain(NOTE[l]);
    }
    // The links are read for their own section (the overview) and for this one (the data page): a page asks nothing more.
    expect(reads().filter((p) => p.endsWith("/links"))).toHaveLength(2 * reads().filter((p) => p === UP).length);
  });

  it("the private values and the backups are told what the application is, even when its links could not be read (#179, #192)", async () => {
    const read = async (detail: unknown, links: unknown) => {
      answer({ [UP]: ok(detail), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/links`]: links });
      const tree = await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
      return {
        secrets: els(tree).find((e) => e.type === AppStackSecrets)!.props.database,
        backups: els(tree).find((e) => e.type === AppStackBackups)!.props.database,
      };
    };
    expect(await read({ ...DETAIL, isDatabase: true }, ok(DATABASE_LINKS))).toEqual({ secrets: true, backups: true });
    expect(await read({ ...DETAIL, isDatabase: true }, fail(500, "INTERNAL_ERROR"))).toEqual({ secrets: true, backups: true });
    expect(await read(DETAIL, fail(500, "INTERNAL_ERROR"))).toEqual({ secrets: false, backups: false });
  });

  it("a database never installed does not tell its customer that a value is only used by a database created again (#179)", async () => {
    const read = async (detail: unknown) => {
      answer({ [UP]: ok(detail), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/links`]: ok(DATABASE_LINKS) });
      const tree = await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
      return {
        secrets: els(tree).find((e) => e.type === AppStackSecrets)!.props.database,
        backups: els(tree).find((e) => e.type === AppStackBackups)!.props.database,
      };
    };
    // The first install uses the value: the hint would be false. What the other sections say stays true of a draft.
    expect(await read({ ...DETAIL, isDatabase: true, status: "draft", revisionNumber: null, installed: null })).toEqual({ secrets: false, backups: true });
    // Every database that was installed has the hint, with `installed` null: it is set only after a change that failed halfway.
    for (const status of ["running", "degraded", "stopped"] as const)
      expect(await read({ ...DETAIL, isDatabase: true, status, installed: null }), status).toEqual({ secrets: true, backups: true });
  });

  it("the section is named by what the application is, not by whether its links could be read (#108)", async () => {
    const without = { [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/links`]: fail(500, "INTERNAL_ERROR") };
    // a database whose connection could not be read still has a «Connection», never «Databases»
    answer({ [UP]: ok({ ...DETAIL, isDatabase: true }), ...without });
    const database = await page();
    expect(h2s(database)).toContain(en.apps.detail.section.connection);
    expect(h2s(database)).not.toContain(en.apps.detail.section.links);
    expect(database).toContain(en.apps.detail.sectionError);
    // and an application is not named after a database because of what its links say
    answer({ [UP]: ok(DETAIL), ...without });
    const application = await page();
    expect(h2s(application)).toContain(en.apps.detail.section.links);
    expect(h2s(application)).not.toContain(en.apps.detail.section.connection);
  });
});

describe("address options (ADR-0037)", () => {
  const INGRESS = [
    { componentKey: "web", port: 8080 },
    { componentKey: "admin", port: 9000 },
  ];
  const SECOND: AppStackDomainDto = { ...DOMAIN, id: "sdom_2", hostname: "notes2.example.test", status: "pending", certificateStatus: "requested", certificateExpiresAt: null, isPrimary: false };
  const THIRD: AppStackDomainDto = { ...SECOND, id: "sdom_3", hostname: "old.example.test", redirectToDomainId: "sdom_2" };
  const PASSWORD = "correct horse battery";
  const PLAIN = { redirectTo: "", compression: false, protect: false, username: "", password: "", paths: [] };
  const API_PATH = { pathPrefix: "/api", target: "admin:9000", stripPrefix: true, uid: 0 };
  const o = en.apps.domains.options;
  const props = (over: Record<string, unknown> = {}) => ({
    orgId: ORG,
    stackId: "stk_a1",
    csrfToken: "csrf",
    initial: [DOMAIN, SECOND],
    ingress: INGRESS,
    pathTargets: INGRESS,
    pending: false,
    canUpdate: true,
    ...over,
  });
  const dialogProps = (over: Record<string, unknown> = {}) => ({
    domain: DOMAIN,
    rows: [DOMAIN, SECOND],
    ingress: INGRESS,
    busy: false,
    error: null,
    onSave: vi.fn(),
    onClose: vi.fn(),
    ...over,
  });
  const dialogOf = (tree: unknown) => els(tree).find((e) => e.type === AppStackDomainOptions);
  const save = (tree: unknown, body: unknown) => (dialogOf(tree)!.props.onSave as (b: unknown) => Promise<void>)(body);
  const alerts = (h: string) => h.match(/role="alert"/g) ?? [];
  /** The opening tag of the field with that id, whatever the order of its attributes. */
  const tag = (h: string, id: string) => h.match(new RegExp(`<(?:input|select)\\b[^>]*\\sid="${id}"[^>]*>`))?.[0] ?? "";

  it("the form builds the four options together, and every body it builds is one the API accepts", () => {
    const built = [
      buildDomainOptions(PLAIN, false),
      buildDomainOptions({ ...PLAIN, compression: true, protect: true, username: " guest ", password: PASSWORD }, false),
      buildDomainOptions({ ...PLAIN, protect: true, username: "guest" }, true),
      buildDomainOptions({ ...PLAIN, paths: [{ ...API_PATH, pathPrefix: " /api " }, { pathPrefix: "/docs/v2", target: "web:8080", stripPrefix: false }] }, false),
      buildDomainOptions({ ...PLAIN, redirectTo: "sdom_2", compression: true, protect: true, username: "-bad", password: "x", paths: [{ ...API_PATH, pathPrefix: "api" }] }, false),
    ];
    const bodies = built.map((b) => (b.ok ? b.body : null));
    expect(bodies).toEqual([
      { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] },
      { redirectToDomainId: null, compression: true, protection: { username: "guest", password: PASSWORD }, pathRoutes: [] },
      // an empty password field keeps the one already stored: the key is left out, not sent empty
      { redirectToDomainId: null, compression: false, protection: { username: "guest" }, pathRoutes: [] },
      {
        redirectToDomainId: null,
        compression: false,
        protection: null,
        pathRoutes: [
          { pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true },
          { pathPrefix: "/docs/v2", componentKey: "web", port: 8080, stripPrefix: false },
        ],
      },
      // a redirecting address sends no password and no path, whatever its hidden fields hold; compression is kept
      { redirectToDomainId: "sdom_2", compression: true, protection: null, pathRoutes: [] },
    ]);
    for (const body of bodies) expect(UpdateAppStackDomainInputSchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
    expect(Object.keys(bodies[2]!.protection!)).toEqual(["username"]);
  });

  it("names the field to correct instead of sending a body the API would refuse without saying which", () => {
    const problems = (form: Partial<Parameters<typeof buildDomainOptions>[0]>, hasPassword = false) => {
      const built = buildDomainOptions({ ...PLAIN, ...form }, hasPassword);
      return built.ok ? null : built.problems;
    };
    expect(problems({ protect: true, username: "guest" })).toEqual({ password: "passwordRequired" });
    expect(problems({ protect: true, username: "guest", password: "short" })).toEqual({ password: "password" });
    expect(problems({ protect: true, username: "guest", password: "pässword-with-accent" })).toEqual({ password: "password" });
    expect(problems({ protect: true, username: "guest", password: "x".repeat(129) })).toEqual({ password: "password" });
    expect(problems({ protect: true, username: "-guest", password: PASSWORD })).toEqual({ username: "username" });
    expect(problems({ protect: true, username: "a".repeat(33), password: PASSWORD })).toEqual({ username: "username" });
    expect(problems({ protect: true }, true)).toEqual({ username: "username" });
    for (const pathPrefix of ["", "api", "/", "/.well-known", "/api/", "/a b", `/${"a".repeat(33)}`, "/a/b/c/d/e", `/${"a".repeat(32)}/${"b".repeat(32)}`])
      expect(problems({ paths: [{ ...API_PATH, pathPrefix }] }), pathPrefix).toEqual({ "path:0": "path" });
    expect(problems({ paths: [API_PATH, { pathPrefix: "/api", target: "web:8080", stripPrefix: false }] })).toEqual({ "path:1": "pathTwice" });
    expect(problems({ protect: true, username: "?", paths: [{ ...API_PATH, pathPrefix: "x" }] })).toEqual({
      username: "username",
      password: "passwordRequired",
      "path:0": "path",
    });
    // protection not asked for: what its fields hold is not judged
    expect(problems({ protect: false, username: "-bad", password: "x" })).toBeNull();
    // what the form refuses is what the API's schema refuses
    for (const pathPrefix of ["api", "/", "/.well-known", "/api/", `/${"a".repeat(32)}/${"b".repeat(32)}`]) {
      const body = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [{ pathPrefix, componentKey: "web", port: 8080, stripPrefix: false }] };
      expect(UpdateAppStackDomainInputSchema.safeParse(body).success, pathPrefix).toBe(false);
    }
  });

  describe("a password too easy to guess, and the one the form suggests (#347)", () => {
    const WEAK = ["aaaaaaaaaaaa", "abababababab", "abcdefghijkl", "123456789012", "qwertyuiop12", "password1234", "Welcome2026!", "admin1234567", "wordpress123"];
    const form = (over: Partial<Parameters<typeof buildDomainOptions>[0]> = {}) => ({ ...PLAIN, protect: true, username: "guest", ...over });
    const refusal = (over: Partial<Parameters<typeof buildDomainOptions>[0]> = {}, hasPassword = false) => {
      const built = buildDomainOptions(form(over), hasPassword);
      return built.ok ? null : built.problems;
    };
    const field = () => ({ value: "", type: "password" });

    it.each(WEAK)("%s is named as too easy to guess, and the API's schema refuses it too", (password) => {
      expect(refusal({ password })).toEqual({ password: "weakPassword" });
      const body = { redirectToDomainId: null, compression: false, protection: { username: "guest", password }, pathRoutes: [] };
      expect(UpdateAppStackDomainInputSchema.safeParse(body).success).toBe(false);
    });

    it("refuses the user name as the password in any case; a short one is still only too short; a stored password and what is not asked for are not judged", () => {
      expect(refusal({ username: "team-notes-admin", password: "Team-Notes-Admin" })).toEqual({ password: "weakPassword" });
      expect(refusal({ password: "aaaa" })).toEqual({ password: "password" });
      expect(refusal({}, true)).toBeNull();
      expect(refusal({ protect: false, password: "password1234" })).toBeNull();
      expect(buildDomainOptions({ ...form({ password: "password1234" }), redirectTo: "sdom_2" }, false).ok).toBe(true);
      for (const password of [PASSWORD, "Routing-Canary-Pass-0001", generateAppRoutePassword()]) {
        const built = buildDomainOptions(form({ password }), false);
        expect(built.ok, password).toBe(true);
        if (built.ok) expect(UpdateAppStackDomainInputSchema.safeParse(built.body).success, password).toBe(true);
      }
    });

    it("says it in words, in both languages, tied to the password field, and sends nothing", async () => {
      for (const m of [en, itMsgs]) {
        const text = m.apps.domains.options.problems.weakPassword;
        const h = html(callHooks(AppStackDomainOptions, dialogProps(), m, { 2: true, 3: "guest", 5: { password: "weakPassword" } }).out, m);
        expect(h).toContain(text);
        expect(alerts(h)).toHaveLength(1);
        expect(tag(h, "app-domain-password")).toContain('aria-invalid="true"');
        expect(tag(h, "app-domain-password")).toContain('aria-describedby="app-domain-password-note app-domain-password-problem"');
      }
      expect(itMsgs.apps.domains.options.problems.weakPassword).not.toBe(o.problems.weakPassword);
      const onSave = vi.fn();
      const { out, sets } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 2: true, 3: "guest" });
      (byId(out, "app-domain-password")!.props.ref as { current: unknown }).current = { value: "password1234" };
      await submit(out);
      expect(onSave).not.toHaveBeenCalled();
      expect(sets).toEqual([[5, { password: "weakPassword" }]]);
    });

    it("has its own words for the suggestion in both languages, and names the reason of a refusal rather than the list", () => {
      for (const key of ["suggest", "suggested", "copy", "copied", "copyFailed"] as const) {
        expect(o[key], key).not.toBe("");
        expect(itMsgs.apps.domains.options[key], key).not.toBe("");
        expect(itMsgs.apps.domains.options[key], key).not.toBe(o[key]);
      }
      for (const m of [en, itMsgs]) expect(m.apps.domains.options.problems.weakPassword).not.toMatch(/password1234|qwerty|wordpress|123456/i);
    });

    it("offers the suggestion beside the password field while the address is protected, wired to that field", () => {
      expect(suggestionOf(callHooks(AppStackDomainOptions, dialogProps()).out)).toBeUndefined();
      const { out } = callHooks(AppStackDomainOptions, dialogProps(), en, { 2: true, 3: "guest" });
      const suggest = suggestionOf(out)!;
      expect(suggest.props.fieldRef).toBe(byId(out, "app-domain-password")!.props.ref);
      expect(suggest.props.busy).toBe(false);
      expect(html(out)).toContain(o.suggest);
      expect(suggestionOf(callHooks(AppStackDomainOptions, dialogProps({ busy: true }), en, { 2: true, 3: "guest" }).out)!.props.busy).toBe(true);
      // a redirecting address has no password field, so no suggestion either
      expect(suggestionOf(callHooks(AppStackDomainOptions, dialogProps(), en, { 0: "sdom_2", 2: true }).out)).toBeUndefined();
    });

    it("Suggest a password writes 20 characters the rule accepts into that field, shows them as text, and keeps them in no state", async () => {
      const onSave = vi.fn();
      const { out, sets } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 2: true, 3: "guest", 5: { password: "weakPassword", username: "username" } });
      const suggest = suggestionOf(out)!;
      const input = field();
      (suggest.props.fieldRef as { current: unknown }).current = input;
      const child = callHooks(RoutePasswordSuggest, suggest.props as never);
      expect(buttons(child.out, o.copy)).toHaveLength(0);
      clickOn(child.out, o.suggest)();
      expect(input.value).toHaveLength(20);
      expect(appRoutePasswordProblem(input.value, "guest")).toBeNull();
      expect(input.type).toBe("text");
      expect(child.sets).toEqual([[0, true], [1, "no"]]);
      expect(JSON.stringify(child.sets)).not.toContain(input.value);
      // the form stops showing the refusal of the password it replaced, and keeps the other problems
      (suggest.props.onSuggest as () => void)();
      expect(sets).toContainEqual([5, { username: "username" }]);
      // a second click draws another one
      const first = input.value;
      clickOn(child.out, o.suggest)();
      expect(input.value).not.toBe(first);
      // the password goes out with the save, from the field, and nowhere else
      await submit(out);
      expect(onSave).toHaveBeenCalledWith({ redirectToDomainId: null, compression: false, protection: { username: "guest", password: input.value }, pathRoutes: [] });
      expect(UpdateAppStackDomainInputSchema.safeParse(onSave.mock.calls[0]![0]).success).toBe(true);
      expect(JSON.stringify(sets)).not.toContain(input.value);
      expect(keyedSend).not.toHaveBeenCalled();
      expect(fetchUpstream).not.toHaveBeenCalled();
    });

    it("the note and the copy button come only once a password was suggested, the button is off while saving, and nothing happens with no field", () => {
      const props = { id: "app-domain-password", fieldRef: { current: field() } as never, busy: false };
      const fresh = html(callHooks(RoutePasswordSuggest, props).out);
      expect(fresh).toContain(o.suggest);
      expect(fresh).not.toContain(o.copy);
      expect(fresh).not.toContain(o.suggested);
      expect(fresh).toMatch(/role="status"/);
      expect(alerts(fresh)).toHaveLength(0);
      const shown = html(callHooks(RoutePasswordSuggest, props, en, { 0: true, 1: "no" }).out);
      expect(shown).toContain(o.copy);
      expect(shown).toContain(o.suggested);
      expect(html(callHooks(RoutePasswordSuggest, props, en, { 0: true, 1: "yes" }).out)).toContain(o.copied);
      expect(html(callHooks(RoutePasswordSuggest, props, en, { 0: true, 1: "failed" }).out)).toContain(o.copyFailed);
      for (const [text, state] of [[o.suggest, {}], [o.copy, { 0: true }]] as const) {
        expect(buttons(callHooks(RoutePasswordSuggest, { ...props, busy: true }, en, state).out, text)[0]!.props.disabled, text).toBe(true);
        expect(buttons(callHooks(RoutePasswordSuggest, props, en, state).out, text)[0]!.props, text).toMatchObject({ type: "button" });
      }
      const none = callHooks(RoutePasswordSuggest, { ...props, fieldRef: { current: null } });
      clickOn(none.out, o.suggest)();
      expect(none.sets).toEqual([]);
    });

    it("Copy puts the password shown in the field on the clipboard and says so; when the browser refuses, it says that instead", async () => {
      const input = { value: "Kx93Qm27VrZp8Lw5Nt6B", type: "text" };
      const props = { id: "app-domain-password", fieldRef: { current: input } as never, busy: false };
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      try {
        const done = callHooks(RoutePasswordSuggest, props, en, { 0: true });
        await clickOn(done.out, o.copy)();
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith(input.value);
        expect(done.sets).toEqual([[1, "yes"]]);
        expect(JSON.stringify(done.sets)).not.toContain(input.value);
        writeText.mockRejectedValueOnce(new Error("denied"));
        const refused = callHooks(RoutePasswordSuggest, props, en, { 0: true });
        await clickOn(refused.out, o.copy)();
        expect(refused.sets).toEqual([[1, "failed"]]);
        vi.stubGlobal("navigator", {});
        const absent = callHooks(RoutePasswordSuggest, props, en, { 0: true });
        await clickOn(absent.out, o.copy)();
        expect(absent.sets).toEqual([[1, "failed"]]);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("each row has its Options button, named after its address, and says in words what is set", () => {
    const rows = [
      { ...DOMAIN, protection: { username: "guest" }, pathRoutes: [{ pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true }] },
      { ...SECOND, redirectToDomainId: "sdom_1" },
    ];
    const { out, sets } = callHooks(AppStackDomains, props({ initial: rows }));
    const h = html(out);
    for (const text of [o.summary.protected, format(o.summary.paths, { n: 1 }), format(o.summary.redirect, { hostname: "notes.example.test" })]) expect(h).toContain(text);
    // One menu per address, named after it, and Options is in it.
    expect(menusOf(out).map((m) => [m.label, m.items.map((i) => i.label).includes(o.open)])).toEqual(
      rows.map((d) => [format(en.apps.domains.actionsFor, { hostname: d.hostname }), true]),
    );
    const plain = html(callHooks(AppStackDomains, props()).out);
    for (const text of [o.summary.protected, format(o.summary.paths, { n: 0 }), format(o.summary.redirect, { hostname: "" }).trim()]) expect(plain).not.toContain(text);

    const open = buttons(out, o.open);
    expect(open).toHaveLength(2);
    expect(dialogOf(out)).toBeUndefined();
    (open[1]!.props.onClick as () => void)();
    expect(sets).toEqual([
      [4, null],
      [11, null],
      [7, null],
      [6, "sdom_2"],
    ]);
  });

  it("while the saved options are not published yet, every address that shows one says they are not active yet", () => {
    const rows = [
      { ...DOMAIN, protection: { username: "guest" } },
      { ...SECOND, redirectToDomainId: "sdom_1" },
      { ...DOMAIN, id: "sdom_3", hostname: "paths.example.test", pathRoutes: [{ pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true }] },
      { ...DOMAIN, id: "sdom_4", hostname: "plain.example.test", compression: true },
    ];
    const pending = html(callHooks(AppStackDomains, props({ initial: rows, pending: true })).out);
    expect(pending.split(o.summary.pending)).toHaveLength(4);
    expect(html(callHooks(AppStackDomains, props({ initial: rows })).out)).not.toContain(o.summary.pending);
    expect(itMsgs.apps.domains.options.summary.pending).not.toBe(o.summary.pending);
  });

  it("the dialog is for the chosen address; a refusal is shown once, inside it", () => {
    const { out } = callHooks(AppStackDomains, props(), en, { 3: true, 4: "refused in words", 6: "sdom_2" });
    const dialog = dialogOf(out)!;
    expect(dialog.key).toBe("sdom_2");
    expect(dialog.props).toMatchObject({ domain: SECOND, rows: [DOMAIN, SECOND], ingress: INGRESS, busy: true, error: "refused in words" });
    const h = html(out);
    expect(h).toContain(`<h2>${format(o.title, { hostname: "notes2.example.test" })}</h2>`);
    expect(alerts(h)).toHaveLength(1);
    expect(h.indexOf("refused in words")).toBeGreaterThan(h.indexOf("<h2>"));
    // an address that left the list has no dialog, and the refusal is back on the page
    const gone = html(callHooks(AppStackDomains, props(), en, { 4: "refused in words", 6: "sdom_9" }).out);
    expect(gone).not.toContain("<h2>");
    expect(alerts(gone)).toHaveLength(1);
    (dialog.props.onClose as () => void)();
  });

  it("offers as path targets only those the application takes now, not every entry point of the version asked for", () => {
    const withPath = { ...DOMAIN, pathRoutes: [{ pathPrefix: "/w", componentKey: "web", port: 8080, stripPrefix: false }] };
    const { out } = callHooks(AppStackDomains, props({ initial: [withPath, SECOND], pathTargets: INGRESS.slice(0, 1) }), en, { 6: "sdom_1" });
    expect(dialogOf(out)!.props.ingress).toEqual(INGRESS.slice(0, 1));
    const h = html(out);
    expect(h).toMatch(/<option[^>]*value="web:8080"/);
    expect(h).not.toMatch(/<option[^>]*value="admin:9000"/);
    // the new address form still offers every entry point of the version asked for
    expect(byId(out, "app-domain-target")).toBeDefined();
  });

  it("offers as destinations only the other addresses that show the application; a destination cannot redirect in turn", () => {
    const rows = [DOMAIN, SECOND, THIRD];
    const h = html(callHooks(AppStackDomainOptions, dialogProps({ rows })).out);
    const select = h.match(/<select[^>]*id="app-domain-redirect"[\s\S]*?<\/select>/)![0];
    expect([...select.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((x) => x[1])).toEqual([o.redirectNone, "notes2.example.test"]);
    expect(h).toContain(o.redirectHint);

    const destination = html(callHooks(AppStackDomainOptions, dialogProps({ domain: SECOND, rows })).out);
    expect(destination).not.toContain("app-domain-redirect");
    expect(destination).toContain(o.redirectIsTarget);
    const alone = html(callHooks(AppStackDomainOptions, dialogProps({ rows: [DOMAIN] })).out);
    expect(alone).not.toContain("app-domain-redirect");
    expect(alone).toContain(o.redirectNoTarget);    // An address being removed is no destination (issue #112).
    const going = { ...SECOND, removing: true };
    const leaving = html(callHooks(AppStackDomainOptions, dialogProps({ rows: [DOMAIN, going] })).out);
    expect(leaving).not.toContain("app-domain-redirect");
    expect(leaving).toContain(o.redirectNoTarget);
  });

  it("while the address redirects, password, compression and paths are not offered", () => {
    const stored = { ...THIRD, compression: true };
    const h = html(callHooks(AppStackDomainOptions, dialogProps({ domain: stored, rows: [DOMAIN, SECOND, stored] })).out);
    expect(h).toContain(o.redirectOn);
    expect(h).toMatch(/<option[^>]*value="sdom_2"[^>]*selected=""/);
    for (const id of ["app-domain-protect", "app-domain-username", "app-domain-password", "app-domain-compression", "app-domain-path-0"]) expect(h).not.toContain(`id="${id}"`);
    expect(h).not.toContain(o.pathsAdvanced);
    const off = html(callHooks(AppStackDomainOptions, dialogProps({ domain: stored, rows: [DOMAIN, SECOND, stored] }), en, { 0: "" }).out);
    for (const id of ["app-domain-protect", "app-domain-compression"]) expect(off).toContain(`id="${id}"`);
    expect(tag(off, "app-domain-compression")).toContain('checked=""');
  });

  it("the password field is write-only: no value in the markup, and nothing but the user name of a stored protection", () => {
    const stored = { ...DOMAIN, protection: { username: "guest", passwordHash: "$apr1$planted" } } as unknown as AppStackDomainDto;
    const h = html(callHooks(AppStackDomainOptions, dialogProps({ domain: stored })).out);
    const input = tag(h, "app-domain-password");
    for (const a of [/type="password"/, /autocomplete="new-password"/i, /spellcheck="false"/i, /aria-describedby="app-domain-password-note"/]) expect(input).toMatch(a);
    expect(input).not.toMatch(/\svalue=/);
    expect(tag(h, "app-domain-username")).toContain('value="guest"');
    expect(h).toContain(o.passwordKeep);
    expect(h).not.toContain(o.passwordNew);
    expect(h).not.toContain("apr1");
    // a certificate in use: the note about an unprotected connection is not shown
    expect(h).not.toContain(o.insecure);

    const fresh = html(callHooks(AppStackDomainOptions, dialogProps({ domain: SECOND }), en, { 2: true }).out);
    expect(fresh).toContain(o.passwordNew);
    expect(fresh).toContain(o.insecure);
    expect(html(callHooks(AppStackDomainOptions, dialogProps({ domain: SECOND })).out)).not.toContain("app-domain-password");
  });

  it("the password option says what it also stops: the application's own calls to its address (#177)", () => {
    // The checkbox is described by this note, so the sentence is read with it; it is there before the box is ticked.
    const noteOf = (h: string) => h.match(/<p[^>]*id="app-domain-protect-note"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
    const sentence = "The application's own calls to this address are refused too: in WordPress, scheduled posts and automatic updates may stop.";
    for (const ticked of [false, true]) {
      const h = html(callHooks(AppStackDomainOptions, dialogProps(), en, ticked ? { 2: true } : {}).out);
      expect(noteOf(h), `ticked ${ticked}`).toContain(sentence);
      expect(noteOf(h), `ticked ${ticked}`).toContain(o.protectHint);
    }
    expect(o.protectSelfCalls).toBe(sentence);
    expect(itMsgs.apps.domains.options.protectSelfCalls).toBe(
      "Anche le chiamate dell'applicazione a questo indirizzo sono rifiutate: in WordPress gli articoli programmati e gli aggiornamenti automatici possono fermarsi.",
    );
    // An address that redirects offers no password, so it says nothing about one.
    const stored = { ...THIRD, compression: true };
    expect(html(callHooks(AppStackDomainOptions, dialogProps({ domain: stored, rows: [DOMAIN, SECOND, stored] })).out)).not.toContain(sentence);
  });

  it("paths stay under their advanced section: each has its own labelled fields, up to four", () => {
    const stored = { ...DOMAIN, pathRoutes: [{ pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true }] };
    const { out, sets } = callHooks(AppStackDomainOptions, dialogProps({ domain: stored }));
    const h = html(out);
    expect(h).toMatch(/<details[^>]*open=""/);
    expect(tag(h, "app-domain-path-0")).toContain('value="/api"');
    expect(tag(h, "app-domain-path-0-strip")).toContain('checked=""');
    expect(h).toMatch(/<option[^>]*value="admin:9000"[^>]*selected=""/);
    for (const text of [format(o.path, { n: 1 }), format(o.pathTarget, { n: 1 }), format(o.pathStrip, { n: 1 }), o.pathsHint]) expect(h).toContain(text);
    expect(h).toContain(`aria-label="${format(o.pathRemove, { n: 1 })}"`);

    (buttons(out, o.pathAdd)[0]!.props.onClick as () => void)();
    expect(sets).toContainEqual([4, [API_PATH, { pathPrefix: "", target: "web:8080", stripPrefix: false, uid: expect.any(Number) }]]);
    (els(out).find((e) => e.props["aria-label"] === format(o.pathRemove, { n: 1 }))!.props.onClick as () => void)();
    expect(sets).toContainEqual([4, []]);

    const closed = html(callHooks(AppStackDomainOptions, dialogProps()).out);
    expect(closed).toContain(o.pathsAdvanced);
    expect(closed).not.toMatch(/<details[^>]*open/);
    const four = Array.from({ length: 4 }, (_, i) => ({ ...API_PATH, pathPrefix: `/p${i}` }));
    expect(html(callHooks(AppStackDomainOptions, dialogProps(), en, { 4: four }).out)).not.toContain(o.pathAdd);
    // a target the application no longer offers stays visible, as itself
    const gone = html(callHooks(AppStackDomainOptions, dialogProps(), en, { 4: [{ ...API_PATH, target: "old:7000" }] }).out);
    expect(gone).toMatch(new RegExp(`<option[^>]*value="old:7000"[^>]*>${o.pathTargetGone}</option>`));
    // an application with nothing to show on the web has no paths to offer
    expect(html(callHooks(AppStackDomainOptions, dialogProps({ ingress: [] })).out)).not.toContain(o.pathsAdvanced);
  });

  it("save hands over the options built from the form; the password field keeps what was typed until the dialog closes", async () => {
    const onSave = vi.fn();
    const { out, sets } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 1: true, 2: true, 3: "guest", 4: [API_PATH] });
    const ref = byId(out, "app-domain-password")!.props.ref as { current: { value: string } | null };
    ref.current = { value: PASSWORD };
    await submit(out);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      redirectToDomainId: null,
      compression: true,
      protection: { username: "guest", password: PASSWORD },
      pathRoutes: [{ pathPrefix: "/api", componentKey: "admin", port: 9000, stripPrefix: true }],
    });
    // The page closes the dialog on success, which takes the field with it; a refusal leaves it for the next Save.
    expect(ref.current.value).toBe(PASSWORD);
    expect(sets).toEqual([[5, {}]]);
    expect(JSON.stringify(sets)).not.toContain(PASSWORD);
    // while a save is running, a second one is not sent
    const busy = callHooks(AppStackDomainOptions, dialogProps({ onSave, busy: true }));
    await submit(busy.out);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("a refused save keeps the typed password, and the second Save sends that same password (issue #136)", async () => {
    const { out: page } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
    const onSave = dialogOf(page)!.props.onSave as (b: unknown) => Promise<void>;
    const { out } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 1: true, 2: true, 3: "guest" });
    const ref = byId(out, "app-domain-password")!.props.ref as { current: { value: string } | null };
    ref.current = { value: PASSWORD };
    keyedSend.mockResolvedValueOnce({ ok: false, code: "RESOURCE_LOCKED", reason: "failed" }).mockResolvedValueOnce({ ok: true, data: { data: [DOMAIN, SECOND] } });

    await submit(out);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(ref.current.value).toBe(PASSWORD);
    await submit(out);

    expect(keyedSend).toHaveBeenCalledTimes(2);
    const bodies = keyedSend.mock.calls.map((call) => call[5] as { protection: { username: string; password?: string } });
    expect(bodies.map((b) => b.protection.password)).toEqual([PASSWORD, PASSWORD]);
    // Both went out under the one action name, so a retry after a lost reply is a replay of the same request.
    expect(keyedSend.mock.calls.map((call) => call[2])).toEqual(["options:sdom_1", "options:sdom_1"]);
  });

  it.each([
    ["a status refusal", { ok: false, code: "RESOURCE_LOCKED", reason: "failed" }],
    ["too many requests", { ok: false, code: "RATE_LIMITED" }],
    ["a server error", { ok: false, code: "INTERNAL_ERROR" }],
    ["a lost reply", { ok: false, code: "" }],
  ])("%s keeps the password field and shows the reason in the open dialog (issue #136)", async (_name, refusal) => {
    const { out: page, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
    const onSave = dialogOf(page)!.props.onSave as (b: unknown) => Promise<void>;
    const { out } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 1: true, 2: true, 3: "guest" });
    const ref = byId(out, "app-domain-password")!.props.ref as { current: { value: string } | null };
    ref.current = { value: PASSWORD };
    keyedSend.mockResolvedValue(refusal);
    await submit(out);
    expect(ref.current.value).toBe(PASSWORD);
    expect(sets.filter(([slot]) => slot === 6 || slot === 7)).toEqual([[7, null]]); // still editing, nothing announced
    expect(JSON.stringify(sets)).not.toContain(PASSWORD);
  });

  it("the dialog is rendered only while an address is being edited, so closing it leaves no field behind (issue #136)", async () => {
    expect(dialogOf(callHooks(AppStackDomains, props(), en, { 6: "sdom_1" }).out)).toBeDefined();
    const closed = callHooks(AppStackDomains, props(), en, { 6: null });
    expect(dialogOf(closed.out)).toBeUndefined();
    expect(html(closed.out)).not.toContain("app-domain-password");
    // Cancel, Escape and a click outside all end in onClose, which is the page's setEditing(null).
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
    (dialogOf(out)!.props.onClose as () => void)();
    expect(sets).toContainEqual([6, null]);
  });

  it("a form with something to correct sends nothing and says where, each message tied to its field", async () => {
    const onSave = vi.fn();
    const { out, sets } = callHooks(AppStackDomainOptions, dialogProps({ onSave }), en, { 2: true, 3: "guest" });
    await submit(out);
    expect(onSave).not.toHaveBeenCalled();
    expect(sets).toEqual([[5, { password: "passwordRequired" }]]);

    const wrong = { username: "username", password: "passwordRequired", "path:0": "pathTwice" };
    const h = html(callHooks(AppStackDomainOptions, dialogProps(), en, { 2: true, 3: "-x", 4: [API_PATH], 5: wrong }).out);
    expect(alerts(h)).toHaveLength(3);
    for (const text of [o.problems.username, o.problems.passwordRequired, o.problems.pathTwice]) expect(h).toContain(text);
    for (const [id, describedBy] of [
      ["app-domain-username", "app-domain-username-problem"],
      ["app-domain-password", "app-domain-password-note app-domain-password-problem"],
      ["app-domain-path-0", "app-domain-paths-note app-domain-path-0-problem"],
    ] as const) {
      expect(tag(h, id), id).toContain('aria-invalid="true"');
      expect(tag(h, id), id).toContain(`aria-describedby="${describedBy}"`);
    }
    for (const id of ["app-domain-username-problem", "app-domain-password-problem", "app-domain-path-0-problem"]) expect(h).toContain(`id="${id}"`);
  });

  it("saving is one PATCH for that address: the answered list replaces the rows, the dialog closes and the page says so", async () => {
    const body = { redirectToDomainId: null, compression: true, protection: { username: "guest", password: PASSWORD }, pathRoutes: [] };
    const answered = [{ ...DOMAIN, compression: true, protection: { username: "guest" } }, SECOND];
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
    keyedSend.mockResolvedValue({ ok: true, data: { data: answered } });
    await save(out, body);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "options:sdom_1", "PATCH", `${BASE}/domains/sdom_1`, body);
    for (const set of [
      [0, answered],
      [6, null],
      [7, o.saved],
    ])
      expect(sets).toContainEqual(set);
    expect(router.refresh).toHaveBeenCalledOnce();
    const h = html(callHooks(AppStackDomains, props(), en, { 7: o.saved }).out);
    expect(h).toMatch(new RegExp(`<p role="status"[^>]*>${o.saved}</p>`));
    expect(alerts(h)).toHaveLength(0);
  });

  it("the page says when the saved options take effect, as the answer says: in a few moments, or when the application starts", async () => {
    const body = { redirectToDomainId: null, compression: true, protection: null, pathRoutes: [] };
    for (const [applies, text] of [
      ["shortly", o.saved],
      ["at_start", o.savedAtStart],
    ] as const) {
      const { out, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
      keyedSend.mockResolvedValue({ ok: true, data: { data: [DOMAIN, SECOND], applies } });
      await save(out, body);
      expect(sets.filter(([slot]) => slot === 7), applies).toEqual([[7, null], [7, text]]);
    }
    expect(o.savedAtStart).not.toBe(o.saved);
    expect(itMsgs.apps.domains.options.savedAtStart).not.toBe(itMsgs.apps.domains.options.saved);
  });

  it("an application whose web address cannot be rewritten now refuses the change, and the dialog says why", async () => {
    const body = { redirectToDomainId: null, compression: true, protection: null, pathRoutes: [] };
    const { out, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "failed" });
    await save(out, body);
    expect(sets).toContainEqual([4, format(en.apps.reasons.status, { status: en.apps.status.failed })]);
    expect(sets.filter(([slot]) => slot === 6 || slot === 7)).toEqual([[7, null]]);
  });

  it("a refusal keeps the dialog open and reads in words; while a request runs no second one is sent", async () => {
    const body = { redirectToDomainId: "sdom_2", compression: false, protection: null, pathRoutes: [] };
    for (const reason of ["redirect_target", "redirect_chain", "password_required", "unknown_ingress"] as const) {
      const { out, sets } = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason });
      await save(out, body);
      expect(sets, reason).toContainEqual([4, en.apps.reasons[reason]]);
      expect(sets.filter(([slot]) => slot === 6 || slot === 7), reason).toEqual([[7, null]]);
    }
    // each reason has its own sentence, not the generic one of its code
    for (const reason of ["redirect_target", "redirect_chain", "password_required"] as const) expect(en.apps.reasons[reason]).not.toBe(en.errors.VALIDATION_ERROR);
    expect(router.refresh).not.toHaveBeenCalled();

    keyedSend.mockClear();
    await save(callHooks(AppStackDomains, props(), en, { 3: true, 6: "sdom_1" }).out, body);
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it("an answer the web tier made up refreshes the page and says the change may still be being applied, for an add, a change and a removal (#235)", async () => {
    const body = { redirectToDomainId: null, compression: true, protection: null, pathRoutes: [] };
    for (const [refusal, name] of [
      [{ code: "INTERNAL_ERROR" }, "a timeout"],
      [{ code: "OPERATION_AMBIGUOUS" }, "a lost connection"],
    ] as const) {
      keyedSend.mockResolvedValue({ ok: false, ...refusal });

      router.refresh.mockClear();
      const adding = callHooks(AppStackDomains, props(), en, { 1: "later.example.test" });
      await submit(adding.out);
      expect(router.refresh, `add after ${name}`).toHaveBeenCalledOnce();
      expect(adding.sets, `add after ${name}`).toContainEqual([4, en.apps.links.stillApplying]);
      expect(adding.sets.filter(([slot]) => slot === 0 || slot === 1), `add after ${name}`).toEqual([]);

      router.refresh.mockClear();
      const changing = callHooks(AppStackDomains, props(), en, { 6: "sdom_1" });
      await save(changing.out, body);
      expect(router.refresh, `change after ${name}`).toHaveBeenCalledOnce();
      expect(changing.sets, `change after ${name}`).toContainEqual([4, en.apps.links.stillApplying]);
      expect(changing.sets.filter(([slot]) => slot === 6), `change after ${name}`).toEqual([]);

      router.refresh.mockClear();
      const removing = callHooks(AppStackDomains, props(), en, { 5: "sdom_1" });
      await (buttons(removing.out, en.apps.domains.remove).find((b) => b.props.variant === "destructive")!.props.onClick as () => Promise<void>)();
      expect(router.refresh, `removal after ${name}`).toHaveBeenCalledOnce();
      expect(removing.sets, `removal after ${name}`).toContainEqual([4, en.apps.links.stillApplying]);
    }
    // The words of the databases fit a list of addresses too: what is saved is shown, and the change may still follow.
    expect(en.apps.links.stillApplying).not.toMatch(/database|link/i);
    expect(itMsgs.apps.links.stillApplying).not.toMatch(/database|collegament/i);
  });

  it("the other refusals of an address do not refresh the page and keep their own sentence (#235)", async () => {
    for (const refusal of [{ code: "DOMAIN_CONFLICT" }, { code: "VALIDATION_ERROR", reason: "unknown_ingress" }, { code: "NOT_FOUND" }]) {
      keyedSend.mockResolvedValue({ ok: false, ...refusal });
      const { out, sets } = callHooks(AppStackDomains, props(), en, { 1: "later.example.test" });
      await submit(out);
      expect(sets, refusal.code).not.toContainEqual([4, en.apps.links.stillApplying]);
    }
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("Italian has its own words for every option, none of them the proxy's", () => {
    const words = JSON.stringify([itMsgs.apps.domains.options, en.apps.domains.options, itMsgs.apps.reasons, en.apps.reasons]);
    for (const jargon of [/middleware/i, /router/i, /traefik/i, /proxy/i, /basic ?auth/i, /gzip/i, /htpasswd/i, /apr1/i]) expect(words).not.toMatch(jargon);
    const h = html(callHooks(AppStackDomainOptions, dialogProps({ domain: { ...DOMAIN, protection: { username: "guest" } } }), itMsgs).out, itMsgs);
    for (const text of ["Reindirizza a", "Proteggi con password", "Comprimi le risposte", "Percorsi"]) expect(h).toContain(text);
  });
});

// ADR-0042: the card «Scheduled tasks». The customer sees a name, when it runs by itself and how the last runs went;
// nothing shows or sends what the task executes.
describe("scheduled tasks", () => {
  const RUN_ID = "srun_0123456789abcdef01234567";
  const TASKS: AppStackTaskDto[] = [
    {
      key: "save",
      label: "Save now",
      description: "Writes the data to disk.",
      componentKey: "cache",
      schedule: { frequency: "weekly", weekday: 7, hourUtc: 3 },
      nextRunAt: "2026-11-29T03:00:00.000Z",
      skipped: { at: "2026-11-22T03:00:00.000Z", reason: "not_running", pending: false },
      lastRun: { id: RUN_ID, taskKey: "save", trigger: "schedule", status: "failed", problem: null, requestedAt: NOW, startedAt: NOW, endedAt: NOW },
    },
    { key: "count", label: "Count the notes", description: "", componentKey: "web", schedule: { frequency: "never" }, nextRunAt: null, skipped: null, lastRun: null },
  ];
  const RUNS: AppStackTaskRunDto[] = [
    { ...TASKS[0]!.lastRun!, output: "saving <b>now</b>\nERR disk full", outputTruncated: true },
    {
      id: "srun_aaaaaaaaaaaaaaaaaaaaaaaa",
      taskKey: "save",
      trigger: "manual",
      status: "not_started",
      problem: "component_not_running",
      requestedAt: NOW,
      startedAt: null,
      endedAt: NOW,
      output: "",
      outputTruncated: false,
    },
  ];
  const props = { orgId: ORG, stackId: "stk_a1", csrfToken: "csrf", initial: TASKS, run: { allowed: true, reason: null } as AppStackTasksDto["run"], canControl: true };
  const local = (hour: number, locale: string) => {
    const d = new Date();
    d.setUTCHours(hour, 0, 0, 0);
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(d);
  };

  it("the tasks page shows its section before the history, with a line of its own when the installed version has no tasks", async () => {
    answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/tasks`]: ok({ tasks: TASKS, run: { allowed: true, reason: null } }) });
    const tree = await pageTree();
    const h = html(tree);
    const s = en.apps.detail.section;
    expect(h2s(h)).toEqual([
      s.status,
      s.components,
      s.links,
      s.resources,
      s.domains,
      s.data,
      en.apps.secrets.title,
      s.backups,
      s.managedServices,
      s.tasks,
      s.history,
      s.settings,
      s.ha,
      s.danger,
      s.logs,
    ]);
    expect(h).toContain("Save now");
    expect(h).toContain("Writes the data to disk.");
    expect(menuOf(tree).map((i) => i.label)).toContain(en.apps.tasks.runNow);
    answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/tasks`]: ok({ tasks: [], run: { allowed: true, reason: null } }) });
    expect(h2s(await page())).toContain(s.tasks);
    expect(await page()).toContain(en.apps.tasks.none);
  });

  it("the page tells each panel what the caller may do, from the detail: update for the values, the databases and the addresses, control for the tasks (#217)", async () => {
    const read = async (can: { update: boolean; control: boolean }) => {
      answer({ [UP]: ok({ ...DETAIL, can }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/tasks`]: ok({ tasks: TASKS, run: { allowed: true, reason: null } }) });
      const tree = await AppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
      const of = (type: unknown) => els(tree).find((e) => e.type === type)!.props;
      return {
        tasks: of(AppStackTasks).canControl,
        secrets: of(AppStackSecrets).canUpdate,
        links: of(AppStackLinks).canUpdate,
        domains: of(AppStackDomains).canUpdate,
      };
    };
    expect(await read({ update: true, control: true })).toEqual({ tasks: true, secrets: true, links: true, domains: true });
    expect(await read({ update: true, control: false })).toEqual({ tasks: false, secrets: true, links: true, domains: true });
    expect(await read({ update: false, control: true })).toEqual({ tasks: true, secrets: false, links: false, domains: false });
    expect(await read({ update: false, control: false })).toEqual({ tasks: false, secrets: false, links: false, domains: false });
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: no word of the card names what runs underneath", (_n, m) => {
    const words = JSON.stringify([m.apps.tasks, m.apps.detail.section.tasks, m.apps.progress.title.task, m.apps.progress.taskFailed]);
    expect(words).not.toMatch(/container|docker|comand|command|codice di uscita|exit code|argv|argoment|argument|cron|shell/i);
    expect(m.apps.detail.section.tasks).toBe(m === en ? "Scheduled tasks" : "Attività programmate");
    expect(m.apps.tasks.runNow).toBe(m === en ? "Run now" : "Esegui ora");
  });

  it("says when a task runs by itself in whole UTC hours with the reader's local time", () => {
    const t = en.apps.tasks.schedule;
    expect(appStackTaskScheduleText(en, { frequency: "never" }, "en")).toBe(t.never);
    expect(appStackTaskScheduleText(en, { frequency: "hourly" }, "en")).toBe(t.hourly);
    // In UTC itself the local day and hour are the UTC ones (the zone is passed, never the global one changed).
    const utc = { now: new Date("2026-11-24T10:00:00.000Z"), timeZone: "UTC" };
    const hourInUtc = (hour: number) =>
      new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 10, 24, hour)));
    expect(appStackTaskScheduleText(en, { frequency: "daily", hourUtc: 23 }, "en", utc)).toBe(format(t.daily, { utc: "23:00", local: hourInUtc(23) }));
    expect(appStackTaskScheduleText(itMsgs, { frequency: "weekly", weekday: 7, hourUtc: 3 }, "it", utc)).toBe(
      format(itMsgs.apps.tasks.schedule.weekly, { day: "domenica", utc: "03:00", localDay: "domenica", local: "03:00" }),
    );
    expect(appStackTaskScheduleText(en, { frequency: "weekly", weekday: 1, hourUtc: 0 }, "en", utc)).toContain("Monday");
    // The form's choice is sent with the fields its frequency uses, and no other.
    expect(appStackTaskScheduleOf("never", 5, 2)).toEqual({ frequency: "never" });
    expect(appStackTaskScheduleOf("hourly", 5, 2)).toEqual({ frequency: "hourly" });
    expect(appStackTaskScheduleOf("daily", 5, 2)).toEqual({ frequency: "daily", hourUtc: 5 });
    expect(appStackTaskScheduleOf("weekly", 5, 2)).toEqual({ frequency: "weekly", weekday: 2, hourUtc: 5 });
  });

  it("names the local day beside the local hour, both read from the next time it runs (issue #159)", () => {
    const words = (text: string) => text.replace(/\s/g, " ");
    const at = (schedule: AppStackTaskSchedule, m: Messages, locale: string, timeZone: string, now = "2026-11-24T10:00:00.000Z") =>
      words(appStackTaskScheduleText(m, schedule, locale, { now: new Date(now), timeZone }));
    const weekly = (weekday: number, hourUtc: number): AppStackTaskSchedule => ({ frequency: "weekly", weekday, hourUtc });
    const sentence = (day: string, utc: string, localDay: string, local: string) =>
      format(itMsgs.apps.tasks.schedule.weekly, { day, utc, localDay, local });
    // Ahead of UTC across midnight: Monday 23:00 UTC is Tuesday in Athens (UTC+2 in winter), and 04:30 Tuesday in India.
    expect(at(weekly(1, 23), itMsgs, "it", "Europe/Athens")).toBe(sentence("lunedì", "23:00", "martedì", "01:00"));
    expect(at(weekly(1, 23), itMsgs, "it", "Asia/Kolkata")).toBe(sentence("lunedì", "23:00", "martedì", "04:30"));
    expect(at(weekly(1, 23), en, "en", "Europe/Athens")).toBe(
      format(en.apps.tasks.schedule.weekly, { day: "Monday", utc: "23:00", localDay: "Tuesday", local: "01:00 AM" }),
    );
    // Behind UTC across midnight: Monday 03:00 UTC is still Sunday evening in New York (UTC-5 in winter).
    expect(at(weekly(1, 3), itMsgs, "it", "America/New_York")).toBe(sentence("lunedì", "03:00", "domenica", "22:00"));
    expect(at(weekly(7, 3), itMsgs, "it", "America/New_York")).toBe(sentence("domenica", "03:00", "sabato", "22:00"));
    // Same day: both days are still written, so the sentence has one form.
    expect(at(weekly(1, 3), itMsgs, "it", "Europe/Athens")).toBe(sentence("lunedì", "03:00", "lunedì", "05:00"));
    // The hour belongs to the time it runs, not to today: Rome changes its clock on 25 October 2026, between now and then.
    expect(at(weekly(1, 23), itMsgs, "it", "Europe/Rome", "2026-10-20T10:00:00.000Z")).toBe(sentence("lunedì", "23:00", "martedì", "00:00"));
    expect(at({ frequency: "daily", hourUtc: 23 }, itMsgs, "it", "Europe/Rome", "2026-10-26T10:00:00.000Z")).toBe(
      format(itMsgs.apps.tasks.schedule.daily, { utc: "23:00", local: "00:00" }),
    );
    // Neither "never" nor "hourly" names a day or an hour.
    expect(at({ frequency: "never" }, itMsgs, "it", "Europe/Athens")).toBe(itMsgs.apps.tasks.schedule.never);
    expect(at({ frequency: "hourly" }, itMsgs, "it", "Europe/Athens")).toBe(itMsgs.apps.tasks.schedule.hourly);
    // The sentences take the local day in both languages, and the form says its day is a UTC day.
    for (const m of [en, itMsgs]) expect(m.apps.tasks.schedule.weekly).toContain("{localDay}");
    for (const m of [en, itMsgs]) {
      expect(m.apps.tasks.schedule.weekday).toContain("UTC");
      const editing = { 4: "save", 5: { frequency: "weekly", hourUtc: 5, weekday: 2 } };
      expect(html(callHooks(AppStackTasks, props, m, editing).out, m)).toContain(`>${m.apps.tasks.schedule.weekday}</label>`);
    }
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: before the page is mounted the schedule and the hour choices name the UTC hour only, mounted they add the reader's zone (#108)", (locale, m) => {
    const t = m.apps.tasks.schedule;
    const zone = "Asia/Kolkata";
    const when = { now: new Date("2026-11-24T10:00:00.000Z"), timeZone: zone };
    const localOf = (iso: string) => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: zone }).format(new Date(iso));
    const OWN_ZONE = /your time zone|nel tuo fuso orario/;
    const daily: AppStackTaskSchedule = { frequency: "daily", hourUtc: 23 };
    const weekly: AppStackTaskSchedule = { frequency: "weekly", weekday: 1, hourUtc: 23 };
    // The sentence, with the option the component passes before it is mounted: the UTC part alone, no local hour or day.
    const dailyUtc = appStackTaskScheduleText(m, daily, locale, { ...when, local: false });
    const weeklyUtc = appStackTaskScheduleText(m, weekly, locale, { ...when, local: false });
    expect(dailyUtc).toBe(format(t.dailyUtc, { utc: "23:00" }));
    expect(weeklyUtc).toBe(format(t.weeklyUtc, { day: m.apps.tasks.weekdays.d1, utc: "23:00" }));
    for (const text of [dailyUtc, weeklyUtc]) {
      expect(text).toContain("23:00 UTC");
      expect(text).not.toMatch(OWN_ZONE);
      expect(text).not.toContain(localOf("2026-11-24T23:00:00.000Z"));
    }
    // "Never" and "every hour" have no hour to name either way.
    expect(appStackTaskScheduleText(m, { frequency: "never" }, locale, { local: false })).toBe(t.never);
    expect(appStackTaskScheduleText(m, { frequency: "hourly" }, locale, { local: false })).toBe(t.hourly);
    // Without the option, as before: the reader's local hour and day.
    expect(appStackTaskScheduleText(m, daily, locale, when)).toBe(format(t.daily, { utc: "23:00", local: localOf("2026-11-24T23:00:00.000Z") }));

    // The page as the server renders it (not mounted), then mounted.
    const sunday = format(t.weeklyUtc, { day: m.apps.tasks.weekdays.d7, utc: "03:00" });
    const server = html(callHooks(AppStackTasks, props, m).out, m);
    expect(server).toContain(sunday);
    expect(server).not.toMatch(OWN_ZONE);
    const mounted = html(callHooks(AppStackTasks, props, m, { 9: true }).out, m);
    expect(mounted).toContain(appStackTaskScheduleText(m, TASKS[0]!.schedule, locale));
    expect(mounted).toMatch(OWN_ZONE);
    expect(mounted).not.toContain(sunday);

    // The hour choices: the stored value is the UTC hour in both, the text is "05:00 UTC" until mounted.
    const editing = { 4: "save", 5: { frequency: "weekly", hourUtc: 5, weekday: 2 } };
    const hourOptions = (state: Record<number, unknown>) =>
      [...html(callHooks(AppStackTasks, props, m, { ...editing, ...state }).out, m).matchAll(/<option value="(\d+)"[^>]*>([^<]*)<\/option>/g)].filter(([, , text]) =>
        /\bUTC\b/.test(text!),
      );
    const before = hourOptions({});
    expect(before).toHaveLength(24);
    for (const [, value, text] of before) {
      expect(text).toBe(format(t.hourOptionUtc, { utc: `${String(value).padStart(2, "0")}:00` }));
      expect(text).not.toMatch(OWN_ZONE);
    }
    const after = hourOptions({ 9: true });
    expect(after).toHaveLength(24);
    for (const [, value, text] of after) expect(text).toBe(format(t.hourOption, { utc: `${String(value).padStart(2, "0")}:00`, local: local(Number(value), locale) }));
    expect(after.map(([, v]) => Number(v))).toEqual(before.map(([, v]) => Number(v)));
  });

  it("each task shows its name, its schedule, the skipped time and how the last run went", () => {
    // Mounted (slot 9): the schedule sentence has the reader's local hour too (#108).
    const h = html(callHooks(AppStackTasks, props, en, { 9: true }).out);
    expect(h).toContain(en.apps.tasks.intro);
    expect(h).toMatch(/<h3[^>]*>Save now<\/h3>/);
    expect(h).toContain(appStackTaskScheduleText(en, TASKS[0]!.schedule, "en"));
    expect(h).toContain("every Sunday at 03:00 UTC (");
    expect(h).toContain(en.apps.tasks.schedule.never);
    expect(h).toContain(en.apps.tasks.status.failed);
    expect(h).toContain(en.apps.tasks.trigger.schedule);
    expect(h).toContain(en.apps.tasks.never);
    expect(h).toContain(en.apps.tasks.skipped.not_running.split("{date}")[1]!);
    expect(h).toContain(en.apps.tasks.next.split("{date}")[0]!);
    expect(buttons(callHooks(AppStackTasks, props).out, en.apps.tasks.runNow)).toHaveLength(2);
    // The component the task belongs to is not named to the customer.
    expect(h).not.toMatch(/cache|exit|srun_/);
  });

  it("a caller who may not control the application reads its tasks and has no button or form to run or schedule one (#217)", () => {
    // The schedule form is open in the state given, and the run is off for a reason: a caller without the right gets neither.
    const editing = { 4: "save", 5: { frequency: "weekly", hourUtc: 5, weekday: 2 } };
    // Mounted (slot 9), so the schedule sentence is the one with the reader's local hour (#108).
    const read = callHooks(AppStackTasks, { ...props, canControl: false, run: { allowed: false, reason: "busy" as const } }, en, { ...editing, 9: true }).out;
    expect(buttons(read, en.apps.tasks.runNow)).toHaveLength(0);
    expect(buttons(read, en.apps.tasks.schedule.change)).toHaveLength(0);
    expect(els(read).filter((e) => e.type === "form")).toHaveLength(0);
    expect(byId(read, "app-task-save-frequency")).toBeUndefined();
    const h = html(read);
    expect(h).not.toContain(en.apps.tasks.runOff.busy);
    // What it shows to read stays: the tasks, their schedule, the next and the last run, and the list of runs.
    expect(h).toMatch(/<h3[^>]*>Save now<\/h3>/);
    expect(h).toContain(appStackTaskScheduleText(en, TASKS[0]!.schedule, "en"));
    expect(h).toContain(en.apps.tasks.next.split("{date}")[0]!);
    expect(h).toContain(en.apps.tasks.status.failed);
    expect(buttons(read, en.apps.tasks.runs.show)).toHaveLength(2);
    // The right to control brings them back.
    const allowed = callHooks(AppStackTasks, props, en, editing).out;
    expect(buttons(allowed, en.apps.tasks.runNow)).toHaveLength(2);
    expect(buttons(allowed, en.apps.tasks.schedule.change)).toHaveLength(2);
    expect(byId(allowed, "app-task-save-frequency")).toBeDefined();
  });

  it("an open block names its task: the schedule of the first and the runs of the second each head their own", () => {
    const [first, second] = TASKS as [AppStackTaskDto, AppStackTaskDto];
    // Slot 4 is the task being scheduled, 6 the task whose runs are shown, 7 its runs.
    const out = callHooks(AppStackTasks, props, en, { 4: first.key, 5: { frequency: "daily", hourUtc: 5, weekday: 2 }, 6: second.key, 7: [] }).out;
    const sections = els(out).filter((e) => e.type === "section");
    expect(sections).toHaveLength(2);
    const heading = (id: string) => textOf(byId(out, id)!.props.children);
    expect(heading(`app-task-${first.key}-schedule-title`)).toBe(format(en.apps.tasks.schedule.title, { name: first.label }));
    expect(heading(`app-task-${second.key}-runs-title`)).toBe(format(en.apps.tasks.runs.title, { name: second.label }));
    expect(sections.map((e) => e.props["aria-labelledby"])).toEqual([`app-task-${first.key}-schedule-title`, `app-task-${second.key}-runs-title`]);
    const form = els(out).find((e) => e.type === "form")!;
    expect(form.props["aria-labelledby"]).toBe(`app-task-${first.key}-schedule-title`);
    // Cancel comes before Save, so the primary button is last.
    const labelsOf = els(form).filter((e) => e.type === Button).map((e) => textOf(e.props.children));
    expect(labelsOf).toEqual([en.apps.actions.cancel, en.apps.tasks.schedule.save]);
    // The rows keep their dividers: no row drops its border for an open block.
    expect(html(out)).not.toContain("border-b-0");
  });

  it("the run-now item points at the reason it is off, and the next run shows on a phone too", () => {
    const out = callHooks(AppStackTasks, { ...props, run: { allowed: false, reason: "not_running" as const } }, en).out;
    const item = els(out).filter((e) => e.type === RowActionsItem && textOf(e.props.children) === en.apps.tasks.runNow)[0]!;
    expect(item.props["aria-describedby"]).toBe(`app-task-${TASKS[0]!.key}-run-off`);
    expect(byId(out, `app-task-${TASKS[0]!.key}-run-off`)).toBeDefined();
    const phone = els(out).find((e) => e.type === "div" && String(e.props.className).includes("sm:hidden"))!;
    expect(html(phone)).toContain(en.apps.tasks.next.split("{date}")[0]!);
  });

  it("«Run now» is off, with the reason the run route would give, when a run cannot be asked now (issue #156)", async () => {
    const off = (reason: NonNullable<AppStackTasksDto["run"]["reason"]>, m: Messages = en, initial: AppStackTaskDto[] = TASKS) =>
      callHooks(AppStackTasks, { ...props, initial, run: { allowed: false, reason } }, m).out;
    const times = (text: string, in_: string) => in_.split(text).length - 1;
    for (const m of [en, itMsgs]) {
      const t = m.apps.tasks;
      expect(new Set(Object.values(t.runOff)).size).toBe(4);
      for (const reason of ["busy", "not_running", "unavailable", "forbidden"] as const) {
        const out = off(reason, m);
        // Every task of the list: the button cannot be pressed, and the reason is written beside it.
        expect(buttons(out, t.runNow).map((b) => b.props.disabled), reason).toEqual([true, true]);
        expect(times(t.runOff[reason], html(out, m)), reason).toBe(2);
      }
      // A task whose own run is queued or running is already told by its status: no second sentence, the button stays off.
      const own: AppStackTaskDto[] = [{ ...TASKS[0]!, lastRun: { ...TASKS[0]!.lastRun!, status: "running", endedAt: null } }, TASKS[1]!];
      const out = off("busy", m, own);
      expect(buttons(out, t.runNow).map((b) => b.props.disabled)).toEqual([true, true]);
      expect(times(t.runOff.busy, html(out, m))).toBe(1);
      expect(html(out, m)).toContain(t.status.running);
      // Only the busy reason is told by that status: a run that cannot be asked for another reason still says why.
      expect(times(t.runOff.forbidden, html(off("forbidden", m, own), m))).toBe(2);
    }
    // Allowed: the buttons are on (the page's own request in flight still turns them off) and nothing explains.
    const allowed = callHooks(AppStackTasks, props).out;
    expect(buttons(allowed, en.apps.tasks.runNow).map((b) => b.props.disabled)).toEqual([false, false]);
    for (const text of Object.values(en.apps.tasks.runOff)) expect(html(allowed)).not.toContain(text);
    expect(buttons(callHooks(AppStackTasks, props, en, { 1: true }).out, en.apps.tasks.runNow).map((b) => b.props.disabled)).toEqual([true, true]);
    // A refused run that was pressed before the state was read keeps its 409 sentence.
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "stopped" });
    const { out, sets } = callHooks(AppStackTasks, props);
    await (buttons(out, en.apps.tasks.runNow)[0]!.props.onClick as () => Promise<void>)();
    expect(sets).toContainEqual([2, format(en.apps.reasons.status, { status: en.apps.status.stopped })]);
  });

  it("tells a scheduled time still tried from one given up, in both languages", () => {
    const at = "2026-11-22T03:00:00.000Z";
    const shown = (skipped: AppStackTaskDto["skipped"], m: Messages = en) =>
      html(callHooks(AppStackTasks, { ...props, initial: [{ ...TASKS[0]!, skipped }] }, m).out);
    const tail = (text: string) => text.split("{date}")[1]!;
    // A time given up after its 30 minutes is not "waiting" any more.
    expect(shown({ at, reason: "busy", pending: false })).not.toMatch(/is waiting/);
    expect(shown({ at, reason: "busy", pending: false }, itMsgs)).not.toMatch(/è in attesa/);
    for (const m of [en, itMsgs]) {
      const t = m.apps.tasks;
      for (const reason of ["busy", "not_running"] as const) {
        expect(t.waiting[reason]).not.toBe(t.skipped[reason]);
        const waiting = shown({ at, reason, pending: true }, m);
        expect(waiting).toContain(tail(t.waiting[reason]));
        expect(waiting).not.toContain(tail(t.skipped[reason]));
        const over = shown({ at, reason, pending: false }, m);
        expect(over).toContain(tail(t.skipped[reason]));
        expect(over).not.toContain(tail(t.waiting[reason]));
      }
      expect(shown({ at, reason: "missed", pending: false }, m)).toContain(tail(t.skipped.missed));
    }
  });

  it("«Run now» sends an empty body to the run route of that task and says it started", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { runId: RUN_ID, operationId: "op_1", status: "queued" } } });
    const { out, sets } = callHooks(AppStackTasks, props);
    await (buttons(out, en.apps.tasks.runNow)[1]!.props.onClick as () => Promise<void>)();
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend.mock.calls[0]!.slice(1)).toEqual(["csrf", "run:count", "POST", `${BASE}/tasks/count/runs`, {}]);
    expect(sets).toContainEqual([3, en.apps.tasks.accepted]);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  describe("a run asked after a lost reply (issue #460)", () => {
    /**
     * One mounted panel: the refs live on from render to render, and an effect runs on the first render and whenever
     * its dependencies changed, as React does. `keyedSend` keeps a key after a lost reply and drops it after an
     * answer, as the real one; `used` lists the key of every send and `holders` the object of kept keys each send was
     * given. `refresh` renders the panel again without a click; `start` clicks without waiting for the answer.
     */
    function mountedPanel() {
      const refs: Array<{ current: unknown }> = [];
      const used: string[] = [];
      const holders: Array<Record<string, string>> = [];
      let reply: unknown = { ok: false, code: "" };
      keyedSend.mockImplementation(async (keys: Record<string, string>, _csrf: string, name: string) => {
        holders.push(keys);
        used.push((keys[name] ??= `key-${used.length}`));
        if ((reply as { ok: boolean }).ok) delete keys[name];
        return reply;
      });
      let before: Array<readonly unknown[] | undefined> | null = null;
      const refresh = (initial: AppStackTaskDto[] = TASKS) => {
        const called = callHooks(AppStackTasks, { ...props, initial }, en, {}, refs);
        called.effects.forEach((f, i) => {
          const was = before?.[i];
          const now = called.deps[i];
          if (before === null || now === undefined || was === undefined || now.some((d, j) => !Object.is(d, was[j]))) f();
        });
        before = called.deps;
        return called;
      };
      const start = (task: number, initial: AppStackTaskDto[] = TASKS) =>
        (buttons(refresh(initial).out, en.apps.tasks.runNow)[task]!.props.onClick as () => Promise<void>)();
      const click = async (task: number, initial: AppStackTaskDto[] = TASKS) => {
        await start(task, initial);
      };
      return { click, start, refresh, used, holders, answer: (r: unknown) => void (reply = r) };
    }
    const NEWER = "srun_bbbbbbbbbbbbbbbbbbbbbbbb";
    const withRuns = (save: AppStackTaskDto["lastRun"], count: AppStackTaskDto["lastRun"]): AppStackTaskDto[] => [
      { ...TASKS[0]!, lastRun: save },
      { ...TASKS[1]!, lastRun: count },
    ];
    const moved = [
      ["the task has a newer run", withRuns({ ...TASKS[0]!.lastRun!, id: NEWER }, null)],
      ["the task has its first run", withRuns(TASKS[0]!.lastRun, { ...TASKS[0]!.lastRun!, id: NEWER, taskKey: "count" })],
    ] as const;
    afterEach(() => keyedSend.mockReset());

    it("a retry right after a lost reply sends the same key, and so does one after a refresh that shows nothing new", async () => {
      const panel = mountedPanel();
      await panel.click(1);
      await panel.click(1);
      await panel.click(1, TASKS.map((task) => ({ ...task })));
      expect(panel.used).toHaveLength(3);
      expect(new Set(panel.used).size).toBe(1);
    });

    it.each(moved)("a run asked again once %s sends a key of its own, not the one the page kept", async (_what, refreshed) => {
      const panel = mountedPanel();
      await panel.click(1);
      await panel.click(1, [...refreshed]);
      expect(panel.used).toHaveLength(2);
      expect(panel.used[1]).not.toBe(panel.used[0]);
      // The key sent again is kept once more for a retry of it.
      await panel.click(1, [...refreshed]);
      expect(panel.used[2]).toBe(panel.used[1]);
    });

    it("a task keeps a key of its own: the other task's retry is not the first's", async () => {
      const panel = mountedPanel();
      await panel.click(0);
      await panel.click(1);
      await panel.click(0);
      expect(panel.used[2]).toBe(panel.used[0]);
      expect(panel.used[1]).not.toBe(panel.used[0]);
    });

    it("clearing the kept keys empties the one holder, so a send already out settles in the holder the next send reads", async () => {
      const panel = mountedPanel();
      await panel.click(1);
      await panel.click(1, [...moved[0][1]]);
      expect(panel.holders[1]).toBe(panel.holders[0]);
      expect(panel.used[1]).not.toBe(panel.used[0]);
      expect(Object.keys(panel.holders[0]!)).toEqual(["run:count"]);
    });

    it("a refresh that lands while a run is being asked and shows nothing new keeps the key for the retry after a lost reply", async () => {
      const panel = mountedPanel();
      let lose!: (r: unknown) => void;
      panel.answer(new Promise((resolve) => (lose = resolve)));
      const out = panel.start(1);
      panel.refresh(TASKS.map((task) => ({ ...task })));
      lose({ ok: false, code: "" });
      await out;
      panel.answer({ ok: false, code: "" });
      await panel.click(1);
      expect(panel.used).toHaveLength(2);
      expect(panel.used[1]).toBe(panel.used[0]);
    });

    it("a refresh that lands while a run is being asked and shows a newer run ends the retry window: the retry is a new request", async () => {
      const panel = mountedPanel();
      let lose!: (r: unknown) => void;
      panel.answer(new Promise((resolve) => (lose = resolve)));
      const out = panel.start(1);
      panel.refresh([...moved[0][1]]);
      lose({ ok: false, code: "" });
      await out;
      panel.answer({ ok: false, code: "" });
      await panel.click(1, [...moved[0][1]]);
      expect(panel.used).toHaveLength(2);
      expect(panel.used[1]).not.toBe(panel.used[0]);
    });

    it.each([
      ["en", en],
      ["it", itMsgs],
    ] as const)("%s: a reply that says the earlier request was already accepted says so, not that the task started, and reads the page again", async (_n, m) => {
      keyedSend.mockResolvedValue({ ok: true, data: { data: { runId: RUN_ID, operationId: "op_1", status: "succeeded", idempotentReplay: true } } });
      const { out, sets } = callHooks(AppStackTasks, props, m);
      await (buttons(out, m.apps.tasks.runNow)[1]!.props.onClick as () => Promise<void>)();
      expect(sets).toContainEqual([3, m.apps.tasks.alreadyAccepted]);
      expect(sets).not.toContainEqual([3, m.apps.tasks.accepted]);
      expect(sets).not.toContainEqual([2, expect.anything()]);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      expect(html(callHooks(AppStackTasks, props, m, { 3: m.apps.tasks.alreadyAccepted }).out, m)).toContain(m.apps.tasks.alreadyAccepted);
    });

    it("an answer that is not a replay still says the task started", async () => {
      for (const data of [{ data: { runId: RUN_ID } }, { data: { runId: RUN_ID, idempotentReplay: false } }, {}, null]) {
        keyedSend.mockResolvedValue({ ok: true, data });
        const { out, sets } = callHooks(AppStackTasks, props);
        await (buttons(out, en.apps.tasks.runNow)[1]!.props.onClick as () => Promise<void>)();
        expect(sets, JSON.stringify(data)).toContainEqual([3, en.apps.tasks.accepted]);
        expect(sets, JSON.stringify(data)).not.toContainEqual([3, en.apps.tasks.alreadyAccepted]);
      }
    });

    it("the sentence is the agreed one in English, in customer words in both languages", () => {
      expect(en.apps.tasks.alreadyAccepted).toBe("Your earlier request was already accepted.");
      for (const m of [en, itMsgs]) expect(m.apps.tasks.alreadyAccepted).not.toMatch(/idempoten|\bkey\b|chiave|replay/i);
      expect(itMsgs.apps.tasks.alreadyAccepted).not.toBe(en.apps.tasks.alreadyAccepted);
    });
  });

  it("a refused run reads as a sentence, and nothing is sent while another request is going", async () => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "stopped" });
    const { out, sets } = callHooks(AppStackTasks, props);
    await (buttons(out, en.apps.tasks.runNow)[0]!.props.onClick as () => Promise<void>)();
    expect(sets).toContainEqual([2, format(en.apps.reasons.status, { status: en.apps.status.stopped })]);
    expect(router.refresh).not.toHaveBeenCalled();
    keyedSend.mockClear();
    const going = callHooks(AppStackTasks, props, en, { 1: true });
    await (buttons(going.out, en.apps.tasks.runNow)[0]!.props.onClick as () => Promise<void>)();
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: every time of the panel names its zone, the same text on the server and in the browser's first render, then the reader's zone (#108)", (locale, m) => {
    const t = m.apps.tasks;
    const task = TASKS[0]!;
    const at = (iso: string, zone?: string) => formatTime(iso, locale, zone);
    const sentences = (zone?: string) => [
      format(t.next, { date: at(task.nextRunAt!, zone) }),
      format(t.skipped.not_running, { date: at(task.skipped!.at, zone) }),
      format(t.last, { status: t.trigger.schedule, date: at(NOW, zone) }),
    ];
    // The slots: 6 the task whose runs are shown, 7 the runs, 9 whether the page is mounted in the browser.
    const shown = (mounted: boolean) => html(callHooks(AppStackTasks, props, m, { 6: "save", 7: RUNS, 9: mounted }).out, m);
    const server = shown(false);
    for (const sentence of sentences("UTC")) expect(server).toContain(sentence);
    expect(server).toContain(`<time dateTime="${NOW}" class="tabular-nums">${at(NOW, "UTC")}</time>`);
    // Not a time without a zone: every date of the panel carries the name of its zone.
    for (const [, text] of server.matchAll(/<time dateTime="[^"]*"[^>]*>([^<]*)<\/time>/g)) expect(text).toMatch(/\bUTC\b/);
    // Once mounted, the browser's own zone (the one the test runs in).
    const mounted = shown(true);
    for (const sentence of sentences()) expect(mounted).toContain(sentence);
    expect(mounted).toContain(`<time dateTime="${NOW}" class="tabular-nums">${at(NOW)}</time>`);
  });

  it("the schedule form has labelled choices and saves exactly what was chosen; the answered list replaces the rows", async () => {
    const editing = { 4: "save", 5: { frequency: "weekly", hourUtc: 5, weekday: 2 } };
    // Mounted (slot 9): the choices carry the reader's local time beside the UTC hour; before, the UTC hour alone (#108).
    const h = html(callHooks(AppStackTasks, props, en, { ...editing, 9: true }).out);
    for (const field of ["frequency", "weekday", "hour"]) {
      expect(h).toMatch(new RegExp(`<label[^>]*for="app-task-save-${field}"`));
      expect(h).toMatch(new RegExp(`<select[^>]*id="app-task-save-${field}"`));
    }
    expect(h).toContain(format(en.apps.tasks.schedule.hourOption, { utc: "05:00", local: local(5, "en") }));
    // "Every hour" needs neither a day nor an hour.
    const hourly = html(callHooks(AppStackTasks, props, en, { 4: "save", 5: { frequency: "hourly", hourUtc: 5, weekday: 2 } }).out);
    expect(hourly).not.toMatch(/app-task-save-(weekday|hour)"/);

    const answered = [{ ...TASKS[0]!, schedule: { frequency: "weekly", weekday: 2, hourUtc: 5 } }, TASKS[1]!];
    keyedSend.mockResolvedValue({ ok: true, data: { data: { tasks: answered } } });
    const { out, sets } = callHooks(AppStackTasks, props, en, editing);
    await submit(out);
    expect(keyedSend.mock.calls[0]!.slice(1)).toEqual([
      "csrf",
      "schedule:save",
      "PUT",
      `${BASE}/tasks/save/schedule`,
      { frequency: "weekly", weekday: 2, hourUtc: 5 },
    ]);
    expect(sets).toContainEqual([0, answered]);
    expect(sets).toContainEqual([4, null]);
    expect(sets).toContainEqual([3, en.apps.tasks.saved]);

    keyedSend.mockClear();
    keyedSend.mockResolvedValue({ ok: true, data: { data: { tasks: TASKS } } });
    await submit(callHooks(AppStackTasks, props, en, { 4: "save", 5: { frequency: "never", hourUtc: 5, weekday: 2 } }).out);
    expect(keyedSend.mock.calls[0]![5]).toEqual({ frequency: "never" });
  });

  it("the last runs are read on request and shown with what each printed, as text", async () => {
    const fetchMock = vi.fn(async () => respond(200, { data: { runs: RUNS } }));
    vi.stubGlobal("fetch", fetchMock);
    const { out, sets } = callHooks(AppStackTasks, props);
    await (buttons(out, en.apps.tasks.runs.show)[0]!.props.onClick as () => Promise<void>)();
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/tasks/save/runs`, { cache: "no-store" });
    expect(sets).toContainEqual([6, "save"]);
    expect(sets).toContainEqual([7, RUNS]);

    const h = html(callHooks(AppStackTasks, props, en, { 6: "save", 7: RUNS }).out);
    expect(h).toContain("saving &lt;b&gt;now&lt;/b&gt;");
    expect(h).not.toContain("<b>now</b>");
    expect(h).toMatch(/<pre[^>]*>saving/);
    expect(h).toContain(en.apps.tasks.runs.truncated);
    expect(h).toContain(en.apps.tasks.status.not_started);
    expect(h).toContain(en.apps.tasks.problem.component_not_running);
    expect(h).toContain(en.apps.tasks.trigger.manual);
    expect(menusOf(callHooks(AppStackTasks, props, en, { 6: "save", 7: RUNS }).out)[0]!.items.map((i) => i.label)).toContain(en.apps.tasks.runs.hide);
    expect(h).not.toMatch(/exit/i);
    expect(html(callHooks(AppStackTasks, props, en, { 6: "save", 7: [] }).out)).toContain(en.apps.tasks.runs.empty);
    expect(html(callHooks(AppStackTasks, props, en, { 6: "save" }).out)).toContain(en.apps.tasks.runs.loading);

    vi.stubGlobal("fetch", vi.fn(async () => respond(500, { error: { code: "INTERNAL_ERROR" } })));
    const failed = callHooks(AppStackTasks, props);
    await (buttons(failed.out, en.apps.tasks.runs.show)[0]!.props.onClick as () => Promise<void>)();
    expect(failed.sets).toContainEqual([8, en.apps.tasks.runs.error]);
  });

  describe("the runs of a task read while another task's runs are asked for (issue #383)", () => {
    const COUNTED: AppStackTaskRunDto[] = [
      { ...RUNS[0]!, id: "srun_bbbbbbbbbbbbbbbbbbbbbbbb", taskKey: "count", status: "succeeded", output: "3 notes", outputTruncated: false },
    ];
    const slow = () => {
      let resolve!: (answer: unknown) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const click = (out: unknown, label: string) => (buttons(out, label)[0]!.props.onClick as () => Promise<void>)();
    /** The runs of "save" are asked for, and before they come those of "count": two reads are out, each answered when the test says. Each render has its own `sets`; the refs are the page's. */
    function openTwo() {
      const save = slow();
      const count = slow();
      const fetchMock = vi.fn((url: string) => (url === `${BASE}/tasks/save/runs` ? save.promise : count.promise));
      vi.stubGlobal("fetch", fetchMock);
      const refs: Array<{ current: unknown }> = [];
      const first = callHooks(AppStackTasks, props, en, {}, refs);
      const readSave = click(first.out, en.apps.tasks.runs.show);
      const second = callHooks(AppStackTasks, props, en, { 6: "save" }, refs);
      const readCount = click(second.out, en.apps.tasks.runs.show);
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${BASE}/tasks/save/runs`, `${BASE}/tasks/count/runs`]);
      expect(second.sets).toContainEqual([6, "count"]);
      return { first, second, save, count, readSave, readCount };
    }
    /** What a render stored of a read's answer: the runs and the error, not the reset a click makes. */
    const stored = (sets: Array<[number, unknown]>) => sets.filter(([slot, value]) => (slot === 7 || slot === 8) && value !== null);

    it("the second task's runs are the ones shown when the first task's answer comes last", async () => {
      const { first, second, save, count, readSave, readCount } = openTwo();
      count.resolve(respond(200, { data: { runs: COUNTED } }));
      await readCount;
      save.resolve(respond(200, { data: { runs: RUNS } }));
      await readSave;
      expect(stored(second.sets)).toEqual([[7, COUNTED]]);
      expect(stored(first.sets)).toEqual([]);
    });

    it("the first task's answer is not stored when it comes before the second's either", async () => {
      const { first, second, save, count, readSave, readCount } = openTwo();
      save.resolve(respond(200, { data: { runs: RUNS } }));
      await readSave;
      expect(stored(first.sets)).toEqual([]);
      count.resolve(respond(200, { data: { runs: COUNTED } }));
      await readCount;
      expect(stored(second.sets)).toEqual([[7, COUNTED]]);
    });

    it("a failed read of a task that is no longer shown shows no error, and a failed read of the shown one does", async () => {
      for (const failure of ["refused", "lost"] as const) {
        const { first, second, save, count, readSave, readCount } = openTwo();
        count.resolve(respond(200, { data: { runs: COUNTED } }));
        await readCount;
        if (failure === "refused") save.resolve(respond(500, { error: { code: "INTERNAL_ERROR" } }));
        else save.reject(new TypeError("fetch failed"));
        await readSave;
        expect(stored(first.sets), failure).toEqual([]);
        expect(stored(second.sets), failure).toEqual([[7, COUNTED]]);
      }
      const { first, second, save, count, readSave, readCount } = openTwo();
      save.resolve(respond(200, { data: { runs: RUNS } }));
      await readSave;
      count.resolve(respond(500, { error: { code: "INTERNAL_ERROR" } }));
      await readCount;
      expect(stored(first.sets)).toEqual([]);
      expect(stored(second.sets)).toEqual([[8, en.apps.tasks.runs.error]]);
    });

    it("closing the runs makes the answer on its way stale, also when the same task is opened again before it comes", async () => {
      const older = slow();
      const newer = slow();
      const answers = [older, newer];
      vi.stubGlobal("fetch", vi.fn(() => answers.shift()!.promise));
      const refs: Array<{ current: unknown }> = [];
      const opened = callHooks(AppStackTasks, props, en, {}, refs);
      const readOlder = click(opened.out, en.apps.tasks.runs.show);
      const closed = callHooks(AppStackTasks, props, en, { 6: "save" }, refs);
      await click(closed.out, en.apps.tasks.runs.hide);
      expect(closed.sets).toContainEqual([6, null]);
      const again = callHooks(AppStackTasks, props, en, {}, refs);
      const readNewer = click(again.out, en.apps.tasks.runs.show);
      older.resolve(respond(200, { data: { runs: [RUNS[1]!] } }));
      await readOlder;
      expect(stored(opened.sets)).toEqual([]);
      newer.resolve(respond(200, { data: { runs: RUNS } }));
      await readNewer;
      expect(stored(again.sets)).toEqual([[7, RUNS]]);

      // A task closed for good takes no answer either.
      const last = slow();
      vi.stubGlobal("fetch", vi.fn(() => last.promise));
      const lastRefs: Array<{ current: unknown }> = [];
      const shown = callHooks(AppStackTasks, props, en, {}, lastRefs);
      const read = click(shown.out, en.apps.tasks.runs.show);
      await click(callHooks(AppStackTasks, props, en, { 6: "save" }, lastRefs).out, en.apps.tasks.runs.hide);
      last.resolve(respond(200, { data: { runs: RUNS } }));
      await read;
      expect(stored(shown.sets)).toEqual([]);
    });
  });

  it("a run whose output was not kept does not say it printed nothing, and a run that printed nothing does (issue #188)", () => {
    const run = (status: AppStackTaskRunDto["status"], output: string, outputTruncated: boolean): AppStackTaskRunDto => ({ ...RUNS[0]!, status, output, outputTruncated });
    for (const m of [en, itMsgs]) {
      const t = m.apps.tasks.runs;
      const shown = (r: AppStackTaskRunDto) => html(callHooks(AppStackTasks, props, m, { 6: "save", 7: [r] }).out, m);
      expect(t.notKept).not.toBe(t.noOutput);
      // An empty output that is flagged as cut is a run that printed something, whichever way it ended.
      for (const status of ["succeeded", "failed", "timed_out"] as const) {
        const kept = shown(run(status, "", true));
        expect([kept.includes(t.notKept), kept.includes(t.noOutput), kept.includes(t.truncated), kept.includes(t.output)]).toEqual([true, false, false, false]);
      }
      // A run that printed nothing keeps its own sentence.
      const nothing = shown(run("succeeded", "", false));
      expect([nothing.includes(t.noOutput), nothing.includes(t.notKept)]).toEqual([true, false]);
      // Lines that were kept are shown as before, cut or not.
      for (const cut of [true, false]) {
        const some = shown(run("failed", "last line", cut));
        expect([some.includes("last line"), some.includes(t.truncated), some.includes(t.notKept), some.includes(t.noOutput)]).toEqual([true, cut, false, false]);
      }
    }
    // The sentence tells both causes and what to do, in the words the page uses for them.
    expect(en.apps.tasks.runs.notKept).toBe(
      "This run printed something, but it was not kept. This happens when the output is one very long line, or when the panel could not read the application's private values to hide them. If it happens again, restart the application and run the task again; if it still happens after a restart, ask your server administrator.",
    );
    expect(itMsgs.apps.tasks.runs.notKept).toMatch(/valori riservati/);
    expect(itMsgs.apps.tasks.runs.notKept).toMatch(/riavvia l'applicazione/);
    expect(itMsgs.apps.tasks.runs.notKept).toMatch(/rivolgiti all'amministratore del server\.$/);
    expect(itMsgs.apps.tasks.runs.notKept.split(". ")).toHaveLength(3);
  });

  it("a failed operation's panel links to the Tasks page, and stays in view on the page it failed on until another page or operation", () => {
    const failed = { id: "op_9", kind: "stack.deploy", status: "failed", steps: [{ id: "st_1", key: "pull", status: "failed" }] };
    const tasksHref = "/apps/stk_a1/tasks";
    const panel = (el: unknown) => {
      const p = (el as ReactElement<Parameters<typeof AppStackProgress>[0]>).props;
      return html(callHooks(AppStackProgress, p, en).out);
    };
    // The link, on a panel that has the failure.
    const frozenProps = { orgId: ORG, operationId: "op_9", tasksHref, frozen: failed } as never;
    const shown = html(callHooks(AppStackProgress, frozenProps, en).out);
    expect(shown).toContain(en.apps.progress.failed);
    expect(shown).toContain(`href="${tasksHref}"`);
    expect(shown).toContain(en.apps.progress.openTasks);
    // After the refresh no operation is open: the failure is still shown on the same address, for this application only.
    const props = { orgId: ORG, stackId: "stk_a1", operationId: null, tasksHref };
    const kept = { operation: failed, pathname: "/apps/stk_a1", stackId: "stk_a1" };
    const stay = callHooks(AppStackOperation, props, en, { 0: kept }).out;
    expect(panel(stay)).toContain(`href="${tasksHref}"`);
    expect(callHooks(AppStackOperation, props, en, { 0: { ...kept, pathname: "/apps/stk_a1/data" } }).out).toBeNull();
    expect(callHooks(AppStackOperation, props, en, { 0: { ...kept, stackId: "stk_b2" } }).out).toBeNull();
    expect(callHooks(AppStackOperation, props, en, { 0: null }).out).toBeNull();
    // Leaving the page drops the failure, so going to another page and back does not show it again.
    const left = callHooks(AppStackOperation, props, en, { 0: { ...kept, pathname: "/apps/stk_a1/settings" } });
    const clear = left.sets.length === 0 ? (left.effects[1]!(), left.sets) : left.sets;
    expect(clear).toHaveLength(1);
    const update = clear[0]![1] as (f: typeof kept | null) => typeof kept | null;
    expect(update({ ...kept, pathname: "/apps/stk_a1/settings" })).toBeNull();
    expect(update(kept)).toEqual(kept);
    // A new operation takes over, and forgets the old failure.
    const next = callHooks(AppStackOperation, { ...props, operationId: "op_10" }, en, { 0: kept });
    expect((next.out as ReactElement<{ operationId: string }>).props.operationId).toBe("op_10");
    next.effects[0]!();
    expect(next.sets).toContainEqual([0, null]);
  });

  it("a task that is running is followed on the page with its own words", () => {
    const operation = { id: "op_9", kind: "stack.task", status: "failed", steps: [{ id: "st_1", key: "run", status: "failed" }] };
    const h = html(callHooks(AppStackProgress, { orgId: ORG, operationId: "op_9" }, en, { 0: operation, 1: "done" }).out);
    expect(h).toContain(en.apps.progress.title.task);
    expect(h).toContain(en.apps.tasks.step);
    expect(h).toContain(en.apps.progress.taskFailed);
    expect(h).not.toContain(en.apps.progress.failed);
    expect(h).not.toContain(en.apps.progress.title.deploy);
  });

  it.each([
    ["stack.start", "failed"],
    ["stack.backup", "backupFailed"],
    ["stack.task", "taskFailed"],
  ] as const)("an operation closed because its outcome could not be read says so, not that it failed (issue #183, %s)", (kind, usual) => {
    for (const m of [en, itMsgs]) {
      const operation = { id: "op_9", kind, status: "failed", errorCode: "OPERATION_AMBIGUOUS", steps: [] };
      const h = html(callHooks(AppStackProgress, { orgId: ORG, operationId: "op_9" }, m, { 0: operation, 1: "done" }).out, m);
      expect(h).toContain(m.apps.history.unconfirmed);
      expect(h).not.toContain(m.apps.progress[usual]);
      // Any other failure keeps its own words.
      const other = { ...operation, errorCode: "INTERNAL_ERROR" };
      expect(html(callHooks(AppStackProgress, { orgId: ORG, operationId: "op_9" }, m, { 0: other, 1: "done" }).out, m)).toContain(
        m.apps.progress[usual],
      );
    }
  });
});

describe("an application's pages", () => {
  const params = { params: Promise.resolve({ stackId: "stk_a1" }) };
  const on = async (render: (p: typeof params) => Promise<ReactNode>) => html(await render(params), loc.value === "en" ? en : itMsgs);
  const s = en.apps.detail.section;
  const TASK: AppStackTaskDto = { key: "count", label: "Count the notes", description: "", componentKey: "web", schedule: { frequency: "never" }, nextRunAt: null, skipped: null, lastRun: null };

  it("each page holds its own sections, and no other", async () => {
    answer({
      [UP]: ok(DETAIL),
      [`${UP}/deployments?limit=20`]: ok(DEPLOYMENTS),
      [`${UP}/domains`]: ok([DOMAIN]),
      [`${UP}/backups`]: ok(BACKUPS),
      [`${UP}/backup-schedule`]: ok({ enabled: true, lastSkip: null, canChange: true }),
      [`${UP}/links`]: ok(LINKS),
      [`${UP}/tasks`]: ok({ tasks: [TASK], run: { allowed: true, reason: null } }),
      [`${UP}/replicas`]: ok([]),
      [`v1/organizations/${ORG}/managed-services`]: ok([]),
      [`${UP}/managed-services`]: ok([]),
    });
    expect(h2s(await on(AppStackOverviewPage))).toEqual([s.status, s.components, s.links, s.resources]);
    expect(h2s(await on(AppStackLogsPage))).toEqual([s.logs]);
    expect(h2s(await on(AppStackDomainsPage))).toEqual([s.domains]);
    expect(h2s(await on(AppStackDataPage))).toEqual([s.data, en.apps.secrets.title, s.backups, s.managedServices]);
    expect(h2s(await on(AppStackTasksPage))).toEqual([s.tasks, s.history]);
    expect(h2s(await on(AppStackSettingsPage))).toEqual([s.settings, s.ha, s.danger]);
  });

  it("a page reads only what it shows", async () => {
    await on(AppStackLogsPage);
    expect(reads()).toEqual([UP]);
    fetchUpstream.mockClear();
    await on(AppStackSettingsPage);
    expect(reads()).toEqual([UP, `${UP}/replicas`]);
    fetchUpstream.mockClear();
    await on(AppStackDomainsPage);
    expect(reads()).toEqual([UP, `${UP}/domains`]);
  });

  it("the layout names the application and its status on every page, and answers for a missing or unavailable one", async () => {
    const framed = html(await AppStackLayout({ ...params, children: createElement("p", null, "inside") }));
    expect(framed).toMatch(/<h1[^>]*>team-notes<\/h1>/);
    expect(framed).toContain(en.apps.status.degraded);
    expect(framed).toContain("inside");
    await expect(AppStackLayout({ params: Promise.resolve({ stackId: "stk_zzz" }), children: null })).rejects.toThrow("NEXT_NOT_FOUND");
    mockData.getCustomerContext.mockResolvedValue(context({ capabilities: {} }));
    const off = html(await AppStackLayout({ ...params, children: createElement("p", null, "inside") }));
    expect(off).toContain(en.apps.unavailable.off);
    expect(off).not.toContain("inside");
    expect(await AppStackLogsPage(params)).toBeNull();
  });

  // One page through the layout, as a visit shows it: never the six together, which would put the overview beside every page.
  const through = (page: (p: typeof params) => Promise<ReactNode>) =>
    inOneRequest(async () => html(await AppStackLayout({ ...params, children: await page(params) }), en));
  const ALL = {
    [`${UP}/deployments?limit=20`]: ok(DEPLOYMENTS),
    [`${UP}/domains`]: ok([DOMAIN]),
    [`${UP}/backups`]: ok(BACKUPS),
    [`${UP}/backup-schedule`]: ok({ enabled: true, lastSkip: null, canChange: true }),
    [`${UP}/links`]: ok(LINKS),
    [`${UP}/tasks`]: ok({ tasks: [TASK], run: { allowed: true, reason: null } }),
  };
  const count = (text: string, part: string) => text.split(part).length - 1;

  it("an operation started on any page is followed there: the progress panel is the layout's, once per page", async () => {
    answer({ [UP]: ok({ ...DETAIL, status: "running", activeOperationId: "op_1" }), ...ALL, [`${UP}/deployments?limit=20`]: ok([]) });
    const title = en.apps.progress.title.deploy;
    for (const page of [AppStackOverviewPage, AppStackDataPage, AppStackTasksPage, AppStackLogsPage, AppStackDomainsPage, AppStackSettingsPage]) {
      expect(count(await through(page), `>${title}<`), page.name).toBe(1);
    }
    answer({ [UP]: ok(DETAIL), ...ALL });
    expect(await through(AppStackDataPage)).not.toContain(`>${title}<`);
  });

  it("the state alerts are told on every page, between the heading and the progress", async () => {
    answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true, platformWork: "backups_cleanup", activeOperationId: "op_1" }), ...ALL });
    const page = await through(AppStackDataPage);
    const at = [en.apps.status.unknown + "</", en.apps.detail.unknownBody, en.apps.detail.platformWork.backups_cleanup, `>${en.apps.progress.title.deploy}<`].map((t) => page.indexOf(t));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(page.indexOf("</h1>")).toBeLessThan(at[0]!);
    expect(count(await through(AppStackOverviewPage), en.apps.detail.platformWork.backups_cleanup)).toBe(1);
    answer({ [UP]: ok({ ...DETAIL, status: "unknown", outcomeUnknown: true }), ...ALL });
    expect(await through(AppStackTasksPage)).toContain(en.apps.detail.unconfirmedBody);
  });

  it("the tasks page says so when there is no task, and when the tasks could not be read", async () => {
    answer({ [UP]: ok(DETAIL), ...ALL, [`${UP}/tasks`]: ok({ tasks: [], run: { allowed: true, reason: null } }) });
    const none = await through(AppStackTasksPage);
    expect(none).toContain(en.apps.tasks.none);
    expect(none).toContain(`>${s.tasks}<`);
    answer({ [UP]: ok(DETAIL), ...ALL, [`${UP}/tasks`]: fail(500, "INTERNAL") });
    expect(await through(AppStackTasksPage)).toContain(en.apps.detail.sectionError);
  });

  it("the logs page, with no component to read from, says so in one sentence", async () => {
    answer({ [UP]: ok({ ...DETAIL, components: [] }), ...ALL });
    const page = await through(AppStackLogsPage);
    expect(page).toContain(en.apps.logs.noComponents);
    expect(page).not.toContain("<select");
  });

  it("each page's tab is titled with the page's own name, in the language in force", async () => {
    answer({ "v1/branding": ok({}) });
    const titles = [overviewTitle, logsTitle, domainsTitle, dataTitle, tasksTitle, settingsTitle];
    const keys = ["overview", "logs", "domains", "data", "tasks", "settings"] as const;
    for (const [l, m] of [["en", en], ["it", itMsgs]] as const) {
      loc.value = l;
      for (const [i, title] of titles.entries()) {
        const t = (await title()).title as { absolute: string };
        expect(t.absolute.startsWith(`${m.apps.pages[keys[i]!]} - `), keys[i]).toBe(true);
      }
    }
  });
});

describe("the menus of an application's tables (page group 11b)", () => {
  const MENU_ITEMS = (tree: unknown, label: RegExp) => menusOf(callHooks(MENU_OWNER(tree, label), ownerProps(tree, label), en).out);
  const MENU_OWNER = (tree: unknown, label: RegExp) => els(tree).find((e) => MENU_PARTS.includes(e.type) && label.test(String((e.type as { name: string }).name)))!.type as (p: unknown) => ReactNode;
  const ownerProps = (tree: unknown, label: RegExp) => els(tree).find((e) => MENU_PARTS.includes(e.type) && label.test(String((e.type as { name: string }).name)))!.props;
  const labels = (menu: { items: Array<{ label: string; separator: boolean; tone: string | undefined }> }) => menu.items.map((i) => (i.separator ? "---" : i.label));

  it("an address offers, by verb, make main, options and check, then a separator and the remove, which is the destructive one and last", async () => {
    const tree = await pageTree();
    const menus = MENU_ITEMS(tree, /^AppStackDomains$/);
    expect(menus).toHaveLength(1);
    expect(menus[0]!.label).toBe(format(en.apps.domains.actionsFor, { hostname: DOMAIN.hostname }));
    const d = en.apps.domains;
    // The only address is the main one: nothing to make main, and its removal is the last item after a separator.
    expect(labels(menus[0]!)).toEqual([d.options.open, d.check, "---", d.remove]);
    expect(menus[0]!.items.at(-1)!.tone).toBe("destructive");
  });

  it("an address's check takes the refresh icon, as a site's addresses do, and rollback has a glyph of its own", async () => {
    const menus = MENU_ITEMS(await pageTree(), /^AppStackDomains$/);
    expect(menus[0]!.items.find((i) => i.label === en.apps.domains.check)!.icon).toBe(ACTION_ICON.refresh);
    expect(ACTION_ICON.rollback).not.toBe(ACTION_ICON.restore);
  });

  it("the settings page ends with a danger panel: a sentence, and the delete in its header with an empty body", async () => {
    const tree = await AppStackSettingsPage({ params: Promise.resolve({ stackId: "stk_a1" }) });
    const danger = els(tree).find((e) => e.type === Panel && e.props.title === en.apps.detail.section.danger)!;
    expect(danger.props.description).toBe(en.apps.detail.section.dangerHint);
    expect(danger.props.children).toBeUndefined();
    expect(String(danger.props.className)).toContain("border-down/30");
    expect(isValidElement(danger.props.actions)).toBe(true);
  });

  it("a backup offers its restore, and the label of the menu names the row", async () => {
    const menus = MENU_ITEMS(await pageTree(), /^AppStackBackups$/);
    expect(menus.map(labels)).toEqual(BACKUPS.backups.filter((b) => b.restorable).map(() => [en.apps.backups.restore]));
  });

  it("a connection offers its disconnect, destructive; a private value its replace or set; a task its run, schedule and runs", async () => {
    const tree = await pageTree();
    const links = MENU_ITEMS(tree, /^AppStackLinks$/);
    expect(links.map(labels)).toEqual([[en.apps.links.disconnect]]);
    expect(links[0]!.items[0]!.tone).toBe("destructive");
    const secrets = MENU_ITEMS(tree, /^AppStackSecrets$/);
    expect(secrets.map(labels).flat().sort()).toEqual([...DETAIL.secretParameters.map((s) => (s.isSet ? en.apps.secrets.replace : en.apps.secrets.setNow))].sort());
    answer({ [UP]: ok(DETAIL), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]), [`${UP}/tasks`]: ok({ tasks: [{ key: "save", label: "Save now", description: "Writes the data to disk.", componentKey: "cache", schedule: { frequency: "never" }, nextRunAt: null, skipped: null, lastRun: null }], run: { allowed: true, reason: null } }) });
    const tasks = MENU_ITEMS(await pageTree(), /^AppStackTasks$/);
    expect(tasks.map(labels)).toEqual([[en.apps.tasks.runNow, en.apps.tasks.schedule.change, en.apps.tasks.runs.show]]);
  });

  it("the overview has a status panel with the power actions, with their icons; the layout holds the one header", async () => {
    const h = await page();
    expect(h2s(h)[0]).toBe(en.apps.detail.section.status);
    for (const label of [en.apps.actions.stop, en.apps.actions.restart]) expect(h).toMatch(btn(label));
    expect(h.match(/<h1/g)).toHaveLength(1);
    const overview = html(await AppStackOverviewPage({ params: Promise.resolve({ stackId: "stk_a1" }) }));
    expect(overview).not.toContain("<h1");
  });

  describe("the status panel body", () => {
    const status = (h: string) => /<section[^>]*>(.*?)<\/section>/s.exec(h)![1]!;
    // The panel's body wrapper is the only part with the first-column rule.
    const BODY = '<div class="[&_tr&gt;:first-child]:pl-5 [&_tr&gt;:last-child]:pr-5">';
    const body = (h: string) => status(h).split(BODY)[1] ?? "";
    const stack = (extra: object) => answer({ [UP]: ok({ ...DETAIL, ...extra }), [`${UP}/deployments?limit=20`]: ok([]), [`${UP}/domains`]: ok([]) });

    it("with no action to draw and no release line it has no body at all", async () => {
      stack({ allowedActions: [], revisionNumber: null, installed: null });
      const h = await page();
      expect(status(h)).toContain(en.apps.detail.section.status);
      expect(status(h)).not.toContain(BODY);
      expect(status(h)).not.toContain("border-b");
    });

    it("with only the release line the body starts with it, with no empty block before it", async () => {
      stack({ allowedActions: [] });
      const hh = await page(); const b = body(hh);
      expect(b).toMatch(/^<div class="p-5 [^"]*"><p class="text-body text-muted">/);
      expect(b).not.toContain("<button");
      // the live region follows the line with its own margin, which collapses while it is empty
      expect(b).toContain('<div aria-live="polite"></div>');
    });

    it("with an action the toolbar is the first line of the body, above the release line", async () => {
      const h = await page();
      const b = body(h);
      expect(b).toMatch(/^<div class="p-5 [^"]*"><div class="flex flex-wrap items-center gap-2">/);
      expect(b.indexOf("<button")).toBeGreaterThan(-1);
      expect(b.indexOf("<button")).toBeLessThan(b.indexOf(format(en.apps.detail.releaseLine, { n: 3 })));
    });
  });
});
