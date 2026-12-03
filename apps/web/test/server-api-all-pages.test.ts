import { beforeEach, describe, expect, it, vi } from "vitest";

// The customer's site and application lists read every page the API answers, not the first one (issue #338).
const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok" }),
  getServerSession: async () => ({ accessToken: "tok" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

import { getSiteAddresses } from "@/lib/customer-reads";
import { fetchServerOrgAppStacks, fetchServerOrgSites } from "@/lib/server-api";

const ORG = "org_1";
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, ...extra });
const page = (data: unknown[], nextCursor: string | null) => ({ ok: true, status: 200, data: { data, page: { nextCursor, hasMore: nextCursor !== null } } });
const fail = (status: number) => ({ ok: false, status, error: { error: { code: "INTERNAL_ERROR" } } });
const paths = () => fetchUpstream.mock.calls.map(([p]) => String(p));

/** A fake route: the pages by the cursor they are asked with ("" = the first page). */
function route(base: string, pages: Record<string, unknown>) {
  fetchUpstream.mockImplementation(async (path: string) => {
    const [head, query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    if (head !== base || params.get("limit") !== "100") return fail(404);
    return pages[params.get("cursor") ?? ""] ?? fail(404);
  });
}

beforeEach(() => {
  fetchUpstream.mockReset();
});

const lists = [
  {
    name: "sites",
    read: () => fetchServerOrgSites(ORG),
    base: `v1/organizations/${ORG}/sites`,
    ids: (r: unknown) => ((r as { id: string }[] | null) ?? []).map((x) => x.id),
    failed: (r: unknown) => r === null,
  },
  {
    name: "applications",
    read: () => fetchServerOrgAppStacks(ORG),
    base: `v1/organizations/${ORG}/app-stacks`,
    ids: (r: unknown) => ((r as { ok: boolean; data?: { id: string }[] }).data ?? []).map((x) => x.id),
    failed: (r: unknown) => !(r as { ok: boolean }).ok,
  },
];

describe.each(lists)("the customer's $name list", ({ read, base, ids, failed }) => {
  it("asks for the largest page and follows page.nextCursor until hasMore is false", async () => {
    route(base, {
      "": page([row("a"), row("b")], "b"),
      b: page([row("c"), row("d")], "d"),
      d: page([row("e")], null),
    });
    expect(ids(await read())).toEqual(["a", "b", "c", "d", "e"]);
    expect(paths()).toEqual([`${base}?limit=100`, `${base}?limit=100&cursor=b`, `${base}?limit=100&cursor=d`]);
  });

  it("a single page, or an answer without a page object, is one request", async () => {
    route(base, { "": page([row("a")], null) });
    expect(ids(await read())).toEqual(["a"]);
    expect(paths()).toEqual([`${base}?limit=100`]);

    fetchUpstream.mockReset();
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: [row("a"), row("b")] } });
    expect(ids(await read())).toEqual(["a", "b"]);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it("puts the cursor in the query as one value", async () => {
    route(base, { "": page([row("a")], "a&limit=1 /x"), "a&limit=1 /x": page([row("b")], null) });
    expect(ids(await read())).toEqual(["a", "b"]);
    expect(paths()[1]).toBe(`${base}?limit=100&cursor=${encodeURIComponent("a&limit=1 /x")}`);
  });

  it("a page that fails fails the read: never a partial list", async () => {
    route(base, { "": page([row("a")], "a") });
    expect(failed(await read())).toBe(true);
    expect(paths()).toHaveLength(2);

    route(base, {});
    expect(failed(await read())).toBe(true);
  });

  it("an empty page after a cursor (its row was deleted between two reads) fails the read; an empty list is still an empty list", async () => {
    route(base, { "": page([row("a")], "a"), a: page([], null) });
    expect(failed(await read())).toBe(true);
    expect(paths()).toEqual([`${base}?limit=100`, `${base}?limit=100&cursor=a`]);

    route(base, { "": page([], null) });
    expect(failed(await read())).toBe(false);
    expect(ids(await read())).toEqual([]);
  });

  it("a cursor that does not move on ends the read with a failure, not an endless loop", async () => {
    route(base, { "": page([row("a")], "a"), a: page([row("b")], "a") });
    expect(failed(await read())).toBe(true);
    expect(paths().length).toBeLessThanOrEqual(3);

    fetchUpstream.mockReset();
    let n = 0;
    fetchUpstream.mockImplementation(async () => page([row(`r${n}`)], `c${n++}`));
    expect(failed(await read())).toBe(true);
    expect(fetchUpstream.mock.calls.length).toBeLessThanOrEqual(1000);
  });
});

describe("the address column", () => {
  const base = `v1/organizations/${ORG}/managed-sites`;

  it("reads every page of managed-sites and maps each site to its main address", async () => {
    route(base, {
      "": page([row("s1", { primaryDomain: "a.example.test" }), row("s2", { primaryDomain: null })], "s2"),
      s2: page([row("s3", { primaryDomain: "c.example.test" })], null),
    });
    expect(await getSiteAddresses(ORG)).toEqual({ s1: "a.example.test", s3: "c.example.test" });
    expect(paths()).toEqual([`${base}?limit=100`, `${base}?limit=100&cursor=s2`]);
  });

  it("answers {} when a page fails, not the addresses of the pages before it", async () => {
    route(base, { "": page([row("s1", { primaryDomain: "a.example.test" })], "s1") });
    expect(await getSiteAddresses(ORG)).toEqual({});
  });
});
