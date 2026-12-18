// #259: the twelve BFF routes that call `fetchUpstream` themselves check the body with the API's own schema before
// anything goes upstream, like the routes of the forwarding helpers do (#181). A body the API would refuse is a 400
// from the web tier, and the body a page sends today still reaches the API as it was read.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreateManagedSiteInputSchema, SUPPORTED_PHP_VERSIONS } from "@hosting-panel/contracts";

const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));

import { POST as postAllocation } from "@/app/api/bff/hosts/[hostId]/allocations/route";
import { POST as postMaintenance } from "@/app/api/bff/hosts/[hostId]/maintenance/route";
import { PATCH as patchMode } from "@/app/api/bff/hosts/[hostId]/mode/route";
import { POST as postSecurity } from "@/app/api/bff/hosts/[hostId]/security/route";
import { POST as postManagedSite } from "@/app/api/bff/orgs/[orgId]/managed-sites/route";
import { POST as postSiteAction } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/actions/route";
import { DELETE as deleteManagedSite } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/route";
import { POST as postSecret } from "@/app/api/bff/orgs/[orgId]/secrets/route";
import { POST as postLifecycle } from "@/app/api/bff/orgs/[orgId]/services/[serviceId]/lifecycle/route";
import { POST as postRevision } from "@/app/api/bff/orgs/[orgId]/services/[serviceId]/revisions/route";
import { POST as postServiceInstance } from "@/app/api/bff/orgs/[orgId]/sites/[siteId]/services/route";
import { POST as postSite } from "@/app/api/bff/orgs/[orgId]/sites/route";

// Each route types its own params; the table holds them as they are and the call passes the params of its entry.
type Handler = (req: Request, ctx: never) => Promise<Response>;
type Called = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

interface Route {
  name: string;
  handler: Handler;
  method: "POST" | "PATCH" | "DELETE";
  url: string;
  params: Record<string, string>;
  /** The path the API is called on. */
  upstream: string;
  /** Bodies that the page sends today (or, for a route no page uses, that the API accepts), as the code of the page builds them. */
  sent: [label: string, body: unknown][];
  /** Bodies the API's schema refuses: a required field missing, a field of the wrong type. */
  refused: [label: string, body: unknown][];
}

const SITE_BODY = {
  name: "Hotel",
  domain: "hotel.example",
  title: "Hotel",
  adminUser: "owner",
  adminEmail: "owner@hotel.example",
  adminPassword: "a-long-password-1",
  includeWww: false,
};
const without = <T extends object>(o: T, key: keyof T) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

