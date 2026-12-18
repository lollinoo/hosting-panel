import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomerAppTemplateDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { format, type Messages } from "@/i18n";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...a: unknown[]) => getRequestLocale(...a) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { POST as adminCreateStack } from "@/app/api/admin/app-stacks/route";
import { POST as adminSetDraftSecret } from "@/app/api/admin/app-stacks/[stackId]/secrets/route";
import { POST as adminDeployDraft } from "@/app/api/admin/app-stacks/[stackId]/deploy/route";
import AdminNewAppPage from "@/app/admin/sites/new/page";
import AdminAppWizardPage from "@/app/admin/sites/new/[templateId]/page";
import AdminNewWordPressPage from "@/app/admin/sites/new/wordpress/page";
import { AppWizard } from "@/components/app-stacks/app-wizard";

const html = (node: ReactNode, m: Messages = en) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })).replace(/&#x27;/g, "'");

const req = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost:3000${url}`, {
    method: "POST",
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const entry: CustomerAppTemplateDto = {
  id: "atpl_mariadb",
  name: "MariaDB",
  description: "Standalone database",
  category: "database",
  versionId: "atv_mariadb_1",
  versionNumber: 1,
  parameters: [{ key: "db_password", label: "Database password", type: "secret", required: true, customer: true }],
  ingress: [],
  components: [{ key: "db", cpuMilli: 500, memoryBytes: String(512 * 1024 * 1024) }],
  componentCount: 1,
  volumeCount: 1,
  hasIngress: false,
  cpuMilli: 500,
  memoryBytes: String(512 * 1024 * 1024),
};

const customers = [
  { organizationId: "org_a", name: "Acme", ownerEmail: "owner@acme.test", siteCount: 0, maxSites: null, appStackCount: 0, maxAppStacks: null, quota: null },
  { organizationId: "org_b", name: "Beta", ownerEmail: "owner@beta.test", siteCount: 0, maxSites: null, appStackCount: 0, maxAppStacks: null, quota: null },
];

describe("Admin app-stack creation BFF routes", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("validates and forwards POST /api/admin/app-stacks with Idempotency-Key", async () => {
    const missingKey = await adminCreateStack(req("/api/admin/app-stacks", { ownerOrganizationId: "org_a", templateVersionId: "atv_1", name: "App", deploy: true }));
    expect(missingKey.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const missingOwner = await adminCreateStack(
      req("/api/admin/app-stacks", { templateVersionId: "atv_1", name: "App", deploy: true }, { "Idempotency-Key": "k1" }),
    );
    expect(missingOwner.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: { data: { stackId: "stk_1" } } });
    const ok = await adminCreateStack(
      req(
        "/api/admin/app-stacks",
        { ownerOrganizationId: "org_a", templateVersionId: "atv_1", name: "App", deploy: true },
        { "Idempotency-Key": "k1" },
      ),
    );
    expect(ok.status).toBe(202);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/app-stacks",
      expect.objectContaining({ method: "POST", idempotencyKey: "k1", accessToken: "tok" }),
    );
  });

  it("forwards POST /api/admin/app-stacks/[stackId]/secrets and rejects invalid stackId", async () => {
    const badId = await adminSetDraftSecret(req("/api/admin/app-stacks/../secrets", { parameterKey: "db_password", value: "long-secret-1" }), {
      params: Promise.resolve({ stackId: ".." }),
    });
    expect(badId.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { parameterKey: "db_password", isSet: true } } });
    const ok = await adminSetDraftSecret(req("/api/admin/app-stacks/stk_1/secrets", { parameterKey: "db_password", value: "long-secret-1" }), {
      params: Promise.resolve({ stackId: "stk_1" }),
    });
    expect(ok.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith("v1/admin/app-stacks/stk_1/secrets", expect.objectContaining({ method: "POST" }));
  });

  it("forwards POST /api/admin/app-stacks/[stackId]/deploy with Idempotency-Key", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: { data: { stackId: "stk_1", operationId: "op_1" } } });
    const ok = await adminDeployDraft(req("/api/admin/app-stacks/stk_1/deploy", {}, { "Idempotency-Key": "k2" }), {
      params: Promise.resolve({ stackId: "stk_1" }),
    });
    expect(ok.status).toBe(202);
    expect(fetchUpstream).toHaveBeenCalledWith("v1/admin/app-stacks/stk_1/deploy", expect.objectContaining({ method: "POST", idempotencyKey: "k2" }));
  });
});

describe("Admin unified catalog and template wizard pages", () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
  });

  it("renders WordPress and published application templates on /admin/sites/new", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/me") return { ok: true, status: 200, data: { data: { platformCapabilities: { applicationStacksAvailable: true } } } };
      if (path === "v1/admin/site-templates/catalog") {
        return { ok: true, status: 200, data: { data: { siteTypes: [{ id: "stpl_wp", name: "WordPress", description: null, module: "wordpress", phpVersions: ["8.4"], defaultPhpVersion: "8.4", parameters: [] }] } } };
      }
      if (path === "v1/admin/app-templates/catalog") {
        return {
          ok: true,
          status: 200,
          data: {
            data: {
              categories: ["database"],
              templates: [{ ...entry, hasIngress: false }],
            },
          },
        };
      }
      return { ok: false, status: 404, error: { code: "NOT_FOUND" } };
    });

    const out = html(await AdminNewAppPage());
    expect(out).toContain('href="/admin/sites/new/wordpress?type=stpl_wp"');
    expect(out).toContain('href="/admin/sites/new/atpl_mariadb"');
  });

  it("shows an empty state with a link to Users when no customer exists for a template wizard", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/me") return { ok: true, status: 200, data: { data: { platformCapabilities: { applicationStacksAvailable: true } } } };
      if (path === "v1/admin/sites") return { ok: true, status: 200, data: { data: { sites: [], customers: [], certificateAlerts: [] } } };
      if (path === "v1/admin/app-templates/catalog/atpl_mariadb") return { ok: true, status: 200, data: { data: entry } };
      return { ok: false, status: 404, error: { code: "NOT_FOUND" } };
    });

    const out = html(await AdminAppWizardPage({ params: Promise.resolve({ templateId: "atpl_mariadb" }) }));
    expect(out).toContain(en.admin.sites.noCustomerTitle);
    expect(out).toContain('href="/admin/users"');
  });

  it("renders the required customer selector inside AppWizard when customers are provided", () => {
    for (const m of [en, itMsgs]) {
      const out = html(
        createElement(AppWizard, {
          csrfToken: "csrf",
          entry,
          apiBase: "/api/admin/app-stacks",
          backHref: "/admin/sites/new",
          appsHref: "/admin/sites",
          detailBase: "/admin/apps",
          customers,
        }),
        m,
      );
      expect(out).toContain('id="app-owner"');
      expect(out).toContain(m.admin.sites.selectCustomerOption);
      expect(out).toContain("Acme (owner@acme.test)");
      expect(out).toContain('href="/admin/sites/new"');
    }
  });

  it("renders the 5-step WordPress wizard on /admin/sites/new/wordpress with owner selector and back link to /admin/sites/new", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/sites") return { ok: true, status: 200, data: { data: { sites: [], customers, certificateAlerts: [] } } };
      if (path === "v1/admin/site-templates/catalog") {
        return {
          ok: true,
          status: 200,
          data: {
            data: {
              siteTypes: [{ id: "stpl_wp", name: "WordPress", description: null, module: "wordpress", phpVersions: ["8.3", "8.4"], defaultPhpVersion: "8.4", parameters: [] }],
            },
          },
        };
      }
      return { ok: false, status: 404, error: { code: "NOT_FOUND" } };
    });

    const out = html(await AdminNewWordPressPage({ searchParams: Promise.resolve({ type: "stpl_wp" }) }));
    expect(out).toContain(en.apps.wizard.stepsLabel);
    expect(out).toContain('id="create-owner"');
    expect(out).toContain(en.admin.sites.unassignedOption);
    expect(out).toContain("Acme (owner@acme.test)");
    expect(out).toContain('id="site-adminPassword-suggest"');
    expect(out).toContain('href="/admin/sites/new"');
    expect(out).not.toContain('id="create-placement"');
  });

  it("renders placement selector on /admin/sites/new/wordpress when >= 2 worker hosts exist and hides it on single-node", async () => {
    const now = "2026-12-01T10:00:00.000Z";
    const cpHost = {
      id: "host_cp",
      name: "Control Plane",
      hostname: "cp-01.example.test",
      ipv4Address: "203.0.113.10",
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "107374182400",
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
      createdAt: now,
      updatedAt: now,
      nodeRoles: ["control-plane", "worker"],
      transportMode: "local-uds",
      enrollmentStatus: "enrolled",
      tunnelConnected: true,
    };
    const remoteWorker = {
      ...cpHost,
      id: "host_w2",
      name: "Worker Milan",
      hostname: "worker-mi-02.example.test",
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      tunnelConnected: false,
    };
    const pool = {
      id: "pool_eu",
      clusterId: "cluster_1",
      name: "EU Dedicated",
      slug: "eu-dedicated",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: null,
      allowCustomCompose: true,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };

    const mockWithHosts = (hostsPayload: unknown[]) => {
      fetchUpstream.mockImplementation(async (path: string) => {
        if (path === "v1/admin/sites") return { ok: true, status: 200, data: { data: { sites: [], customers, certificateAlerts: [] } } };
        if (path === "v1/admin/site-templates/catalog") {
          return {
            ok: true,
            status: 200,
            data: {
              data: {
                siteTypes: [{ id: "stpl_wp", name: "WordPress", description: null, module: "wordpress", phpVersions: ["8.3", "8.4"], defaultPhpVersion: "8.4", parameters: [] }],
              },
            },
          };
        }
        if (path === "v1/hosts") return { ok: true, status: 200, data: { data: hostsPayload } };
        if (path === "v1/node-pools") return { ok: true, status: 200, data: { data: [pool] } };
        return { ok: false, status: 404, error: { code: "NOT_FOUND" } };
      });
    };

    mockWithHosts([cpHost]);
    const singleOut = html(await AdminNewWordPressPage({ searchParams: Promise.resolve({ type: "stpl_wp" }) }));
    expect(singleOut).not.toContain('id="create-placement"');

    mockWithHosts([cpHost, remoteWorker]);
    const multiOut = html(await AdminNewWordPressPage({ searchParams: Promise.resolve({ type: "stpl_wp" }) }));
    expect(multiOut).toContain('id="create-placement"');
    expect(multiOut).toContain(en.admin.sites.placementLabel);
    expect(multiOut).toContain(`<optgroup label="${en.admin.sites.placementPoolsGroup}">`);
    expect(multiOut).toContain(`<option value="pool:pool_eu">EU Dedicated</option>`);
    expect(multiOut).toContain(`<optgroup label="${en.admin.sites.placementHostsGroup}">`);
    expect(multiOut).toContain(`<option value="host:host_cp">cp-01.example.test</option>`);
    expect(multiOut).toContain(
      `<option value="host:host_w2">${format(en.admin.sites.placementOfflineLabel, { hostname: "worker-mi-02.example.test" })}</option>`,
    );
  });
});
