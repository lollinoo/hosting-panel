import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

// Issue #345: an administrator page says a read failed when it did, and "none" only for a list it read. The readers
// are the real ones: only the call to the API is replaced.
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
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import AdminHostsPage from "@/app/admin/hosts/page";
import AdminUsersPage from "@/app/admin/users/page";
import AdminHostDetailPage from "@/app/admin/hosts/[hostId]/page";
import { LoadError } from "@/components/shared/load-error";
import { HostDetailActions } from "@/components/admin/host-detail-actions";

const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const failure = (status: number) => ({ ok: false, status, data: null, error: null });
// A restarting API answers 500 or 503; the web's own upstream call answers 504 on its timeout and 502 on a lost connection.
const FAILURES = [["a 500", 500], ["a 502", 502], ["a 504", 504]] as const;

/** Every path answers 404 unless a test says otherwise. */
const route = (table: Record<string, unknown>) => fetchUpstream.mockImplementation(async (path: string) => table[path] ?? failure(404));

const wrap = (child: ReactElement, m: typeof en = en) => createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child });
const html = (child: ReactElement, m: typeof en = en) => renderToStaticMarkup(wrap(child, m)).replaceAll("&#x27;", "'");

/** The props that hold words, as a panel's title or a fact's label does: their strings are texts of the tree. */
const WORD_PROPS = new Set(["title", "subtitle", "description", "body", "label", "context"]);

/**
 * Every element and every text of an unrendered tree: the children, and what the props hold, since a page's header, a
 * panel's actions and a list of facts are props, not children. `key` is the prop a value sits in; a child has none.
 */
const walk = (node: unknown, onElement: (e: ReactElement) => void, onText: (s: string) => void, key?: string): void => {
  if (typeof node === "string") return key === undefined || WORD_PROPS.has(key) ? onText(node) : undefined;
  if (Array.isArray(node)) return node.forEach((n) => walk(n, onElement, onText, key));
  if (isValidElement(node)) {
    onElement(node);
    for (const [name, value] of Object.entries(node.props as Record<string, unknown>)) walk(value, onElement, onText, name === "children" ? undefined : name);
    return;
  }
  if (node !== null && typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype) {
    for (const [name, value] of Object.entries(node)) walk(value, onElement, onText, name);
  }
};
const textOf = (node: ReactNode) => {
  const out: string[] = [];
  walk(node, () => undefined, (s) => out.push(s));
  return out.join(" ");
};
const countOf = (node: ReactNode, type: unknown) => {
  let n = 0;
  walk(node, (e) => void (e.type === type && n++), () => undefined);
  return n;
};

const host = (id: string) => ({
  id,
  name: `Host ${id}`,
  hostname: `${id}.example.test`,
  ipv4Address: "192.0.2.10",
  ipv6Address: null,
  status: "ready",
  hostingMode: "shared",
  totalCpuMilli: 4000,
  totalMemoryBytes: "8589934592",
  totalStorageBytes: "107374182400",
  securityReviewed: true,
  sharedApproved: false,
  metadata: {},
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
});
const user = (id: string, role: "server_admin" | "customer") => ({
  id,
  email: `${id}@example.test`,
  name: id,
  role,
  status: "active",
  totpEnabled: false,
  lockedUntil: null,
  mustChangePassword: false,
  createdAt: "2026-11-01T00:00:00.000Z",
});

beforeEach(() => {
  fetchUpstream.mockReset();
  mockLocale.current = "en";
});

