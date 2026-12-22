// The row a search pick (or a link with a fragment) takes the person to is lit by a target id the page holds, not by CSS
// `:target`: a pick is a `pushState` entry, which the browser never makes the target, and a reload on `#user-A` keeps A lit
// after a pick of B. The helper reads the fragment on load and on `hashchange`, and hears the search's own event with the
// fragment of the href it picked (DESIGN.md, "Table", "Target").
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AdminUserDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { els, mountWithHooks } from "./hook-runtime";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/admin/users" }));

import { announceTarget, hashTarget, TARGET_EVENT, targetRow, useTargetId, watchTarget } from "@/components/layout/target-row";
import { adminSearchRecords } from "@/components/layout/search-index";
import { CustomerSiteLimits, type SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { UsersTable } from "@/components/admin/users-table";
import { TableRow } from "@/components/ui/table";

/** A window with what the helper uses: the events are real (`EventTarget`), the address is a field a test sets. */
const fakeWindow = (hash = "") => Object.assign(new EventTarget(), { location: { hash } });
type FakeWindow = ReturnType<typeof fakeWindow>;
/** The browser moves to a fragment: it sets the address, then says so. */
const goTo = (win: FakeWindow, hash: string) => {
  win.location.hash = hash;
  win.dispatchEvent(new Event("hashchange"));
};

describe("hashTarget", () => {
  it("is the fragment of an address, as the row's id: decoded, and empty without one", () => {
    expect(hashTarget("/admin/users#user-u1")).toBe("user-u1");
    expect(hashTarget("#user-u1")).toBe("user-u1");
    expect(hashTarget("/admin/sites#customer-org%20a%2Fb")).toBe("customer-org a/b");
    expect(hashTarget("/admin/sites/s1/domains")).toBe("");
    expect(hashTarget("/admin/users#")).toBe("");
    expect(hashTarget("")).toBe("");
  });

  it("keeps a fragment that is not valid percent-encoding as it is, and does not throw", () => {
    expect(hashTarget("/x#user-%E0%A4%A")).toBe("user-%E0%A4%A");
  });

  it("agrees with every address the search index builds, so each row id it names is a target", () => {
    const records = adminSearchRecords(
      {
        sites: [{ id: "s 1", name: "shop", primaryDomain: null, owner: null }],
        customers: [{ organizationId: "org 1/x", name: "Acme", ownerEmail: "a@example.test" }],
      } as never,
      [{ id: "u 1", name: "Una", email: "una@example.test" }] as unknown as AdminUserDto[],
    );
    const withFragment = records.filter((r) => r.href.includes("#"));
    // The rows that carry an id are the customers' and the users'; the others (a site's domains page) name no row.
    expect(withFragment.map((r) => hashTarget(r.href))).toEqual(["customer-org 1/x", "user-u 1"]);
    expect(records.filter((r) => !r.href.includes("#")).map((r) => hashTarget(r.href))).toEqual([""]);
  });
});

describe("watchTarget", () => {
  it("reads the fragment of the address it is mounted on, and says nothing is lit without one", () => {
    const lit = vi.fn();
    watchTarget(fakeWindow("#user-A"), lit);
    expect(lit).toHaveBeenLastCalledWith("user-A");
    const none = vi.fn();
    watchTarget(fakeWindow(""), none);
    expect(none).toHaveBeenLastCalledWith("");
  });

  it("follows a fragment navigation, and a pick that names another row: only the last one is lit", () => {
    const win = fakeWindow("#user-A");
    const lit = vi.fn();
    watchTarget(win, lit);
    announceTarget(win, "/admin/users#user-B");
    expect(lit).toHaveBeenLastCalledWith("user-B");
    goTo(win, "#user-C");
    expect(lit).toHaveBeenLastCalledWith("user-C");
    announceTarget(win, "/admin/users#user-A");
    expect(lit).toHaveBeenLastCalledWith("user-A");
  });

  it("puts the light out for a pick that names no row", () => {
    const win = fakeWindow("#user-A");
    const lit = vi.fn();
    watchTarget(win, lit);
    announceTarget(win, "/admin/sites/s1/domains");
    expect(lit).toHaveBeenLastCalledWith("");
  });

  it("sends the id in a window event of its own, so a page that is not mounted hears nothing", () => {
    const win = fakeWindow();
    const heard: string[] = [];
    win.addEventListener(TARGET_EVENT, (e) => heard.push((e as CustomEvent<string>).detail));
    announceTarget(win, "/admin/users#user-B");
    expect(heard).toEqual(["user-B"]);
    const late = vi.fn();
    watchTarget(win, late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith("");
  });

  it("stops listening to both events when it goes", () => {
    const win = fakeWindow();
    const lit = vi.fn();
    const stop = watchTarget(win, lit);
    lit.mockClear();
    stop();
    announceTarget(win, "/admin/users#user-B");
    goTo(win, "#user-C");
    expect(lit).not.toHaveBeenCalled();
  });
});

describe("targetRow", () => {
  it("gives a row its id, and marks it only when the target is that id", () => {
    expect(targetRow("user-A", "user-A")).toEqual({ id: "user-A", "data-target": "" });
    expect(targetRow("user-B", "user-A")).toEqual({ id: "user-A", "data-target": undefined });
    expect(targetRow("", "user-A")).toEqual({ id: "user-A", "data-target": undefined });
  });
});

describe("useTargetId", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is empty on the first render, which the server also makes, then the fragment of the address once mounted", () => {
    const win = fakeWindow("#user-A");
    vi.stubGlobal("window", win);
    let seen = "none";
    const Probe = () => {
      seen = useTargetId();
      return null;
    };
    const m = mountWithHooks(Probe as () => ReactNode, undefined, en);
    expect(seen).toBe("");
    m.render();
    expect(seen).toBe("user-A");
    announceTarget(win, "/admin/users#user-B");
    m.render();
    expect(seen).toBe("user-B");
    m.unmount();
    announceTarget(win, "/admin/users#user-C");
    m.render();
    expect(seen).toBe("user-B");
  });
});

