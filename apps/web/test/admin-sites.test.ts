import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/admin/users" }));

import { POST as createSite } from "@/app/api/admin/sites/route";
import { POST as changeOwner } from "@/app/api/admin/sites/[siteId]/owner/route";
import { DELETE as deleteSite } from "@/app/api/admin/sites/[siteId]/route";
import { GET as listDomains, POST as addDomain } from "@/app/api/admin/sites/[siteId]/domains/route";
import { CertificateAlerts } from "@/components/admin/certificate-alerts";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { I18nProvider } from "@/i18n/provider";

const req = (method: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  new Request("http://localhost:3000/x", {
    method,
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
const site = { params: Promise.resolve({ siteId: "s1" }) };

describe("admin sites BFF", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("forwards create with ownerOrganizationId and an idempotency key", async () => {
    expect((await createSite(req("POST", {}, { name: "x" }))).status).toBe(400);
    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: { data: { siteId: "s1", operationId: "o1" } } });
    const res = await createSite(req("POST", { "Idempotency-Key": "k1" }, { name: "x", ownerOrganizationId: "org-1" }));
    expect(res.status).toBe(202);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/sites",
      expect.objectContaining({ method: "POST", idempotencyKey: "k1", body: { name: "x", ownerOrganizationId: "org-1" } }),
    );
  });

  it("forwards create with hostId or nodePoolId placement fields", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: { data: { siteId: "s2", operationId: "o2" } } });
    const withHost = await createSite(
      req("POST", { "Idempotency-Key": "k-host" }, { name: "x", ownerOrganizationId: "org-1", hostId: "host_2" }),
    );
    expect(withHost.status).toBe(202);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites",
      expect.objectContaining({ method: "POST", idempotencyKey: "k-host", body: { name: "x", ownerOrganizationId: "org-1", hostId: "host_2" } }),
    );

    const withPool = await createSite(
      req("POST", { "Idempotency-Key": "k-pool" }, { name: "y", ownerOrganizationId: null, nodePoolId: "pool_1" }),
    );
    expect(withPool.status).toBe(202);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites",
      expect.objectContaining({ method: "POST", idempotencyKey: "k-pool", body: { name: "y", ownerOrganizationId: null, nodePoolId: "pool_1" } }),
    );
  });

  it("owner BFF forwards null for not assigned", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: {} });
    await changeOwner(req("POST", { "Idempotency-Key": "k2" }, { ownerOrganizationId: null }), site);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/sites/s1/owner",
      expect.objectContaining({ idempotencyKey: "k2", body: { ownerOrganizationId: null } }),
    );
  });

  it("rejects a customer session", async () => {
    fetchUpstream.mockResolvedValue({ ok: false, status: 403, error: { error: { code: "PERMISSION_DENIED", message: "no" } } });
    expect((await deleteSite(req("DELETE", { "Idempotency-Key": "k3" }, { confirmName: "x" }), site)).status).toBe(403);
    expect((await createSite(req("POST", { "Idempotency-Key": "k3", "X-CSRF-Token": "bad" }, {}))).status).toBe(403);
  });
});

describe("admin sites UI", () => {
  it("sidebar lists Sites for server admins", () => {
    for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
      const html = renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: createElement(SidebarNav) }));
      expect(html).toContain('href="/admin/sites"');
      expect(html).toContain(m.admin.nav.sites);
    }
  });

  it("owner confirmation copy names the consequence in both languages", () => {
    for (const m of [en, itMsgs]) {
      expect(m.admin.sites.moveTo).toContain("{owner}");
      expect(m.admin.sites.moveToNone.length).toBeGreaterThan(10);
    }
  });
});

describe("admin domains", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("admin domains BFF requires CSRF and forwards to v1/admin/sites/s1/domains", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
    const noCsrf = new Request("http://localhost:3000/x", { method: "POST", headers: { Host: "localhost:3000", Origin: "http://localhost:3000" }, body: "{}" });
    expect((await addDomain(noCsrf, site)).status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
    await addDomain(req("POST", {}, { hostname: "a.it" }), site);
    expect(fetchUpstream).toHaveBeenCalledWith("v1/admin/sites/s1/domains", expect.objectContaining({ method: "POST", body: { hostname: "a.it" } }));
    await listDomains(req("GET"), site);
    expect(fetchUpstream).toHaveBeenLastCalledWith("v1/admin/sites/s1/domains", expect.objectContaining({ method: "GET" }));
  });

  it("admin add forwards the Idempotency-Key it carries (a certificate needs it), and an add without one goes as before", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 201, data: { data: {} } });
    const withCertificate = { hostname: "a.it", tlsVersionId: "tv_1" };
    expect((await addDomain(req("POST", { "Idempotency-Key": "k-admin-add" }, withCertificate), site)).status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/s1/domains",
      expect.objectContaining({ method: "POST", idempotencyKey: "k-admin-add", body: withCertificate }),
    );
    expect((await addDomain(req("POST", {}, { hostname: "a.it" }), site)).status).toBe(201);
    expect(fetchUpstream.mock.calls[1]![1]).not.toHaveProperty("idempotencyKey");
  });

  it("admin sites page shows certificate alerts", () => {
    const alerts = [
      { kind: "expiring" as const, siteId: "s1", siteName: "Hotel", hostname: "hotel.it", expiresAt: "2026-12-01T12:00:00Z", problem: null },
      { kind: "not_issued" as const, siteId: "s2", siteName: "Bar", hostname: "bar.it", expiresAt: null, problem: "caa_blocked" as const },
      { kind: "panel_expiring" as const, siteId: null, siteName: null, hostname: "panel.example.com", expiresAt: "2026-12-02T12:00:00Z", problem: null },
    ];
    const html = renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: createElement(CertificateAlerts, { alerts }) }));
    // The date is shown in the reader's zone, as the component formats it.
    const expiry = new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date("2026-12-01T12:00:00Z"));
    for (const s of ["hotel.it (Hotel)", expiry, "bar.it (Bar)", "no certificate", "CAA", "Panel address panel.example.com"]) expect(html).toContain(s);
    expect(renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: createElement(CertificateAlerts, { alerts: [] }) }))).toBe("");
  });
});
