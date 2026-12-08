// Issue #514: the customer site's pages after the restyle. The domains row menu, the power actions and the delete panel of
// the overview, the one header the layout draws, the SFTP facts and the tab title of each page.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDomainDto, SiteDomainsDto } from "@hosting-panel/contracts";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const data = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSite: vi.fn() }));
const api = vi.hoisted(() => ({ fetchServerSiteDomains: vi.fn(), fetchServerOrgOperations: vi.fn(), serverGet: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(""),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/lib/branding", () => ({ getBranding: async () => ({ name: "Studio Rossi", accent: "blue" }) }));
vi.mock("@/app/(customer)/sites/data", () => data);
vi.mock("@/lib/server-api", async () => ({ ...(await vi.importActual<object>("@/lib/server-api")), ...api }));

import SiteLayout from "@/app/(customer)/sites/[siteId]/layout";
import { generateMetadata as overviewTitle } from "@/app/(customer)/sites/[siteId]/page";
import { generateMetadata as domainsTitle } from "@/app/(customer)/sites/[siteId]/domains/page";
import { generateMetadata as filesTitle } from "@/app/(customer)/sites/[siteId]/files/page";
import { generateMetadata as sftpTitle } from "@/app/(customer)/sites/[siteId]/files/sftp/page";
import SiteLogsPage, { generateMetadata as logsTitle } from "@/app/(customer)/sites/[siteId]/logs/page";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { DomainsPanel } from "@/components/customer/domains-panel";
import { SftpAccess } from "@/components/customer/sftp-access";
import { SiteLogs } from "@/components/customer/site-logs";
import { SiteActions } from "@/components/customer/site-actions";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { Panel } from "@/components/ui/panel";
import { RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { DialogContent } from "@/components/ui/dialog";
import { Alert } from "@/components/ui/alert";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const render = (el: ReactElement) => renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: el }));

const dom = (over: Partial<SiteDomainDto> = {}): SiteDomainDto => ({
  id: "d1",
  hostname: "shop.example.com",
  isPrimary: true,
  routed: true,
  challenge: "http-01",
  dns: { status: "ok", checkedAt: null, nextCheckAt: "2099-01-01T00:00:00.000Z", observedA: [], observedAaaa: [] },
  certificate: { status: "active", problem: null, expiresAt: "2099-01-01T00:00:00.000Z", retryAt: null, trusted: true },
  tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
  ...over,
});
const list = (...domains: SiteDomainDto[]): SiteDomainsDto => ({ domains, serverIpv4: "203.0.113.5", routesPending: false, mail: { configured: false, fromAddress: null } });

describe("the domains row menu", () => {
  const menu = (initial: SiteDomainsDto, extra: object = { tls: { certificates: [], manualAvailable: true } }) =>
    els(mountWithHooks(DomainsPanel, { basePath: "/b", csrfToken: "c", initial, ...extra }, en).tree)
      .filter((e) => e.type === RowActionsItem || e.type === RowActionsSeparator)
      .map((e) => (e.type === RowActionsSeparator ? "|" : textOf(e)));
  const d = en.site.domains;

  it("the main address has no Remove; another one has it last, after a separator", () => {
    const rows = menu(list(dom(), dom({ id: "d2", hostname: "b.example.com", isPrimary: false })));
    expect(rows).toContain(d.certificateItem);
    expect(rows.filter((t) => t === d.remove)).toHaveLength(1);
    expect(rows.at(-1)).toBe(d.remove);
    expect(rows.at(-2)).toBe("|");
    expect(menu(list(dom()))).not.toContain(d.remove);
  });

  it("the Certificate item is there only when its dialog holds a control", () => {
    expect(menu(list(dom()), {})).not.toContain(d.certificateItem); // a customer with nothing to change
    expect(menu(list(dom()))).toContain(d.certificateItem); // the customer's source choice
    expect(menu(list(dom()), { challenge: { dnsAvailable: true } })).toContain(d.certificateItem); // the administrator's challenge
  });

  it("a refused challenge change is shown inside the dialog, once, and the select keeps its old value", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "VALIDATION_ERROR", details: [{ reason: "dns_provider_missing" }] } }), { status: 422, headers: { "content-type": "application/json" } })));
    const mount = mountWithHooks(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: list(dom()), challenge: { dnsAvailable: true } }, en);
    const item = els(mount.tree).find((e) => e.type === RowActionsItem && textOf(e) === d.certificateItem)!;
    (item.props.onSelect as () => void)();
    const select = (t: unknown) => els(t).find((e) => e.props.id === "challenge-d1")!;
    await (select(mount.render()).props.onChange as (e: unknown) => Promise<void>)({ target: { value: "dns-01" } });
    const tree = mount.render();
    const alerts = els(tree).filter((e) => e.type === Alert && e.props.role === "alert");
    expect(alerts.map(textOf)).toEqual([en.admin.sites.challenge.noProvider]);
    const content = els(tree).find((e) => e.type === DialogContent && els(e.props.children).includes(alerts[0]!));
    expect(content, "the alert is in the certificate dialog, not on the page behind it").toBeDefined();
    expect(select(tree).props.value).toBe("http-01");
    vi.unstubAllGlobals();
  });

  it("an older refusal is not shown as the certificate dialog's own", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "PERMISSION_DENIED", details: [] } }), { status: 403, headers: { "content-type": "application/json" } })));
    const mount = mountWithHooks(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: list(dom()), challenge: { dnsAvailable: true } }, en);
    const item = (label: string) => els(mount.tree).find((e) => e.type === RowActionsItem && textOf(e) === label)!;
    await (item(d.checkNow).props.onSelect as () => Promise<void>)();
    const alertsOf = () => els(mount.render()).filter((e) => e.type === Alert && e.props.role === "alert");
    expect(alertsOf()).toHaveLength(1);
    (item(d.certificateItem).props.onSelect as () => void)();
    expect(alertsOf()).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it("the dialogs the certificate dialog hands over to put focus back on the row's menu", () => {
    const mount = mountWithHooks(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: list(dom()), tls: { certificates: [], manualAvailable: true } }, en);
    const contents = els(mount.tree).filter((e) => e.type === DialogContent);
    expect(contents.length).toBeGreaterThanOrEqual(3);
    for (const c of contents) expect(c.props.onCloseAutoFocus).toBe(returnFocusToRowActions);
  });
});

