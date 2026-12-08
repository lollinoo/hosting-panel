import { beforeEach, describe, expect, it, vi } from "vitest";
import { Children, cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AdminTlsInventoryItemDto,
  SiteDomainDto,
  TlsCertificateAlertDto,
  TlsCertificateDto,
} from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const fetchUpstream = vi.fn();
const routerPush = vi.hoisted(() => vi.fn());
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/certificates",
}));

import AdminCertificatesPage from "@/app/admin/certificates/page";
import { CertificateInventory } from "@/components/admin/certificate-inventory";
import { TlsAlerts } from "@/components/admin/tls-alerts";
import { alertLink } from "@/lib/admin-alerts";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { TlsImportDialog } from "@/components/customer/tls-import-dialog";
import { I18nProvider } from "@/i18n/provider";

const NOW = "2026-11-21T12:00:00.000Z";
const days = (n: number) => new Date(Date.parse(NOW) + n * 86_400_000).toISOString();
const wrap = (m: typeof en, child: ReactElement) =>
  createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child });
const html = (child: ReactElement, m: typeof en = en) => renderToStaticMarkup(wrap(m, child));
const esc = (s: string) => s.replace(/'/g, "&#x27;");

const manualRow = (over: Partial<AdminTlsInventoryItemDto> = {}): AdminTlsInventoryItemDto => ({
  source: "manual",
  certificateId: "cti_" + "a".repeat(32),
  name: "Shop certificate",
  organizationId: "org_1",
  organizationName: "Acme",
  siteId: "site_1",
  siteName: "Shop",
  hostnames: ["shop.example.com", "www.example.com"],
  issuer: "Example CA",
  wildcard: false,
  notAfter: days(10),
  status: "active",
  tier: "warning",
  ...over,
});
const acmeRow = (over: Partial<AdminTlsInventoryItemDto> = {}): AdminTlsInventoryItemDto => ({
  source: "acme",
  certificateId: null,
  name: null,
  organizationId: "org_2",
  organizationName: "Beta",
  siteId: "site_2",
  siteName: "Blog",
  hostnames: ["blog.example.org"],
  issuer: "Let's Encrypt",
  wildcard: false,
  notAfter: days(80),
  status: "active",
  tier: "ok",
  ...over,
});

const cert = (): TlsCertificateDto =>
  ({
    id: "cti_" + "a".repeat(32),
    name: "Shop certificate",
    source: "manual",
    createdForSiteId: "site_1",
    activeVersionId: "ctv_" + "b".repeat(32),
    versions: [
      {
        id: "ctv_" + "b".repeat(32),
        versionNumber: 1,
        status: "active",
        subject: "shop.example.com",
        issuer: "Example CA",
        sanDns: ["shop.example.com", "*.shop.example.com"],
        wildcard: true,
        notBefore: days(-300),
        notAfter: days(10),
        serialNumber: "0A1B2C",
        fingerprintSha256: "f".repeat(64),
        keyType: "ec",
        keyBits: 256,
        createdAt: days(-300),
        activatedAt: days(-299),
        problem: null,
      },
    ],
    coveredDomains: [],
  }) as unknown as TlsCertificateDto;

/** The panel's import button: its icon, then the words. */
const IMPORT_BUTTON = /<button[^>]*>(?:(?!<\/button>)[^])*?Import a certificate<\/button>/;

const baseProps = {
  items: [manualRow(), acmeRow()],
  sites: [
    { id: "site_1", name: "Shop", owner: "Acme" },
    { id: "site_2", name: "Blog", owner: "Beta" },
  ],
  siteId: null as string | null,
  domains: [] as SiteDomainDto[],
  certificates: [] as TlsCertificateDto[],
  query: { filter: "all" as const, q: "" },
  manualAvailable: true,
  csrfToken: "csrf",
  now: NOW,
};
const inventory = (over: Record<string, unknown> = {}, m: typeof en = en) =>
  html(createElement(CertificateInventory, { ...baseProps, ...over } as never), m);

describe("admin certificates page", () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchUpstream.mockImplementation(async (path: string) => {
      const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
      if (path.startsWith("v1/admin/tls-certificates/alerts")) return ok([]);
      if (path.startsWith("v1/admin/tls-certificates")) return ok([manualRow()]);
      if (path === "v1/admin/dns-provider") return ok({ provider: null, fieldsSet: [], updatedAt: null, applied: true, ready: false });
      if (path === "v1/admin/sites") return ok({ sites: [], customers: [], certificateAlerts: [] });
      if (path === "v1/me") return ok({ platformCapabilities: { manualTlsCertificatesAvailable: true } });
      return { ok: false, status: 404 };
    });
  });
  // The page nests one async server component; React's static renderer cannot await it, so it is resolved here.
  const expand = async (node: ReactNode): Promise<ReactNode> => {
    if (!isValidElement(node)) return node;
    const el = node as ReactElement<{ children?: ReactNode }>;
    if (typeof el.type === "function" && el.type.constructor.name === "AsyncFunction") {
      return expand(await (el.type as (p: unknown) => Promise<ReactNode>)(el.props));
    }
    if (el.props.children === undefined || typeof el.type === "function") return el;
    return cloneElement(el, undefined, ...(await Promise.all(Children.toArray(el.props.children).map(expand))));
  };
  const render = async (sp: Record<string, string | string[] | undefined>) =>
    html((await expand(await AdminCertificatesPage({ searchParams: Promise.resolve(sp) }))) as ReactElement);
  const inventoryPaths = () =>
    fetchUpstream.mock.calls.map(([p]) => p as string).filter((p) => p.startsWith("v1/admin/tls-certificates") && !p.includes("/alerts"));

  it("asks the API for the whitelisted filter and the search text", async () => {
    await render({ filter: "expired", q: "shop" });
    expect(inventoryPaths()).toEqual(["v1/admin/tls-certificates?filter=expired&q=shop"]);
  });

  it("falls back to filter=all for an unknown filter and encodes q", async () => {
    await render({ filter: "bogus", q: "a&b=c d" });
    expect(inventoryPaths()).toEqual(["v1/admin/tls-certificates?filter=all&q=a%26b%3Dc+d"]);
  });

  it("keeps the DNS provider form below the inventory", async () => {
    const out = await render({});
    expect(out).toContain(en.admin.certificates.inventory.title);
    expect(out.indexOf(en.admin.certificates.inventory.title)).toBeLessThan(out.indexOf(en.admin.certificates.providerChoose));
  });

  it("shows an error alert instead of an empty table when the list cannot be loaded", async () => {
    fetchUpstream.mockImplementation(async (path: string) =>
      path.startsWith("v1/admin/tls-certificates") && !path.includes("/alerts")
        ? { ok: false, status: 500 }
        : { ok: true, status: 200, data: { data: [] } },
    );
    const out = await render({});
    expect(out).toContain(en.admin.certificates.inventory.unavailable);
    expect(out).not.toContain(en.admin.certificates.inventory.empty);
  });

  describe("with a site chosen and a read of that site failing (issue #345)", () => {
    const route = (over: Record<string, unknown> = {}) => {
      const table: Record<string, unknown> = {
        "v1/admin/tls-certificates/alerts": { ok: true, status: 200, data: { data: [] } },
        "v1/admin/dns-provider": { ok: true, status: 200, data: { data: { provider: null, fieldsSet: [], updatedAt: null, applied: true, ready: false } } },
        "v1/admin/sites": { ok: true, status: 200, data: { data: { sites: [{ id: "site_1", name: "Shop", owner: { organizationId: "o", name: "Acme" } }], customers: [], certificateAlerts: [] } } },
        "v1/me": { ok: true, status: 200, data: { data: { platformCapabilities: { manualTlsCertificatesAvailable: true } } } },
        "v1/admin/sites/site_1/domains": { ok: true, status: 200, data: { data: { domains: [] } } },
        "v1/admin/sites/site_1/tls-certificates": { ok: true, status: 200, data: { data: [] } },
        ...over,
      };
      fetchUpstream.mockImplementation(async (path: string) =>
        table[path] ?? (path.startsWith("v1/admin/tls-certificates?") ? { ok: true, status: 200, data: { data: [] } } : { ok: false, status: 404 }),
      );
    };
    const importButton = (out: string) => out.match(IMPORT_BUTTON)![0];
    const unavailable = esc(en.errors.generic);

    it.each([
      ["its domains read answers 500", { "v1/admin/sites/site_1/domains": { ok: false, status: 500 } }],
      ["its domains read times out", { "v1/admin/sites/site_1/domains": { ok: false, status: 504 } }],
      ["its domains read is a 404", { "v1/admin/sites/site_1/domains": { ok: false, status: 404 } }],
      ["its certificates read answers 502", { "v1/admin/sites/site_1/tls-certificates": { ok: false, status: 502 } }],
    ])("%s: the load alert is shown and import is not offered on an empty list", async (_name, over) => {
      route(over);
      const out = await render({ site: "site_1" });
      expect(out).toContain(unavailable);
      expect(importButton(out)).toContain('disabled=""');
    });

    it("every read answering, with a site that has no domain and no certificate, shows no alert and offers import", async () => {
      route();
      const out = await render({ site: "site_1" });
      expect(out).not.toContain(unavailable);
      expect(importButton(out)).not.toContain('disabled=""');
    });

    it("no site chosen: no alert", async () => {
      route();
      expect(await render({})).not.toContain(unavailable);
    });

    const inv = en.admin.certificates.inventory;
    const count = (out: string, text: string) => out.split(text).length - 1;

    it.each([
      ["answers 500", { ok: false, status: 500 }],
      ["answers 502", { ok: false, status: 502 }],
      ["times out", { ok: false, status: 504 }],
    ])("the account read %s: the load alert, no 'not available' text, import stays disabled", async (_name, me) => {
      for (const sp of [{ site: "site_1" }, {}]) {
        route({ "v1/me": me });
        const out = await render(sp);
        expect(count(out, unavailable)).toBe(1);
        expect(out).not.toContain(esc(inv.importUnavailable));
        expect(out).not.toContain(esc(inv.importHint));
        expect(importButton(out)).toContain('disabled=""');
      }
    });

    it("the account read answering with the capability off still says it is not available, with no alert", async () => {
      route({ "v1/me": { ok: true, status: 200, data: { data: { platformCapabilities: { manualTlsCertificatesAvailable: false } } } } });
      const out = await render({ site: "site_1" });
      expect(out).toContain(esc(inv.importUnavailable));
      expect(out).not.toContain(unavailable);
      expect(importButton(out)).toContain('disabled=""');
    });

    it.each([
      ["answers 500", { ok: false, status: 500 }],
      ["answers 502", { ok: false, status: 502 }],
      ["times out", { ok: false, status: 504 }],
    ])("the sites read %s: the load alert, no 'pick the site first', import disabled, no site read from the URL", async (_name, sites) => {
      route({ "v1/admin/sites": sites });
      const out = await render({ site: "site_1" });
      expect(count(out, unavailable)).toBe(1);
      expect(out).not.toContain(esc(inv.importHint));
      expect(importButton(out)).toContain('disabled=""');
      expect(fetchUpstream.mock.calls.map(([p]) => p)).not.toContain("v1/admin/sites/site_1/domains");
    });

    it("both the account and the sites failing show one alert, not two", async () => {
      route({ "v1/me": { ok: false, status: 500 }, "v1/admin/sites": { ok: false, status: 500 } });
      expect(count(await render({ site: "site_1" }), unavailable)).toBe(1);
    });

    it("the sites read answering with no site says there is none to import for, with no alert and import off", async () => {
      route({ "v1/admin/sites": { ok: true, status: 200, data: { data: { sites: [], customers: [], certificateAlerts: [] } } } });
      const out = await render({});
      expect(out).toContain(esc(inv.importNoSites));
      expect(out).not.toContain(unavailable);
      expect(importButton(out)).toContain('disabled=""');
    });
  });

  it("loads the chosen site's domains and certificates only for a known site", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
      if (path.includes("/alerts")) return ok([]);
      if (path.startsWith("v1/admin/tls-certificates")) return ok([]);
      if (path === "v1/admin/sites") {
        return ok({
          sites: [{ id: "site_1", name: "Shop", owner: { organizationId: "o", name: "Acme" } }],
          customers: [],
          certificateAlerts: [],
        });
      }
      if (path === "v1/me") return ok({ platformCapabilities: { manualTlsCertificatesAvailable: true } });
      if (path === "v1/admin/sites/site_1/domains") return ok({ domains: [] });
      if (path === "v1/admin/sites/site_1/tls-certificates") return ok([cert()]);
      return ok(null);
    });
    await render({ site: "site_1" });
    const paths = fetchUpstream.mock.calls.map(([p]) => p);
    expect(paths).toContain("v1/admin/sites/site_1/domains");
    expect(paths).toContain("v1/admin/sites/site_1/tls-certificates");
    fetchUpstream.mockClear();
    await render({ site: "site_unknown" });
    expect(fetchUpstream.mock.calls.map(([p]) => p)).not.toContain("v1/admin/sites/site_unknown/domains");
  });
});

