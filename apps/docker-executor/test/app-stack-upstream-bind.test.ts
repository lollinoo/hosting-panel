import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EDGE_UPSTREAM_PORT_MAX, EDGE_UPSTREAM_PORT_MIN, type AppStackUpstreamBind } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppStackEngine,
  appStackPortBindingsMatch,
  assertAppStackPayloadHardening,
  buildAppStackContainerCreatePayload,
  validateAppStackUpstreamBindings,
  type AppStackContainerCreatePayload,
} from "../src/app-stacks/index.js";
import { createAppStackFakeEngine } from "./support/app-stack-fake-engine.js";
import { noRoutes } from "./support/host-routes.js";
import { TEST_ALLOWLIST, V2_CREATE_SECRETS, appStackTestPlan, appStackTestPlanV2 } from "./support/app-stack-plans.js";

const ROOT = "/run/hosting-panel/secrets";
const IMAGE = `registry.test/acme/web@sha256:${"c".repeat(64)}`;
const ID = "stk_0123456789abcdef";
const WEB = `hp_app_${ID}_web`;
const WORKER = `hp_app_${ID}_worker`;
const WG_IP = "10.99.0.2";
const CGNAT_WG_IP = "100.64.0.10";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const webBind = (overrides: Partial<AppStackUpstreamBind> = {}): AppStackUpstreamBind => ({
  componentKey: "web",
  containerPort: 8080,
  wireguardIp: WG_IP,
  publishedPort: EDGE_UPSTREAM_PORT_MIN,
  ...overrides,
});

describe("validateAppStackUpstreamBindings", () => {
  const plan = appStackTestPlan();

  it("returns an empty map when bindings are undefined or empty", () => {
    expect(validateAppStackUpstreamBindings(plan, undefined).size).toBe(0);
    expect(validateAppStackUpstreamBindings(plan, []).size).toBe(0);
  });

  it("accepts valid RFC 1918 and RFC 6598 bindings on ingress boundary ports", () => {
    const bound = webBind({ wireguardIp: CGNAT_WG_IP, publishedPort: EDGE_UPSTREAM_PORT_MAX });
    const result = validateAppStackUpstreamBindings(plan, [bound]);
    expect(result.get("web")).toEqual([bound]);
    expect(result.has("worker")).toBe(false);
  });

  it.each([
    ["0.0.0.0", webBind({ wireguardIp: "0.0.0.0" })],
    ["empty string", webBind({ wireguardIp: "" })],
    ["IPv6 unspecified", webBind({ wireguardIp: "::" })],
    ["loopback", webBind({ wireguardIp: "127.0.0.1" })],
    ["public IPv4", webBind({ wireguardIp: "8.8.8.8" })],
    ["HTTP port 80", webBind({ publishedPort: 80 })],
    ["below range", webBind({ publishedPort: EDGE_UPSTREAM_PORT_MIN - 1 })],
    ["above range", webBind({ publishedPort: EDGE_UPSTREAM_PORT_MAX + 1 })],
    ["fractional port", webBind({ publishedPort: EDGE_UPSTREAM_PORT_MIN + 0.5 })],
    ["non-ingress component", webBind({ componentKey: "worker", containerPort: 8080 })],
    ["non-ingress port on ingress component", webBind({ componentKey: "web", containerPort: 8081 })],
  ])("refuses %s with HOST_POLICY_DENIED", (_label, binding) => {
    expect(() => validateAppStackUpstreamBindings(plan, [binding])).toThrow(
      expect.objectContaining({ code: "HOST_POLICY_DENIED" }),
    );
  });

  it("refuses duplicate component/port and duplicate publishedPort entries", () => {
    expect(() =>
      validateAppStackUpstreamBindings(plan, [
        webBind({ publishedPort: 18000 }),
        webBind({ publishedPort: 18001 }),
      ]),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));

    const twoIngress = appStackTestPlan({
      components: [
        { ...plan.components[0]!, expose: [8080, 8443] },
        plan.components[1]!,
      ],
      ingress: [
        { componentKey: "web", port: 8080 },
        { componentKey: "web", port: 8443 },
      ],
    });
    expect(() =>
      validateAppStackUpstreamBindings(twoIngress, [
        webBind({ containerPort: 8080, publishedPort: 18000 }),
        webBind({ containerPort: 8443, publishedPort: 18000 }),
      ]),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
  });
});

