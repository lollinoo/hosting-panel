import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";

// Issue #343: an administrator page tells a missing object (404) from a failed read (5xx, timeout, lost connection).
// The readers are the real ones: only the call to the API is replaced.
const fetchUpstream = vi.fn();
const notFound = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf", user: {} }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    notFound();
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import AdminHostDetailPage from "@/app/admin/hosts/[hostId]/page";
import AdminSiteDomainsPage from "@/app/admin/sites/[siteId]/domains/page";
import { fetchServerAdminSiteDomains } from "@/lib/server-api";

const failure = (status: number) => ({ ok: false, status, data: null, error: null });
// What the web's own upstream call answers on its timeout and on a lost connection.
const TIMEOUT = failure(504);
const LOST = failure(502);

/** Every path answers 404 unless a test says otherwise, as a missing object does. */
const route = (table: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (path: string) => table[path] ?? failure(404));

const html = (el: ReactElement) => renderToStaticMarkup(el).replaceAll("&#x27;", "'");

beforeEach(() => {
  fetchUpstream.mockReset();
  notFound.mockReset();
});

describe("the host page tells a missing host from a failed read", () => {
  const page = () => AdminHostDetailPage({ params: Promise.resolve({ hostId: "host_1" }) });

  it("a 404 gives the not-found page", async () => {
    route({});
    await expect(page()).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", failure(500)],
    ["a 503", failure(503)],
    ["a timeout", TIMEOUT],
    ["a lost connection", LOST],
  ])("%s gives the load error and never the not-found page", async (_name, res) => {
    route({ "v1/hosts/host_1": res });
    const out = html(await page());
    expect(notFound).not.toHaveBeenCalled();
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.hosts.title}</h1>`));
    // The page stops at the failed read: it asks for nothing else about a host it could not read.
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual(["v1/hosts/host_1"]);
  });
});

describe("the site's domains page tells a missing site from a failed read", () => {
  const page = () => AdminSiteDomainsPage({ params: Promise.resolve({ siteId: "site_1" }) });

  it("a 404 gives the not-found page", async () => {
    route({});
    await expect(page()).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", failure(500)],
    ["a 503", failure(503)],
    ["a timeout", TIMEOUT],
    ["a lost connection", LOST],
  ])("%s gives the load error and never the not-found page", async (_name, res) => {
    route({ "v1/admin/sites/site_1/domains": res });
    const out = html(await page());
    expect(notFound).not.toHaveBeenCalled();
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${en.admin.sites.domains}</h1>`));
  });
});

describe("the other reader of a site's domains keeps its behaviour", () => {
  it.each([
    ["a 404", failure(404)],
    ["a 500", failure(500)],
    ["a timeout", TIMEOUT],
  ])("%s still reads as null, as the certificates page expects", async (_name, res) => {
    route({ "v1/admin/sites/site_1/domains": res });
    await expect(fetchServerAdminSiteDomains("site_1")).resolves.toBeNull();
  });

  it("an answered read still gives the domains", async () => {
    const dto = { domains: [] };
    route({ "v1/admin/sites/site_1/domains": { ok: true, status: 200, data: { data: dto }, error: null } });
    await expect(fetchServerAdminSiteDomains("site_1")).resolves.toEqual(dto);
  });
});
