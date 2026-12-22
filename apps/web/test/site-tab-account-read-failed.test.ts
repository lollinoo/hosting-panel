import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";

// Issue #344: when the account read (/v1/me) fails, a customer's site tab says the read failed, not "page not found".
// Everything here is real (data.ts, server-api.ts, the pages): only the HTTP call, the session and the router are faked.
const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const notFound = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({ getServerSession: (...args: unknown[]) => getServerSession(...args) }));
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
  usePathname: () => "/sites/site_1",
}));

import SiteBackupsPage from "@/app/(customer)/sites/[siteId]/backups/page";
import SiteDatabasePage from "@/app/(customer)/sites/[siteId]/database/page";
import SiteDomainsPage from "@/app/(customer)/sites/[siteId]/domains/page";
import SiteFilesPage from "@/app/(customer)/sites/[siteId]/files/page";
import SiteSftpPage from "@/app/(customer)/sites/[siteId]/files/sftp/page";
import SiteLogsPage from "@/app/(customer)/sites/[siteId]/logs/page";
import SiteOverviewPage from "@/app/(customer)/sites/[siteId]/page";
import SiteWordpressPage from "@/app/(customer)/sites/[siteId]/wordpress/page";
import SiteWordpressImportPage from "@/app/(customer)/sites/[siteId]/wordpress/import/page";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { fetchServerAdminSite } from "@/lib/server-api";

const ORG = "org_1";
const ME = {
  user: { id: "u1", email: "user@example.test", name: "Someone", locale: "en", totpEnabled: false, mustChangePassword: false, isServerAdmin: false },
  globalRoles: [],
  hostingAdminOrgIds: [],
  memberships: [{ organizationId: ORG, organizationStatus: "active" }],
  platformCapabilities: { wordpressToolsAvailable: true },
};
const SITE = { id: "site_1", organizationId: ORG, name: "Shop", status: "ready", siteType: "wordpress", services: [], domains: [] };
const SESSION = { accessToken: "tok", csrfToken: "csrf", activeConsole: "customer", user: { id: "u1", name: "Someone", mustChangePassword: false, isServerAdmin: false } };

const state = { me: "ok" as "ok" | "failed" | "no-organisation", site: "ok" as "ok" | "missing" | "unavailable" | "lost" };
const answer = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const refused = (status: number, code: string) => ({ ok: false, status, error: { error: { code, message: "x" } } });

beforeEach(() => {
  for (const f of [fetchUpstream, getServerSession, notFound]) f.mockReset();
  state.me = "ok";
  state.site = "ok";
  getServerSession.mockResolvedValue(SESSION);
  fetchUpstream.mockImplementation(async (path: string) => {
    if (path === "v1/me") {
      if (state.me === "failed") return refused(504, "UPSTREAM_TIMEOUT");
      return answer(state.me === "no-organisation" ? { ...ME, memberships: [] } : ME);
    }
    if (path === `v1/organizations/${ORG}/sites/site_1`) {
      if (state.site === "missing") return refused(404, "NOT_FOUND");
      if (state.site === "unavailable") return refused(503, "UNAVAILABLE");
      // What fetchUpstream answers when the connection is lost (upstream.ts): 502 OPERATION_AMBIGUOUS.
      if (state.site === "lost") return refused(502, "OPERATION_AMBIGUOUS");
      return answer(SITE);
    }
    return refused(503, "UNAVAILABLE");
  });
});

const params = Promise.resolve({ siteId: "site_1" });
const render = (el: unknown) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: el as ReactElement }));

// The four tabs that called notFound() on the synthetic "no organisation" answer.
const NOT_FOUND_TABS: Record<string, () => Promise<unknown>> = {
  backups: () => SiteBackupsPage({ params, searchParams: Promise.resolve({}) }),
  database: () => SiteDatabasePage({ params }),
  wordpress: () => SiteWordpressPage({ params }),
  "wordpress import": () => SiteWordpressImportPage({ params }),
};
// The tabs that answered nothing (an empty panel on a client-side tab change) for any failed site read.
const EMPTY_TABS: Record<string, () => Promise<unknown>> = {
  overview: () => SiteOverviewPage({ params }),
  domains: () => SiteDomainsPage({ params }),
  logs: () => SiteLogsPage({ params }),
  files: () => SiteFilesPage({ params }),
  sftp: () => SiteSftpPage({ params }),
};

describe("a site tab when the account read fails", () => {
  for (const [name, tab] of [...Object.entries(NOT_FOUND_TABS), ...Object.entries(EMPTY_TABS)]) {
    it(`the ${name} tab shows the load error, not the not-found page`, async () => {
      state.me = "failed";
      const html = render(await tab()).replaceAll("&#x27;", "'");
      expect(html).toContain(en.shell.loadErrorBody);
      expect(html).toContain('role="alert"');
      expect(notFound).not.toHaveBeenCalled();
      // The site itself is never asked for: there is no organisation to ask in.
      expect(fetchUpstream.mock.calls.map((c) => c[0])).not.toContain(`v1/organizations/${ORG}/sites/site_1`);
    });
  }
});