describe("buildAppStackContainerCreatePayload upstream bindings", () => {
  const plan = appStackTestPlan();

  it("emits ExposedPorts and WireGuard-only PortBindings for ingress and omits them for worker", () => {
    const bindings = [webBind({ wireguardIp: WG_IP, publishedPort: 18123 })];
    const webPayload = buildAppStackContainerCreatePayload(plan, "web", {
      secretsRootDir: ROOT,
      upstreamBindings: bindings,
    });
    expect(webPayload.ExposedPorts).toStrictEqual({ "8080/tcp": {} });
    expect(webPayload.HostConfig.PortBindings).toStrictEqual({
      "8080/tcp": [{ HostIp: WG_IP, HostPort: "18123" }],
    });
    expect(() => assertAppStackPayloadHardening(webPayload, { secretsRootDir: ROOT })).not.toThrow();
    expect(() => assertAppStackPayloadHardening(webPayload, { secretsRootDir: ROOT, plan })).not.toThrow();

    const workerPayload = buildAppStackContainerCreatePayload(plan, "worker", {
      secretsRootDir: ROOT,
      upstreamBindings: bindings,
    });
    expect(workerPayload.HostConfig).not.toHaveProperty("PortBindings");
    expect(() => assertAppStackPayloadHardening(workerPayload, { secretsRootDir: ROOT, plan })).not.toThrow();
  });

  it("accepts valid PortBindings on a standard-profile ingress component", () => {
    const planV2 = appStackTestPlanV2();
    const ctxV2 = {
      secretsRootDir: ROOT,
      allowlist: TEST_ALLOWLIST,
      secretContents: Object.fromEntries(V2_CREATE_SECRETS.map((s) => [s.parameterKey, s.content])),
      upstreamBindings: [{ componentKey: "web", containerPort: 80, wireguardIp: CGNAT_WG_IP, publishedPort: 27999 }],
    };
    const webPayload = buildAppStackContainerCreatePayload(planV2, "web", ctxV2);
    expect(webPayload.HostConfig.PortBindings).toStrictEqual({
      "80/tcp": [{ HostIp: CGNAT_WG_IP, HostPort: "27999" }],
    });
    expect(() => assertAppStackPayloadHardening(webPayload, { ...ctxV2, plan: planV2 })).not.toThrow();

    const dbPayload = buildAppStackContainerCreatePayload(planV2, "db", ctxV2);
    expect(dbPayload.HostConfig).not.toHaveProperty("PortBindings");
  });

  it("adds missing ingress containerPort to ExposedPorts when bound", () => {
    const basePlan = appStackTestPlan({
      components: [
        { ...plan.components[0]!, expose: [8080, 8081] },
        plan.components[1]!,
      ],
      ingress: [
        { componentKey: "web", port: 8080 },
        { componentKey: "web", port: 8081 },
      ],
    });
    const planWithUnexposedIngress = {
      ...basePlan,
      components: [
        { ...basePlan.components[0]!, expose: [8080] },
        basePlan.components[1]!,
      ],
    };
    const payload = buildAppStackContainerCreatePayload(planWithUnexposedIngress, "web", {
      secretsRootDir: ROOT,
      upstreamBindings: [
        webBind({ containerPort: 8080, publishedPort: 18000 }),
        webBind({ containerPort: 8081, publishedPort: 18001 }),
      ],
    });
    expect(payload.ExposedPorts).toStrictEqual({ "8080/tcp": {}, "8081/tcp": {} });
    expect(payload.HostConfig.PortBindings).toStrictEqual({
      "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000" }],
      "8081/tcp": [{ HostIp: WG_IP, HostPort: "18001" }],
    });
  });

  it("refuses a binding targeting a non-ingress component when building its payload", () => {
    expect(() =>
      buildAppStackContainerCreatePayload(plan, "worker", {
        secretsRootDir: ROOT,
        upstreamBindings: [webBind({ componentKey: "worker", containerPort: 8080 })],
      }),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
  });
});