describe("the server list", () => {
  it.each(FAILURES)("%s says the read failed: no count, no empty row", async (_name, status) => {
    route({ "v1/hosts": failure(status) });
    const out = html((await AdminHostsPage()) as ReactElement);
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.hosts.title}</h1>`));
    expect(out).not.toContain(en.admin.hosts.empty);
    expect(out).not.toContain(en.admin.hosts.total);
  });

  it("a list that was read and is empty still says there is no server", async () => {
    route({ "v1/hosts": ok([]) });
    const out = html((await AdminHostsPage()) as ReactElement);
    expect(out).toContain(en.admin.hosts.empty);
    expect(out).toContain(en.admin.hosts.total);
    expect(out).not.toContain(en.shell.loadErrorTitle);
  });

  it("a list with servers shows them", async () => {
    route({ "v1/hosts": ok([host("host_1"), host("host_2")]) });
    const out = html((await AdminHostsPage()) as ReactElement);
    expect(out).toContain("host_1.example.test");
    expect(out).toContain("host_2.example.test");
    expect(out).not.toContain(en.admin.hosts.empty);
  });
});

describe("the user list", () => {
  it.each(FAILURES)("%s says the read failed and offers no account to create", async (_name, status) => {
    route({ "v1/admin/users": failure(status) });
    const out = html((await AdminUsersPage()) as ReactElement);
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.users.title}</h1>`));
    expect(out).not.toContain(en.admin.users.empty);
    expect(out).not.toContain(en.admin.users.create);
    expect(out).not.toContain("<button");
  });

  it("a list that was read with no customer still offers to create one", async () => {
    route({ "v1/admin/users": ok([user("usr_admin", "server_admin")]) });
    const out = html((await AdminUsersPage()) as ReactElement);
    expect(out).toContain(en.admin.users.create);
    expect(out).not.toContain(en.shell.loadErrorTitle);
  });

  it("a list that was read with a customer does not", async () => {
    route({ "v1/admin/users": ok([user("usr_admin", "server_admin"), user("usr_cust", "customer")]) });
    const out = html((await AdminUsersPage()) as ReactElement);
    expect(out).not.toContain(en.admin.users.create);
    expect(out).not.toContain(en.shell.loadErrorTitle);
  });

  it("keeps the review queue, history and unverified mailboxes separate", async () => {
    const row = { id: "request-1", userName: "Anna", field: "name", status: "pending", createdAt: "2026-01-01T10:00:00Z" };
    route({ "v1/admin/change-requests": ok([
      row,
      { ...row, id: "request-2", userName: "Closed", status: "approved" },
      { ...row, id: "request-3", userName: "Unverified", status: "verifying" },
    ]) });
    const read = async (tab: string) => html(await AdminUsersPage({ searchParams: Promise.resolve({ tab }) }));
    const queue = await read("requests");
    expect(queue).toContain("Requests (1)");
    expect(queue).toContain("Anna");
    expect(queue).not.toContain("Closed");
    expect(queue).not.toContain("Unverified");
    const history = await read("history");
    expect(history).toContain("Requests (1)");
    expect(history).toContain("Closed");
    expect(history).not.toContain("Anna");
    expect(history).not.toContain("Unverified");
    route({ "v1/admin/change-requests": failure(503) });
    const failurePage = await read("requests");
    expect(failurePage).toContain(en.account.requests.unavailable);
    expect(failurePage).not.toContain(en.account.requests.queueEmpty);
  });

  it("speaks Italian", async () => {
    mockLocale.current = "it";
    route({ "v1/admin/users": failure(502) });
    expect(html((await AdminUsersPage()) as ReactElement, itMsgs as unknown as typeof en)).toContain(itMsgs.shell.loadErrorTitle);
  });
});

describe("a host's allocation tab", () => {
  const page = () => AdminHostDetailPage({ params: Promise.resolve({ hostId: "host_1" }) }) as Promise<ReactElement>;
  const base = {
    "v1/hosts/host_1": ok(host("host_1")),
    "v1/me": ok({ platformCapabilities: { runtimeBackend: "linux-systemd" } }),
  };

  it.each(FAILURES)("%s says the read failed, not that the server is free", async (_name, status) => {
    route({ ...base, "v1/hosts/host_1/allocations": failure(status) });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(1);
    expect(textOf(tree)).not.toContain(en.admin.host.allocEmpty);
  });

  it("an allocation list that was read and is empty still says the server is free", async () => {
    route({ ...base, "v1/hosts/host_1/allocations": ok([]) });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(0);
    expect(textOf(tree)).toContain(en.admin.host.allocEmpty);
  });

  it("an allocation list with a row shows it", async () => {
    const alloc = { id: "alloc_1", hostId: "host_1", organizationId: "org_1", status: "active", hostingMode: "shared", dedicatedScope: false, createdAt: "2026-11-22T23:30:00.000Z", updatedAt: "2026-11-22T23:30:00.000Z" };
    route({ ...base, "v1/hosts/host_1/allocations": ok([alloc]) });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(0);
    expect(textOf(tree)).toContain("alloc_1");
    expect(textOf(tree)).not.toContain(en.admin.host.allocEmpty);
  });
});

