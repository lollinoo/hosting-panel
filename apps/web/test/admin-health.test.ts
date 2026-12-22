import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ALERT_KINDS,
  AdminAlertDtoSchema,
  AdminHealthDtoSchema,
  HOST_SERVICES,
  PANEL_COMPONENTS,
  type AdminAlertDto,
  type AdminHealthDto,
  type AlertKind,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getSessionFromRequest = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const redirect = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...args: unknown[]) => getSessionFromRequest(...args),
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/i18n/server", () => ({
  getRequestLocale: (...args: unknown[]) => getRequestLocale(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (...args: unknown[]) => redirect(...args),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/health",
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "203.0.113.10:3000" }) }));

import AdminHealthPage, { generateMetadata } from "@/app/admin/health/page";
import AdminLayout from "@/app/admin/layout";
import { GET as getAlerts } from "@/app/api/admin/alerts/route";
import { AlertLine, AlertLineView, loadAlerts } from "@/components/admin/alert-line";
import { HealthTopBar } from "@/components/admin/health-top-bar";
import { AppShell } from "@/components/layout/app-shell";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { alertLink, alertText, formatZonedDate, formatZonedTime, worstSeverity } from "@/lib/admin-alerts";
import { formatSize } from "@/lib/file-browser";
import { AlertRow } from "@/components/ui/alert-row";
import { Progress } from "@/components/ui/progress";

const wrap = (m: Messages, child: ReactElement) =>
  createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child });
const html = (m: Messages, child: ReactElement) =>
  renderToStaticMarkup(wrap(m, child)).replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

const XSS = "<img src=x onerror=alert(1)>";
const T = "2026-11-14T10:00:00Z";
const site = { siteId: "s1", siteName: "wp-a.example.test" };
const op = { operationId: "op1", kind: "site.backups.restore", siteId: "s1", siteName: "wp-a.example.test" } as const;

// One contract-valid alert per kind: a sixteenth kind without a fixture fails the type check and (a).
const raw: Record<AlertKind, unknown> = {
  disk_high: { severity: "critical", subject: "docker_data", since: T, kind: "disk_high", details: { paths: ["docker_data", "root"], usedPercent: 93 } },
  certificate_expiring: { severity: "warning", subject: "wp-a.example.test", since: null, kind: "certificate_expiring", details: { ...site, hostname: "wp-a.example.test", expiresAt: T, problem: "port_80_blocked" } },
  certificate_not_issued: { severity: "warning", subject: "wp-a.example.test", since: null, kind: "certificate_not_issued", details: { ...site, hostname: "wp-a.example.test", problem: null } },
  branding_domain_unavailable: { severity: "warning", subject: "alfa.example.test", since: null, kind: "branding_domain_unavailable", details: { organizationId: "org_alfa", hostname: "alfa.example.test" } },
  panel_certificate_expiring: { severity: "warning", subject: "panel.example.test", since: null, kind: "panel_certificate_expiring", details: { hostname: "panel.example.test", expiresAt: T } },
  manual_certificate_expiring: { severity: "warning", subject: "v1", since: null, kind: "manual_certificate_expiring", details: { ...site, certificateId: "c1", certificateName: "hotel-cert", notAfter: T, tier: "warning" } },
  backup_failed: { severity: "warning", subject: "s1", since: T, kind: "backup_failed", details: { ...site, failedAt: T } },
  panel_backup_failed: { severity: "warning", subject: "panel", since: T, kind: "panel_backup_failed", details: { failedAt: T } },
  backup_storage_test_failed: { severity: "warning", subject: "storage", since: T, kind: "backup_storage_test_failed", details: { testedAt: T, targetId: "bkt_" + "a".repeat(32), targetKind: "s3", problem: null } },
  backup_target_space_low: { severity: "warning", subject: "bkt_" + "b".repeat(32), since: T, kind: "backup_target_space_low", details: { targetId: "bkt_" + "b".repeat(32), targetKind: "local", availableBytes: 2_000_000_000, totalBytes: 100_000_000_000, testedAt: T } },
  backup_site_without_target: { severity: "warning", subject: "site_1", since: null, kind: "backup_site_without_target", details: { siteId: "site_1", siteName: "Shop" } },
  panel_backup_without_target: { severity: "warning", subject: "panel", since: null, kind: "panel_backup_without_target", details: {} },
  backup_partial: { severity: "warning", subject: "s1", since: T, kind: "backup_partial", details: { ...site, backupId: "bkp_1", at: T } },
  component_down: { severity: "critical", subject: "sftp", since: T, kind: "component_down", details: { component: "sftp", state: "down", reason: "stopped" } },
  site_container_down: { severity: "critical", subject: "s1", since: T, kind: "site_container_down", details: { ...site, observed: "stopped" } },
  restore_undo_incomplete: { severity: "critical", subject: "b1", since: T, kind: "restore_undo_incomplete", details: { ...site, backupId: "b1", failedAt: null } },
  restore_stuck: { severity: "warning", subject: "op1", since: T, kind: "restore_stuck", details: { operationId: "op1", siteId: "s1", siteName: "wp-a.example.test", startedAt: T } },
  operation_unknown: { severity: "warning", subject: "op1", since: T, kind: "operation_unknown", details: op },
  operation_stuck: { severity: "warning", subject: "op1", since: null, kind: "operation_stuck", details: { ...op, siteId: null, siteName: null } },
  app_backup_failed: { severity: "warning", subject: "stk_1", since: T, kind: "app_backup_failed", details: { stackId: "stk_1", stackName: "team-notes", organizationName: "Acme", at: T, reason: "failed" } },
  app_writable_layer_large: {
    severity: "critical", subject: "stk_1:web", since: null, kind: "app_writable_layer_large",
    details: { stackId: "stk_1", stackName: "Shop", componentKey: "web", writableBytes: 9 * 1024 ** 3, observedAt: T },
  },
  app_stack_down: { severity: "critical", subject: "stk_1", since: T, kind: "app_stack_down", details: { stackId: "stk_1", stackName: "Blog", organizationName: "Acme", status: "failed" } },
  app_certificate_expiring: {
    severity: "warning", subject: "stk_1:blog.example.test", since: null, kind: "app_certificate_expiring",
    details: { stackId: "stk_1", stackName: "Blog", hostname: "blog.example.test", expiresAt: T, problem: "port_80_blocked" },
  },
  app_certificate_not_issued: {
    severity: "warning", subject: "stk_1:blog.example.test", since: null, kind: "app_certificate_not_issued",
    details: { stackId: "stk_1", stackName: "Blog", hostname: "blog.example.test", problem: null },
  },
  node_failover_triggered: {
    severity: "critical", subject: "host_2", since: T, kind: "node_failover_triggered",
    details: { host: "worker-2.example.test", name: "Worker Two", queuedFailovers: 2, degradedSites: 1 },
  },
};
const A = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, AdminAlertDtoSchema.parse(v)])) as Record<AlertKind, AdminAlertDto>;