describe("CertificateInventory", () => {
  it("renders source, hostnames, issuer, wildcard and the expiry tier as text with an icon", () => {
    const out = inventory();
    const t = en.admin.certificates.inventory;
    expect(out).toContain(t.source.manual);
    expect(out).toContain(esc(t.source.acme));
    expect(out).toContain("shop.example.com");
    expect(out).toContain("Example CA");
    expect(out).toContain(t.wildcard.no);
    expect(out).toContain("Expires in 10 days");
    expect(out).toContain("Valid until");
    expect(out).toContain(t.state.active);
    expect(out).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it("marks an expired certificate in words and shows the wildcard flag", () => {
    const out = inventory({ items: [manualRow({ notAfter: days(-3), tier: "expired", wildcard: true, status: "failed" })] });
    expect(out).toContain("Expired on");
    expect(out).toContain(en.admin.certificates.inventory.wildcard.yes);
    expect(out).toContain(en.admin.certificates.inventory.state.failed);
  });

  it("shows the 30-day notice as a row badge", () => {
    expect(inventory({ items: [manualRow({ notAfter: days(25), tier: "notice" })] })).toContain("Expires in 25 days");
  });

  it("says when the end date is not known yet", () => {
    const out = inventory({ items: [acmeRow({ notAfter: null, tier: null, status: "requested" })] });
    expect(out).toContain(en.admin.certificates.inventory.expiry.unknown);
    expect(out).toContain(en.admin.certificates.inventory.state.requested);
  });

  it("expands each row with its hosts linking to the site's domains, plus versions when known", () => {
    const out = inventory({ siteId: "site_1", certificates: [cert()] });
    expect(out.match(/<details/g)).toHaveLength(2);
    expect(out).toContain(en.admin.certificates.inventory.details.summary);
    expect(out).toContain('href="/admin/sites/site_1/domains"');
    expect(out).toContain('href="/admin/sites/site_2/domains"');
    expect(out).toContain("f".repeat(64));
    expect(out).toContain("0A1B2C");
    expect(out).toContain("*.shop.example.com");
    expect(out).toContain("EC 256");
  });

  it("does not invent fingerprints for a certificate it has no detail for", () => {
    const out = inventory();
    expect(out).not.toContain(en.admin.certificates.inventory.details.fingerprint);
    expect(out).toContain(en.admin.certificates.inventory.details.hosts);
  });

  it("never prints key material", () => {
    expect(inventory({ siteId: "site_1", certificates: [cert()] })).not.toMatch(/BEGIN|PRIVATE KEY/);
  });

  it("shows the empty text", () => {
    expect(inventory({ items: [] })).toContain(en.admin.certificates.inventory.empty);
  });

  it("the filter is a 34 px select that lists every filter, marks the active one and is named", () => {
    const out = inventory({ query: { filter: "expiring", q: "shop" }, siteId: "site_1" });
    const sel = out.match(/<select[^>]*name="filter"[^>]*>[^]*?<\/select>/)![0];
    expect(sel).toContain(`aria-label="${en.admin.certificates.inventory.filterLabel}"`);
    expect(sel).toContain("h-8.5");
    expect(sel.match(/<option/g)).toHaveLength(5);
    expect(sel).toMatch(/<option value="expiring" selected="">/);
    for (const f of ["all", "manual", "automatic", "expired"]) expect(sel).toContain(`<option value="${f}"`);
    expect(out).not.toContain("<nav");
  });

  it("has a GET search form that works without scripts: the filter, the search and the chosen site", () => {
    const out = inventory({ query: { filter: "manual", q: "shop" }, siteId: "site_1" });
    const form = out.match(/<form[^>]*>[^]*?<\/form>/)![0];
    expect(form).toContain('method="get"');
    expect(form).toContain('action="/admin/certificates"');
    expect(form).toContain('name="q"');
    expect(form).toContain('value="shop"');
    expect(form).toContain('<option value="manual" selected="">');
    expect(form).toMatch(/<select[^>]*name="site"/);
    expect(form).toMatch(/<option value="site_1" selected="">/);
  });

  it("the search and clear buttons are default size with their icons, and clear keeps the filter and the site", () => {
    const t = en.admin.certificates.inventory;
    const out = inventory({ query: { filter: "expiring", q: "shop" }, siteId: "site_1" });
    const submit = out.match(/<button[^>]*type="submit"[^>]*>[^]*?<\/button>/)![0];
    expect(submit).toContain(t.searchSubmit);
    expect(submit).toContain("<svg");
    expect(submit).toContain("h-8.5");
    const clear = out.match(/<a[^>]*>(?:(?!<\/a>)[^])*?Clear search<\/a>/)![0];
    expect(clear).toContain("<svg");
    expect(clear).toContain('href="/admin/certificates?filter=expiring&amp;site=site_1"');
  });

  it("the panel holds the total in its header and the import button in its actions, over the table", () => {
    const out = inventory();
    expect(out.indexOf(en.admin.certificates.inventory.title)).toBeLessThan(out.indexOf("2 in total"));
    expect(out.indexOf("2 in total")).toBeLessThan(out.indexOf(IMPORT_BUTTON.exec(out)![0]));
    expect(out.indexOf(IMPORT_BUTTON.exec(out)![0])).toBeLessThan(out.indexOf("<table"));
  });

  it("Import is offered with no site chosen (the dialog asks which) and with no reason line", () => {
    const out = inventory();
    expect(out.match(IMPORT_BUTTON)![0]).not.toContain('disabled=""');
    expect(out).not.toContain(esc(en.admin.certificates.inventory.importUnavailable));
  });

  it("Import is off with no site to choose, and says so under the filter bar", () => {
    const out = inventory({ sites: [] });
    expect(out.match(IMPORT_BUTTON)![0]).toContain('disabled=""');
    expect(out).toContain(esc(en.admin.certificates.inventory.importNoSites));
  });

  it("a certificate's state is a pill and the narrow columns leave the phone", () => {
    const out = inventory();
    expect(out).toMatch(/data-tone="ok"[^>]*><span[^>]*><\/span>In use</);
    expect(out).toMatch(/<th[^>]*hidden md:table-cell[^>]*>Source/);
    expect(out).toMatch(/<th[^>]*hidden sm:table-cell[^>]*>Site/);
    expect(out).not.toContain("w-12");
  });

  it("keeps Import disabled and explains why when the capability is off", () => {
    const out = inventory({ siteId: "site_1", manualAvailable: false });
    const btn = out.match(IMPORT_BUTTON)![0];
    expect(btn).toContain('disabled=""');
    expect(out).toContain(esc(en.admin.certificates.inventory.importUnavailable));
  });

  it("an unknown capability (the account read failed) says so, never that import is not available", () => {
    const out = inventory({ siteId: "site_1", manualAvailable: null });
    const btn = out.match(IMPORT_BUTTON)![0];
    expect(btn).toContain('disabled=""');
    expect(out).toContain(esc(en.errors.generic));
    expect(out).not.toContain(esc(en.admin.certificates.inventory.importUnavailable));
    expect(out).not.toContain(esc(en.admin.certificates.inventory.importHint));
  });

  it("a failed read of the site list says so and import is off", () => {
    const out = inventory({ sites: [], siteReadFailed: true });
    expect(out).toContain(esc(en.errors.generic));
    expect(out).not.toContain(esc(en.admin.certificates.inventory.importNoSites));
    expect(out.match(IMPORT_BUTTON)![0]).toContain('disabled=""');
  });

  it("does not mount the wizard until Import is pressed", () => {
    expect(inventory({ siteId: "site_1" })).not.toContain('role="dialog"');
  });

  it("renders in Italian with different words", () => {
    const out = inventory({ siteId: "site_1" }, itMsgs as unknown as typeof en);
    expect(out).toContain(itMsgs.admin.certificates.inventory.source.manual);
    expect(itMsgs.admin.certificates.inventory.source.manual).not.toBe(en.admin.certificates.inventory.source.manual);
  });
});

describe("TlsAlerts", () => {
  const alert = (over: Partial<TlsCertificateAlertDto> = {}): TlsCertificateAlertDto => ({
    certificateId: "cti_" + "a".repeat(32),
    certificateName: "Shop certificate",
    versionId: "ctv_" + "b".repeat(32),
    organizationId: "org_1",
    siteId: "site_1",
    siteName: "Shop",
    hostnames: ["shop.example.com"],
    notAfter: days(5),
    tier: "critical",
    daysLeft: 5,
    ...over,
  });
  const alerts = (list: TlsCertificateAlertDto[] | null) => html(createElement(TlsAlerts, { alerts: list }));

  it("lists warning, critical and expired alerts with name, site and a link to the expiring filter", () => {
    const out = alerts([alert(), alert({ tier: "warning", certificateName: "Blog cert", siteName: null, siteId: null }), alert({ tier: "expired", certificateName: "Old cert" })]);
    expect(out).toContain('role="alert"');
    expect(out.match(/<li/g)).toHaveLength(3);
    expect(out).toContain("Shop certificate");
    expect(out).toContain("Blog cert");
    expect(out).toContain(en.admin.certificates.inventory.alerts.noSite);
    expect(out).toContain("import a renewed certificate now");
    expect(out).toContain('href="/admin/certificates?filter=expiring"');
  });

  it("never lists the 30-day notice", () => {
    const out = alerts([{ ...alert(), tier: "notice" } as unknown as TlsCertificateAlertDto]);
    expect(out).toBe("");
  });

  it("renders nothing without alerts or when they could not be loaded", () => {
    expect(alerts([])).toBe("");
    expect(alerts(null)).toBe("");
  });

  it("points the health alert to the expiring filter", () => {
    expect(
      alertLink({
        kind: "manual_certificate_expiring",
        severity: "warning",
        details: { siteId: null, siteName: null, certificateId: "c", certificateName: "n", notAfter: days(5), tier: "critical" },
      } as never),
    ).toEqual({ href: "/admin/certificates?filter=expiring", label: "openCertificates" });
  });
});

describe("the inventory's site select and the import flow", () => {
  type P = Parameters<typeof CertificateInventory>[0];
  const props = (over: Partial<P> = {}): P => ({ ...baseProps, ...over }) as P;
  const t = en.admin.certificates.inventory;
  const byName = (tree: unknown, name: string) => els(tree).find((e) => e.props.name === name)!;
  const wizard = (tree: unknown) => els(tree).filter((e) => e.type === TlsImportDialog);
  const importButton = (tree: unknown) => els(tree).find((e) => e.props.type === "button" && JSON.stringify(e.props.children).includes(t.importTitle))!;
  const chooserForm = (tree: unknown) => els(tree).find((e) => typeof e.props.onSubmit === "function")!;
  const chooserSelect = (tree: unknown) => els(tree).find((e) => e.props.id === "tls-site")!;
  const continueButton = (tree: unknown) => els(tree).find((e) => e.props.type === "submit" && JSON.stringify(e.props.children).includes(t.importContinue))!;
  const chooserDialog = (tree: unknown) => els(tree).find((e) => typeof e.props.onOpenChange === "function")!;
  /** The failure text inside the chooser dialog; the panel's own alert shows the same words outside it. */
  const inChooser = (tree: unknown) => els(chooserDialog(tree).props.children).some((e) => textOf(e.props.children) === en.errors.generic);
  const submit = (tree: unknown) => (chooserForm(tree).props.onSubmit as (e: unknown) => void)({ preventDefault() {} });

  beforeEach(() => routerPush.mockClear());

  it("the toolbar's site select keeps the site on a failed read, lists every site and pushes its choice", () => {
    const m = mountWithHooks(CertificateInventory, props({ siteId: "site_1", siteReadFailed: true, query: { filter: "expired", q: "x" } }), en);
    const sel = byName(m.tree, "site");
    expect(sel.props.disabled).toBeUndefined();
    expect(sel.props.value).toBe("site_1");
    const opts = els(sel.props.children).filter((e) => e.type === "option");
    expect(opts.map((o) => o.props.value)).toEqual(["", "site_1", "site_2"]);
    expect(JSON.stringify(opts[0]!.props.children)).toContain(t.allSites);
    (sel.props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    expect(routerPush).toHaveBeenLastCalledWith("/admin/certificates?filter=expired&q=x&site=site_2");
    (sel.props.onChange as (e: unknown) => void)({ target: { value: "" } });
    expect(routerPush).toHaveBeenLastCalledWith("/admin/certificates?filter=expired&q=x");
  });

  it("the filter select pushes the filter and keeps the search and the site", () => {
    const m = mountWithHooks(CertificateInventory, props({ siteId: "site_1", query: { filter: "all", q: "shop" } }), en);
    (byName(m.tree, "filter").props.onChange as (e: unknown) => void)({ target: { value: "manual" } });
    expect(routerPush).toHaveBeenLastCalledWith("/admin/certificates?filter=manual&q=shop&site=site_1");
  });

  it("with a site chosen and read, Import opens the wizard for it at once, with no chooser", () => {
    const m = mountWithHooks(CertificateInventory, props({ siteId: "site_1" }), en);
    (importButton(m.tree).props.onClick as () => void)();
    const tree = m.render();
    expect(wizard(tree).map((w) => w.props.basePath)).toEqual(["/api/admin/sites/site_1"]);
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("with no site, Import opens the chooser on nothing; Continue stays disabled until a site is picked", () => {
    const m = mountWithHooks(CertificateInventory, props(), en);
    (importButton(m.tree).props.onClick as () => void)();
    let tree = m.render();
    expect(chooserSelect(tree).props.value).toBe("");
    expect(continueButton(tree).props.disabled).toBe(true);
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = m.render();
    expect(continueButton(tree).props.disabled).toBe(false);
  });

  it("Continue pushes the site, stays open and busy until the page has it, then opens the wizard and closes the chooser", () => {
    const m = mountWithHooks(CertificateInventory, props({ query: { filter: "manual", q: "s" } }), en);
    (importButton(m.tree).props.onClick as () => void)();
    let tree = m.render();
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = m.render();
    submit(tree);
    expect(routerPush).toHaveBeenCalledWith("/admin/certificates?filter=manual&q=s&site=site_2");
    tree = m.render();
    expect(continueButton(tree).props.disabled).toBe(true);
    expect(continueButton(tree).props["aria-busy"]).toBe(true);
    expect(wizard(tree)).toHaveLength(0);
    m.setProps(props({ siteId: "site_2", query: { filter: "manual", q: "s" } }));
    m.render();
    tree = m.render();
    expect(wizard(tree).map((w) => w.props.basePath)).toEqual(["/api/admin/sites/site_2"]);
    expect(els(tree).find((e) => e.props.open !== undefined && typeof e.props.onOpenChange === "function")!.props.open).toBe(false);
  });

  it("when the chosen site cannot be read the chooser stays, says so and lets the person pick again", () => {
    const m = mountWithHooks(CertificateInventory, props(), en);
    (importButton(m.tree).props.onClick as () => void)();
    let tree = m.render();
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = m.render();
    submit(tree);
    m.setProps(props({ siteId: "site_2", siteReadFailed: true }));
    m.render();
    tree = m.render();
    expect(wizard(tree)).toHaveLength(0);
    expect(inChooser(tree)).toBe(true);
    expect(chooserSelect(tree).props.disabled).toBe(false);
    expect(continueButton(tree).props.disabled).toBe(false);
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_1" } });
    tree = m.render();
    submit(tree);
    expect(routerPush).toHaveBeenLastCalledWith("/admin/certificates?site=site_1");
  });

  it("a pending Continue ends when the site list can no longer be read: the failure shows in the chooser and Cancel works", () => {
    const m = mountWithHooks(CertificateInventory, props(), en);
    (importButton(m.tree).props.onClick as () => void)();
    let tree = m.render();
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = m.render();
    submit(tree);
    tree = m.render();
    expect(continueButton(tree).props["aria-busy"]).toBe(true);
    expect(inChooser(tree)).toBe(false);
    m.setProps(props({ siteId: null, siteReadFailed: true, sites: [] }));
    m.render();
    tree = m.render();
    expect(continueButton(tree).props["aria-busy"]).toBe(false);
    expect(inChooser(tree)).toBe(true);
    const cancel = els(chooserDialog(tree).props.children).find((e) => e.props.variant === "outline")!;
    expect(cancel.props.disabled).toBeUndefined();
    expect(wizard(tree)).toHaveLength(0);
  });

  it("a pending Continue ends when the chosen site is gone from the list, and Cancel ends it at once", () => {
    const m = mountWithHooks(CertificateInventory, props(), en);
    (importButton(m.tree).props.onClick as () => void)();
    let tree = m.render();
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = m.render();
    submit(tree);
    m.setProps(props({ sites: [{ id: "site_1", name: "Shop", owner: "Acme" }] }));
    m.render();
    tree = m.render();
    expect(continueButton(tree).props["aria-busy"]).toBe(false);
    expect(inChooser(tree)).toBe(true);

    const n = mountWithHooks(CertificateInventory, props(), en);
    (importButton(n.tree).props.onClick as () => void)();
    tree = n.render();
    (chooserSelect(tree).props.onChange as (e: unknown) => void)({ target: { value: "site_2" } });
    tree = n.render();
    submit(tree);
    tree = n.render();
    const cancel = els(chooserDialog(tree).props.children).find((e) => e.props.variant === "outline")!;
    (cancel.props.onClick as () => void)();
    n.setProps(props({ siteId: "site_2" }));
    n.render();
    tree = n.render();
    expect(wizard(tree)).toHaveLength(0);
  });
});