const ROUTES: Route[] = [
  {
    name: "host allocation",
    handler: postAllocation,
    method: "POST",
    url: "/api/bff/hosts/host_1/allocations",
    params: { hostId: "host_1" },
    upstream: "v1/hosts/host_1/allocations",
    sent: [
      ["the organization alone", { organizationId: "org_1" }],
      ["with the mode", { organizationId: "org_1", hostingMode: "shared" }],
      // The API puts the path's host over the body's: a body naming another host, or a wrong type there, is not refused.
      ["a host in the body, which the path replaces", { hostId: 7, organizationId: "org_1" }],
    ],
    refused: [
      ["no organization", { hostingMode: "dedicated" }],
      ["an organization of the wrong type", { organizationId: 7 }],
      ["a mode that does not exist", { organizationId: "org_1", hostingMode: "turbo" }],
    ],
  },
  {
    name: "host maintenance",
    handler: postMaintenance,
    method: "POST",
    url: "/api/bff/hosts/host_1/maintenance",
    params: { hostId: "host_1" },
    upstream: "v1/hosts/host_1/maintenance",
    // host-detail-actions.tsx: { action, reason } with the action of its list.
    sent: [
      ["the diagnostics", { action: "collect_diagnostics", reason: "Maintenance 'collect_diagnostics' from the admin console" }],
      ["the kernel patch button", { action: "kernel_patch_drain", reason: "x" }],
    ],
    refused: [
      ["no action", { reason: "x" }],
      ["an action of the wrong type", { action: 5 }],
      ["an empty action", { action: "" }],
    ],
  },
  {
    name: "host mode",
    handler: patchMode,
    method: "PATCH",
    url: "/api/bff/hosts/host_1/mode",
    params: { hostId: "host_1" },
    upstream: "v1/hosts/host_1/mode",
    // host-detail-actions.tsx: the shared-mode check.
    sent: [["the shared-mode check", { hostingMode: "shared", reason: "Automatic check from the admin console" }]],
    refused: [
      ["no mode", { reason: "x" }],
      ["a mode of the wrong type", { hostingMode: 3 }],
      ["a mode that does not exist", { hostingMode: "turbo" }],
    ],
  },
  {
    name: "host security",
    handler: postSecurity,
    method: "POST",
    url: "/api/bff/hosts/host_1/security",
    params: { hostId: "host_1" },
    upstream: "v1/hosts/host_1/security",
    sent: [
      // The firewall page: APPLY_POLICY.
      ["the firewall page", { policyRef: "apply_dedicated_nftables_22_80_443" }],
      // host-detail-actions.tsx: { policyRef, reason }.
      ["the host page", { policyRef: "verify_baseline_firewall", reason: "Security check 'verify_baseline_firewall' from the admin console" }],
    ],
    refused: [
      ["no policy", { reason: "x" }],
      ["a policy of the wrong type", { policyRef: ["verify_baseline_firewall"] }],
    ],
  },
  {
    name: "new site (customer)",
    handler: postManagedSite,
    method: "POST",
    url: "/api/bff/orgs/org_1/managed-sites",
    params: { orgId: "org_1" },
    upstream: "v1/organizations/org_1/managed-sites",
    // new-site.tsx: the form's fields, the site type's id, and the options and the PHP version when the form shows them.
    sent: [
      ["the form alone", SITE_BODY],
      ["with a site type, a PHP version and its options", {
        ...SITE_BODY,
        includeWww: true,
        phpVersion: SUPPORTED_PHP_VERSIONS[0],
        templateId: "tpl_1",
        parameters: [
          { key: "locale", value: "it_IT" },
          { key: "multisite", value: false },
          { key: "workers", value: 4 },
        ],
      }],
      ["with a target hostId", { ...SITE_BODY, hostId: "host_2" }],
      ["with a target nodePoolId", { ...SITE_BODY, nodePoolId: "pool_1" }],
    ],
    refused: [
      ["no password", without(SITE_BODY, "adminPassword")],
      ["a password of the wrong type", { ...SITE_BODY, adminPassword: 123456789012345 }],
      ["a PHP version that is not supported", { ...SITE_BODY, phpVersion: "5.6" }],
      ["a flag of the wrong type", { ...SITE_BODY, includeWww: "yes" }],
      ["both hostId and nodePoolId together", { ...SITE_BODY, hostId: "host_2", nodePoolId: "pool_1" }],
    ],
  },
  {
    name: "site action",
    handler: postSiteAction,
    method: "POST",
    url: "/api/bff/orgs/org_1/managed-sites/site_1/actions",
    params: { orgId: "org_1", siteId: "site_1" },
    upstream: "v1/organizations/org_1/managed-sites/site_1/actions",
    // site-actions.tsx: start, stop, restart. site-progress.tsx: retry.
    sent: [
      ["start", { action: "start" }],
      ["stop", { action: "stop" }],
      ["restart", { action: "restart" }],
      ["retry", { action: "retry" }],
    ],
    refused: [
      ["no action", {}],
      ["an action of the wrong type", { action: 1 }],
      ["an action that does not exist", { action: "explode" }],
    ],
  },
  {
    name: "site delete",
    handler: deleteManagedSite,
    method: "DELETE",
    url: "/api/bff/orgs/org_1/managed-sites/site_1",
    params: { orgId: "org_1", siteId: "site_1" },
    upstream: "v1/organizations/org_1/managed-sites/site_1",
    // site-actions.tsx: { confirmName }.
    sent: [["the typed name", { confirmName: "hotel.example" }]],
    refused: [
      ["no name", {}],
      ["a name of the wrong type", { confirmName: 5 }],
    ],
  },
  {
    name: "secret",
    handler: postSecret,
    method: "POST",
    url: "/api/bff/orgs/org_1/secrets",
    params: { orgId: "org_1" },
    upstream: "v1/organizations/org_1/secrets",
    sent: [
      ["a secret of the organization", { secretKey: "DB_PASSWORD", value: "s3cret" }],
      ["a secret of a site", { secretKey: "DB_PASSWORD", value: "s3cret", siteId: "site_1" }],
      ["a secret of no site", { secretKey: "DB_PASSWORD", value: "s3cret", siteId: null }],
    ],
    refused: [
      ["no key", { value: "s3cret" }],
      ["a value of the wrong type", { secretKey: "DB_PASSWORD", value: 5 }],
      ["a key that is not a name", { secretKey: "1 bad", value: "s3cret" }],
    ],
  },
  {
    name: "service lifecycle",
    handler: postLifecycle,
    method: "POST",
    url: "/api/bff/orgs/org_1/services/svc_1/lifecycle",
    params: { orgId: "org_1", serviceId: "svc_1" },
    upstream: "v1/organizations/org_1/services/svc_1/lifecycle",
    sent: [
      ["deploy", { action: "deploy" }],
      ["restart with a reason", { action: "restart", reason: "after the change" }],
    ],
    refused: [
      ["no action", { reason: "x" }],
      ["an action of the wrong type", { action: 5 }],
      ["an action that does not exist", { action: "explode" }],
    ],
  },
  {
    name: "service revision",
    handler: postRevision,
    method: "POST",
    url: "/api/bff/orgs/org_1/services/svc_1/revisions",
    params: { orgId: "org_1", serviceId: "svc_1" },
    upstream: "v1/organizations/org_1/services/svc_1/revisions",
    sent: [
      ["an empty configuration", { declarativeConfig: {} }],
      ["a configuration with limits", { declarativeConfig: { env: { A: "1" } }, resourceLimits: { cpuMilli: 500, memoryBytes: "268435456" }, reason: "more memory" }],
    ],
    refused: [
      ["no configuration", {}],
      ["a configuration of the wrong type", { declarativeConfig: "x" }],
      ["a limit of the wrong type", { declarativeConfig: {}, resourceLimits: { cpuMilli: "500", memoryBytes: "1" } }],
    ],
  },
  {
    name: "service instance",
    handler: postServiceInstance,
    method: "POST",
    url: "/api/bff/orgs/org_1/sites/site_1/services",
    params: { orgId: "org_1", siteId: "site_1" },
    upstream: "v1/organizations/org_1/sites/site_1/services",
    sent: [
      ["the template and a name", { serviceTemplateId: "tpl_1", name: "backend", configuration: {} }],
      ["with status, secrets and limits", {
        serviceTemplateId: "tpl_1",
        name: "backend",
        desiredStatus: "stopped",
        configuration: { port: 8080 },
        secretRefs: { DB_PASSWORD: "secret_1" },
        resourceLimits: { cpuMilli: 500, memoryBytes: "268435456" },
      }],
    ],
    refused: [
      ["no configuration", { serviceTemplateId: "tpl_1", name: "backend" }],
      ["a name of the wrong type", { serviceTemplateId: "tpl_1", name: 5, configuration: {} }],
      ["no template", { name: "backend", configuration: {} }],
    ],
  },
  {
    name: "site record",
    handler: postSite,
    method: "POST",
    url: "/api/bff/orgs/org_1/sites",
    params: { orgId: "org_1" },
    upstream: "v1/organizations/org_1/sites",
    sent: [
      ["a name, a slug and an allocation", { name: "Test Site", slug: "test-site", hostAllocationId: "alloc_1" }],
      ["with a first domain", { name: "Test Site", slug: "test-site", hostAllocationId: "alloc_1", initialDomain: "test.example" }],
    ],
    refused: [
      ["no allocation", { name: "Test Site", slug: "test-site" }],
      ["a name of the wrong type", { name: 5, slug: "test-site", hostAllocationId: "alloc_1" }],
    ],
  },
];

