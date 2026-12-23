// What the Ctrl K search finds and how it ranks it (DESIGN.md, "The shell", "Search"). Plain code: no React and no
// client marker, so the administrator's layout reads its stacks into the same records on the server.
import type { AdminAppStacksDto, AdminSitesListDto, AdminUserDto } from "@hosting-panel/contracts";
import { appHref, type AppLink } from "@/components/app-stacks/app-stack-view";
import { sitePages, type SiteNavKind } from "@/components/customer/site-pages";
import { appPages } from "@/components/app-stacks/app-pages";
import type { Messages } from "@/i18n";
import type { AdminNavGroup } from "./sidebar-nav";

export type SearchGroup = "pages" | "applications" | "customers" | "users";

/** The groups in the order the panel lists them. */
const GROUP_ORDER: readonly SearchGroup[] = ["pages", "applications", "customers", "users"];

/** One row of the search. Nothing else of a record reaches the browser: a name, what tells it apart, and where it goes. */
export interface SearchItem {
  id: string;
  label: string;
  detail: string | null;
  href: string;
  group: SearchGroup;
  /** False for a row that only a typed query finds: an empty query does not list it. */
  listed?: false;
}

/**
 * What a read of the records came to: the rows it could make, and whether any part of it failed. `retry` says whether the
 * next open reads again; left out, it follows `failed`. A failure that another read cannot clear says `false`.
 */
export interface SearchRecords {
  items: SearchItem[];
  failed: boolean;
  retry?: boolean;
}

/** The most rows the dialog lists. */
export const RESULT_LIMIT = 30;

/** Text as it is compared: without accents, without case. The spaces stay. */
export const normalise = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** 0 for a label that starts with the query, 1 for one that holds it, 2 for a detail that does, null for none. */
function scoreOf(item: SearchItem, query: string): number | null {
  const label = normalise(item.label);
  if (label.startsWith(query)) return 0;
  if (label.includes(query)) return 1;
  if (item.detail !== null) {
    const detail = normalise(item.detail);
    if (detail.includes(query) || (item.listed === false && `${detail} ${label}`.includes(query))) return 2;
  }
  return null;
}

/** What an empty query lists: the pages and nothing else, so the dialog has something to show before anyone types. */
export const BLANK_GROUPS: readonly SearchGroup[] = ["pages"];

/**
 * The rows that answer a query, best first, and whether more rows matched than `limit` lets through (`cut`). An empty query
 * lists the groups in `blank` (the pages, unless a shell asks for more), in the order they were given. Rows of equal rank
 * keep the order they were given in.
 */
export function rankResult(
  items: readonly SearchItem[],
  query: string,
  limit = RESULT_LIMIT,
  blank: readonly SearchGroup[] = BLANK_GROUPS,
): { items: SearchItem[]; cut: boolean } {
  const q = normalise(query).trim();
  if (q === "") {
    const listed = items.filter((i) => blank.includes(i.group) && i.listed !== false);
    return { items: listed.slice(0, limit), cut: listed.length > limit };
  }
  const scored: { item: SearchItem; score: number }[] = [];
  for (const item of items) {
    const score = scoreOf(item, q);
    if (score !== null) scored.push({ item, score });
  }
  return {
    items: scored
      .sort((a, b) => a.score - b.score)
      .slice(0, limit)
      .map((s) => s.item),
    cut: scored.length > limit,
  };
}

/** The rows of `rankResult`, without the cut. */
export function rankItems(items: readonly SearchItem[], query: string, limit = RESULT_LIMIT, blank: readonly SearchGroup[] = BLANK_GROUPS): SearchItem[] {
  return rankResult(items, query, limit, blank).items;
}

/** The rows in the order of the groups, and in the order they came inside each. */
export function byGroup(items: readonly SearchItem[]): SearchItem[] {
  return GROUP_ORDER.flatMap((group) => items.filter((i) => i.group === group));
}

