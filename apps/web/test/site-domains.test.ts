import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { BACKUP_PROBLEMS, ERROR_CODES, type SiteDomainDto, type SiteDomainsDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { errorMessage } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { RowActionsItem } from "@/components/ui/row-actions";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
  getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import { GET as listDomains, POST as addDomain } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/domains/route";
import { DELETE as removeDomain } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/domains/[domainId]/route";
import { POST as setPrimary } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/domains/[domainId]/primary/route";
import { POST as checkNow } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/domains/[domainId]/check/route";
import { SITE_TABS, sitePages } from "@/components/customer/site-pages";
import { WEB_SITE_TYPES } from "@/site-types";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { DomainsPanel, domainView } from "@/components/customer/domains-panel";
import { domainErrorText } from "@/lib/domain-view";
import { SiteForm } from "@/components/customer/site-form";
import { fetchServerAdminBackups, fetchServerAdminBackupSites } from "@/lib/server-api";

const base = "v1/organizations/org-1/managed-sites/s1/domains";
const sp = { params: Promise.resolve({ orgId: "org-1", siteId: "s1" }) };
const dp = { params: Promise.resolve({ orgId: "org-1", siteId: "s1", domainId: "d1" }) };
const req = (method: string, headers: Record<string, string> = {}, body?: unknown) =>
  new Request("http://localhost:3000/x", {
    method,
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const now = new Date("2026-11-09T12:00:00Z");
const dom = (over: {
  hostname?: string;
  isPrimary?: boolean;
  routed?: boolean;
  challenge?: SiteDomainDto["challenge"];
  dns?: Partial<SiteDomainDto["dns"]>;
  certificate?: Partial<SiteDomainDto["certificate"]>;
}): SiteDomainDto => ({
  id: over.hostname ?? "d1",
  hostname: over.hostname ?? "hotel.it",
  isPrimary: over.isPrimary ?? true,
  routed: over.routed ?? true,
  challenge: over.challenge ?? "http-01",
  dns: { status: "ok", checkedAt: null, nextCheckAt: "2026-11-09T13:00:00Z", observedA: [], observedAaaa: [], ...over.dns },
  certificate: { status: "none", problem: null, expiresAt: null, retryAt: null, trusted: true, ...over.certificate },
  tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
});

describe("domains BFF", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("domains BFF forwards add, remove, primary and check with CSRF", async () => {
    const bad = { "X-CSRF-Token": "bad" };
    expect((await addDomain(req("POST", bad, {}), sp)).status).toBe(403);
    expect((await removeDomain(req("DELETE", bad, {}), dp)).status).toBe(403);
    expect((await setPrimary(req("POST", bad, {}), dp)).status).toBe(403);
    expect((await checkNow(req("POST", bad, {}), dp)).status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
    await listDomains(req("GET"), sp);
    await addDomain(req("POST", {}, { hostname: "hotel.it", includeWww: true }), sp);
    await removeDomain(req("DELETE"), dp);
    await setPrimary(req("POST"), dp);
    await checkNow(req("POST"), dp);
    const calls = fetchUpstream.mock.calls.map(([path, o]) => [path, o.method]);
    expect(calls).toEqual([
      [base, "GET"],
      [base, "POST"],
      [`${base}/d1`, "DELETE"],
      [`${base}/d1/primary`, "POST"],
      [`${base}/d1/check`, "POST"],
    ]);
    expect(fetchUpstream.mock.calls[1]![1].body).toEqual({ hostname: "hotel.it", includeWww: true });
  });

  it("add forwards the Idempotency-Key it carries (a certificate needs it), and an add without one goes as before", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 201, data: { data: {} } });
    const withCertificate = { hostname: "hotel.it", includeWww: false, tlsVersionId: `ctv_${"a".repeat(32)}` };
    expect((await addDomain(req("POST", { "Idempotency-Key": "k-add-1" }, withCertificate), sp)).status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(base, expect.objectContaining({ method: "POST", idempotencyKey: "k-add-1", body: withCertificate }));
    expect((await addDomain(req("POST", {}, { hostname: "hotel.it", includeWww: true }), sp)).status).toBe(201);
    expect(fetchUpstream.mock.calls[1]![1]).not.toHaveProperty("idempotencyKey");
    await listDomains(req("GET", { "Idempotency-Key": "k-list" }), sp);
    expect(fetchUpstream.mock.calls[2]![1]).not.toHaveProperty("idempotencyKey");
  });

  it("add checks its body before the API: an address that is not one, or no body, is a 400 and nothing goes upstream", async () => {
    for (const body of [{ x: 1 }, {}, { hostname: "not a host" }, { hostname: "hotel.it", tlsVersionId: "x" }, { hostname: 7 }]) {
      const res = await addDomain(req("POST", {}, body), sp);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
    }
    expect((await addDomain(req("POST"), sp)).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("primary and check take no body: nothing or {} goes on, any key is a 400 and nothing goes upstream", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
    for (const route of [setPrimary, checkNow]) {
      expect((await route(req("POST"), dp)).status).toBe(200);
      expect((await route(req("POST", {}, {}), dp)).status).toBe(200);
    }
    expect(fetchUpstream).toHaveBeenCalledTimes(4);
    fetchUpstream.mockClear();
    for (const route of [setPrimary, checkNow]) {
      expect((await route(req("POST", {}, { primary: true }), dp)).status).toBe(400);
      expect((await route(req("POST", {}, [1]), dp)).status).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("domainView", () => {
  it("domainView orders states", () => {
    const p = dom({});
    const v = (d: SiteDomainDto) => domainView(d, p, now);
    expect(v(dom({ routed: false, dns: { status: "not_found" } })).label).toBe("settingUp");
    expect(v(dom({ dns: { status: "not_found" } }))).toMatchObject({ label: "waitingForDns", hint: "not_found", tone: "warn" });
    expect(v(dom({ dns: { status: "points_elsewhere" } })).hint).toBe("points_elsewhere");
    expect(v(dom({ dns: { status: "ipv6_conflict" } })).hint).toBe("ipv6_conflict");
    expect(v(dom({ dns: { status: "lookup_failed" } })).hint).toBe("lookup_failed");
    expect(v(dom({ certificate: { status: "requested" } })).label).toBe("securing");
    expect(v(dom({ certificate: { status: "failed", problem: "port_80_blocked" } }))).toMatchObject({ label: "httpsProblem", hint: "port_80_blocked", tone: "error" });
    expect(v(dom({ certificate: { status: "failed", problem: null } })).hint).toBe("other");
    expect(v(dom({ certificate: { status: "active", expiresAt: "2026-11-01T00:00:00Z" } })).label).toBe("httpsExpired");
    expect(v(dom({ certificate: { status: "active", expiresAt: "2027-01-01T00:00:00Z", trusted: false } })).label).toBe("testCertificate");
    expect(v(dom({ certificate: { status: "active", expiresAt: "2027-01-01T00:00:00Z" } }))).toMatchObject({ label: "secure", tone: "ok", hint: null });
  });
});

const wrap = (m: typeof en, child: React.ReactElement) =>
  createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child });

describe("domains UI", () => {
  const initial: SiteDomainsDto = {
    serverIpv4: "203.0.113.10",
    routesPending: false,
    domains: [dom({ hostname: "hotel.it" }), dom({ hostname: "www.hotel.it", isPrimary: false, dns: { status: "not_found" } })],
    mail: { configured: false, fromAddress: null },
  };

  it("domains panel tells the customer how email is sent", () => {
    const un = (h: string) => h.replaceAll("&#x27;", "'");
    const off = un(renderToStaticMarkup(wrap(en, createElement(DomainsPanel, { basePath: "/b", csrfToken: "c", initial }))));
    expect(off).toContain(en.site.domains.mail.notConfigured);
    const configured = { ...initial, mail: { configured: true, fromAddress: "noreply@hotel.it" } };
    for (const m of [en, itMsgs]) {
      const html = un(renderToStaticMarkup(wrap(m, createElement(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: configured }))));
      expect(html).toContain(m.site.domains.mail.configured.replace("{from}", "noreply@hotel.it"));
      expect(html).not.toContain(m.site.domains.mail.notConfigured);
    }
  });

  it("panel lists the A records with the server IP", () => {
    for (const m of [en, itMsgs]) {
      const html = renderToStaticMarkup(wrap(m, createElement(DomainsPanel, { basePath: "/b", csrfToken: "c", initial })));
      for (const s of ["hotel.it", "www.hotel.it", "203.0.113.10"]) expect(html).toContain(s);
    }
  });

  it("offers 'Make main address' only for names with working HTTPS, or while no name has", () => {
    const secure = { certificate: { status: "active" as const, expiresAt: "2099-01-01T00:00:00Z" } };
    // The items sit in each row's closed menu, so the rendered tree is read, not the markup.
    const html = (domains: SiteDomainDto[]) =>
      mountWithHooks(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: { ...initial, domains } }, en).tree;
    const count = (tree: unknown) => els(tree).filter((e) => e.type === RowActionsItem && textOf(e) === en.site.domains.makeMain).length;
    // primary on https: only a secure secondary may become main
    expect(count(html([dom({ ...secure }), dom({ hostname: "www.hotel.it", isPrimary: false })]))).toBe(0);
    expect(count(html([dom({ ...secure }), dom({ hostname: "www.hotel.it", isPrimary: false, ...secure })]))).toBe(1);
    // site still on http: any other name may
    expect(count(html([dom({}), dom({ hostname: "www.hotel.it", isPrimary: false })]))).toBe(1);
  });

  it("every domain hint exists in both languages and names a next step", () => {
    const keys = ["not_found", "points_elsewhere", "ipv6_conflict", "lookup_failed", "rate_limited", "port_80_blocked", "not_pointing", "caa_blocked", "dns_provider", "other", "manualApplyFailed"];
    for (const m of [en, itMsgs]) expect(Object.keys(m.site.domains.hint).sort()).toEqual([...keys].sort());
    const h = (m: typeof en) => m.site.domains.hint;
    expect(h(en).not_found).toBe("This address doesn't point anywhere yet. At your domain provider, create an A record for {host} with the value {ip}. Changes can take a few hours; we check automatically.");
    expect(h(en).points_elsewhere).toBe("{host} points to {seen}, not to this server. Change its A record at your domain provider to {ip}.");
    expect(h(en).ipv6_conflict).toBe("{host} also has an IPv6 (AAAA) record. Delete it at your domain provider: this server answers on IPv4 only.");
    expect(h(en).lookup_failed).toBe("We couldn't check right now. We'll try again automatically.");
    expect(h(en).rate_limited).toBe("Let's Encrypt asked us to wait before creating another certificate for this address. We'll try again automatically on {time}; you don't need to do anything.");
    expect(h(en).port_80_blocked).toBe("Let's Encrypt couldn't reach your site from the internet. Your server administrator has been alerted. We'll try again on {time}.");
    expect(h(en).not_pointing).toBe("Let's Encrypt reached a different server for {host}. Check that its A record is {ip} and that there is no AAAA record. We'll try again on {time}.");
    expect(h(en).caa_blocked).toBe("A setting at your domain provider (a CAA record) doesn't allow Let's Encrypt. Ask them to allow letsencrypt.org, or delete the CAA record.");
    expect(h(en).other).toBe("The certificate couldn't be created. We'll try again on {time}. If this keeps happening, contact your server administrator.");
    expect(h(itMsgs).not_found).toContain("Crea un record A per {host} con valore {ip}");
    expect(h(itMsgs).points_elsewhere).toContain("{seen}");
    expect(h(itMsgs).ipv6_conflict).toContain("AAAA");
    expect(h(itMsgs).lookup_failed).toContain("automaticamente");
    expect(h(itMsgs).rate_limited).toContain("{time}");
    expect(h(itMsgs).not_pointing).toContain("{ip}");
    expect(h(itMsgs).caa_blocked).toContain("letsencrypt.org");
    expect(h(itMsgs).other).toContain("amministratore");
    for (const m of [en, itMsgs]) for (const t of Object.values(m.site.domains.hint)) expect(t.length).toBeGreaterThan(20);
  });

  it("hint and hintNoTime cover dns_provider in both languages", () => {
    for (const k of ["hint", "hintNoTime"] as const) {
      const e = en.site.domains[k].dns_provider;
      const i = itMsgs.site.domains[k].dns_provider;
      expect(e.trim().length).toBeGreaterThan(0);
      expect(i.trim().length).toBeGreaterThan(0);
      expect(i).not.toBe(e);
    }
  });

  it("domain API errors map to next-step copy in both languages", () => {
    const reasons = ["domain_limit", "last_domain", "primary_domain", "needs_https", "domain_not_active", "too_many_sans"];
    for (const m of [en, itMsgs]) {
      const t = m.site.domains;
      expect(domainErrorText(t, "DOMAIN_CONFLICT")).toBe(t.conflict);
      // A name still being withdrawn from a site has its own words: nobody else uses it and it frees by itself (issue #293).
      expect(domainErrorText(t, "DOMAIN_CONFLICT", [{ field: "hostname", reason: "domain_held" }])).toBe(t.conflictHeld);
      expect(domainErrorText(t, "DOMAIN_CONFLICT", [{ reason: "something_else" }])).toBe(t.conflict);
      expect(t.conflictHeld).not.toBe(t.conflict);
      expect(t.conflictHeld).not.toMatch(/another site|un altro sito|altro sito/i);
      expect(domainErrorText(t, "VALIDATION_ERROR", [{ field: "hostname", reason: "invalid_string" }])).toBe(t.errors.invalidHostname);
      for (const r of reasons) {
        const text = domainErrorText(t, "VALIDATION_ERROR", [{ reason: r }]);
        expect(text).toBe(t.errors[r as keyof typeof t.errors]);
        expect(text).not.toMatch(/validation failed/i);
      }
      // a certificate switch refused for these two is not "this is not an address" (issue #280)
      for (const r of ["domain_not_active", "too_many_sans"]) {
        expect(domainErrorText(t, "VALIDATION_ERROR", [{ field: "domainIds", reason: r }]), r).not.toBe(t.errors.invalidHostname);
      }
      expect(Object.keys(t.errors).sort()).toEqual(["invalidHostname", ...reasons].sort());
      expect(domainErrorText(t, "INTERNAL_ERROR")).toBeNull();
    }
    // On the add with a certificate this reason means the site is not published yet and nothing was added (issue #280).
    expect(en.site.domains.errors.domain_not_active).toBe(
      "This site is not set up yet, so its addresses cannot use an imported certificate. Wait until the site is ready, then try again.",
    );
    expect(itMsgs.site.domains.errors.domain_not_active).toBe(
      "Il sito non è ancora configurato, quindi i suoi indirizzi non possono usare un certificato importato. Aspetta che il sito sia pronto, poi riprova.",
    );
    expect(en.site.domains.errors.invalidHostname).toContain("hotel.it");
    expect(itMsgs.site.domains.errors.primary_domain).toContain("principale");
  });

  it("state labels and pill copy are exact in both languages", () => {
    expect(en.site.domains.state).toEqual({
      settingUp: "Getting ready",
      waitingForDns: "Waiting for DNS",
      securing: "Setting up HTTPS",
      secure: "HTTPS active",
      httpsProblem: "HTTPS not active yet",
      httpsExpired: "HTTPS expired",
      testCertificate: "Test certificate",
      applyingCertificate: "Applying certificate",
    });
    expect(en.site.domains.pill.validUntil).toBe("HTTPS valid until {date}");
    expect(itMsgs.site.domains.state.waitingForDns).toBe("In attesa del DNS");
    expect(itMsgs.site.domains.pill.validUntil).toBe("HTTPS attivo fino al {date}");
    expect(en.site.activity.domains).toBe("Web addresses updated");
    expect(en.site.domains.removeConfirm).toBe("Visitors using {host} will no longer reach your site.");
    expect(en.site.domains.conflict).toMatch(/Remove it from the other site first, or ask your administrator\.$/);
  });

  it("site tabs include domains, files, and database between overview and logs, backups after database", () => {
    expect(SITE_TABS.map((t) => t.key)).toEqual(["overview", "domains", "files", "database", "backups", "logs"]);
    expect(SITE_TABS[1]!.href("s1")).toBe("/sites/s1/domains");
  });

  it("the WordPress tab shows only when the site runs WordPress, second after overview", () => {
    const links = (pages: ReturnType<typeof sitePages>) => pages.map((p) => p.href);
    const labels = (pages: ReturnType<typeof sitePages>) => pages.map((p) => en.site.tabs[p.key]);
    const plain = sitePages("s1", { typeTabs: [], managed: true });
    expect(labels(plain)).not.toContain("WordPress");
    expect(links(plain)).not.toContain("/sites/s1/wordpress");
    const wp = sitePages("s1", { typeTabs: WEB_SITE_TYPES.wordpress.tabs, managed: true });
    expect(links(wp).slice(0, 3)).toEqual(["/sites/s1", "/sites/s1/wordpress", "/sites/s1/domains"]);
    expect(labels(wp)).toContain("WordPress");
  });

  it("both catalogs name the WordPress tab and the before-update copy", () => {
    expect(en.site.tabs.wordpress).toBe("WordPress");
    expect(itMsgs.site.tabs.wordpress).toBe("WordPress");
    expect(en.site.backups.kind.pre_update).toBe("Before an update or an import");
    expect(itMsgs.site.backups.kind.pre_update).toBe("Prima di un aggiornamento o di un'importazione");
  });

  it("port 80 hint says the administrator was alerted", () => {
    expect(en.site.domains.hint.port_80_blocked).toContain("administrator");
    expect(itMsgs.site.domains.hint.port_80_blocked).toContain("amministratore");
  });

  it('create form ticks "Also www" for hotel.it and www.hotel.it but not for blog.hotel.it', () => {
    const checked = (d: string) =>
      /<input[^>]*id="site-includeWww"[^>]*>/.exec(
        renderToStaticMarkup(wrap(en, createElement(SiteForm, { onSubmit: () => {}, submitting: false, initialDomain: d }))),
      )![0].includes("checked");
    expect([checked("hotel.it"), checked("www.hotel.it"), checked("blog.hotel.it")]).toEqual([true, true, false]);
  });

  it("hints without a time use their own no-time copy, and Copy buttons name the host", () => {
    const exact = {
      en: {
        rate_limited: "Let's Encrypt asked us to wait before creating another certificate for this address. We'll try again automatically; you don't need to do anything.",
        port_80_blocked: "Let's Encrypt couldn't reach your site from the internet. Your server administrator has been alerted. We'll try again automatically.",
        not_pointing: "Let's Encrypt reached a different server for hotel.it. Check that its A record is 203.0.113.10 and that there is no AAAA record. We'll try again automatically.",
        other: "The certificate couldn't be created. We'll try again automatically. If this keeps happening, contact your server administrator.",
      },
      it: {
        rate_limited: "Let's Encrypt ci ha chiesto di attendere prima di creare un altro certificato per questo indirizzo. Riproveremo automaticamente; non devi fare nulla.",
        port_80_blocked: "Let's Encrypt non è riuscito a raggiungere il tuo sito da internet. Il tuo amministratore del server è stato avvisato. Riproveremo automaticamente.",
        not_pointing: "Let's Encrypt ha raggiunto un altro server per hotel.it. Controlla che il suo record A sia 203.0.113.10 e che non ci sia un record AAAA. Riproveremo automaticamente.",
        other: "Non è stato possibile creare il certificato. Riproveremo automaticamente. Se continua, contatta il tuo amministratore del server.",
      },
    };
    const esc = (x: string) => x.replace(/'/g, "&#x27;");
    for (const [lang, m] of [["en", en], ["it", itMsgs]] as const) {
      // every hint that carries {time} has a no-time twin
      const withTime = Object.entries(m.site.domains.hint).filter(([, v]) => v.includes("{time}")).map(([k]) => k).sort();
      expect(Object.keys(m.site.domains.hintNoTime).sort()).toEqual(withTime);
      for (const problem of ["rate_limited", "port_80_blocked", "not_pointing", "other"] as const) {
        const failed = dom({ certificate: { status: "failed", problem, retryAt: null }, dns: { nextCheckAt: null as unknown as string } });
        const html = renderToStaticMarkup(wrap(m, createElement(DomainsPanel, { basePath: "/b", csrfToken: "c", initial: { ...initial, domains: [failed, dom({ hostname: "www.hotel.it", isPrimary: false })] } })));
        expect(html).toContain(esc(exact[lang][problem]));
        expect(html).not.toContain("{time}");
      }
      const html = renderToStaticMarkup(wrap(m, createElement(DomainsPanel, { basePath: "/b", csrfToken: "c", initial })));
      for (const h of ["hotel.it", "www.hotel.it"]) expect(html).toContain(`aria-label="${esc(m.apps.links.copyNamed.replace("{label}", m.site.domains.valueFor.replace("{host}", h)))}"`);
    }
  });
});

describe("backups shared base", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("adds Backups to the admin sidebar and sites tab bar in the designed positions", () => {
    const dbIndex = SITE_TABS.findIndex((t) => t.key === "database");
    expect(dbIndex).toBeGreaterThan(-1);
    expect(SITE_TABS[dbIndex + 1]?.key).toBe("backups");
    expect(SITE_TABS[dbIndex + 1]?.href("s1")).toBe("/sites/s1/backups");

    for (const m of [en, itMsgs]) {
      const html = renderToStaticMarkup(wrap(m, createElement(SidebarNav)));
      expect(html).toContain('href="/admin/backups"');
      expect(html).toContain(m.admin.nav.backups);
    }
  });

  it("maps every BACKUP_PROBLEMS key with no missing or extra keys in both catalogs", () => {
    const expected = [...BACKUP_PROBLEMS].sort();
    for (const [lang, m] of [["en", en], ["it", itMsgs]] as const) {
      for (const [label, problemMap] of [
        [`${lang}.admin.backups.problem`, m.admin.backups.problem],
        [`${lang}.site.backups.problem`, m.site.backups.problem],
      ] as const) {
        expect(Object.keys(problemMap).sort(), label).toEqual(expected);
        for (const key of BACKUP_PROBLEMS) {
          expect(problemMap[key].trim().length, `${label}.${key}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("has its own next-step text for every manual-certificate error and for a target still in use, in both catalogs", () => {
    const codes = ERROR_CODES.filter((c) => c.startsWith("CERTIFICATE_") || c === "BACKUP_TARGET_IN_USE");
    expect(codes).toHaveLength(12);
    for (const code of codes) {
      const [enText, itText] = [errorMessage(en, code), errorMessage(itMsgs, code)];
      expect(enText, `en.${code}`).not.toBe(en.errors.generic);
      expect(itText, `it.${code}`).not.toBe(itMsgs.errors.generic);
      expect(enText, code).not.toBe(itText);
      expect(`${enText} ${itText}`, code).not.toMatch(/-----BEGIN|\bBEGIN\b/);
    }
  });

  it("has all R56 validation field keys and R64 customer-safe copy in both catalogs", () => {
    const expectedFields = [
      "endpoint_invalid",
      "region_invalid",
      "bucket_invalid",
      "prefix_invalid",
      "access_key_id_invalid",
      "secret_access_key_invalid",
      "schedule_hour_invalid",
      "retention_days_invalid",
      "secret_access_key_required",
    ].sort();
    const customerBanned =
      /\b(restic|s3|snapshot|bucket|repository|repo|container|docker|image|volume|network|service|template|mariadb|job|organization|revision|drift|allocation|outbox|relay|smtp|postfix|spf|dkim)\b|HCP-SPEC|AC-F|ADR-/i;

    for (const m of [en, itMsgs]) {
      expect(Object.keys(m.admin.backups.field).sort()).toEqual(expectedFields);
      for (const v of Object.values(m.admin.backups.field)) {
        expect(v.trim().length).toBeGreaterThan(0);
      }
      expect(m.admin.backups.field.endpoint_invalid).toContain("localhost");

      const customerCopy = JSON.stringify([m.site.backups, m.site.tabs.backups, m.site.delete.body]);
      expect(customerCopy).not.toMatch(customerBanned);
      expect(m.site.delete.body).toContain("{name}");
      expect(m.site.delete.body).not.toMatch(/later update|prossimo aggiornamento/i);
    }
  });

  it("provides fetchServerAdminBackups and fetchServerAdminBackupSites", async () => {
    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { available: true, configured: false } } });
    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: [{ siteId: "s1" }] } });

    const settings = await fetchServerAdminBackups();
    const sites = await fetchServerAdminBackupSites();

    expect(settings).toEqual({ available: true, configured: false });
    expect(sites).toEqual([{ siteId: "s1" }]);
    expect(fetchUpstream).toHaveBeenNthCalledWith(1, "v1/admin/backups", {
      accessToken: "tok",
      timeoutMs: 20_000,
    });
    expect(fetchUpstream).toHaveBeenNthCalledWith(2, "v1/admin/backups/sites", {
      accessToken: "tok",
      timeoutMs: 20_000,
    });

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await fetchServerAdminBackups()).toBeNull();
  });
});