const REFUSAL = "Dati della richiesta non validi";

function request(route: Route, body: unknown) {
  return new Request(`http://localhost:3000${route.url}`, {
    method: route.method,
    headers: {
      Host: "localhost:3000",
      Origin: "http://localhost:3000",
      "X-CSRF-Token": "csrf",
      "Idempotency-Key": "idem-1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
const invoke = (route: Route, req: Request) => (route.handler as Called)(req, { params: Promise.resolve(route.params) });
const call = (route: Route, body: unknown) => invoke(route, request(route, body));

describe("#259: the BFF routes that call fetchUpstream themselves check the body they forward", () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
  });

  it("covers the twelve routes", () => {
    expect(ROUTES).toHaveLength(12);
    expect(new Set(ROUTES.map((r) => `${r.url} ${r.method}`)).size).toBe(12);
  });

  for (const route of ROUTES) {
    describe(route.name, () => {
      for (const [label, body] of route.refused) {
        it(`refuses ${label} with a 400 and sends nothing upstream`, async () => {
          const res = await call(route, body);
          expect(res.status).toBe(400);
          const json = (await res.json()) as { error: { code: string; message: string } };
          expect(json.error.code).toBe("VALIDATION_ERROR");
          expect(json.error.message).toBe(REFUSAL);
          expect(fetchUpstream).not.toHaveBeenCalled();
        });
      }

      for (const [label, body] of route.sent) {
        it(`still forwards ${label} to the API as it was read, with the key`, async () => {
          const res = await call(route, body);
          expect(res.status).toBe(200);
          expect(fetchUpstream).toHaveBeenCalledTimes(1);
          const [path, options] = fetchUpstream.mock.calls[0] as [string, { method: string; accessToken: string; idempotencyKey: string; body: unknown }];
          expect(path).toBe(route.upstream);
          expect(options.method).toBe(route.method);
          expect(options.accessToken).toBe("tok");
          expect(options.idempotencyKey).toBe("idem-1");
          // Not the parsed value: the schema's defaults and transforms are the API's to apply.
          expect(options.body).toStrictEqual(body);
        });
      }

      it.each([
        ["null", null],
        ["a list", [{}]],
        ["a string", "x"],
      ])("refuses %s as the body", async (_label, body) => {
        const res = await call(route, body);
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
        expect(fetchUpstream).not.toHaveBeenCalled();
      });

      it("keeps the guard first: no CSRF token, no answer about the body", async () => {
        const headers = { Host: "localhost:3000", Origin: "http://localhost:3000", "Idempotency-Key": "idem-1", "Content-Type": "application/json" };
        const req = new Request(`http://localhost:3000${route.url}`, { method: route.method, headers, body: JSON.stringify({ nothing: true }) });
        const res = await invoke(route, req);
        expect(res.status).toBe(403);
        expect(fetchUpstream).not.toHaveBeenCalled();
      });
    });
  }

  it("the allocation is checked with the path's host over the body's, as the API parses it", async () => {
    const route = ROUTES[0]!;
    // A host the path does not name cannot pass for the one it does, and one of the wrong type does not fail what the path settles.
    expect((await call(route, { hostId: "other", organizationId: "org_1" })).status).toBe(200);
    expect((await call(route, { hostId: { x: 1 }, organizationId: "org_1" })).status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });
});

// The review of #259: the refusal says which fields are wrong, as the API's error filter did (one detail per issue of the
// schema), because the forms mark the field from it (new-site.tsx) and a general sentence alone leaves the customer to guess.
describe("#259: a refused body names the fields the API would", () => {
  type Detail = { field?: string; message: string; reason?: string };
  const refuse = async (route: Route, body: unknown) => {
    const res = await call(route, body);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string; details: Detail[] } };
    expect(json.error.code).toBe("VALIDATION_ERROR");
    expect(json.error.message).toBe(REFUSAL);
    expect(fetchUpstream).not.toHaveBeenCalled();
    return json.error.details;
  };
  const named = (name: string) => ROUTES.find((r) => r.name === name)!;

  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });
  });

  it("a site with a domain that has a scheme marks the domain", async () => {
    const details = await refuse(named("new site (customer)"), { ...SITE_BODY, domain: "https://hotel.example" });
    expect(details).toHaveLength(1);
    expect(details[0]!.field).toBe("domain");
    expect(details[0]!.message.length).toBeGreaterThan(0);
    expect(details[0]!.reason?.length).toBeGreaterThan(0);
  });

  it("each wrong field of one body is a detail, in the order of the schema, with the schema's own reason", async () => {
    const body = { ...SITE_BODY, name: "x".repeat(81), adminUser: "an admin", adminEmail: "no-at-sign", adminPassword: "short" };
    const details = await refuse(named("new site (customer)"), body);
    const issues = CreateManagedSiteInputSchema.safeParse(body);
    if (issues.success) throw new Error("the body must be refused");
    expect(details.map((d) => d.field)).toEqual(issues.error.issues.map((i) => i.path.join(".")));
    expect(details.map((d) => d.reason)).toEqual(issues.error.issues.map((i) => i.code));
    expect(details.map((d) => d.field)).toEqual(["name", "adminUser", "adminEmail", "adminPassword"]);
  });

  it("a body that is not an object has a detail with no field, as the API answers it", async () => {
    const details = await refuse(named("site action"), null);
    expect(details).toHaveLength(1);
    expect("field" in details[0]!).toBe(false);
    expect(details[0]!.reason).toBe("invalid_type");
  });

  it("the allocation is answered with the API's own paths: the organization and the mode, never the host", async () => {
    const route = named("host allocation");
    expect((await refuse(route, { hostingMode: "dedicated" })).map((d) => d.field)).toEqual(["organizationId"]);
    expect((await refuse(route, { organizationId: "org_1", hostingMode: "turbo" })).map((d) => d.field)).toEqual(["hostingMode"]);
    expect((await refuse(route, { hostId: 7, organizationId: 7 })).map((d) => d.field)).toEqual(["organizationId"]);
  });

  it("every body a route refuses comes with at least one detail that has a message and a reason", async () => {
    for (const route of ROUTES) {
      for (const [label, body] of route.refused) {
        const details = await refuse(route, body);
        expect(details.length, `${route.name}: ${label}`).toBeGreaterThan(0);
        for (const d of details) {
          expect(typeof d.message, `${route.name}: ${label}`).toBe("string");
          expect(d.message.length, `${route.name}: ${label}`).toBeGreaterThan(0);
          expect(typeof d.reason, `${route.name}: ${label}`).toBe("string");
        }
        fetchUpstream.mockClear();
      }
    }
  });
});