const user = (id: string): AdminUserDto => ({
  id,
  email: `${id}@example.test`,
  locale: "en",
  name: id,
  role: "customer",
  status: "active",
  totpEnabled: false,
  mustChangePassword: false,
  lockedUntil: null,
  createdAt: "2026-11-01T10:00:00.000Z",
});
const customer = (org: string): SiteLimitCustomer => ({
  organizationId: org,
  name: org,
  ownerEmail: `${org}@example.test`,
  maxSites: 5,
  siteCount: 1,
  maxAppStacks: null,
  appStackCount: 0,
  maxCpuMilli: null,
  maxMemoryBytes: null,
  usedCpuMilli: null,
  usedMemoryBytes: null,
});

/** The rows of a table that carry an id, as `[id, lit]`, after the table is mounted on `win`. */
const rowsOf = (tree: ReactNode) =>
  els(tree)
    .filter((e) => e.type === TableRow && typeof e.props.id === "string")
    .map((e) => [e.props.id as string, e.props["data-target"] === ""] as const);
const lit = (tree: ReactNode) => rowsOf(tree).filter(([, on]) => on).map(([id]) => id);

describe.each([
  ["users", "user-", () => mountWithHooks(UsersTable as (p: unknown) => ReactNode, { users: [user("A"), user("B"), user("C")], csrfToken: "csrf", currentUserId: "me" }, en)],
  ["customers", "customer-", () => mountWithHooks(CustomerSiteLimits as (p: unknown) => ReactNode, { customers: [customer("A"), customer("B"), customer("C")], csrfToken: "csrf" }, en)],
] as const)("the %s table", (_name, prefix, mount) => {
  afterEach(() => vi.unstubAllGlobals());
  /** Mounts the table on a window, and renders once more, which is when React shows what the mount effect set. */
  const on = (win: FakeWindow) => {
    vi.stubGlobal("window", win);
    const m = mount();
    m.render();
    return m;
  };

  it("lights no row on a load without a fragment, and the row that the fragment names on a load with one", () => {
    const plain = on(fakeWindow(""));
    expect(rowsOf(plain.tree).map(([id]) => id)).toEqual([`${prefix}A`, `${prefix}B`, `${prefix}C`]);
    expect(lit(plain.tree)).toEqual([]);
    expect(lit(on(fakeWindow(`#${prefix}B`)).tree)).toEqual([`${prefix}B`]);
  });

  it("moves the light with a pick from another page (the table mounts after it) and with a pick on the page: only the last row is lit", () => {
    // From another page: the pick was announced before the table existed, and the address already had the fragment.
    const win = fakeWindow("");
    announceTarget(win, `/admin/x#${prefix}A`);
    win.location.hash = `#${prefix}A`;
    const m = on(win);
    expect(lit(m.tree)).toEqual([`${prefix}A`]);
    // On the page: a pick of B lights B and puts A out, then a pick that names no row puts B out.
    announceTarget(win, `/admin/x#${prefix}B`);
    m.render();
    expect(lit(m.tree)).toEqual([`${prefix}B`]);
    announceTarget(win, "/admin/x/s1/domains");
    m.render();
    expect(lit(m.tree)).toEqual([]);
    m.unmount();
  });

  it("does not leave A lit after a load on A and a pick of B", () => {
    const win = fakeWindow(`#${prefix}A`);
    const m = on(win);
    expect(lit(m.tree)).toEqual([`${prefix}A`]);
    announceTarget(win, `/admin/x#${prefix}B`);
    m.render();
    expect(lit(m.tree)).toEqual([`${prefix}B`]);
    m.unmount();
  });
});

describe("the files", () => {
  const source = (file: string) => fs.readFileSync(path.join(__dirname, "../src", file), "utf-8");

  it("the search announces the fragment of the href after it asks for the page, and does not set the address itself", () => {
    const text = source("components/layout/search.tsx");
    expect(text).toMatch(/router\.push\(item\.href\);\s*announceTarget\(window, item\.href\);/);
    expect(text).not.toMatch(/location\.hash\s*=/);
    expect(text).not.toMatch(/location\.(assign|replace)/);
  });
});