const page = (href: string, label: string, detail: string | null): SearchItem => ({ id: `page:${href}`, label, detail, href, group: "pages" });

/** The administrator's pages as the sidebar groups them, and the account page. The group is each page's detail, except Health's. */
export function adminPageItems(m: Messages, groups: readonly AdminNavGroup[]): SearchItem[] {
  const nav = m.admin.nav;
  return [
    ...groups.flatMap((group) => group.items.map((entry) => page(entry.href, nav[entry.key], group.key === "health" ? null : nav.groups[group.key]))),
    page("/account", m.shell.account, null),
  ];
}

/** The sites, the customers and the people of the administrator's two lists, in that order. Only what a row shows is read. */
export function adminSearchRecords(list: Pick<AdminSitesListDto, "sites" | "customers">, users: readonly AdminUserDto[]): SearchItem[] {
  return [
    ...list.sites.map(
      (site): SearchItem => ({
        id: `site:${site.id}`,
        label: site.name,
        detail: site.primaryDomain ?? site.owner?.name ?? null,
        href: `/admin/sites/${encodeURIComponent(site.id)}/domains`,
        group: "applications",
      }),
    ),
    ...list.customers.map(
      (customer): SearchItem => ({
        id: `customer:${customer.organizationId}`,
        label: customer.name,
        detail: customer.ownerEmail,
        href: `/admin/sites#customer-${encodeURIComponent(customer.organizationId)}`,
        group: "customers",
      }),
    ),
    ...users.map(
      (user): SearchItem => ({
        id: `user:${user.id}`,
        label: user.name,
        detail: user.email,
        href: `/admin/users#user-${encodeURIComponent(user.id)}`,
        group: "users",
      }),
    ),
  ];
}

/** What the server read of the application stacks came to: the part of `ServerResult` this reads. */
export type AppStacksRead = { ok: true; data: AdminAppStacksDto } | { ok: false; code?: string };

/**
 * The stacks of every customer as applications: the name, the customer's name and the administrator's page of the stack.
 * A server without application stacks is left out quietly: that is a server, not a failure. A list cut short at its
 * bound gives the stacks it has.
 */
export function adminAppStackItems(read: AppStacksRead): SearchRecords {
  if (!read.ok) return { items: [], failed: read.code !== "NOT_SUPPORTED" };
  return {
    items: read.data.stacks.map(
      (stack): SearchItem => ({
        id: `app:${stack.id}`,
        label: stack.name,
        detail: stack.organizationName,
        href: `/admin/apps/${encodeURIComponent(stack.id)}`,
        group: "applications",
      }),
    ),
    failed: false,
  };
}

/**
 * The customer's pages and the applications the layout already read. The notifications page is left out where the
 * sidebar leaves it out (`notifications: false`, a support visit), and the list is "Applications" in a visit (`visit`),
 * as the sidebar and the path call it, because they are not the visitor's own.
 */
export function customerSearchItems(m: Messages, apps: readonly AppLink[], options: { siteNav?: Record<string, SiteNavKind>; branding?: boolean; notifications?: boolean; visit?: boolean } = {}): SearchItem[] {
  return [
    page("/apps", options.visit ? m.apps.nav : m.shell.yourSites, null),
    page("/apps/new", m.shell.newSite, null),
    ...(options.branding ? [page("/account/branding", m.admin.nav.branding, null)] : []),
    ...(options.notifications === false ? [] : [page("/account/notifications", m.shell.notifications, null)]),
    page("/account", m.shell.account, null),
    ...apps.map(
      (app): SearchItem => ({ id: `app:${app.kind}:${app.id}`, label: app.name, detail: app.label, href: appHref(app.kind, app.id), group: "applications" }),
    ),
    // An overview already has its application row. Other pages need a typed query.
    ...apps.flatMap((app) => {
      const nav = app.kind === "site" && options.siteNav?.[app.id];
      if (!nav) return [];
      return sitePages(encodeURIComponent(app.id), nav)
        .filter((p) => p.key !== "overview")
        .map((p): SearchItem => ({ id: `app:site:${app.id}:${p.key}`, label: m.site.tabs[p.key], detail: app.name, href: p.href, group: "applications", listed: false }));
    }),
    ...apps
      .filter((app) => app.kind === "stack")
      .flatMap((app) =>
        appPages(app.id)
          .filter((p) => p.key !== "overview")
          .map((p): SearchItem => ({ id: `app:stack:${app.id}:${p.key}`, label: m.apps.pages[p.key], detail: app.name, href: p.href, group: "applications", listed: false })),
      ),
  ];
}