const enNext = /check|fix|use|put|free|try|give|create|reload|save|enter|set up|contact/i;
const itNext = /controlla|correggi|usa|rimetti|libera|riprova|dai|crea|ricarica|salva|inserisci|configura|contatta/i;

const makeHealth = (over: Partial<AdminHealthDto> = {}): AdminHealthDto =>
  AdminHealthDtoSchema.parse({
    generatedAt: T,
    components: PANEL_COMPONENTS.map((component, i) => ({
      component,
      state: (["ok", "degraded", "down", "not_in_use", "unknown"] as const)[i % 5],
      reason: i % 5 === 2 ? "stopped" : null,
      observedAt: i % 5 === 4 ? null : T,
    })),
    siteContainers: [
      { siteId: "s1", siteName: XSS, organizationName: null, desired: "running", observed: "stopped", driftReason: "status_mismatch", restartCount: 3, observedAt: T, stale: true },
      { siteId: "s2", siteName: "wp-b.example.test", organizationName: "Example Org", desired: "running", observed: "running", driftReason: null, restartCount: null, observedAt: null, stale: false },
    ],
    disks: [{ paths: ["docker_data", "root"], usedBytes: "5368709120", totalBytes: "10737418240", usedPercent: 50, observedAt: T }],
    hostServices: null,
    ...over,
  });

const req = (headers: Record<string, string> = {}) =>
  new Request("http://localhost:3000/api/admin/alerts", { method: "GET", headers: { Host: "localhost:3000", ...headers } });

// Upstream answers by path; a missing path is a 500.
const upstream = (byPath: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (path: string) =>
    path in byPath && byPath[path] !== null
      ? { ok: true, status: 200, data: { data: byPath[path] } }
      : { ok: false, status: 500, error: { error: { code: "INTERNAL_ERROR" } } });

beforeEach(() => {
  fetchUpstream.mockReset();
  getSessionFromRequest.mockReset();
  getServerSession.mockReset();
  getRequestLocale.mockReset();
  redirect.mockReset();
  redirect.mockImplementation((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  });
  getServerSession.mockResolvedValue({
    accessToken: "tok",
    csrfToken: "csrf",
    user: { id: "u1", email: "admin@example.test", name: "Admin", isServerAdmin: true, mustChangePassword: false, locale: "en" },
  });
  getRequestLocale.mockResolvedValue("en");
});
afterEach(() => vi.unstubAllGlobals());