describe("the overview's actions", () => {
  const props = { orgId: "o1", siteId: "s1", siteName: "Blog", statusHint: "hint", phpVersion: "8.3", csrfToken: "c" };
  const tree = (status: "ready" | "stopped" | "deploying") => els(mountWithHooks(SiteActions, { ...props, status }, en).tree);
  const power = (status: "ready" | "stopped" | "deploying") =>
    tree(status)
      .filter((e) => e.type === Button && [en.site.manage.start, en.site.manage.stop, en.site.manage.restart].includes(textOf(e)))
      .map(textOf);

  it("a stopped site can only be started, a ready one restarted or stopped, a busy one neither", () => {
    expect(power("stopped")).toEqual([en.site.manage.start]);
    expect(power("ready").sort()).toEqual([en.site.manage.restart, en.site.manage.stop].sort());
    expect(power("deploying")).toEqual([]);
  });

  it("an action in progress disables every button, the delete one too", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const mount = mountWithHooks(SiteActions, { ...props, status: "ready" as const }, en);
    const restart = els(mount.tree).find((e) => e.type === Button && textOf(e) === en.site.manage.restart)!;
    void (restart.props.onClick as () => Promise<void>)();
    const buttons = els(mount.render()).filter((e) => e.type === Button);
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    expect(buttons.filter((b) => !b.props.disabled).map(textOf)).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("the power actions sit in the status panel and Delete alone in the danger panel", () => {
    const panels = tree("ready").filter((e) => e.type === Panel);
    const status = panels.find((p) => p.props.title === en.site.overview.statusTitle)!;
    const danger = panels.find((p) => p.props.title === en.site.manage.dangerTitle)!;
    expect(textOf(status.props.actions as ReactElement)).toContain(en.site.manage.restart);
    expect(textOf(danger.props.actions as ReactElement)).toBe(en.site.manage.delete);
    expect(String(danger.props.className)).toContain("border-down/30");
  });
});

describe("the site layout's header", () => {
  beforeEach(() => {
    data.getCustomerContext.mockResolvedValue({ orgId: "o1", session: { csrfToken: "c" }, loadError: false, capabilities: { wordpressToolsAvailable: true } });
    data.getSite.mockResolvedValue({
      ok: true,
      data: { id: "s1", name: "Blog", status: "ready", siteType: "wordpress", domains: [{ hostname: "blog.example.test", isPrimary: true }], driftSummary: { totalServices: 0, inSyncCount: 0, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" } },
    });
    api.fetchServerSiteDomains.mockResolvedValue(null);
  });

  it("names the site once, as the only h1, with its status and the link to the site", async () => {
    const html = render((await SiteLayout({ children: createElement("p", null, "page"), params: Promise.resolve({ siteId: "s1" }) })) as ReactElement);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Blog<\/h1>/);
    expect(html).toContain(en.site.status.online);
    expect(html).toContain('href="http://blog.example.test"');
    expect(html).toContain("<p>page</p>");
  });
});

describe("the SFTP details", () => {
  const sftp = { available: true, host: "sftp.example.com", port: 2222, hostKeyFingerprint: "SHA256:abc", users: [] };

  it("shows the host and the port, and each copy button copies exactly what is shown", () => {
    const tree = mountWithHooks(SftpAccess, { basePath: "/b", csrfToken: "c", initial: sftp }, en).tree;
    // The values sit in the facts' `items`, not in children: read them from there.
    const facts = els(tree).find((e) => e.type === Facts)!;
    const items = facts.props.items as Array<{ value: unknown }>;
    const copies = items.flatMap((i) => els(i.value)).filter((e) => e.type === CopyValue).map((e) => e.props.value);
    expect(copies).toEqual(["sftp.example.com", "2222"]);
    const html = render(createElement(SftpAccess, { basePath: "/b", csrfToken: "c", initial: sftp }));
    expect(html).toContain("sftp.example.com");
    expect(html).toContain("2222");
  });
});

describe("the tab titles", () => {
  it.each([
    ["overview", overviewTitle, en.site.tabs.overview],
    ["web addresses", domainsTitle, en.site.domains.title],
    ["files", filesTitle, en.site.tabs.files],
    ["logs", logsTitle, en.site.tabs.logs],
    ["SFTP", sftpTitle, en.site.files.sftp.title],
  ] as const)("the %s page is titled with its own name and the panel's", async (_n, meta, name) => {
    expect(await meta()).toEqual({ title: { absolute: `${name} - Studio Rossi` } });
  });
});

describe("the logs page", () => {
  it("puts its heading and the one reload button on a row", () => {
    const html = render(createElement(SiteLogs, { heading: en.site.tabs.logs, url: "/x" }));
    expect(html).toContain(`>${en.site.tabs.logs}</h3>`);
    // Loading on first paint, so the button says so; there is one of it.
    expect(html.match(/<button/g)).toHaveLength(1);
  });
});

describe("the logs page heading", () => {
  it("is an h2 under the layout's h1", async () => {
    data.getCustomerContext.mockResolvedValue({ orgId: "o1", session: { csrfToken: "c" }, loadError: false });
    data.getSite.mockResolvedValue({ ok: true, data: { id: "s1" } });
    const html = render((await SiteLogsPage({ params: Promise.resolve({ siteId: "s1" }) })) as ReactElement);
    expect(html).toContain(`<h2 class="text-body font-medium text-foreground">${en.site.tabs.logs}</h2>`);
    expect(html).not.toContain("<h3");
  });
});
