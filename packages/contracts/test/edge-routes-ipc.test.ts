import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AppStackCreateIpcRequestSchema,
  AppStackUpstreamBindSchema,
  ApprovedServiceSpecWireSchema,
  EDGE_ROUTE_KEY_PATTERN,
  EDGE_UPSTREAM_PORT_MAX,
  EDGE_UPSTREAM_PORT_MIN,
  ERROR_CODES,
  ERROR_CODE_HTTP_STATUS,
  EdgeRouteKeySchema,
  EdgeRouteListIpcResultSchema,
  EdgeRouteRemoveIpcResultSchema,
  EdgeRouteUpsertIpcRequestSchema,
  EdgeRouteUpsertIpcResultSchema,
  IngressEnsureIpcResultSchema,
  PrivateWireguardIpv4Schema,
  UpstreamWireguardBindSchema,
  WireguardReconcileIpcRequestSchema,
  WireguardReconcileIpcResultSchema,
  isPrivateWireguardIpv4,
} from "../src/index.js";
import { createApprovedServiceSpec } from "../../executor-contracts/src/spec.js";

const PLAN_V1 = JSON.parse(
  readFileSync(new URL("./fixtures/app-stack-notes-demo/plan.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const baseServiceSpec = {
  serviceInstanceId: "svc-edge-1",
  siteId: "site-edge-1",
  organizationId: "org-edge-1",
  image: "nginx:1.27-alpine",
  containerName: "hp_site_edge_1",
  env: { APP_ENV: "production" },
};

const VALID_WG_PUBLIC_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

describe("WireGuard upstream bind validation", () => {
  it("exports the closed upstream port range", () => {
    expect(EDGE_UPSTREAM_PORT_MIN).toBe(18000);
    expect(EDGE_UPSTREAM_PORT_MAX).toBe(27999);
  });

  it.each([
    "10.0.0.0",
    "10.100.0.2",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.1",
    "192.168.255.254",
    "100.64.0.1",
    "100.64.0.5",
    "100.127.255.254",
  ])("accepts RFC 1918 and RFC 6598 IPv4 address %s", (ip) => {
    expect(isPrivateWireguardIpv4(ip)).toBe(true);
    expect(PrivateWireguardIpv4Schema.safeParse(ip).success).toBe(true);
  });

  it.each([
    "",
    "0.0.0.0",
    "127.0.0.1",
    "127.255.255.254",
    "::",
    "::1",
    "8.8.8.8",
    "1.1.1.1",
    "169.254.169.254",
    "224.0.0.1",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.169.0.1",
    "010.100.0.2",
    "10.00.0.2",
    "10.100.0.256",
    "10.100.0",
    "10.100.0.2/32",
    " 10.100.0.2",
    "10.100.0.2 ",
  ])("rejects non-private or malformed IPv4 address %s", (ip) => {
    expect(isPrivateWireguardIpv4(ip)).toBe(false);
    expect(PrivateWireguardIpv4Schema.safeParse(ip).success).toBe(false);
  });

  it("validates UpstreamWireguardBindSchema strictly", () => {
    expect(
      UpstreamWireguardBindSchema.parse({ wireguardIp: "10.100.0.2", publishedPort: 18000 }),
    ).toEqual({ wireguardIp: "10.100.0.2", publishedPort: 18000 });
    expect(
      UpstreamWireguardBindSchema.parse({ wireguardIp: "100.64.0.5", publishedPort: 27999 }),
    ).toEqual({ wireguardIp: "100.64.0.5", publishedPort: 27999 });

    for (const invalid of [
      { wireguardIp: "0.0.0.0", publishedPort: 18000 },
      { wireguardIp: "127.0.0.1", publishedPort: 18000 },
      { wireguardIp: "8.8.8.8", publishedPort: 18000 },
      { wireguardIp: "10.100.0.2", publishedPort: 17999 },
      { wireguardIp: "10.100.0.2", publishedPort: 28000 },
      { wireguardIp: "10.100.0.2", publishedPort: 18000.5 },
      { wireguardIp: "10.100.0.2", publishedPort: 18000, extra: true },
    ]) {
      expect(UpstreamWireguardBindSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("validates AppStackUpstreamBindSchema and AppStackCreateIpcRequestSchema.upstreamBindings", () => {
    const bind = {
      componentKey: "web",
      containerPort: 8080,
      wireguardIp: "10.100.0.2",
      publishedPort: 18001,
    };
    expect(AppStackUpstreamBindSchema.parse(bind)).toEqual(bind);
    expect(
      AppStackCreateIpcRequestSchema.safeParse({ plan: PLAN_V1, upstreamBindings: [bind] }).success,
    ).toBe(true);
    expect(
      AppStackCreateIpcRequestSchema.safeParse({
        plan: PLAN_V1,
        upstreamBindings: Array.from({ length: 33 }, (_, i) => ({
          ...bind,
          publishedPort: 18000 + i,
        })),
      }).success,
    ).toBe(false);
    expect(
      AppStackCreateIpcRequestSchema.safeParse({
        plan: PLAN_V1,
        upstreamBindings: [{ ...bind, wireguardIp: "8.8.8.8" }],
      }).success,
    ).toBe(false);
    expect(
      AppStackCreateIpcRequestSchema.safeParse({
        plan: PLAN_V1,
        upstreamBindings: [{ ...bind, containerPort: 0 }],
      }).success,
    ).toBe(false);
  });
});

describe("ApprovedServiceSpecWireSchema and createApprovedServiceSpec upstreamBind", () => {
  it("accepts upstreamBind and skipLocalIngress on the wire schema", () => {
    const parsed = ApprovedServiceSpecWireSchema.parse({
      ...baseServiceSpec,
      upstreamBind: { wireguardIp: "10.100.0.2", publishedPort: 18000 },
      skipLocalIngress: true,
    });
    expect(parsed.upstreamBind).toEqual({ wireguardIp: "10.100.0.2", publishedPort: 18000 });
    expect(parsed.skipLocalIngress).toBe(true);
  });

  it("rejects invalid upstreamBind on the wire schema", () => {
    expect(
      ApprovedServiceSpecWireSchema.safeParse({
        ...baseServiceSpec,
        upstreamBind: { wireguardIp: "127.0.0.1", publishedPort: 18000 },
      }).success,
    ).toBe(false);
    expect(
      ApprovedServiceSpecWireSchema.safeParse({
        ...baseServiceSpec,
        upstreamBind: { wireguardIp: "10.100.0.2", publishedPort: 17999 },
      }).success,
    ).toBe(false);
  });

  it("preserves exact keys when upstreamBind and skipLocalIngress are omitted", () => {
    const spec = createApprovedServiceSpec(baseServiceSpec);
    expect("upstreamBind" in spec).toBe(false);
    expect("skipLocalIngress" in spec).toBe(false);
    const { approvedAt: _approvedAt, ...rest } = spec;
    expect(Object.keys(rest)).toEqual([
      "__brand",
      "serviceInstanceId",
      "siteId",
      "organizationId",
      "image",
      "containerName",
      "env",
      "portBindings",
      "resourceLimits",
    ]);
  });

  it("freezes a valid upstreamBind and preserves skipLocalIngress", () => {
    const upstreamBind = { wireguardIp: "100.64.0.5", publishedPort: 27999 };
    const spec = createApprovedServiceSpec({
      ...baseServiceSpec,
      upstreamBind,
      skipLocalIngress: true,
    });
    expect(spec.upstreamBind).toEqual({ wireguardIp: "100.64.0.5", publishedPort: 27999 });
    expect(Object.isFrozen(spec.upstreamBind)).toBe(true);
    expect(spec.upstreamBind).not.toBe(upstreamBind);
    expect(spec.skipLocalIngress).toBe(true);
  });

  it.each([
    { wireguardIp: "0.0.0.0", publishedPort: 18000 },
    { wireguardIp: "127.0.0.1", publishedPort: 18000 },
    { wireguardIp: "8.8.8.8", publishedPort: 18000 },
    { wireguardIp: "10.100.0.2", publishedPort: 17999 },
    { wireguardIp: "10.100.0.2", publishedPort: 28000 },
  ])("throws HOST_POLICY_DENIED for invalid upstreamBind %o", (upstreamBind) => {
    let caught: unknown;
    try {
      createApprovedServiceSpec({ ...baseServiceSpec, upstreamBind });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("HOST_POLICY_DENIED");
  });
});

describe("Edge route and ingress IPC schemas", () => {
  it("validates EdgeRouteKeySchema against the closed pattern", () => {
    expect(EDGE_ROUTE_KEY_PATTERN.test("site_123-abc")).toBe(true);
    expect(EdgeRouteKeySchema.safeParse("site_123-abc").success).toBe(true);
    for (const bad of ["", "-leading", "UPPER", "a..b", "a/b", "a".repeat(65)]) {
      expect(EdgeRouteKeySchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates EdgeRouteUpsertIpcRequestSchema including health-check timeout ordering", () => {
    const valid = {
      routeKey: "site_abc-1",
      hostnames: ["example.com", "www.example.com"],
      upstreams: [
        { hostId: "node-1", wireguardIp: "10.100.0.2", port: 18000, weight: 2 },
        { hostId: "node-2", wireguardIp: "100.64.0.5", port: 27999 },
      ],
      healthCheckPath: "/healthz",
      healthCheckIntervalSec: 5,
      healthCheckTimeoutSec: 5,
      acmeControlPlaneUpstreamUrl: "http://10.100.0.1:8088",
      forceHttps: true,
    };
    expect(EdgeRouteUpsertIpcRequestSchema.parse(valid)).toEqual(valid);

    expect(
      EdgeRouteUpsertIpcRequestSchema.safeParse({
        ...valid,
        healthCheckIntervalSec: 3,
        healthCheckTimeoutSec: 4,
      }).success,
    ).toBe(false);
    expect(
      EdgeRouteUpsertIpcRequestSchema.safeParse({
        ...valid,
        acmeControlPlaneUpstreamUrl: null,
      }).success,
    ).toBe(true);
    expect(
      EdgeRouteUpsertIpcRequestSchema.safeParse({
        ...valid,
        upstreams: [{ hostId: "node-1", wireguardIp: "8.8.8.8", port: 18000 }],
      }).success,
    ).toBe(false);
    for (const badPort of [22, 4000, 17999, 28000]) {
      expect(
        EdgeRouteUpsertIpcRequestSchema.safeParse({
          ...valid,
          upstreams: [{ hostId: "node-1", wireguardIp: "10.100.0.2", port: badPort }],
        }).success,
        `port ${badPort} should be rejected`,
      ).toBe(false);
    }
    expect(
      EdgeRouteUpsertIpcRequestSchema.safeParse({ ...valid, extra: true }).success,
    ).toBe(false);
  });

  it("registers HOST_UPSTREAM_PORTS_EXHAUSTED with HTTP 409", () => {
    expect(ERROR_CODES).toContain("HOST_UPSTREAM_PORTS_EXHAUSTED");
    expect(ERROR_CODE_HTTP_STATUS.HOST_UPSTREAM_PORTS_EXHAUSTED).toBe(409);
  });

  it("validates edge route result and ingress ensure schemas", () => {
    expect(
      EdgeRouteUpsertIpcResultSchema.parse({ routeKey: "site_1", changed: true }),
    ).toEqual({ routeKey: "site_1", changed: true });
    expect(
      EdgeRouteRemoveIpcResultSchema.parse({ routeKey: "site_1", removed: false }),
    ).toEqual({ routeKey: "site_1", removed: false });
    expect(
      EdgeRouteListIpcResultSchema.parse({ routeKeys: ["site_1", "app-2"] }),
    ).toEqual({ routeKeys: ["site_1", "app-2"] });

    const ensuredAt = "2026-12-18T20:30:00.000Z";
    expect(
      IngressEnsureIpcResultSchema.parse({
        component: "ingress_proxy",
        status: "running",
        ensuredAt,
      }),
    ).toEqual({
      component: "ingress_proxy",
      status: "running",
      ensuredAt,
    });
    expect(
      IngressEnsureIpcResultSchema.safeParse({
        component: "ingress_proxy",
        status: "running",
        ensuredAt,
        extra: 1,
      }).success,
    ).toBe(false);
  });
});

describe("WireguardReconcile IPC edge upstream firewall extensions", () => {
  it("accepts optional edgeUpstreamAllowedIps and rejects non-private IPs or >256 entries", () => {
    const baseReq = {
      addressCidr: "10.100.0.2/24",
      peers: [{ publicKey: VALID_WG_PUBLIC_KEY, allowedIps: ["10.100.0.1/32"] }],
    };
    expect(
      WireguardReconcileIpcRequestSchema.parse({
        ...baseReq,
        edgeUpstreamAllowedIps: ["10.100.0.1", "100.64.0.5"],
      }).edgeUpstreamAllowedIps,
    ).toEqual(["10.100.0.1", "100.64.0.5"]);

    expect(
      WireguardReconcileIpcRequestSchema.safeParse({
        ...baseReq,
        edgeUpstreamAllowedIps: ["8.8.8.8"],
      }).success,
    ).toBe(false);
    expect(
      WireguardReconcileIpcRequestSchema.safeParse({
        ...baseReq,
        edgeUpstreamAllowedIps: Array.from({ length: 257 }, (_, i) => `10.100.${Math.floor(i / 256)}.${i % 256}`),
      }).success,
    ).toBe(false);
  });

  it("accepts valid edgeFirewallStatus values on WireguardReconcileIpcResultSchema", () => {
    for (const edgeFirewallStatus of [
      "applied",
      "skipped_no_worker_table",
      "skipped_disabled",
    ] as const) {
      expect(
        WireguardReconcileIpcResultSchema.parse({
          interfaceName: "hp-wg0",
          applied: true,
          peerCount: 1,
          activePeerCount: 1,
          status: "applied",
          edgeFirewallStatus,
        }).edgeFirewallStatus,
      ).toBe(edgeFirewallStatus);
    }

    expect(
      WireguardReconcileIpcResultSchema.safeParse({
        interfaceName: "hp-wg0",
        applied: true,
        peerCount: 1,
        activePeerCount: 1,
        status: "applied",
        edgeFirewallStatus: "unknown_status",
      }).success,
    ).toBe(false);
  });
});