describe("alert sentences and links (a, b, c)", () => {
  it("(a) every ALERT_KIND gives a full sentence with a next step in en and it", () => {
    for (const [m, re] of [[en, enNext], [itMsgs, itNext]] as const) {
      for (const kind of ALERT_KINDS) {
        const text = alertText(m, A[kind]);
        expect(text, `${kind}`).not.toMatch(/[{}]|undefined|\bnull\b/);
        expect(text, `${kind}`).not.toBe(m.admin.health.unknownAlert);
        expect(text, `${kind}`).toMatch(re);
      }
      // component_down for every part, and every disk name, resolve to words
      for (const component of PANEL_COMPONENTS) {
        const a = AdminAlertDtoSchema.parse({ ...A.component_down, details: { component, state: "degraded", reason: null } });
        expect(alertText(m, a)).not.toMatch(/[{}]|undefined/);
        expect(alertText(m, a)).toContain(m.admin.health.fix[component]);
      }
    }
    expect(alertText(en, A.disk_high)).toContain(`${en.admin.health.disks.docker_data}, ${en.admin.health.disks.root}`);
    expect(alertText(en, A.certificate_expiring)).toContain(en.admin.sites.alertsProblem.port_80_blocked);
    expect(alertText(en, A.certificate_not_issued)).toContain(en.admin.sites.alertsProblem.other);
    expect(alertText(en, A.restore_undo_incomplete)).toContain(en.admin.health.unknownDate);
    expect(alertText(en, A.manual_certificate_expiring)).toContain("hotel-cert");
    expect(itMsgs.admin.health.alerts.manual_certificate_expiring).not.toBe(en.admin.health.alerts.manual_certificate_expiring);
    expect(itMsgs.admin.health.openCertificates).not.toBe(en.admin.health.openCertificates);
    // A large writable layer names the application, its component and the size in the reader's language; the panel stops nothing.
    expect(alertText(en, A.app_writable_layer_large)).toContain("Shop");
    expect(alertText(en, A.app_writable_layer_large)).toContain("web");
    expect(alertText(en, A.app_writable_layer_large)).toContain("9");
    expect(alertText(en, A.app_writable_layer_large)).toMatch(/does not stop it/);
    expect(alertText(itMsgs, A.app_writable_layer_large)).toMatch(/non la ferma da solo/);
    // The administrator has no Stop on a customer's application: the next step is to ask the customer, never "stop it".
    expect(alertText(en, A.app_writable_layer_large)).toMatch(/ask the customer to stop it/);
    expect(alertText(en, A.app_writable_layer_large)).not.toMatch(/stop it from/);
    expect(alertText(itMsgs, A.app_writable_layer_large)).toMatch(/chiedi al cliente di arrestarla/);
    expect(alertText(itMsgs, A.app_writable_layer_large)).not.toMatch(/arrestala dalla/);
    expect(itMsgs.admin.health.openApp).not.toBe(en.admin.health.openApp);
    expect(alertText(en, A.operation_unknown)).toContain('--operation-id op1 --reason "<why>"');
    // The panel copy alert names the page's own words: Backups, and the "Panel copy" section of its Policy tab.
    expect(alertText(en, A.panel_backup_without_target)).toBe(
      "The panel copy has no backup destination it can use, so it is skipped every night. Open Backups, choose an active destination for the panel copy and save.",
    );
    expect(alertText(itMsgs, A.panel_backup_without_target)).toBe(
      "La copia del pannello non ha una destinazione di backup utilizzabile, quindi ogni notte viene saltata. Apri Backup, scegli una destinazione attiva per la copia del pannello e salva.",
    );
    expect(en.admin.backups.policy.panel.title).toBe("Panel copy");
    expect(itMsgs.admin.backups.policy.panel.title).toBe("Copia del pannello");
    // R184 2.5(b), as built by health: an hp-api restart does not end a stuck restore; an executor restart does
    for (const m of [en, itMsgs]) expect(alertText(m, A.restore_stuck)).toContain("sudo systemctl restart hp-docker-executor:");
  });

  it("(a) R186 2.1: restore_stuck promises no outcome: after the switch the executor completes the restore", () => {
    expect(alertText(en, A.restore_stuck)).toMatch(/at start it brings the restore to an end, and the panel shows the result within a minute\.$/);
    expect(alertText(itMsgs, A.restore_stuck)).toMatch(/all'avvio porta a termine il ripristino, e il pannello ne mostra l'esito entro un minuto\.$/);
    expect(alertText(en, A.restore_stuck)).not.toMatch(/puts the site back|as it was/);
    expect(alertText(itMsgs, A.restore_stuck)).not.toMatch(/rimette il sito|com'era/);
  });

  it("(a) an unknown kind or problem falls back to a neutral sentence, never a raw key or a throw", () => {
    for (const m of [en, itMsgs]) {
      const unknownKind = { ...A.disk_high, kind: "fan_too_loud" } as unknown as AdminAlertDto;
      expect(alertText(m, unknownKind)).toBe(m.admin.health.unknownAlert);
      expect(m.admin.health.unknownAlert).toMatch(m === en ? enNext : itNext);
      const unknownProblem = { ...A.certificate_not_issued, details: { ...A.certificate_not_issued.details, problem: "solar_flare" } } as unknown as AdminAlertDto;
      expect(alertText(m, unknownProblem)).toContain(m.admin.sites.alertsProblem.other);
      expect(alertText(m, unknownProblem)).not.toContain("solar_flare");
    }
    expect(alertLink({ ...A.disk_high, kind: "fan_too_loud" } as unknown as AdminAlertDto)).toBeNull();
  });

  it("(b) alertLink gives the next page per kind", () => {
    const links = Object.fromEntries(ALERT_KINDS.map((k) => [k, alertLink(A[k])]));
    expect(links).toEqual({
      disk_high: null,
      certificate_expiring: { href: "/admin/sites/s1/domains", label: "openDomains" },
      certificate_not_issued: { href: "/admin/sites/s1/domains", label: "openDomains" },
      branding_domain_unavailable: { href: "/admin/branding?orgId=org_alfa&tab=domain", label: "openBranding" },
      panel_certificate_expiring: { href: "/admin/logs?source=ingress_proxy", label: "openLog" },
      manual_certificate_expiring: { href: "/admin/certificates?filter=expiring", label: "openCertificates" },
      backup_failed: { href: "/admin/backups", label: "openBackups" },
      panel_backup_failed: { href: "/admin/backups", label: "openBackups" },
      backup_storage_test_failed: { href: "/admin/backups", label: "openBackups" },
      backup_target_space_low: { href: "/admin/backups", label: "openBackups" },
      backup_site_without_target: { href: "/admin/backups", label: "openBackups" },
      panel_backup_without_target: { href: "/admin/backups", label: "openBackups" },
      backup_partial: { href: "/admin/backups", label: "openBackups" },
      component_down: { href: "/admin/logs?source=sftp", label: "openLog" },
      site_container_down: { href: "/admin/logs?source=site:s1", label: "openLog" },
      restore_undo_incomplete: { href: "/admin/backups", label: "openBackups" },
      restore_stuck: { href: "/admin/backups", label: "openBackups" },
      operation_unknown: null,
      operation_stuck: null,
      app_writable_layer_large: { href: "/admin/apps/stk_1", label: "openApp" },
      app_backup_failed: { href: "/admin/apps/stk_1", label: "openApp" },
      app_stack_down: { href: "/admin/apps/stk_1", label: "openApp" },
      app_certificate_expiring: { href: "/admin/apps/stk_1", label: "openApp" },
      app_certificate_not_issued: { href: "/admin/apps/stk_1", label: "openApp" },
      node_failover_triggered: { href: "/admin/hosts", label: "openServers" },
    });
    const apiDown = AdminAlertDtoSchema.parse({ ...A.component_down, details: { component: "api", state: "down", reason: "not_reporting" } });
    expect(alertLink(apiDown)).toBeNull();
  });

  it("an application that is down names it, its customer and what to do for each status; its address names the host and the cause (issue #356)", () => {
    const down = (status: "failed" | "degraded" | "stopped", organizationName: string | null = "Acme") =>
      AdminAlertDtoSchema.parse({ ...raw.app_stack_down as object, details: { stackId: "stk_1", stackName: "Blog", organizationName, status } });
    for (const m of [en, itMsgs]) {
      const t = m.admin.health;
      const texts = (["failed", "degraded", "stopped"] as const).map((status) => alertText(m, down(status)));
      expect(new Set(texts).size).toBe(3);
      for (const text of texts) {
        expect(text).toContain("Blog");
        expect(text).toContain("Acme");
        expect(text).not.toMatch(/[{}]|undefined|\bnull\b/);
      }
      expect(alertText(m, down("failed", null))).toContain(t.unassigned);
      // Only the stopped one says that nobody asked for it, and that the server did it.
      expect(texts[2]).toMatch(m === en ? /nobody asked for it/ : /nessuno l'ha chiesto/);
      expect(texts[0]).not.toMatch(m === en ? /nobody asked for it/ : /nessuno l'ha chiesto/);
      // The administrator has no Start or Stop on a customer's application: the next step is to ask the customer.
      for (const text of texts) expect(text).toMatch(m === en ? /ask the customer/i : /chiedi al cliente/i);
      const address = alertText(m, A.app_certificate_not_issued);
      expect(address).toContain("blog.example.test");
      expect(address).toContain("Blog");
      expect(address).toContain(m.admin.sites.alertsProblem.other);
      expect(alertText(m, A.app_certificate_expiring)).toContain(m.admin.sites.alertsProblem.port_80_blocked);
      expect(address).not.toMatch(/Domains page|pagina Domini/);
    }
  });

  it("an application's nightly backup alert names the application and its customer and says which of the two things happened", () => {
    const at = (reason: "failed" | "partial" | "no_space" | "no_destination", organizationName: string | null) =>
      AdminAlertDtoSchema.parse({ ...raw.app_backup_failed as object, details: { stackId: "stk_1", stackName: "team-notes", organizationName, at: T, reason } });
    for (const m of [en, itMsgs]) {
      const t = m.admin.health;
      const failed = alertText(m, at("failed", "Acme"));
      const room = alertText(m, at("no_space", "Acme"));
      expect(failed).toContain("team-notes (Acme)");
      expect(room).toContain("team-notes (Acme)");
      expect(failed).toContain(format(t.appBackupWhy.failed, { date: formatZonedDate(T, m.common.dateLocale) }));
      expect(room).toContain(format(t.appBackupWhy.no_space, { date: formatZonedDate(T, m.common.dateLocale) }));
      expect(failed).not.toBe(room);
      // No destination the administrator chose can be used: its own words, and the same link to the application's page.
      const none = alertText(m, at("no_destination", "Acme"));
      expect(none).toContain("team-notes (Acme)");
      expect(none).toContain(format(t.appBackupWhy.no_destination, { date: formatZonedDate(T, m.common.dateLocale) }));
      expect(none).not.toBe(room);
      expect(none).not.toBe(failed);
      // A night that reached one destination and not the other: its own words, never those of a failed night.
      const half = alertText(m, at("partial", "Acme"));
      expect(half).toContain("team-notes (Acme)");
      expect(half).toContain(format(t.appBackupWhy.partial, { date: formatZonedDate(T, m.common.dateLocale) }));
      expect(t.appBackupWhy.partial).toMatch(m === en ? /one destination.*the other/i : /una destinazione.*sull'altra/i);
      expect(half).not.toBe(failed);
      expect(half).not.toBe(room);
      expect(half).not.toBe(none);
      expect(alertLink(at("partial", "Acme"))).toEqual({ href: "/admin/apps/stk_1", label: "openApp" });
      expect(alertLink(at("no_destination", "Acme"))).toEqual({ href: "/admin/apps/stk_1", label: "openApp" });
      // An application with no customer yet reads as unassigned, never as "null".
      expect(alertText(m, at("failed", null))).toContain(`team-notes (${t.unassigned})`);
      // The page of the application itself has its backups: not the Backups page, which lists the sites'.
      expect(alertLink(at("no_space", "Acme"))).toEqual({ href: "/admin/apps/stk_1", label: "openApp" });
      expect(t.openApp).toBeTruthy();
    }
  });

  it("(c) worstSeverity: none, warning only, mixed", () => {
    expect(worstSeverity([])).toBeNull();
    expect(worstSeverity([A.backup_failed, A.operation_stuck])).toBe("warning");
    expect(worstSeverity([A.backup_failed, A.disk_high])).toBe("critical");
  });
});

describe("alert line (d, h)", () => {
  it("(d) loading, none, some and failed are different outputs; failed is a loud alert", () => {
    const loading = html(en, createElement(AlertLineView, { alerts: undefined }));
    const none = html(en, createElement(AlertLineView, { alerts: [] }));
    const some = html(en, createElement(AlertLineView, { alerts: [A.backup_failed, A.disk_high] }));
    const warn = html(en, createElement(AlertLineView, { alerts: [A.backup_failed] }));
    const failed = html(en, createElement(AlertLineView, { alerts: null }));

    for (const h of [loading, none]) {
      expect(h).toMatch(/^<div role="status"[^>]*><\/div>$/);
    }
    expect(some).toContain('role="status"');
    expect(some).not.toContain('role="alert"');
    expect(some).toContain("Open alerts: 2. Highest level: critical.");
    expect(some).toContain('href="/admin/health"');
    expect(some).toContain(en.admin.alertLine.link);
    expect(warn).toContain("Highest level: warning.");
    expect(warn).not.toBe(some);

    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain('role="status"');
    expect(failed).toContain(en.admin.alertLine.failed);
    expect(new Set([none, some, failed]).size).toBe(3);

    expect(html(itMsgs, createElement(AlertLineView, { alerts: [A.backup_failed] }))).toContain("Avvisi aperti: 1. Livello più alto: attenzione.");
  });

  it("(d) loadAlerts: data on 2xx with an array, null on non-2xx, bad body or network failure", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "application/json" } });

    fetchMock.mockResolvedValueOnce(res(200, JSON.stringify({ data: [raw.disk_high] })));
    expect(await loadAlerts()).toEqual([raw.disk_high]);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/alerts", { cache: "no-store" });
    fetchMock.mockResolvedValueOnce(res(200, JSON.stringify({ data: [] })));
    expect(await loadAlerts()).toEqual([]);
    fetchMock.mockResolvedValueOnce(res(500, JSON.stringify({ data: [] })));
    expect(await loadAlerts()).toBeNull();
    fetchMock.mockResolvedValueOnce(res(200, JSON.stringify({ data: "nope" })));
    expect(await loadAlerts()).toBeNull();
    fetchMock.mockResolvedValueOnce(res(200, "<html>"));
    expect(await loadAlerts()).toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError("network"));
    expect(await loadAlerts()).toBeNull();
  });

  it("the admin layout tells the menu whether application templates are on, from the account it reads", async () => {
    const menuOf = async (me: unknown) => {
      upstream({ "v1/me": me });
      const tree = await AdminLayout({ children: createElement("p") });
      const found: ReactElement[] = [];
      // The menu sits in the shell's `sidebar` prop, not in its children: walk every prop that holds an element.
      const walk = (n: ReactNode): void => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (!isValidElement(n)) return;
        if (n.type === SidebarNav) found.push(n);
        for (const value of Object.values(n.props as Record<string, unknown>)) walk(value as ReactNode);
      };
      walk(tree);
      expect(found).toHaveLength(1);
      return (found[0]!.props as { applicationTemplatesAvailable?: boolean }).applicationTemplatesAvailable;
    };
    expect(await menuOf({ id: "u1", platformCapabilities: { applicationTemplatesAvailable: true } })).toBe(true);
    expect(await menuOf({ id: "u1", platformCapabilities: { applicationTemplatesAvailable: false } })).toBe(false);
    expect(await menuOf({ id: "u1" })).toBe(false);
  });

  it("(h) the admin layout mounts AlertLine inside the shell's main, before the page", async () => {
    upstream({ "v1/me": { id: "u1" } });
    const tree = await AdminLayout({ children: createElement("p", { id: "page" }) });
    const find = (n: ReactNode, pred: (e: ReactElement) => boolean): ReactElement | null => {
      if (Array.isArray(n)) {
        for (const c of n) {
          const hit = find(c, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(n)) return null;
      if (pred(n)) return n;
      return find((n.props as { children?: ReactNode }).children, pred);
    };
    // The shell writes the `main`: what the layout hands it as children is what lands inside it. A provider may wrap the shell
    // later, so it is found by its type and not taken to be the root.
    const shell = find(tree, (e) => e.type === AppShell);
    const kids = ([] as ReactNode[]).concat((shell!.props as { children: ReactNode }).children);
    expect(isValidElement(kids[0]) && kids[0].type).toBe(AlertLine);
    expect(isValidElement(kids[1]) && (kids[1].props as { id?: string }).id).toBe("page");
  });
});