describe("a host's runtime section", () => {
  const page = () => AdminHostDetailPage({ params: Promise.resolve({ hostId: "host_1" }) }) as Promise<ReactElement>;
  const base = { "v1/hosts/host_1": ok(host("host_1")), "v1/hosts/host_1/allocations": ok([]) };
  const me = (runtimeBackend: string) => ok({ platformCapabilities: { runtimeBackend } });
  const overview = (runtimeBackend: string) => ok({ hostId: "host_1", runtimeBackend, telemetry: null, daemons: [] });
  const texts = (node: ReactNode) => {
    const out: string[] = [];
    walk(node, () => undefined, (s) => out.push(s));
    return out;
  };
  const t = en.admin.host;
  // The shared-mode pill says "Disabled" too, about another thing: the heartbeats' pills are the ones this page counts.
  const disabledPills = (all: string[]) => all.filter((s) => s === t.disabled).length - (t.sharedDisabled === t.disabled ? 1 : 0);

  it.each(FAILURES)("the account and the telemetry both failing (%s) say the read failed, not that the backend is disabled", async (_name, status) => {
    route({ ...base, "v1/me": failure(status), "v1/hosts/host_1/telemetry": failure(status) });
    const tree = await page();
    const all = texts(tree);
    expect(countOf(tree, LoadError)).toBeGreaterThanOrEqual(1);
    expect(disabledPills(all)).toBe(0);
    expect(all).not.toContain(t.runtimePlanned);
    expect(all).not.toContain(t.waiting);
    // The header names no engine at all: not the disabled one, which would say the read answered.
    for (const word of [...Object.values(t.backends), t.backendUnknown]) expect(all).not.toContain(word);
  });

  it("the account failing while the telemetry was read keeps today's page: the telemetry's backend, no load failure", async () => {
    route({ ...base, "v1/me": failure(500), "v1/hosts/host_1/telemetry": overview("linux-systemd") });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(0);
    expect(texts(tree)).toContain(t.backends["linux-systemd"]);
    expect(texts(tree)).toContain(t.waiting);
  });

  it("the telemetry failing while the account was read keeps today's page: the account's backend, no load failure", async () => {
    route({ ...base, "v1/me": me("linux-systemd"), "v1/hosts/host_1/telemetry": failure(504) });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(0);
    expect(texts(tree)).toContain(t.backends["linux-systemd"]);
    expect(texts(tree)).toContain(t.waiting);
  });

  it("both reads answering a disabled backend still say it is disabled", async () => {
    route({ ...base, "v1/me": me("disabled"), "v1/hosts/host_1/telemetry": overview("disabled") });
    const tree = await page();
    expect(countOf(tree, LoadError)).toBe(0);
    expect(texts(tree)).toContain(t.backends.disabled);
    // One pill for the executor and one for the agent.
    expect(disabledPills(texts(tree))).toBe(2);
    expect(texts(tree)).toContain(t.runtimePlanned);
  });
});

describe("the host actions", () => {
  it("name no backend: the server's header says it once, in a word, and the maintenance panel does not repeat it", () => {
    const out = html(createElement(HostDetailActions, { hostId: "host_1", csrfToken: "csrf" }));
    expect(out).not.toContain("backend:");
    for (const word of [...Object.values(en.admin.host.backends), en.admin.host.backendUnknown]) expect(out).not.toContain(`>${word}</span>`);
  });
});