/** The part of a keyboard event the shortcut reads. */
export interface ShortcutEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
}

/**
 * Ctrl K or Cmd K, and nothing around it: no Alt, no Shift, not a held key, not a key of an input method, and not a key
 * that a component has already taken (it calls `preventDefault` first).
 */
export function isSearchShortcut(e: ShortcutEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing && !e.defaultPrevented && e.key.toLowerCase() === "k";
}

/**
 * The row an arrow key, Home or End moves to: around the ends for the arrows. -1 when there is nothing to move to. A row
 * that no longer exists comes back into the list.
 */
export function nextActive(active: number, key: string, count: number): number {
  if (count <= 0) return -1;
  const last = count - 1;
  if (key === "Home") return 0;
  if (key === "End") return last;
  if (active < 0) return key === "ArrowUp" ? last : 0;
  const row = Math.min(active, last);
  if (key === "ArrowDown") return row === last ? 0 : row + 1;
  if (key === "ArrowUp") return row === 0 ? last : row - 1;
  return row;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isText = (v: unknown): v is string => typeof v === "string";
/** An array whose every element passes `test`. */
const listOf = <T>(v: unknown, test: (row: unknown) => row is T): v is T[] => Array.isArray(v) && v.every(test);

type SiteRow = AdminSitesListDto["sites"][number];
type CustomerRow = AdminSitesListDto["customers"][number];

const isSiteRow = (v: unknown): v is SiteRow =>
  isRecord(v) &&
  isText(v.id) &&
  isText(v.name) &&
  (v.primaryDomain === null || v.primaryDomain === undefined || isText(v.primaryDomain)) &&
  (v.owner === null || v.owner === undefined || (isRecord(v.owner) && isText(v.owner.name)));
const isCustomerRow = (v: unknown): v is CustomerRow => isRecord(v) && isText(v.organizationId) && isText(v.name) && isText(v.ownerEmail);
const isUserRow = (v: unknown): v is AdminUserDto => isRecord(v) && isText(v.id) && isText(v.name) && isText(v.email);
const isSitesList = (v: unknown): v is Pick<AdminSitesListDto, "sites" | "customers"> =>
  isRecord(v) && listOf(v.sites, isSiteRow) && listOf(v.customers, isCustomerRow);

/** The `data` of an answer from the panel's own routes. Anything but a good JSON answer is an error. */
async function readData(fetcher: typeof fetch, url: string): Promise<unknown> {
  const res = await fetcher(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error(`${url}: not an answer`);
  return body.data;
}

/**
 * The administrator's sites, customers and people, from the two lists the panel's own routes give: GET only, nothing
 * written. A list that cannot be read, or is not what was asked for, leaves its rows out and says it failed; the other
 * one is kept.
 */
export async function loadAdminRecords(fetcher: typeof fetch = (...args) => fetch(...args)): Promise<SearchRecords> {
  const [sites, users] = await Promise.allSettled([readData(fetcher, "/api/admin/sites"), readData(fetcher, "/api/admin/users")]);
  const list = sites.status === "fulfilled" && isSitesList(sites.value) ? sites.value : null;
  const people = users.status === "fulfilled" && listOf(users.value, isUserRow) ? users.value : null;
  return { items: adminSearchRecords(list ?? { sites: [], customers: [] }, people ?? []), failed: list === null || people === null };
}