describe("Health page (e)", () => {
  /** Every element of a rendered tree (the page's own elements, not what its parts draw), depth first. */
  const walk = (n: ReactNode): ReactElement<Record<string, unknown>>[] =>
    Array.isArray(n)
      ? n.flatMap(walk)
      : isValidElement(n)
        ? [n as ReactElement<Record<string, unknown>>, ...walk((n.props as { children?: ReactNode }).children)]
        : [];
  /** The opening tags of `tag` whose attributes hold `needle`. */
  const tagsWith = (h: string, tag: string, needle: string) => (h.match(new RegExp(`<${tag}[^>]*>`, "g")) ?? []).filter((x) => x.includes(needle));

  it("(e) the three tasks, then alerts beside disks, then the parts and the sites; worded pills; markup is text", async () => {
    upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [A.site_container_down, { ...A.backup_failed, details: { ...site, siteName: XSS, failedAt: T } }] });
    const h = html(en, await AdminHealthPage());
    const t = en.admin.health;

    expect(fetchUpstream.mock.calls.map(([p]) => p).sort()).toEqual(["v1/admin/alerts", "v1/admin/health"]);
    expect(h).toContain(`>${t.title}<`);
    expect(h).toContain(t.subtitle);
    // The headings themselves: an alert sentence may name a section ("Sites' containers").
    const at = (title: string) => h.indexOf(`>${title}<`);
    expect(at(t.alertsTitle)).toBeGreaterThan(-1);
    expect(at(t.alertsTitle)).toBeLessThan(at(t.disksTitle));
    expect(at(t.disksTitle)).toBeLessThan(at(t.partsTitle));
    expect(at(t.partsTitle)).toBeLessThan(at(t.sitesTitle));
    expect(h).toContain(alertText(en, A.site_container_down));
    expect(h).toContain(`href="/admin/logs?source=site:s1"`);
    expect(h).toContain('href="/admin/backups"');
    expect(h).toContain(`>${t.openLog}<`);
    expect(h).toContain(`>${t.openBackups}<`);

    // An alert is a row with a word for its severity, and the tone follows it.
    const pillOf = (word: string) => new RegExp(`<span[^>]*data-tone="(\\w+)"[^>]*>(?:<span[^>]*></span>)?${word}</span>`).exec(h)?.[1];
    expect(pillOf(t.severity.critical)).toBe("down");
    expect(pillOf(t.severity.warning)).toBe("warn");

    for (const c of PANEL_COMPONENTS) expect(h).toContain(t.components[c]);
    for (const s of Object.values(t.states)) expect(h).toContain(`>${s}<`);
    expect(h).toContain(t.reasons.stopped);
    expect(h).toContain(t.never);
    // Parts: Part, State, Why, Last seen, Actions. Sites: Site, Customer, Should be, Is, Difference, Restarts, Last seen, Actions.
    expect((h.match(/<th[ >]/g) ?? []).length).toBe(5 + 8);

    expect(h).toContain(t.unassigned);
    expect(h).toContain("Example Org");
    expect(h).toContain(t.stale);
    expect(h).toContain(t.drift.status_mismatch);
    expect(h).toContain(t.noDrift);
    // The links of a row are in its menu, which is not on the page until it is opened: no link and no button named for a row's log.
    expect(h).not.toContain("Open the log of");
    expect(h).not.toContain('aria-label="Restart ');

    expect(h).toContain(`${t.disks.docker_data}, ${t.disks.root}`);
    expect(h).toContain(`${formatSize(5368709120, "en-GB")} used of ${formatSize(10737418240, "en-GB")}`);
    // R186 2.2: the disk bar is a level, so a meter named by its disk, and it carries its row's value for a screen reader
    const names = `${t.disks.docker_data}, ${t.disks.root}`;
    const bar = tagsWith(h, "div", `aria-label="${names}"`)[0] ?? "";
    expect(bar).toContain('role="meter"');
    expect(bar).toContain('aria-valuenow="50"');
    expect(bar).toContain('aria-valuetext="50%"');
    // the meter writes the percent, so the caption keeps only "used of total"
    expect(h).toContain(">50%</span>");
    expect(h).not.toContain("50% used");
    expect(h).not.toContain('role="progressbar"');

    // The disks are a list of rows in the panel, not a table with a column wide enough for a bar; the caption stays on one line.
    expect(h).not.toContain("w-56");
    const captionClass = /<span class="([^"]*)">[^<]*used of/.exec(h)?.[1] ?? "";
    for (const token of ["whitespace-nowrap", "text-caption", "text-muted", "tabular-nums"]) expect(captionClass.split(/\s+/), token).toContain(token);
    expect(captionClass).not.toMatch(/text-xs|muted-foreground/);

    // m29: the percent is written by the meter, so the page has no text for it
    expect(Object.hasOwn(en.admin.health, "usedPercent")).toBe(false);
    expect(Object.hasOwn(itMsgs.admin.health, "usedPercent")).toBe(false);

    expect(h).not.toContain("<img");
    expect(h).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("the page has a header with a sentence, three task tiles to what an administrator does next, and no time of check in the page", async () => {
    for (const m of [en, itMsgs]) {
      getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
      const t = m.admin.health;
      upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [] });
      const h = html(m, await AdminHealthPage());
      expect(h).toMatch(new RegExp(`<h1[^>]*>${t.title}</h1>`));
      expect(h).toContain(t.subtitle);
      const tiles = (h.match(/<a [^>]*>/g) ?? []).filter((tag) => tag.includes("rounded-lg")).map((tag) => /href="([^"]*)"/.exec(tag)?.[1]);
      expect(tiles).toEqual(["/admin/sites/new", "/admin/users", "/admin/certificates"]);
      for (const k of ["newApp", "users", "certificates"] as const) {
        expect(h).toContain(t.tasks[k].title);
        expect(h).toContain(t.tasks[k].description);
      }
      // A phone has the tiles in one column, a tablet in three; the alerts and the disks go side by side from `lg`.
      const grids = [...h.matchAll(/<div class="([^"]*\bgrid\b[^"]*)"/g)].map((x) => x[1]!);
      expect(grids).toEqual(["grid gap-3 md:grid-cols-3", "grid gap-5 lg:grid-cols-3"]);
      expect(h).toContain("lg:col-span-2");
      // The time of the check and the button to check again are the top bar's (nothing of them is drawn on the server).
      expect(h).not.toContain(format(t.checkedAt, { time: "" }).trim());
      expect(h).not.toContain(t.checkAgain);
    }
  });

  it("the tab title is the page's name with the panel's, in the language in force", async () => {
    upstream({ "v1/branding": { name: "Studio Rossi", accent: "blue" } });
    expect(await generateMetadata()).toEqual({ title: { absolute: `${en.admin.health.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.health.title} - Studio Rossi` } });
  });

  it("hands the top bar the time of the check, and no time when the server's state could not be loaded", async () => {
    upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [] });
    expect(walk(await AdminHealthPage()).find((e) => e.type === HealthTopBar)!.props).toEqual({ checkedAt: T });
    // The button to check again stays, so a failed load can be tried again.
    upstream({ "v1/admin/health": null, "v1/admin/alerts": [] });
    expect(walk(await AdminHealthPage()).find((e) => e.type === HealthTopBar)!.props).toEqual({ checkedAt: null });
  });

  it("R189 1.5: every date on Health and in the alert sentences carries its time zone", async () => {
    const before = process.env.TZ;
    const zones = new Set<string>();
    try {
      for (const zone of ["UTC", "Europe/Rome"]) {
        process.env.TZ = zone;
        for (const m of [en, itMsgs]) {
          const L = m.common.dateLocale;
          const tz = new Intl.DateTimeFormat(L, { timeZoneName: "short" }).formatToParts(new Date(T)).find((p) => p.type === "timeZoneName")!.value;
          zones.add(tz);
          upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [A.backup_failed] });
          const text = html(m, await AdminHealthPage()).replace(/<[^>]+>/g, " ");
          const times = text.match(/\b\d{1,2}:\d{2}\b[^\s,.]*\s*\S+/g) ?? [];
          expect(times.length, `${zone} ${L}`).toBeGreaterThanOrEqual(3); // a part, a site, the alert (disks show no date; the top bar draws its time after mount)
          for (const x of times) expect(x, `${zone} ${L}`).toContain(tz);
          expect(alertText(m, A.backup_failed), `${zone} ${L}`).toContain(tz);
          // The time of the check, which the top bar writes, is a time of day and carries the zone too.
          expect(formatZonedTime(T, L), `${zone} ${L}`).toContain(tz);
        }
      }
      expect(zones.size).toBe(2); // the zone really changed between the two passes
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("(e) empty lists, health failure and alerts failure: each says what is missing, and what to do when it failed", async () => {
    const t = en.admin.health;
    const services = HOST_SERVICES.map((service) => ({ service, active: true, activeState: "active", since: T, restarts: 0 }));
    upstream({ "v1/admin/health": makeHealth({ siteContainers: [], disks: [], hostServices: services }), "v1/admin/alerts": [] });
    const empty = html(en, await AdminHealthPage());
    for (const s of [t.noAlerts, t.noSites, t.noDisks, t.noDisksBody]) expect(empty).toContain(s);
    expect(empty).not.toContain('role="alert"');
    expect(empty).toContain("border-dashed");

    upstream({ "v1/admin/health": null, "v1/admin/alerts": [A.disk_high] });
    const noHealth = html(en, await AdminHealthPage());
    expect(noHealth).toContain(t.loadFailed);
    expect(noHealth).toContain(t.loadFailedBody);
    expect(noHealth).toContain('role="alert"');
    // The header and the tasks stay: the administrator can still go where the page leads.
    for (const s of [t.title, t.tasks.users.title]) expect(noHealth).toContain(s);
    for (const s of [t.alertsTitle, t.partsTitle, t.components.api, alertText(en, A.disk_high)]) expect(noHealth).not.toContain(s);

    upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": null });
    const noAlerts = html(en, await AdminHealthPage());
    expect(noAlerts).toContain(t.alertsFailed);
    expect(noAlerts).toContain(t.alertsFailedBody);
    expect(noAlerts).toContain('role="alert"');
    expect(noAlerts).not.toContain(t.noAlerts);
    expect(noAlerts).toContain(t.components.api);
    expect(noAlerts).toContain(t.partsTitle);

    getRequestLocale.mockResolvedValue("it");
    upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [A.disk_high] });
    const itHtml = html(itMsgs, await AdminHealthPage());
    expect(itHtml).toContain(itMsgs.admin.health.partsTitle);
    expect(itHtml).toContain(alertText(itMsgs, A.disk_high));
  });

  it("an alert of a kind with no link shows no link; one with a link shows the one the sentence names", async () => {
    upstream({ "v1/admin/health": makeHealth(), "v1/admin/alerts": [A.panel_backup_without_target, A.disk_high] });
    const tree = await AdminHealthPage();
    const rows = walk(tree).filter((e) => e.type === AlertRow);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const alert = row.props.status === en.admin.health.severity.critical ? A.disk_high : A.panel_backup_without_target;
      const link = alertLink(alert);
      expect(row.props.action, String(row.props.status)).toEqual(link ? { href: link.href, label: en.admin.health[link.label] } : undefined);
    }
  });
});