describe("assertAppStackPayloadHardening PortBindings checks", () => {
  const plan = appStackTestPlan();
  const baseWeb = buildAppStackContainerCreatePayload(plan, "web", { secretsRootDir: ROOT });
  const baseWorker = buildAppStackContainerCreatePayload(plan, "worker", { secretsRootDir: ROOT });
  const withPortBindings = (portBindings: unknown, base = baseWeb) =>
    ({ ...base, HostConfig: { ...base.HostConfig, PortBindings: portBindings } }) as unknown as AppStackContainerCreatePayload;

  it.each([
    ["0.0.0.0", { "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "18000" }] }],
    ["empty HostIp", { "8080/tcp": [{ HostIp: "", HostPort: "18000" }] }],
    ["IPv6 ::", { "8080/tcp": [{ HostIp: "::", HostPort: "18000" }] }],
    ["127.0.0.1", { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "18000" }] }],
    ["public IP 8.8.8.8", { "8080/tcp": [{ HostIp: "8.8.8.8", HostPort: "18000" }] }],
    ["port 80", { "8080/tcp": [{ HostIp: WG_IP, HostPort: "80" }] }],
    ["port 17999", { "8080/tcp": [{ HostIp: WG_IP, HostPort: "17999" }] }],
    ["port 28000", { "8080/tcp": [{ HostIp: WG_IP, HostPort: "28000" }] }],
    ["non-canonical HostPort", { "8080/tcp": [{ HostIp: WG_IP, HostPort: "018000" }] }],
    ["extra key in binding entry", { "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000", Extra: "x" }] }],
    ["missing HostIp", { "8080/tcp": [{ HostPort: "18000" }] }],
    ["missing HostPort", { "8080/tcp": [{ HostIp: WG_IP }] }],
    ["empty entry array", { "8080/tcp": [] }],
    ["udp container port", { "8080/udp": [{ HostIp: WG_IP, HostPort: "18000" }] }],
    ["out-of-range container port", { "65536/tcp": [{ HostIp: WG_IP, HostPort: "18000" }] }],
    ["null PortBindings", null],
    ["array PortBindings", []],
    ["undefined PortBindings property", undefined],
  ])("refuses %s", (_label, portBindings) => {
    expect(() => assertAppStackPayloadHardening(withPortBindings(portBindings), { secretsRootDir: ROOT })).toThrow(
      expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the PortBindings rule" }),
    );
  });

  it("with plan refuses PortBindings on a non-ingress component or non-ingress port", () => {
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings({ "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000" }] }, baseWorker),
        { secretsRootDir: ROOT, plan },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings({ "9090/tcp": [{ HostIp: WG_IP, HostPort: "18000" }] }, baseWeb),
        { secretsRootDir: ROOT, plan },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
  });

  it("enforces standalone PortBindings rules even when plan is omitted", () => {
    const dualExposedWeb = {
      ...baseWeb,
      ExposedPorts: { "8080/tcp": {}, "8443/tcp": {} },
    };
    // 1. onEdge must be true even without plan (non-ingress HostConfig forbids PortBindings)
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings({ "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000" }] }, baseWorker),
        { secretsRootDir: ROOT },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the HostConfig keys rule" }));
    // 2. empty PortBindings object rejected
    expect(() =>
      assertAppStackPayloadHardening(withPortBindings({}), { secretsRootDir: ROOT }),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the PortBindings rule" }));
    // 3. multiple entries for one container port rejected
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings({
          "8080/tcp": [
            { HostIp: WG_IP, HostPort: "18000" },
            { HostIp: CGNAT_WG_IP, HostPort: "18001" },
          ],
        }),
        { secretsRootDir: ROOT },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the PortBindings rule" }));
    // 4. duplicate HostPort across container ports rejected
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings(
          {
            "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000" }],
            "8443/tcp": [{ HostIp: CGNAT_WG_IP, HostPort: "18000" }],
          },
          dualExposedWeb,
        ),
        { secretsRootDir: ROOT },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the PortBindings rule" }));
    // 5. bound container port must be declared in ExposedPorts
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings({ "8443/tcp": [{ HostIp: WG_IP, HostPort: "18000" }] }, baseWeb),
        { secretsRootDir: ROOT },
      ),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED", message: "The application container body breaks the PortBindings rule" }));
    // Valid standalone dual-port binding passes
    expect(() =>
      assertAppStackPayloadHardening(
        withPortBindings(
          {
            "8080/tcp": [{ HostIp: WG_IP, HostPort: "18000" }],
            "8443/tcp": [{ HostIp: CGNAT_WG_IP, HostPort: "18001" }],
          },
          dualExposedWeb,
        ),
        { secretsRootDir: ROOT },
      ),
    ).not.toThrow();
  });
});