describe("a site tab when the account read works", () => {
  for (const [name, tab] of Object.entries(NOT_FOUND_TABS)) {
    it(`the ${name} tab is still the not-found page for a site the API does not have`, async () => {
      state.site = "missing";
      await expect(tab()).rejects.toThrow("NOT_FOUND");
      expect(notFound).toHaveBeenCalledTimes(1);
    });

    it(`the ${name} tab is still the not-found page for a person with no organisation`, async () => {
      state.me = "no-organisation";
      await expect(tab()).rejects.toThrow("NOT_FOUND");
      expect(notFound).toHaveBeenCalledTimes(1);
    });
  }

  for (const [name, tab] of Object.entries(EMPTY_TABS)) {
    it(`the ${name} tab for a missing site is still left to the layout's not-found page`, async () => {
      state.site = "missing";
      expect(await tab()).toBeNull();
      expect(notFound).not.toHaveBeenCalled();
    });
  }
});

describe("a site tab when the account read works but the site read itself fails", () => {
  for (const [why, site] of [
    ["is refused with a 503", "unavailable"],
    ["loses the connection (502)", "lost"],
  ] as const) {
    for (const [name, tab] of Object.entries(EMPTY_TABS)) {
      it(`the ${name} tab shows the load error, not an empty page or the not-found page, when the site read ${why}`, async () => {
        state.site = site;
        const html = render(await tab()).replaceAll("&#x27;", "'");
        expect(html).toContain(en.shell.loadErrorBody);
        expect(html).toContain('role="alert"');
        expect(notFound).not.toHaveBeenCalled();
        // The site was really asked for: the failure is the site read's own, not a missing organisation.
        expect(fetchUpstream.mock.calls.map((c) => c[0])).toContain(`v1/organizations/${ORG}/sites/site_1`);
      });
    }
  }
});

describe("getSite", () => {
  it("answers a failure, not 'not found', when the account read failed", async () => {
    state.me = "failed";
    const ctx = await getCustomerContext();
    expect(ctx.loadError).toBe(true);
    expect(await getSite(ctx.orgId, "site_1")).toMatchObject({ ok: false, outcome: "error" });
  });

  it("answers 'not found' for a person with no organisation", async () => {
    state.me = "no-organisation";
    const ctx = await getCustomerContext();
    expect(ctx.loadError).toBe(false);
    expect(await getSite(ctx.orgId, "site_1")).toEqual({ ok: false, outcome: "notFound" });
  });

  it("answers 'not found' for a site the API does not have", async () => {
    state.site = "missing";
    const ctx = await getCustomerContext();
    expect(await getSite(ctx.orgId, "site_1")).toMatchObject({ ok: false, outcome: "notFound" });
  });
});

describe("server-rendered site tabs surface 503 NODE_TUNNEL_OFFLINE and fetchServerAdminSite fetches one site", () => {
  const TUNNEL_OFFLINE_TABS: Record<string, () => Promise<unknown>> = {
    database: () => SiteDatabasePage({ params }),
    sftp: () => SiteSftpPage({ params }),
    wordpress: () => SiteWordpressPage({ params }),
    "wordpress import": () => SiteWordpressImportPage({ params }),
    backups: () => SiteBackupsPage({ params, searchParams: Promise.resolve({}) }),
  };

  for (const [name, tab] of Object.entries(TUNNEL_OFFLINE_TABS)) {
    it(`the ${name} tab surfaces NODE_TUNNEL_OFFLINE instead of generic loadErrorBody`, async () => {
      fetchUpstream.mockImplementation(async (path: string) => {
        if (path === "v1/me") return answer(ME);
        if (path === `v1/organizations/${ORG}/sites/site_1`) return answer(SITE);
        return refused(503, "NODE_TUNNEL_OFFLINE");
      });
      const html = render(await tab()).replaceAll("&#x27;", "'");
      expect(html).toContain('role="alert"');
      expect(html).toContain(en.shell.loadErrorTitle);
      expect(html).toContain(en.errors.NODE_TUNNEL_OFFLINE);
      expect(html).not.toContain(en.shell.loadErrorBody);
      expect(notFound).not.toHaveBeenCalled();
    });
  }

  it("fetchServerAdminSite queries v1/admin/sites/:siteId and rejects invalid path segments", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/sites/site_1") {
        return answer({ id: "site_1", hostId: "host_2", hostHostname: "worker-02.example.test" });
      }
      return refused(404, "NOT_FOUND");
    });

    const found = await fetchServerAdminSite("site_1");
    expect(found).toMatchObject({ id: "site_1", hostId: "host_2", hostHostname: "worker-02.example.test" });
    expect(fetchUpstream).toHaveBeenCalledWith("v1/admin/sites/site_1", { accessToken: "tok" });

    fetchUpstream.mockClear();
    expect(await fetchServerAdminSite("../etc/passwd")).toBeNull();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});