describe("Progress (R186 2.2)", () => {
  it("hands its value to the root: aria-valuenow, not an indeterminate bar", () => {
    const h = renderToStaticMarkup(createElement(Progress, { value: 42, "aria-label": "x" }));
    expect(h).toContain('aria-valuenow="42"');
    expect(h).toContain('data-state="loading"');
    expect(renderToStaticMarkup(createElement(Progress, { value: 100 }))).toContain('data-state="complete"');
  });
});

describe("alerts BFF route (f)", () => {
  it("(f) 401 without a session, no upstream call", async () => {
    getSessionFromRequest.mockResolvedValue(null);
    const res = await getAlerts(req());
    expect(res.status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("(f) forwards a GET to v1/admin/alerts and nowhere else, passing the answer through", async () => {
    getSessionFromRequest.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: [raw.disk_high] } });
    const res = await getAlerts(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [raw.disk_high] });
    expect(fetchUpstream.mock.calls.map(([p, o]) => [p, o.method, o.accessToken])).toEqual([["v1/admin/alerts", "GET", "tok"]]);

    fetchUpstream.mockResolvedValue({ ok: false, status: 403, error: { error: { code: "FORBIDDEN" } } });
    expect((await getAlerts(req())).status).toBe(403);
  });
});

describe("navigation (g)", () => {
  it("(g) Health is first, Firewall follows Certificates, and the activity log, Logs and Updates come in a row, in both languages", () => {
    for (const m of [en, itMsgs]) {
      const h = html(m, createElement(SidebarNav));
      const hrefs = [...h.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
      expect(hrefs[0]).toBe("/admin/health");
      expect(hrefs.indexOf("/admin/firewall")).toBe(hrefs.indexOf("/admin/certificates") + 1);
      expect(hrefs.indexOf("/admin/logs")).toBe(hrefs.indexOf("/admin/audit") + 1);
      expect(hrefs.indexOf("/admin/updates")).toBe(hrefs.indexOf("/admin/logs") + 1);
      for (const label of [m.admin.nav.health, m.admin.nav.firewall, m.admin.nav.logs, m.admin.nav.updates, m.admin.nav.audit]) expect(h).toContain(`>${label}<`);
      // With application templates on, the registry logins follow the templates.
      const withRegistry = [...html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true })).matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
      expect(withRegistry.indexOf("/admin/registry-logins")).toBe(withRegistry.indexOf("/admin/templates") + 1);
      expect(hrefs).not.toContain("/admin/registry-logins");
    }
    expect(en.admin.nav.health).not.toBe(itMsgs.admin.nav.health);
  });
});