describe("appStackPortBindingsMatch", () => {
  const expected = [webBind({ wireguardIp: WG_IP, publishedPort: 18500 })];

  it("matches absent/empty bindings when none are expected and rejects stale ones", () => {
    expect(appStackPortBindingsMatch(undefined, undefined)).toBe(true);
    expect(appStackPortBindingsMatch(null, [])).toBe(true);
    expect(appStackPortBindingsMatch({}, [])).toBe(true);
    expect(appStackPortBindingsMatch({ "8080/tcp": [{ HostIp: WG_IP, HostPort: "18500" }] }, [])).toBe(false);
  });

  it("matches exact WireGuard bindings and detects drift", () => {
    expect(appStackPortBindingsMatch({ "8080/tcp": [{ HostIp: WG_IP, HostPort: "18500" }] }, expected)).toBe(true);
    expect(appStackPortBindingsMatch(undefined, expected)).toBe(false);
    expect(appStackPortBindingsMatch({ "8080/tcp": [{ HostIp: WG_IP, HostPort: "18501" }] }, expected)).toBe(false);
    expect(appStackPortBindingsMatch({ "8080/tcp": [{ HostIp: CGNAT_WG_IP, HostPort: "18500" }] }, expected)).toBe(false);
    expect(
      appStackPortBindingsMatch(
        {
          "8080/tcp": [{ HostIp: WG_IP, HostPort: "18500" }],
          "8443/tcp": [{ HostIp: WG_IP, HostPort: "18501" }],
        },
        expected,
      ),
    ).toBe(false);
    expect(
      appStackPortBindingsMatch(
        {
          "8080/tcp": [
            { HostIp: WG_IP, HostPort: "18500" },
            { HostIp: CGNAT_WG_IP, HostPort: "18501" },
          ],
        },
        expected,
      ),
    ).toBe(false);
  });
});

