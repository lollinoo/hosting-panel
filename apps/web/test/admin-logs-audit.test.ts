// M5b web: the admin Logs page, the two log BFF routes, SiteLogs' address prop and the Audit page's paging.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactElement } from "react";
import { HOST_JOURNAL_SOURCES, HOST_SERVICES, HOST_SERVICE_UNIT, PANEL_CONTAINERS } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const fetchUpstream = vi.fn();
const session = vi.hoisted(() => ({ value: { accessToken: "SENTINEL-token", csrfToken: "SENTINEL-csrf" } as unknown }));
const fetchServerAudit = vi.fn();
const fetchServerAdminSites = vi.fn();
const customer = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSite: vi.fn() }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => null, getSessionFromRequest: async () => session.value }));
vi.mock("@/lib/server-api", () => ({
  fetchServerAudit: (...a: unknown[]) => fetchServerAudit(...a),
  fetchServerAdminSites: () => fetchServerAdminSites(),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/app/(customer)/sites/data", () => customer);
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/x" }));
// A tiny hook store so SiteLogs' state and effect survive between server renders.
const hooks = vi.hoisted(() => ({ on: false, slots: [] as unknown[], i: 0, effects: [] as (() => void)[] }));
vi.mock("react", async (orig) => {
  const actual = await orig<typeof import("react")>();
  const useState = ((init: unknown) => {
    if (!hooks.on) return actual.useState(init);
    const k = hooks.i++;
    if (!(k in hooks.slots)) hooks.slots[k] = typeof init === "function" ? (init as () => unknown)() : init;
    return [hooks.slots[k], (v: unknown) => (hooks.slots[k] = typeof v === "function" ? (v as (p: unknown) => unknown)(hooks.slots[k]) : v)];
  }) as typeof actual.useState;
  const useEffect = ((fn: () => void) => {
    if (hooks.on) hooks.effects.push(fn);
  }) as typeof actual.useEffect;
  return { ...actual, useState, useEffect, default: { ...actual, useState, useEffect } };
});

import { GET as panelLogs } from "@/app/api/admin/logs/[component]/route";
import { GET as siteLogs } from "@/app/api/admin/sites/[siteId]/logs/route";
import AdminLogsPage from "@/app/admin/logs/page";
import AdminAuditPage, { generateMetadata as auditTitle } from "@/app/admin/audit/page";
import { generateMetadata as logsTitle } from "@/app/admin/logs/page";
import { generateMetadata as usersTitle } from "@/app/admin/users/page";
import SiteLogsPage from "@/app/(customer)/sites/[siteId]/logs/page";
import { SiteLogs } from "@/components/customer/site-logs";
import { AuditFilters } from "@/components/admin/audit-filters";
import { I18nProvider } from "@/i18n/provider";
import { AUDIT_TRAIL_MAX, auditHref, isoToLocalInput, logUrl, parseLogSource, parseTail, parseTrail } from "@/lib/admin-address";

const render = (el: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: locale === "en" ? en : itMsgs, children: el }));
const decode = (html: string) => html.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
const req = (url: string) => new Request(`http://localhost:3000${url}`, { headers: { Host: "localhost:3000" } });
const comp = (component: string) => ({ params: Promise.resolve({ component }) });
const site = (siteId: string) => ({ params: Promise.resolve({ siteId }) });
const BAD = ["docker", "site:../x", "hp_mariadb", "", "..%2F", "../", "site:"];
const NEAR = ["hp-api2", "hp_api", "HP-API", "hp-api.service", "hp-panel-update ", "hp-os"];
const sp = (q: Record<string, string>) => ({ searchParams: Promise.resolve(q) });

beforeEach(() => {
  fetchUpstream.mockReset().mockResolvedValue({ ok: true, status: 200, data: { data: [] } });
  fetchServerAudit.mockReset();
  fetchServerAdminSites.mockReset().mockResolvedValue({
    sites: [
      { id: "site_a1", name: "Hotel A", owner: { organizationId: "org_1", name: "Acme" } },
      { id: "site_b2", name: "Shop B", owner: null },
    ],
    customers: [],
    certificateAlerts: [],
  });
  session.value = { accessToken: "SENTINEL-token", csrfToken: "SENTINEL-csrf" };
});

describe("(a)(b) source and tail in the address", () => {
  it("parseLogSource takes only the five names or site:<id>", () => {
    for (const c of PANEL_CONTAINERS) expect(parseLogSource(c)).toEqual({ kind: "panel", component: c });
    expect(parseLogSource("site:abc")).toEqual({ kind: "site", siteId: "abc" });
    for (const v of [...BAD, undefined, `site:${"a".repeat(129)}`]) expect(parseLogSource(v)).toBeNull();
  });

  it("parseLogSource takes the seven journals and nothing near them; logUrl sends them to the logs route", () => {
    for (const unit of HOST_JOURNAL_SOURCES) {
      expect(parseLogSource(unit)).toEqual({ kind: "journal", unit });
      expect(logUrl({ kind: "journal", unit }, 500)).toBe(`/api/admin/logs/${unit}?tail=500`);
    }
    for (const v of NEAR) expect(parseLogSource(v)).toBeNull();
  });

  it("parseTail keeps 100, 200, 500 and gives 200 otherwise", () => {
    expect([100, 200, 500].map((n) => parseTail(String(n)))).toEqual([100, 200, 500]);
    for (const v of ["7", "abc", "", "1e9", undefined]) expect(parseTail(v)).toBe(200);
  });
});

describe("(c) log BFF routes", () => {
  it("clamp tail to 1..500 and forward only to their own path with a 40 s timeout", async () => {
    const cases: [string, number][] = [["", 200], ["?tail=", 1], ["?tail=0", 1], ["?tail=9999", 500], ["?tail=abc", 200], ["?tail=1e9", 500], ["?tail=42", 42]];
    for (const [q, n] of cases) {
      await panelLogs(req(`/api/admin/logs/sftp${q}`), comp("sftp"));
      expect(fetchUpstream).toHaveBeenLastCalledWith(`v1/admin/logs/sftp?tail=${n}`, expect.objectContaining({ method: "GET", accessToken: "SENTINEL-token", timeoutMs: 40000 }));
      await siteLogs(req(`/api/admin/sites/site_a1/logs${q}`), site("site_a1"));
      expect(fetchUpstream).toHaveBeenLastCalledWith(`v1/admin/sites/site_a1/logs?tail=${n}`, expect.objectContaining({ method: "GET", timeoutMs: 40000 }));
    }
  });

  it("refuse a component or site id outside the closed forms and forward nothing", async () => {
    for (const v of BAD) {
      expect((await panelLogs(req("/x"), comp(v))).status).toBe(400);
      expect((await siteLogs(req("/x"), site(v === "docker" || v === "hp_mariadb" ? "../x" : v))).status).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("the logs route takes the five parts and the seven journals, and no name near them", async () => {
    for (const c of [...PANEL_CONTAINERS, ...HOST_JOURNAL_SOURCES]) {
      await panelLogs(req(`/api/admin/logs/${c}?tail=500`), comp(c));
      expect(fetchUpstream).toHaveBeenLastCalledWith(`v1/admin/logs/${c}?tail=500`, expect.objectContaining({ method: "GET", timeoutMs: 40000 }));
    }
    expect(fetchUpstream).toHaveBeenCalledTimes(12);
    fetchUpstream.mockClear();
    for (const v of NEAR) expect((await panelLogs(req("/x"), comp(v))).status, v).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("answer 401 without a session and forward nothing", async () => {
    session.value = null;
    expect((await panelLogs(req("/x"), comp("phpmyadmin"))).status).toBe(401);
    expect((await siteLogs(req("/x"), site("site_a1"))).status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("(d) Logs page", () => {
  it("offers the five parts and the sites, says where the services' logs are, links to Audit", async () => {
    const html = decode(render(await AdminLogsPage(sp({ source: "sftp", tail: "500" }))));
    expect(html).toContain(`label="${en.admin.logs.panelGroup}"`);
    expect(html).toContain(`label="${en.admin.logs.sitesGroup}"`);
    for (const c of PANEL_CONTAINERS) expect(html).toContain(`<option value="${c}"`);
    expect(html).toContain(`>${en.admin.health.components.sftp}</option>`);
    expect(html).toContain(`<option value="site:site_a1">Hotel A (Acme)</option>`);
    expect(html).toContain(`<option value="site:site_b2">Shop B (${en.admin.health.unassigned})</option>`);
    expect(html).toContain(en.admin.logs.services);
    expect(html).toContain('href="/admin/audit"');
    expect(html).toMatch(/<label[^>]*for="log-source"/);
    expect(html).toMatch(/<label[^>]*for="log-tail"/);
    expect(html).toContain(en.admin.logs.viewer.visits);
    expect(html).not.toContain(en.admin.logs.choose);
  });

  it("a third group between the parts and the sites lists the seven journals in words, and opens one in the one-panel viewer", async () => {
    for (const [locale, m] of [["en", en]] as const) {
      const html = decode(render(await AdminLogsPage(sp({ source: "hp-os-upgrade" })), locale)).replace(' selected=""', "");
      const t = m.admin.logs;
      const at = (s: string) => html.indexOf(s);
      expect(at(`label="${t.panelGroup}"`)).toBeLessThan(at(`label="${t.hostGroup}"`));
      expect(at(`label="${t.hostGroup}"`)).toBeLessThan(at(`label="${t.sitesGroup}"`));
      for (const s of HOST_SERVICES) expect(html).toContain(`<option value="${HOST_SERVICE_UNIT[s]}">${m.admin.health.components[s]}</option>`);
      for (const u of ["hp-panel-update", "hp-os-refresh", "hp-os-upgrade"] as const) expect(html).toContain(`<option value="${u}">${t.units[u]}</option>`);
      expect(html.match(/<option value="hp-/g)).toHaveLength(HOST_JOURNAL_SOURCES.length);
      expect(html).toContain(t.viewer.journal);
      expect(html).not.toContain(t.viewer.visits);
      expect(html).not.toContain(t.viewer.errors);
    }
  });

  it("a source outside the closed forms shows choose and loads nothing", async () => {
    for (const source of [...BAD, ...NEAR, "site:a/b"]) {
      hooks.on = true;
      hooks.slots = [];
      hooks.i = 0;
      hooks.effects = [];
      const html = render(await AdminLogsPage(sp({ source })));
      hooks.on = false;
      expect(html).toContain(en.admin.logs.choose);
      expect(html).not.toContain(en.admin.logs.viewer.visits);
      expect(hooks.effects).toHaveLength(0);
    }
  });

  it("shows sitesFailed and only the panel group when the sites cannot be read", async () => {
    fetchServerAdminSites.mockResolvedValue(null);
    const html = decode(render(await AdminLogsPage(sp({}))));
    expect(html).toContain(en.admin.logs.sitesFailed);
    expect(html).not.toContain(`label="${en.admin.logs.sitesGroup}"`);
    expect(html).toContain(en.admin.logs.panelGroup);
  });
});

describe("(e) SiteLogs", () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", (...a: unknown[]) => fetchSpy(...a));
  // Renders, runs the load effect, waits for it, renders again.
  const run = async (el: ReactElement, locale: "en" | "it" = "en") => {
    hooks.on = true;
    hooks.slots = [];
    hooks.effects = [];
    hooks.i = 0;
    render(el, locale);
    hooks.effects.forEach((f) => f());
    for (let n = 0; n < 5; n++) await new Promise((r) => setTimeout(r, 0));
    hooks.i = 0;
    const html = render(el, locale);
    hooks.on = false;
    return html;
  };
  const answer = (status: number, body: unknown) => fetchSpy.mockResolvedValue({ ok: status < 400, status, json: async () => body });

  it.each(["", "/as/imp_1"])("the customer log request stays in its session %s", async (prefix) => {
    const session = prefix ? { impersonation: { id: "imp_1" } } : {};
    customer.getCustomerContext.mockResolvedValue({ orgId: "org-1", session });
    customer.getSite.mockResolvedValue({ ok: true, data: { id: "s1" } });
    answer(200, { data: [{ at: null, stream: "stdout", text: "GET /" }] });
    const html = await run((await SiteLogsPage({ params: Promise.resolve({ siteId: "s1" }) }))!);
    expect(fetchSpy).toHaveBeenCalledWith(`${prefix}/api/bff/orgs/org-1/managed-sites/s1/logs?tail=200`, { cache: "no-store" });
    expect(html).toContain(en.site.logs.visits);
    expect(html).toContain("GET /");
  });

  it("customer texts by default, admin texts when asked", async () => {
    answer(503, null);
    expect(await run(createElement(SiteLogs, { url: "/u" }))).toContain(en.site.logs.unavailable);
    const admin = await run(createElement(SiteLogs, { url: "/api/admin/logs/sftp?tail=100", admin: true }));
    expect(fetchSpy).toHaveBeenLastCalledWith("/api/admin/logs/sftp?tail=100", { cache: "no-store" });
    expect(decode(admin)).toContain(en.admin.logs.viewer.unavailable);
    expect(admin).toContain('role="alert"');
    answer(404, { error: { code: "NOT_FOUND" } });
    expect(decode(await run(createElement(SiteLogs, { url: "/u", admin: true })))).toContain(en.admin.logs.viewer.notFound);
    expect(decode(await run(createElement(SiteLogs, { url: "/u" })))).not.toContain(en.admin.logs.viewer.notFound);
    answer(200, { data: [{ at: null, stream: "stderr", text: "boom" }] });
    const ok = await run(createElement(SiteLogs, { url: "/u", admin: true }));
    expect(ok).toContain(en.admin.logs.viewer.errors);
    expect(ok).toContain("boom");
    expect(ok).toContain('role="status"');
  });

  it("journal mode draws one panel with every line, and a 503 says the journal cannot be read", async () => {
    answer(200, { data: [{ at: null, stream: "stdout", text: "Started job" }] });
    const one = decode(await run(createElement(SiteLogs, { url: "/api/admin/logs/hp-api?tail=200", admin: true, journal: true })));
    expect(one).toContain(en.admin.logs.viewer.journal);
    expect(one).toContain("Started job");
    expect(one).not.toContain(en.admin.logs.viewer.visits);
    expect(one).not.toContain(en.admin.logs.viewer.errors);
    expect(one.match(/role="region"/g)).toHaveLength(1);
    expect(one).not.toContain("<pre");
    answer(503, null);
    const down = decode(await run(createElement(SiteLogs, { url: "/u", admin: true, journal: true })));
    expect(down).toContain(en.admin.logs.viewer.journalUnavailable);
    expect(down).not.toContain(en.admin.logs.viewer.unavailable);
    expect(down).toContain('role="alert"');
  });

  it("each log is a terminal screen: named by its title, the title in its bar, no card and no pre", async () => {
    answer(200, { data: [{ at: null, stream: "stdout", text: "GET /" }, { at: null, stream: "stderr", text: "boom" }] });
    const html = await run(createElement(SiteLogs, { url: "/u", admin: true }));
    const t = en.admin.logs.viewer;
    expect(html).not.toContain("<pre");
    const screens = [...html.matchAll(/<div tabindex="0" role="region" aria-label="([^"]*)" class="([^"]*)"/g)];
    expect(screens.map((m) => m[1])).toEqual([t.visits, t.errors]);
    for (const [, , classes] of screens) for (const c of ["bg-term-ground", "overflow-auto", "whitespace-pre-wrap", "break-all"]) expect(classes, c).toContain(c);
    // The title is in the bar over each screen, on the terminal's chrome.
    for (const title of [t.visits, t.errors]) expect(html).toContain(`<span class="min-w-0 break-all">${title}</span>`);
    expect(html.match(/<div class="[^"]*bg-term-chrome/g)).toHaveLength(2);
    expect(html).not.toMatch(/\bbg-card\b|\btext-card-foreground\b|\btext-muted-foreground\b/);
  });

  it("a time stamp is dimmed in the terminal's colour, inside the line", async () => {
    answer(200, { data: [{ at: "2026-01-02T10:00:00.000Z", stream: "stdout", text: "GET /" }] });
    const html = await run(createElement(SiteLogs, { url: "/u" }));
    expect(html).toMatch(/<div><time dateTime="2026-01-02T10:00:00.000Z" class="text-term-dim">[^<]+ <\/time>GET \/<\/div>/);
  });

  it("an empty log says so in the dim colour of the screen; nothing is said before the first load ends", async () => {
    answer(200, { data: [{ at: null, stream: "stdout", text: "GET /" }] });
    const html = await run(createElement(SiteLogs, { url: "/u" }));
    expect(html).toMatch(new RegExp(`<p class="text-term-dim">${en.site.logs.empty}</p>`));
    expect(html.match(new RegExp(en.site.logs.empty, "g"))).toHaveLength(1); // the errors screen only
    hooks.on = true;
    hooks.slots = [];
    hooks.effects = [];
    hooks.i = 0;
    const first = render(createElement(SiteLogs, { url: "/u" })); // no effect run: still loading
    hooks.on = false;
    expect(first).not.toContain(en.site.logs.empty);
  });

  it("the reload button is a default-size button with the refresh icon, and says what it does", async () => {
    answer(200, { data: [] });
    const html = await run(createElement(SiteLogs, { url: "/u" }));
    const button = /<button[^>]*>[\s\S]*?<\/button>/.exec(html)![0];
    expect(button).toContain(en.site.logs.reload);
    expect(button).toMatch(/<svg[^>]*lucide-refresh-cw/);
    expect(button).toContain("h-8.5");
    expect(button).not.toContain("h-7.5");
  });

  it("reads Reload and Ricarica, never the word of an update, in both groups of texts", async () => {
    expect([en.site.logs.reload, en.admin.logs.viewer.reload]).toEqual(["Reload", "Reload"]);
    expect([itMsgs.site.logs.reload, itMsgs.admin.logs.viewer.reload]).toEqual(["Ricarica", "Ricarica"]);
    answer(200, { data: [] });
    for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
      for (const admin of [false, true]) {
        const button = /<button[^>]*>[\s\S]*?<\/button>/.exec(await run(createElement(SiteLogs, { url: "/u", admin }), locale))![0];
        expect(button).toContain((admin ? m.admin.logs.viewer : m.site.logs).reload);
        expect(button).not.toMatch(/Aggiorna|Refresh|Update/);
      }
    }
  });

  describe("with a heading", () => {
    const html = async (props: Record<string, unknown>, locale: "en" | "it" = "en") => {
      answer(200, { data: [{ at: null, stream: "stdout", text: "Started job" }, { at: null, stream: "stderr", text: "boom" }] });
      return decode(await run(createElement(SiteLogs, { url: "/u", heading: "Latest lines", ...props }), locale));
    };
    const ROW = /<div class="flex items-center justify-between gap-3">([\s\S]*?)<\/div>/;

    it("draws one row: the heading on the left, the reload on the right, level with it", async () => {
      for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
        const out = await html({ admin: true, journal: true }, locale);
        const row = ROW.exec(out)![1]!;
        expect(row).toMatch(/^<h3 class="text-body font-medium text-foreground">Latest lines<\/h3><button/);
        expect(row).toMatch(/<\/button>$/);
        expect(row).toContain(m.admin.logs.viewer.reload);
        expect(out.match(/<button/g)).toHaveLength(1);
        expect(out.match(/<h3/g)).toHaveLength(1);
        // The row is not the right-aligned line a viewer without a heading draws.
        expect(out).not.toContain('<div class="flex justify-end">');
      }
    });

    it("with one stream, leaves the frame no title bar: the heading is its title", async () => {
      for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
        const out = await html({ admin: true, journal: true }, locale);
        // Said once as text; the screen carries it as its name.
        expect(out.match(/>Latest lines</g)).toHaveLength(1);
        expect(out).not.toContain("bg-term-chrome");
        expect(out).not.toContain(`>${m.admin.logs.viewer.journal}<`);
        // The screen is named by the heading a reader sees, not by a word shown nowhere.
        expect(out).toContain('role="region" aria-label="Latest lines"');
        expect(out).not.toContain(`aria-label="${m.admin.logs.viewer.journal}"`);
        expect(out).toContain("Started job");
      }
    });

    it("with several streams, keeps each frame's own name in its bar", async () => {
      const out = await html({ admin: true });
      const t = en.admin.logs.viewer;
      for (const title of [t.visits, t.errors]) expect(out).toContain(`<span class="min-w-0 break-all">${title}</span>`);
      expect(out.match(/<div class="[^"]*bg-term-chrome/g)).toHaveLength(2);
      // With several frames the heading is the block's, so each screen keeps its stream's name.
      for (const title of [t.visits, t.errors]) expect(out).toContain(`role="region" aria-label="${title}"`);
      expect(out).not.toContain('aria-label="Latest lines"');
      expect(out.match(/<h3/g)).toHaveLength(1);
      expect(ROW.exec(out)![1]).toMatch(/^<h3 [^>]*>Latest lines<\/h3><button/);
      // The two frames are side by side at the recipe's grid gap, 20 px.
      expect(out).toContain('<div class="grid gap-5 lg:grid-cols-2">');
    });

    it("without one, the viewer is drawn as before: the button alone on the right, no h3, the journal's own title", async () => {
      answer(200, { data: [{ at: null, stream: "stdout", text: "Started job" }] });
      const out = decode(await run(createElement(SiteLogs, { url: "/u", admin: true, journal: true })));
      expect(out).toContain('<div class="flex justify-end"><button');
      expect(out).not.toContain("<h3");
      expect(out).toContain(`<span class="min-w-0 break-all">${en.admin.logs.viewer.journal}</span>`);
      expect(out).toContain(`role="region" aria-label="${en.admin.logs.viewer.journal}"`);
      expect(out).not.toContain("justify-between");
    });
  });

  it("R186 2.3: the status line says the load ended, in both languages and both text groups; not after a failure", async () => {
    const status = (html: string) => html.match(/<p role="status"[^>]*>([^<]*)<\/p>/)?.[1];
    const runIn = async (el: ReactElement, locale: "en" | "it") => {
      hooks.on = true;
      hooks.slots = [];
      hooks.effects = [];
      hooks.i = 0;
      render(el, locale);
      hooks.effects.forEach((f) => f());
      for (let n = 0; n < 5; n++) await new Promise((r) => setTimeout(r, 0));
      hooks.i = 0;
      const html = render(el, locale);
      hooks.on = false;
      return html;
    };
    for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
      answer(200, { data: [{ at: null, stream: "stdout", text: "GET /" }] });
      expect(status(await runIn(createElement(SiteLogs, { url: "/u" }), locale))).toBe(m.site.logs.loaded);
      expect(status(await runIn(createElement(SiteLogs, { url: "/u", admin: true }), locale))).toBe(m.admin.logs.viewer.loaded);
      answer(503, null);
      expect(status(await runIn(createElement(SiteLogs, { url: "/u" }), locale))).toBe("");
      expect(status(await runIn(createElement(SiteLogs, { url: "/u", admin: true }), locale))).toBe("");
    }
    expect(en.site.logs.loaded).not.toBe(itMsgs.site.logs.loaded);
    expect(en.admin.logs.viewer.loaded).not.toBe(itMsgs.admin.logs.viewer.loaded);
  });
});

describe("(f)(g) audit address", () => {
  it("parseTrail keeps a list of ids and drops anything else", () => {
    expect(parseTrail("aud_1,aud_2")).toEqual(["aud_1", "aud_2"]);
    for (const v of ["aud_1,,aud_2", ",,,", "", "aud_1,../x", undefined, Array(AUDIT_TRAIL_MAX).fill("a").join(","), Array(101).fill("a").join(",")])
      expect(parseTrail(v)).toEqual([]);
    expect(parseTrail(Array(AUDIT_TRAIL_MAX - 1).fill("a").join(","))).toHaveLength(AUDIT_TRAIL_MAX - 1);
  });

  it("auditHref writes filters and trail; isoToLocalInput round-trips", () => {
    expect(auditHref({}, [])).toBe("/admin/audit");
    expect(auditHref({ action: "site.create", from: "2026-01-01T00:00:00.000Z", organizationId: "" }, ["a", "b"])).toBe(
      "/admin/audit?action=site.create&from=2026-01-01T00%3A00%3A00.000Z&trail=a%2Cb",
    );
    const iso = "2026-03-04T05:06:00.000Z";
    expect(new Date(isoToLocalInput(iso)).toISOString()).toBe(iso);
    expect(isoToLocalInput("nope")).toBe("");
    expect(isoToLocalInput(undefined)).toBe("");
  });
});

describe("(h) Audit page", () => {
  const row = { id: "aud_9", timestamp: "2026-01-01T00:00:00.000Z", actorType: "user", actorId: "u1", action: "site.create", organizationId: null, targetType: "site", targetId: "s1", details: {} };
  const page = (hasMore: boolean, nextCursor: string | null = hasMore ? "aud_next" : null) =>
    fetchServerAudit.mockResolvedValue({ ok: true, data: [row], page: { nextCursor, hasMore } });

  it("keeps the customer impersonation filter on both pages and shows both actors", async () => {
    fetchServerAudit.mockResolvedValue({
      ok: true,
      data: [{ ...row, details: { impersonatedUserId: "usr_customer", impersonationId: "visit_1" } }],
      page: { nextCursor: "aud_next", hasMore: true },
    });
    const html = decode(render(await AdminAuditPage(sp({ impersonation: "true", trail: "aud_prev" }))));
    expect(fetchServerAudit).toHaveBeenCalledWith({ impersonation: "true", cursor: "aud_prev" });
    expect(html).toContain('for="audit-impersonation"');
    expect(html).toMatch(/<option value="true" selected="">Customer impersonation<\/option>/);
    expect(html).toContain('href="/admin/audit?impersonation=true"');
    expect(html).toContain('href="/admin/audit?impersonation=true&trail=aud_prev%2Caud_next"');
    expect(html).toMatch(/Administrator<.*>u1<.*>As customer<.*>usr_customer</);
  });

  it("asks for the page after the last cursor of the trail, with the filters", async () => {
    page(true);
    const html = decode(render(await AdminAuditPage(sp({ action: "site.create", from: "2026-01-01T00:00:00.000Z", trail: "aud_1,aud_2" }))));
    expect(fetchServerAudit).toHaveBeenCalledWith({ action: "site.create", from: "2026-01-01T00:00:00.000Z", cursor: "aud_2" });
    expect(html).toContain('href="/admin/audit?action=site.create&from=2026-01-01T00%3A00%3A00.000Z&trail=aud_1%2Caud_2%2Caud_next"');
    expect(html).toContain('href="/admin/audit?action=site.create&from=2026-01-01T00%3A00%3A00.000Z&trail=aud_1"');
    expect(html).toContain(en.admin.audit.next);
    expect(html).toContain(en.admin.audit.previous);
    expect(html).toContain("Page 3");
    expect(html).toContain("site.create");
  });

  it("R189 1.5: the filters are keyed by the address, so Clear, Back and Forward empty the boxes", async () => {
    page(false);
    // React keeps a mounted client component when only the query changes; a new key mounts it afresh.
    const filters = (el: unknown): ReactElement | undefined => {
      if (!el || typeof el !== "object") return undefined;
      if (Array.isArray(el)) return el.map(filters).find(Boolean);
      const e = el as ReactElement<{ children?: unknown }>;
      return e.type === AuditFilters ? e : filters(e.props?.children);
    };
    const withOrg = await AdminAuditPage(sp({ organizationId: "org_x", action: "site.create" }));
    const none = await AdminAuditPage(sp({}));
    expect(decode(render(withOrg))).toContain('value="org_x"');
    const box = decode(render(none)).match(/<input[^>]*id="audit-org"[^>]*>/)?.[0];
    expect(box).toBeDefined();
    expect(box).not.toMatch(/value="[^"]/);
    const [a, b] = [filters(withOrg), filters(none)];
    expect(a && b).toBeTruthy();
    expect(a!.key).not.toBeNull();
    expect(b!.key).not.toBeNull();
    expect(a!.key).not.toBe(b!.key);
    expect(filters(await AdminAuditPage(sp({ organizationId: "org_x", action: "site.create", trail: "aud_1" })))!.key).toBe(a!.key);
  });

  it("first page: no cursor, no Previous; no Next when hasMore is false, even with a cursor", async () => {
    page(false, "aud_next");
    const html = render(await AdminAuditPage(sp({})));
    expect(fetchServerAudit).toHaveBeenCalledWith({});
    expect(html).not.toContain(en.admin.audit.next);
    expect(html).not.toContain(en.admin.audit.previous);
  });

  it("Previous from page 2 goes back to the first page", async () => {
    page(false);
    const html = render(await AdminAuditPage(sp({ trail: "aud_1" })));
    expect(html).toContain('href="/admin/audit"');
    expect(html).toContain(en.admin.audit.previous);
  });

  it("a bad trail is dropped, not sent", async () => {
    page(false);
    await AdminAuditPage(sp({ trail: "aud_1,,x" }));
    await AdminAuditPage(sp({ trail: Array(150).fill("a").join(",") }));
    for (const call of fetchServerAudit.mock.calls) expect(call[0]).toEqual({});
  });

  it("stops at page 100 with the narrow sentence", async () => {
    page(true);
    const trail = Array(AUDIT_TRAIL_MAX - 1).fill("a").join(",");
    const html = decode(render(await AdminAuditPage(sp({ trail }))));
    expect(html).toContain("Page 100");
    expect(html).not.toContain(en.admin.audit.next);
    expect(html).toContain(en.admin.audit.narrow);
  });

  it("a 400 says filtersInvalid, any other failure loadFailed, both as alerts", async () => {
    fetchServerAudit.mockResolvedValue({ ok: false, outcome: "error", status: 400, code: "VALIDATION_ERROR" });
    const bad = decode(render(await AdminAuditPage(sp({ from: "nope" }))));
    expect(bad).toContain(en.admin.audit.filtersInvalid);
    expect(bad).toContain('role="alert"');
    expect(bad).toContain(en.admin.audit.apply); // the filters still render
    fetchServerAudit.mockResolvedValue({ ok: false, outcome: "error", status: 500 });
    const failed = decode(render(await AdminAuditPage(sp({}))));
    expect(failed).toContain(en.admin.audit.loadFailedTitle);
    expect(failed).toContain('role="alert"');
  });

  it("the range fields and the other filters have labels", async () => {
    page(false);
    const html = render(await AdminAuditPage(sp({ from: "2026-01-01T00:00:00.000Z" })));
    for (const id of ["audit-org", "audit-action", "audit-from", "audit-to"]) expect(html).toMatch(new RegExp(`<label[^>]*for="${id}"`));
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain(`placeholder="${en.admin.audit.filterOrg}"`);
    expect(html).toContain(`placeholder="${en.admin.audit.filterAction}"`);
  });
});

describe("the Logs panel", () => {
  it("holds the source, the line count and Show on one line of 34 px, labels above, and the explanation in the panel", async () => {
    const html = decode(render(await AdminLogsPage(sp({ source: "sftp" }))));
    const selects = html.match(/<select[^>]*>/g)!;
    expect(selects).toHaveLength(2);
    for (const select of selects) expect(select).toContain("h-8.5");
    expect(html).not.toMatch(/<select[^>]*class="[^"]*\bh-9\b/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*h-8\.5|<button[^>]*h-8\.5[^>]*type="submit"/);
    expect(html).not.toContain("h-7.5");
    const form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
    expect(form.indexOf("log-source")).toBeLessThan(form.indexOf("log-tail"));
    expect(form.indexOf("log-tail")).toBeLessThan(form.indexOf(en.admin.logs.show));
    // The sentences moved into the panel they explain; the output comes after the controls.
    const panel = html.slice(html.indexOf("<section"));
    expect(panel).toContain(en.admin.logs.services);
    expect(panel).toContain(en.admin.logs.siteNote);
    expect(panel).toMatch(/<a [^>]*href="\/admin\/audit"[^>]*>Activity log<\/a>/);
    expect(panel.indexOf("</form>")).toBeLessThan(panel.indexOf(en.admin.logs.viewer.visits));
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf("<section"));
    expect(html.match(/<h1/g)).toHaveLength(1);
  });
});

describe("the tab titles of the three pages", () => {
  it("name the page, then the panel, in both languages", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } });
    expect(await usersTitle()).toEqual({ title: { absolute: "Users - Studio Rossi" } });
    expect(await auditTitle()).toEqual({ title: { absolute: "Activity log - Studio Rossi" } });
    expect(await logsTitle()).toEqual({ title: { absolute: "Logs - Studio Rossi" } });
  });
});