describe("AppStackEngine.createAppStackComponents upstreamBindings", () => {
  async function setupEngine() {
    const fake = createAppStackFakeEngine();
    const portBindingsById = new Map<string, unknown>();
    const request: typeof fake.request = async (method, endpointPath, body, options) => {
      const res = await fake.request(method, endpointPath, body, options);
      if (method === "POST" && endpointPath.startsWith("/containers/create?") && res.statusCode === 201) {
        const created = JSON.parse(res.body.toString("utf8")) as { Id: string };
        const host = (body as { HostConfig?: { PortBindings?: unknown } } | undefined)?.HostConfig;
        if (host && Object.hasOwn(host, "PortBindings")) {
          portBindingsById.set(created.Id, host.PortBindings);
        }
      }
      if (method === "GET" && /^\/containers\/[^/]+\/json$/.test(endpointPath) && res.statusCode === 200) {
        const inspect = JSON.parse(res.body.toString("utf8")) as { Id: string; HostConfig?: Record<string, unknown> };
        if (portBindingsById.has(inspect.Id)) {
          const next = {
            ...inspect,
            HostConfig: { ...(inspect.HostConfig ?? {}), PortBindings: portBindingsById.get(inspect.Id) },
          };
          return { statusCode: 200, body: Buffer.from(JSON.stringify(next)) };
        }
      }
      return res;
    };
    const root = await mkdtemp(path.join(os.tmpdir(), "hp-app-upstream-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const engine = new AppStackEngine({
      request: vi.fn(request),
      hostRoutes: noRoutes,
      secretsRootDir: root,
      pullMissingImages: true,
      allowlist: TEST_ALLOWLIST,
      routes: {
        write: vi.fn(async () => ({ changed: false, hostnames: [] })),
        remove: vi.fn(async () => false),
        read: vi.fn(async () => []),
      },
      proxy: { containerName: "hp_ingress_proxy_test", ensure: vi.fn(async () => undefined) },
      readLogs: vi.fn(async () => []),
      now: () => new Date("2026-12-18T20:00:00.000Z"),
    });
    return { fake, root, engine };
  }

  it("passes PortBindings only for ingress components to Docker /containers/create", async () => {
    const { fake, engine } = await setupEngine();
    const plan = appStackTestPlan();
    fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await engine.prepareAppStack({ plan });
    fake.log.length = 0;

    await engine.createAppStackComponents({
      plan,
      upstreamBindings: [webBind({ wireguardIp: WG_IP, publishedPort: 18500 })],
    });

    const webBody = fake.bodies.get(`POST /containers/create?name=${WEB}`)?.[0] as AppStackContainerCreatePayload;
    const workerBody = fake.bodies.get(`POST /containers/create?name=${WORKER}`)?.[0] as AppStackContainerCreatePayload;
    expect(webBody.ExposedPorts).toStrictEqual({ "8080/tcp": {} });
    expect(webBody.HostConfig.PortBindings).toStrictEqual({
      "8080/tcp": [{ HostIp: WG_IP, HostPort: "18500" }],
    });
    expect(workerBody.HostConfig).not.toHaveProperty("PortBindings");
  });

  it("returns unchanged when PortBindings match and replaces when upstreamBindings are added, changed, or cleared", async () => {
    const { fake, engine } = await setupEngine();
    const plan = appStackTestPlan();
    fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await engine.prepareAppStack({ plan });

    // Initial create without upstream bindings.
    const initial = await engine.createAppStackComponents({ plan });
    expect(initial.components).toEqual([
      { componentKey: "web", outcome: "created" },
      { componentKey: "worker", outcome: "created" },
    ]);

    // Adding upstreamBindings recreates only the ingress component despite identical plan hash/labels.
    const firstBinding = [webBind({ wireguardIp: WG_IP, publishedPort: 18500 })];
    const added = await engine.createAppStackComponents({ plan, upstreamBindings: firstBinding });
    expect(added.components).toEqual([
      { componentKey: "web", outcome: "replaced" },
      { componentKey: "worker", outcome: "unchanged" },
    ]);

    // Re-running with matching PortBindings returns unchanged for both.
    const same = await engine.createAppStackComponents({ plan, upstreamBindings: firstBinding });
    expect(same.components).toEqual([
      { componentKey: "web", outcome: "unchanged" },
      { componentKey: "worker", outcome: "unchanged" },
    ]);

    // Changing publishedPort recreates only web with the new PortBindings.
    const updatedBinding = [webBind({ wireguardIp: CGNAT_WG_IP, publishedPort: 18501 })];
    const changed = await engine.createAppStackComponents({ plan, upstreamBindings: updatedBinding });
    expect(changed.components).toEqual([
      { componentKey: "web", outcome: "replaced" },
      { componentKey: "worker", outcome: "unchanged" },
    ]);
    const webCreates = fake.bodies.get(`POST /containers/create?name=${WEB}`) as AppStackContainerCreatePayload[];
    expect(webCreates.at(-1)?.HostConfig.PortBindings).toStrictEqual({
      "8080/tcp": [{ HostIp: CGNAT_WG_IP, HostPort: "18501" }],
    });

    // Clearing upstreamBindings recreates web to remove stale PortBindings.
    const cleared = await engine.createAppStackComponents({ plan });
    expect(cleared.components).toEqual([
      { componentKey: "web", outcome: "replaced" },
      { componentKey: "worker", outcome: "unchanged" },
    ]);
    const webCreatesAfterClear = fake.bodies.get(`POST /containers/create?name=${WEB}`) as AppStackContainerCreatePayload[];
    expect(webCreatesAfterClear.at(-1)?.HostConfig).not.toHaveProperty("PortBindings");
  });

  it.each([
    ["0.0.0.0 bind", [webBind({ wireguardIp: "0.0.0.0" })]],
    ["reserved port violation", [webBind({ publishedPort: 80 })]],
    ["non-ingress component", [webBind({ componentKey: "worker", containerPort: 8080 })]],
    ["duplicate component/port", [webBind({ publishedPort: 18000 }), webBind({ publishedPort: 18001 })]],
  ])("refuses %s before making any Docker request", async (_label, upstreamBindings) => {
    const { fake, engine } = await setupEngine();
    const plan = appStackTestPlan();

    await expect(engine.createAppStackComponents({ plan, upstreamBindings })).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
      beforeChange: true,
    });
    expect(fake.log).toEqual([]);
  });
});
