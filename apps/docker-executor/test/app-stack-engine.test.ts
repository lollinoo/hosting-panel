import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppStackStatusIpcResultSchema, AppStackWritableSizesIpcResultSchema, type AppStackRouteWire, type ApprovedStackPlan } from "@hosting-panel/contracts";
import type { ServiceLogLine } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_STACK_CONTAINER_BODY_VERSION,
  APP_STACK_LABELS,
  APP_STACK_PULL_ENGINE_TIMEOUT_MS,
  AppStackEngine,
  appStackNetworkLabels,
  appStackVolumeLabels,
  buildAppStackContainerCreatePayload,
  writeAppStackComponentSecrets,
  type AppStackHealthExecCheck,
  type AppStackHealthProbe,
} from "../src/app-stacks/index.js";
import { AppStackFileOps } from "../src/app-stack-file-ops.js";
import { LOG_READ_MAX_BYTES } from "../src/docker-logs.js";
import type { HostRouteReader } from "../src/host-routes.js";
import type { AppStackRouteEntry } from "../src/traefik-config.js";
import { createAppStackFakeEngine, type FakeHostConfig } from "./support/app-stack-fake-engine.js";
import { noRoutes, routesOf } from "./support/host-routes.js";
import { POOL_OVERLAP_MESSAGE } from "./support/ipam.js";
import { TEST_ALLOWLIST, V2_CREATE_SECRETS, appStackTestPlan, appStackTestPlanV2, rehash, v2SecretEntry } from "./support/app-stack-plans.js";

const ID = "stk_0123456789abcdef";
const ORG = "org_acme";
const IMAGE = `registry.test/acme/web@sha256:${"c".repeat(64)}`;
const enc = encodeURIComponent;
const NET = `hp_appnet_${ID}`;
const EDGE = `hp_appedge_${ID}`;
const VOL = `hp_appvol_${ID}_data`;
const WEB = `hp_app_${ID}_web`;
const WORKER = `hp_app_${ID}_worker`;
const PROXY = "hp_ingress_proxy_test";
const SECRET = "s3cret-value-42";
const SECRETS = [{ parameterKey: "shared_key", version: 1, content: SECRET }];
const REF = { stackId: ID, organizationId: ORG };
const HOST = { hostname: "shop.example.org", tls: true, httpsRedirect: true, redirectTo: null };
const ROUTES: AppStackRouteWire[] = [{ componentKey: "web", internalPort: 8080, hosts: [HOST] }];
/** The list of the application's backup job containers that start, restart, create and remove read first (ADR-0038 K4). */
const JOB_LIST = `GET /containers/json?all=true&filters=${enc(JSON.stringify({ label: [`io.hostingpanel.app_backup_of=${ID}`] }))}`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const mutations = (log: readonly string[]) => log.filter((line) => !line.startsWith("GET "));

async function setup(
  options: {
    pullMissingImages?: boolean;
    secretsRootDir?: string;
    probe?: AppStackHealthProbe;
    healthExec?: AppStackHealthExecCheck;
    hostRoutes?: HostRouteReader;
  } = {},
) {
  const fake = createAppStackFakeEngine();
  const root = await mkdtemp(path.join(os.tmpdir(), "hp-app-engine-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const stored = new Map<string, AppStackRouteEntry[]>();
  const routes = {
    write: vi.fn(async (stackId: string, entries: readonly AppStackRouteEntry[]) => {
      fake.log.push("ROUTES write");
      const active = entries.filter((entry) => entry.hosts.length > 0);
      const before = JSON.stringify(stored.get(stackId) ?? []);
      if (active.length === 0) stored.delete(stackId);
      else stored.set(stackId, [...active]);
      const hostnames = active.flatMap((entry) => entry.hosts.map((h) => h.hostname)).sort();
      return { changed: before !== JSON.stringify(stored.get(stackId) ?? []), hostnames };
    }),
    remove: vi.fn(async (stackId: string) => {
      fake.log.push("ROUTES remove");
      return stored.delete(stackId);
    }),
    read: vi.fn(async (stackId: string) => stored.get(stackId) ?? []),
  };
  const proxy = { containerName: PROXY, ensure: vi.fn(async () => void fake.log.push("PROXY ensure")) };
  const logLines: ServiceLogLine[] = [];
  const readLogs = vi.fn(async () => logLines);
  const probe = vi.fn<AppStackHealthProbe>(options.probe ?? (async () => "passed"));
  const healthExec = vi.fn<AppStackHealthExecCheck>(options.healthExec ?? (async () => "passed"));
  const request = vi.fn(fake.request);
  // No route of the machine that runs the test is read: the subnets below are the ones the range gives to an empty host.
  const hostRoutes = options.hostRoutes ?? noRoutes;
  const engine = new AppStackEngine({
    request,
    hostRoutes,
    secretsRootDir: options.secretsRootDir ?? root,
    pullMissingImages: options.pullMissingImages ?? true,
    allowlist: TEST_ALLOWLIST,
    routes,
    proxy,
    readLogs,
    probe,
    ...(options.healthExec ? { healthExec } : {}),
    now: () => new Date("2026-11-22T03:00:00.000Z"),
  });
  fake.images.set("traefik:test", { repoDigests: [] });
  await fake.request("POST", `/containers/create?name=${PROXY}`, { Image: "traefik:test" });
  fake.log.length = 0;
  fake.bodies.clear();
  return { fake, root, routes, stored, proxy, readLogs, logLines, probe, healthExec, request, engine, hostRoutes };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function prepared(h: Harness, plan = appStackTestPlan()) {
  h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
  await h.engine.prepareAppStack({ plan });
  await h.engine.createAppStackComponents({ plan });
  h.fake.log.length = 0;
}

async function deployed(h: Harness, plan = appStackTestPlan()) {
  await prepared(h, plan);
  await h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
  await h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS });
  h.fake.log.length = 0;
}

const idOf = (h: Harness, name: string) => h.fake.containers.get(name)?.Id ?? "missing";
const secretDir = (h: Harness, key: string) => path.join(h.root, `app_${ID}__${key}`);
const exists = (file: string) => stat(file).then(() => true, () => false);

async function foreignContainer(h: Harness, name: string, labels: Record<string, string> = {}, extra: object = {}) {
  await h.fake.request("POST", `/containers/create?name=${name}`, { Image: "traefik:test", Labels: labels, ...extra });
  h.fake.log.length = 0;
}

/** Makes a container look built by an older release: no body version label, or another value (#96). */
function olderBody(h: Harness, name: string, version?: string) {
  const container = h.fake.containers.get(name);
  if (container === undefined) throw new Error(`no container ${name}`);
  const labels = Object.entries(container.Labels).filter(([key]) => key !== APP_STACK_LABELS.bodyVersion);
  container.Labels = Object.fromEntries(version === undefined ? labels : [...labels, [APP_STACK_LABELS.bodyVersion, version]]);
}

function withWorkerEnv(value: string): ApprovedStackPlan {
  const plan = appStackTestPlan();
  return rehash({
    ...plan,
    components: plan.components.map((c) => (c.key === "worker" ? { ...c, environment: [{ name: "WEB_HOST", value }] } : c)),
  });
}

describe("plan refusals reach no Engine request", () => {
  const plan = appStackTestPlan();
  const tampered = { ...plan, components: plan.components.map((c) => ({ ...c, environment: [] })) };
  const invalid = { ...plan, components: plan.components.map((c) => ({ ...c, resources: { ...c.resources, cpuMilli: 16_001 } })) };
  const calls = (engine: AppStackEngine, p: ApprovedStackPlan) => [
    () => engine.pullAppStackImage({ plan: p, image: IMAGE }),
    () => engine.prepareAppStack({ plan: p }),
    () => engine.createAppStackComponents({ plan: p }),
    () => engine.startAppStackComponent({ plan: p, componentKey: "web", secretFileContents: [] }),
    () => engine.restartAppStackComponent({ plan: p, componentKey: "web", secretFileContents: [] }),
    () => engine.publishAppStackRoutes({ plan: p, routes: ROUTES }),
    () => engine.removeAppStackComponents({ plan: p, componentKeys: ["web"] }),
  ];

  it.each([
    ["tampered", tampered, "STACK_PLAN_HASH_MISMATCH", "HOST_POLICY_DENIED", "The application plan does not match its hash"],
    ["invalid", invalid, "STACK_PLAN_INVALID", "VALIDATION_ERROR", "The application plan is invalid at components.0.resources.cpuMilli"],
  ])("%s plan", async (_name, bad, reason, code, message) => {
    const h = await setup();
    for (const call of calls(h.engine, bad as ApprovedStackPlan)) {
      await expect(call()).rejects.toMatchObject({ reason, code, message });
    }
    expect(h.fake.log).toEqual([]);
  });

  it("a plan image that is not allowlisted", async () => {
    const h = await setup();
    const strict = new AppStackEngine({ ...h, request: h.fake.request, secretsRootDir: h.root, pullMissingImages: true, allowlist: [] });
    for (const call of calls(strict, plan)) {
      await expect(call()).rejects.toMatchObject({ reason: "STACK_IMAGE_NOT_ALLOWED", code: "HOST_POLICY_DENIED" });
    }
    expect(h.fake.log).toEqual([]);
  });
});

describe("pullAppStackImage (5.8)", () => {
  const plan = appStackTestPlan();
  const inspect = `GET /images/${enc(IMAGE)}/json`;
  const pull = `POST /images/create?fromImage=${enc(IMAGE)}`;

  it("a present image with its digest is not pulled", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).resolves.toEqual({ image: IMAGE, pulled: false });
    expect(h.fake.log).toEqual([inspect]);
  });

  it("refuses an image outside the plan with no request", async () => {
    const h = await setup();
    const other = `registry.test/acme/web@sha256:${"d".repeat(64)}`;
    await expect(h.engine.pullAppStackImage({ plan, image: other })).rejects.toMatchObject({
      reason: "STACK_PLAN_INVALID",
      message: "The image is not part of the plan",
    });
    expect(h.fake.log).toEqual([]);
  });

  it("pulls a missing image by digest, then verifies it", async () => {
    const h = await setup();
    h.fake.pullable.add(IMAGE);
    await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).resolves.toEqual({ image: IMAGE, pulled: true });
    expect(h.fake.log).toEqual([inspect, pull, inspect]);
    // The idle limit alone never ends a pull that keeps sending progress: the total limit does (issue #97).
    expect(h.request).toHaveBeenCalledWith("POST", `/images/create?fromImage=${enc(IMAGE)}`, undefined, {
      timeoutMs: APP_STACK_PULL_ENGINE_TIMEOUT_MS,
      totalTimeoutMs: APP_STACK_PULL_ENGINE_TIMEOUT_MS,
    });
    expect(APP_STACK_PULL_ENGINE_TIMEOUT_MS).toBe(240_000);
  });

  it("never pulls when pullMissingImages is false", async () => {
    const h = await setup({ pullMissingImages: false });
    h.fake.pullable.add(IMAGE);
    await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).rejects.toMatchObject({
      reason: "STACK_IMAGE_MISSING",
      code: "NOT_FOUND",
      message: "The image is not available on this server",
    });
    expect(h.fake.log).toEqual([inspect]);
  });

  it.each([
    ["an error line in the 200 stream", (h: Harness) => void h],
    ["a pull HTTP 500", (h: Harness) => (h.fake.pullable.add(IMAGE), h.fake.failNext(/^POST \/images\/create/, 500))],
    [
      "an inspect failure after the pull",
      (h: Harness) => (h.fake.pullable.add(IMAGE), h.fake.failNext(/^GET \/images/, 404), h.fake.failNext(/^GET \/images/, 500)),
    ],
  ])("%s is STACK_IMAGE_PULL_FAILED", async (_name, arrange) => {
    const h = await setup();
    arrange(h);
    const err = await h.engine.pullAppStackImage({ plan, image: IMAGE }).catch((e: Error) => e);
    expect(err).toMatchObject({
      reason: "STACK_IMAGE_PULL_FAILED",
      code: "DOCKER_ENGINE_UNAVAILABLE",
      message: "Could not download the software of the application",
    });
    expect(String(err)).not.toContain("manifest");
  });

  it("refuses a local image whose RepoDigests do not hold the digest and leaves it", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [`registry.test/acme/web@sha256:${"d".repeat(64)}`] });
    await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).rejects.toMatchObject({
      reason: "STACK_IMAGE_DIGEST_MISMATCH",
      code: "HOST_POLICY_DENIED",
    });
    expect(mutations(h.fake.log)).toEqual([]);
    expect(h.fake.images.has(IMAGE)).toBe(true);
  });

  it("an unexpected inspect status is a plain engine error", async () => {
    const h = await setup();
    h.fake.failNext(/^GET \/images/, 500);
    const err = await h.engine.pullAppStackImage({ plan, image: IMAGE }).catch((e: Error & { reason?: string }) => e);
    expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: expect.stringContaining("(HTTP 500)") });
    expect(err).not.toHaveProperty("reason");
  });

  // #98: a folder an image declares (VOLUME) gets a hidden writable volume from Docker at create unless a mount sits at
  // exactly that folder. The image step is the last one before anything changes, so it refuses.
  describe("a folder the image declares (#98)", () => {
    const mountAt = (containerPath: string) => [{ volumeKey: "data", containerPath, readOnly: false }];
    /** The test plan with both components, on the one image, mounting the volume at `containerPath`. */
    const bothMountAt = (containerPath: string) =>
      appStackTestPlan({ components: appStackTestPlan().components.map((c) => ({ ...c, volumes: mountAt(containerPath) })) });
    /** The test plan with the web component alone, which mounts nothing. */
    const webAlone = () => appStackTestPlan({ components: appStackTestPlan().components.filter((c) => c.key === "web"), volumes: [] });
    const declare = (h: Harness, volumes: unknown) => {
      h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
      h.fake.declaredVolumes.set(IMAGE, volumes);
    };
    const uncovered = (folder: string, owner: string) => ({
      reason: "STACK_IMAGE_VOLUME_UNCOVERED",
      code: "HOST_POLICY_DENIED",
      message: `The image of component ${owner} declares the folder ${folder} and no volume of the component is mounted at exactly that folder`,
    });

    it("refuses a declared folder that no mount covers, and creates and removes nothing", async () => {
      const h = await setup();
      declare(h, { "/data": {} });
      await expect(h.engine.pullAppStackImage({ plan: webAlone(), image: IMAGE })).rejects.toMatchObject(uncovered("/data", "web"));
      expect(h.fake.log).toEqual([inspect]);
      expect([...h.fake.containers.keys()]).toEqual([PROXY]);
      expect(h.fake.networks.size).toBe(0);
      expect(h.fake.volumes.size).toBe(0);
    });

    it("refuses after a pull too, and keeps the downloaded image", async () => {
      const h = await setup();
      h.fake.pullable.add(IMAGE);
      h.fake.declaredVolumes.set(IMAGE, { "/data": {} });
      await expect(h.engine.pullAppStackImage({ plan: webAlone(), image: IMAGE })).rejects.toMatchObject(uncovered("/data", "web"));
      expect(h.fake.log).toEqual([inspect, pull, inspect]);
      expect(h.fake.images.has(IMAGE)).toBe(true);
      expect(h.fake.volumes.size).toBe(0);
    });

    it("names the component that mounts nothing when another component of the same image does mount it", async () => {
      const h = await setup();
      declare(h, { "/data": {} });
      // The worker mounts the volume at /data, the web component does not.
      await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).rejects.toMatchObject(uncovered("/data", "web"));
      expect(mutations(h.fake.log)).toEqual([]);
    });

    it.each([
      ["/data", "/data"],
      ["/data/", "/data"],
      ["/data/./", "/data"],
      ["//data", "/data"],
      ["/data//", "/data"],
    ])("passes a declared folder %s that every component mounts at %s", async (declared, mount) => {
      const h = await setup();
      declare(h, { [declared]: {} });
      await expect(h.engine.pullAppStackImage({ plan: bothMountAt(mount), image: IMAGE })).resolves.toEqual({ image: IMAGE, pulled: false });
      expect(h.fake.log).toEqual([inspect]);
    });

    it.each([
      ["a mount at the parent folder", "/srv/data", "/srv"],
      ["a mount inside the folder", "/srv", "/srv/data"],
      ["a mount at a sibling", "/data", "/data2"],
    ])("refuses a declared folder with %s", async (_name, declared, mount) => {
      const h = await setup();
      declare(h, { [declared]: {} });
      await expect(h.engine.pullAppStackImage({ plan: bothMountAt(mount), image: IMAGE })).rejects.toMatchObject(uncovered(declared, "web"));
      expect(mutations(h.fake.log)).toEqual([]);
    });

    it("refuses when one of two declared folders is not covered, and names that one", async () => {
      const h = await setup();
      declare(h, { "/data": {}, "/cache": {} });
      await expect(h.engine.pullAppStackImage({ plan: bothMountAt("/data"), image: IMAGE })).rejects.toMatchObject(uncovered("/cache", "web"));
    });

    it.each([
      ["null", null],
      ["an empty map", {}],
      ["no Volumes key", undefined],
    ])("passes an image whose Config.Volumes is %s", async (_name, volumes) => {
      const h = await setup();
      declare(h, volumes);
      await expect(h.engine.pullAppStackImage({ plan, image: IMAGE })).resolves.toEqual({ image: IMAGE, pulled: false });
      expect(h.fake.log).toEqual([inspect]);
    });

    it("does not copy a folder name that is not a plain path into the message", async () => {
      const h = await setup();
      declare(h, { "/da ta\u0007<x>": {} });
      const err = await h.engine.pullAppStackImage({ plan: webAlone(), image: IMAGE }).catch((e: Error) => e);
      expect(err).toMatchObject({ reason: "STACK_IMAGE_VOLUME_UNCOVERED", code: "HOST_POLICY_DENIED" });
      expect(String(err)).not.toContain("da ta");
      expect(String(err)).not.toContain("\u0007");
      expect((err as Error).message).toBe(
        "The image of component web declares a folder with an unusual name and no volume of the component is mounted at exactly that folder",
      );
    });

    it.each([
      ["a list", ["/data"]],
      ["a string", "/data"],
    ])("treats Config.Volumes that is %s as malformed data, not as no folder", async (_name, volumes) => {
      const h = await setup();
      declare(h, volumes);
      const err = await h.engine.pullAppStackImage({ plan: webAlone(), image: IMAGE }).catch((e: Error & { reason?: string }) => e);
      expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "The container engine answered with malformed data" });
      expect(err).not.toHaveProperty("reason");
    });

    it("checks the digest first: a mismatching image is refused for its digest, not for its folders", async () => {
      const h = await setup();
      h.fake.images.set(IMAGE, { repoDigests: [`registry.test/acme/web@sha256:${"d".repeat(64)}`] });
      h.fake.declaredVolumes.set(IMAGE, { "/data": {} });
      await expect(h.engine.pullAppStackImage({ plan: webAlone(), image: IMAGE })).rejects.toMatchObject({ reason: "STACK_IMAGE_DIGEST_MISMATCH" });
    });
  });
});

describe("prepareAppStack (5.9)", () => {
  const plan = appStackTestPlan();

  it("creates both bridges and the volume with owner labels, then re-runs as a no-op", async () => {
    const h = await setup();
    await expect(h.engine.prepareAppStack({ plan })).resolves.toEqual({
      networks: [
        { role: "app_internal", created: true },
        { role: "app_edge", created: true },
      ],
      volumes: [{ volumeKey: "data", created: true }],
    });
    // Each bridge names its subnet, from the platform range (ADR-0044): a /27 inside, a /28 for the edge.
    expect(h.fake.bodies.get("POST /networks/create")).toEqual([
      {
        Name: NET,
        Driver: "bridge",
        Internal: true,
        CheckDuplicate: true,
        Labels: appStackNetworkLabels(plan, "app_internal"),
        IPAM: { Config: [{ Subnet: "172.16.0.0/27" }] },
      },
      {
        Name: EDGE,
        Driver: "bridge",
        Internal: false,
        CheckDuplicate: true,
        Labels: appStackNetworkLabels(plan, "app_edge"),
        IPAM: { Config: [{ Subnet: "172.16.0.32/28" }] },
      },
    ]);
    expect(h.fake.bodies.get("POST /volumes/create")).toEqual([
      { Name: VOL, Driver: "local", Labels: appStackVolumeLabels(plan, "data") },
    ]);
    h.fake.log.length = 0;
    await expect(h.engine.prepareAppStack({ plan })).resolves.toEqual({
      networks: [
        { role: "app_internal", created: false },
        { role: "app_edge", created: false },
      ],
      volumes: [{ volumeKey: "data", created: false }],
    });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("gives the next application the next blocks and keeps the subnets of networks that exist", async () => {
    const h = await setup();
    await h.fake.request("POST", "/networks/create", { Name: "hp_other_net", Driver: "bridge", IPAM: { Config: [{ Subnet: "172.16.0.0/28" }] } });
    await h.engine.prepareAppStack({ plan });
    const other = appStackTestPlan({ stackId: "stk_fedcba9876543210" });
    await h.engine.prepareAppStack({ plan: other });
    const subnet = (name: string) => h.fake.networks.get(name)?.IPAM?.Config?.[0]?.Subnet;
    expect([subnet(NET), subnet(EDGE), subnet("hp_appnet_stk_fedcba9876543210"), subnet("hp_appedge_stk_fedcba9876543210")]).toEqual([
      "172.16.0.32/27",
      "172.16.0.16/28",
      "172.16.0.64/27",
      "172.16.0.96/28",
    ]);
    // A re-run finds both networks and creates nothing, even one that was made before subnets were named.
    const own = h.fake.networks.get(NET);
    if (own) own.IPAM = { Config: [{ Subnet: "172.18.0.0/16" }] };
    h.fake.log.length = 0;
    await expect(h.engine.prepareAppStack({ plan })).resolves.toMatchObject({ networks: [{ created: false }, { created: false }] });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("tries the next block when the engine answers that the pool overlaps", async () => {
    const h = await setup();
    h.fake.failNext(/^POST \/networks\/create/, 403, JSON.stringify({ message: POOL_OVERLAP_MESSAGE }));
    await h.engine.prepareAppStack({ plan });
    expect(h.fake.bodies.get("POST /networks/create")?.map((b) => (b as { IPAM: { Config: Array<{ Subnet: string }> } }).IPAM.Config[0]?.Subnet)).toEqual([
      "172.16.0.0/27",
      "172.16.0.32/27",
      "172.16.0.0/28",
    ]);
  });

  it("skips the blocks that a route of the host overlaps (a VPN or a LAN inside the range)", async () => {
    const h = await setup({ hostRoutes: routesOf("172.16.0.0/27", "172.16.0.40/32") });
    await h.engine.prepareAppStack({ plan });
    const subnet = (name: string) => h.fake.networks.get(name)?.IPAM?.Config?.[0]?.Subnet;
    expect([subnet(NET), subnet(EDGE)]).toEqual(["172.16.0.64/27", "172.16.0.48/28"]);
  });

  it("creates the networks with no subnet, for Docker to pick, when a route of the host covers the platform range", async () => {
    const h = await setup({ hostRoutes: routesOf("172.16.0.0/12") });
    await expect(h.engine.prepareAppStack({ plan })).resolves.toMatchObject({ networks: [{ created: true }, { created: true }] });
    const posted = h.fake.bodies.get("POST /networks/create") ?? [];
    expect(posted).toHaveLength(2);
    for (const create of posted) expect("IPAM" in (create as object)).toBe(false);
    expect(h.fake.networks.get(NET)?.IPAM).toBeUndefined();
    expect(h.fake.networks.get(EDGE)?.IPAM).toBeUndefined();
  });

  it("refuses with its own reason, not as an engine failure, when the platform range has no free block", async () => {
    const h = await setup();
    await h.fake.request("POST", "/networks/create", { Name: "hp_wide_net", Driver: "bridge", IPAM: { Config: [{ Subnet: "172.16.0.0/16" }] } });
    h.fake.log.length = 0;
    const err = await h.engine.prepareAppStack({ plan }).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("an engine failure of the create is still an engine failure, whatever the range holds", async () => {
    const h = await setup();
    h.fake.failNext(/^POST \/networks\/create/, 500);
    await expect(h.engine.prepareAppStack({ plan })).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(h.fake.bodies.get("POST /networks/create")).toHaveLength(1);
  });

  it("creates no edge network without ingress", async () => {
    const h = await setup();
    const result = await h.engine.prepareAppStack({ plan: appStackTestPlan({ ingress: [] }) });
    expect(result.networks).toEqual([{ role: "app_internal", created: true }]);
    expect(h.fake.networks.has(EDGE)).toBe(false);
  });

  it.each([
    ["a foreign network with the derived name", { Name: NET, Driver: "bridge", Internal: true }],
    [
      "an own network with a bridge name option",
      { Name: NET, Driver: "bridge", Internal: true, Labels: appStackNetworkLabels(plan, "app_internal"), Options: { "com.docker.network.bridge.name": "br-x" } },
    ],
    ["an own network that is not internal", { Name: NET, Driver: "bridge", Internal: false, Labels: appStackNetworkLabels(plan, "app_internal") }],
    ["another organisation's network", { Name: NET, Driver: "bridge", Internal: true, Labels: appStackNetworkLabels({ ...plan, organizationId: "org_other" }, "app_internal") }],
  ])("refuses %s and creates nothing", async (_name, network) => {
    const h = await setup();
    await h.fake.request("POST", "/networks/create", network);
    h.fake.log.length = 0;
    await expect(h.engine.prepareAppStack({ plan })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT", code: "HOST_POLICY_DENIED" });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it.each([
    ["a foreign volume", { Name: VOL, Driver: "local" }],
    ["an own volume of another key", { Name: VOL, Driver: "local", Labels: appStackVolumeLabels(plan, "other") }],
    ["an own volume of another driver", { Name: VOL, Driver: "nfs", Labels: appStackVolumeLabels(plan, "data") }],
  ])("refuses %s", async (_name, volume) => {
    const h = await setup();
    await h.fake.request("POST", "/volumes/create", volume);
    await expect(h.engine.prepareAppStack({ plan })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(h.fake.bodies.get("POST /volumes/create")).toHaveLength(1);
  });

  it("a 409 on network create re-inspects once (race won by an own create)", async () => {
    const h = await setup();
    await h.fake.request("POST", "/networks/create", { Name: NET, Driver: "bridge", Internal: true, Labels: appStackNetworkLabels(plan, "app_internal") });
    h.fake.failNext(new RegExp(`^GET /networks/${NET}$`), 404);
    const result = await h.engine.prepareAppStack({ plan });
    expect(result.networks[0]).toEqual({ role: "app_internal", created: false });
  });

  it("a 409 race won by a foreign network is a conflict", async () => {
    const h = await setup();
    await h.fake.request("POST", "/networks/create", { Name: NET, Driver: "bridge", Internal: true });
    h.fake.failNext(new RegExp(`^GET /networks/${NET}$`), 404);
    await expect(h.engine.prepareAppStack({ plan })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
  });

  it("a partial failure keeps what was created and a re-run continues", async () => {
    const h = await setup();
    h.fake.failNext(/^POST \/volumes\/create/, 500);
    await expect(h.engine.prepareAppStack({ plan })).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect([...h.fake.networks.keys()].sort()).toEqual([EDGE, NET]);
    const result = await h.engine.prepareAppStack({ plan });
    expect(result).toEqual({
      networks: [
        { role: "app_internal", created: false },
        { role: "app_edge", created: false },
      ],
      volumes: [{ volumeKey: "data", created: true }],
    });
  });
});

describe("createAppStackComponents (5.10)", () => {
  const plan = appStackTestPlan();

  it.each([
    ["no network", (h: Harness) => void h, "STACK_COMPONENT_NOT_READY", "The stack network is not prepared"],
    [
      "no volume",
      async (h: Harness) => {
        await h.engine.prepareAppStack({ plan });
        h.fake.volumes.clear();
      },
      "STACK_COMPONENT_NOT_READY",
      "A stack volume is not prepared",
    ],
    ["no image", (h: Harness) => h.engine.prepareAppStack({ plan }), "STACK_IMAGE_MISSING", "The image is not available on this server"],
    [
      "an image of another digest",
      async (h: Harness) => {
        await h.engine.prepareAppStack({ plan });
        h.fake.images.set(IMAGE, { repoDigests: [] });
      },
      "STACK_IMAGE_DIGEST_MISMATCH",
      "The downloaded software does not match its pinned fingerprint",
    ],
  ])("refuses with %s before any change", async (_name, arrange, reason, message) => {
    const h = await setup();
    await arrange(h);
    h.fake.log.length = 0;
    await expect(h.engine.createAppStackComponents({ plan })).rejects.toMatchObject({ reason, message });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("creates every component from the stack body without starting it; a re-run changes nothing", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    await expect(h.engine.createAppStackComponents({ plan })).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "created" },
        { componentKey: "worker", outcome: "created" },
      ],
      removedComponents: [],
    });
    expect(h.fake.bodies.get(`POST /containers/create?name=${WEB}`)).toEqual([
      buildAppStackContainerCreatePayload(plan, "web", { secretsRootDir: h.root }),
    ]);
    expect(h.fake.containers.get(WORKER)?.State.Status).toBe("created");
    expect(h.fake.containers.get(WORKER)?.Labels[APP_STACK_LABELS.bodyVersion]).toBe(String(APP_STACK_CONTAINER_BODY_VERSION));
    expect(h.fake.log.some((line) => /\/(start|restart)/.test(line))).toBe(false);
    h.fake.log.length = 0;
    // The current body version and an equal hash: unchanged.
    const again = await h.engine.createAppStackComponents({ plan });
    expect(again.components.map((c) => c.outcome)).toEqual(["unchanged", "unchanged"]);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("replaces only the component whose hash changed and keeps its volume", async () => {
    const h = await setup();
    await deployed(h);
    const oldWorker = idOf(h, WORKER);
    const oldWeb = idOf(h, WEB);
    const result = await h.engine.createAppStackComponents({ plan: withWorkerEnv("other") });
    expect(result.components).toEqual([
      { componentKey: "web", outcome: "unchanged" },
      { componentKey: "worker", outcome: "replaced" },
    ]);
    expect(mutations(h.fake.log)).toEqual([
      `POST /containers/${oldWorker}/stop?t=10`,
      `DELETE /containers/${oldWorker}?force=true&v=true`,
      `POST /containers/create?name=${WORKER}`,
    ]);
    expect(idOf(h, WEB)).toBe(oldWeb);
    expect(h.fake.containers.get(WEB)?.State.Running).toBe(true);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    expect(await exists(secretDir(h, "worker"))).toBe(true);
  });

  it.each([
    ["no body version label", undefined],
    ["another body version", "0"],
  ])("replaces a component with an equal hash and %s, once and in place", async (_name, version) => {
    const h = await setup();
    await deployed(h);
    const oldWeb = idOf(h, WEB);
    const oldWorker = idOf(h, WORKER);
    olderBody(h, WEB, version);
    await expect(h.engine.createAppStackComponents({ plan })).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "replaced" },
        { componentKey: "worker", outcome: "unchanged" },
      ],
      removedComponents: [],
    });
    expect(mutations(h.fake.log)).toEqual([
      `POST /containers/${oldWeb}/stop?t=10`,
      `DELETE /containers/${oldWeb}?force=true&v=true`,
      `POST /containers/create?name=${WEB}`,
    ]);
    expect(h.fake.containers.get(WEB)?.Labels[APP_STACK_LABELS.bodyVersion]).toBe(String(APP_STACK_CONTAINER_BODY_VERSION));
    expect(idOf(h, WORKER)).toBe(oldWorker);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    h.fake.log.length = 0;
    const again = await h.engine.createAppStackComponents({ plan });
    expect(again.components.map((c) => c.outcome)).toEqual(["unchanged", "unchanged"]);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("removes a stale component and purges its secret dir", async () => {
    const h = await setup();
    await deployed(h);
    expect(await exists(secretDir(h, "worker"))).toBe(true);
    const only = appStackTestPlan({ components: [appStackTestPlan().components[0]!], volumes: [] });
    const result = await h.engine.createAppStackComponents({ plan: only });
    expect(result).toEqual({ components: [{ componentKey: "web", outcome: "unchanged" }], removedComponents: ["worker"] });
    expect(h.fake.containers.has(WORKER)).toBe(false);
    expect(await exists(secretDir(h, "worker"))).toBe(false);
    expect(h.fake.volumes.has(VOL)).toBe(true);
  });

  it("refuses a foreign container that holds a derived name and leaves it alone", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    await foreignContainer(h, WORKER);
    await expect(h.engine.createAppStackComponents({ plan })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(h.fake.containers.has(WORKER)).toBe(true);
    expect(h.fake.containers.has(WEB)).toBe(false);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("a body refused by the hardening check removes and creates nothing", async () => {
    const h = await setup({ secretsRootDir: "/var/run/hp-app-engine-test" });
    const [webComponent, workerComponent] = plan.components;
    await prepared(h, appStackTestPlan({ components: [webComponent!, { ...workerComponent!, secretFiles: [] }] }));
    const oldWeb = idOf(h, WEB);
    const oldWorker = idOf(h, WORKER);
    const webWithSecret = { ...webComponent!, secretFiles: [{ envName: "SHARED_KEY_FILE", parameterKey: "shared_key", version: 1 }] };
    await expect(h.engine.createAppStackComponents({ plan: appStackTestPlan({ components: [webWithSecret], volumes: [] }) })).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    expect(mutations(h.fake.log)).toEqual([]);
    expect([idOf(h, WEB), idOf(h, WORKER)]).toEqual([oldWeb, oldWorker]);
  });

  it("replaces a component whose environment holds a /var/run path", async () => {
    const h = await setup();
    await deployed(h);
    const base = appStackTestPlan();
    const pidFile = rehash({
      ...base,
      components: base.components.map((c) => (c.key === "worker" ? { ...c, environment: [{ name: "PIDFILE", value: "/var/run/app.pid" }] } : c)),
    });
    await expect(h.engine.createAppStackComponents({ plan: pidFile })).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "unchanged" },
        { componentKey: "worker", outcome: "replaced" },
      ],
      removedComponents: [],
    });
    expect(h.fake.bodies.get(`POST /containers/create?name=${WORKER}`)?.at(-1)).toMatchObject({ Env: ["PIDFILE=/var/run/app.pid", "SHARED_KEY_FILE=/run/secrets/shared_key"] });
  });

  it("refuses when a container labelled with the stack id belongs to another organisation", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    await foreignContainer(h, "intruder", { [APP_STACK_LABELS.stackId]: ID, [APP_STACK_LABELS.organizationId]: "org_other" });
    await expect(h.engine.createAppStackComponents({ plan })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("a partial failure keeps earlier components and every volume; a re-run converges", async () => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    h.fake.failNext(new RegExp(`^POST /containers/create\\?name=${WORKER}`), 500);
    await expect(h.engine.createAppStackComponents({ plan })).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(h.fake.containers.has(WEB)).toBe(true);
    expect(h.fake.containers.has(WORKER)).toBe(false);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    const again = await h.engine.createAppStackComponents({ plan });
    expect(again.components).toEqual([
      { componentKey: "web", outcome: "unchanged" },
      { componentKey: "worker", outcome: "created" },
    ]);
  });

  it("refuses a plan asking for more processors than the server has before any change", async () => {
    const h = await setup();
    await deployed(h);
    const oldWorker = idOf(h, WORKER);
    h.fake.info.NCPU = 1;
    const cpus = (cpuMilli: number) =>
      rehash({ ...plan, components: plan.components.map((c) => (c.key === "worker" ? { ...c, resources: { ...c.resources, cpuMilli } } : c)) });
    await expect(h.engine.createAppStackComponents({ plan: cpus(1_001) })).rejects.toMatchObject({
      reason: "STACK_PLAN_INVALID",
      message: "The application needs more processors than this server has",
    });
    expect(h.fake.log.slice(0, 2)).toEqual([JOB_LIST, "GET /info"]);
    expect(mutations(h.fake.log)).toEqual([]);
    expect(idOf(h, WORKER)).toBe(oldWorker);
    await expect(h.engine.createAppStackComponents({ plan: cpus(1_000) })).resolves.toMatchObject({
      components: [{ componentKey: "web", outcome: "unchanged" }, { componentKey: "worker", outcome: "replaced" }],
    });
  });

  it.each([
    [409, "STACK_NAMESPACE_CONFLICT"],
    [404, "STACK_COMPONENT_NOT_READY"],
  ])("a create answered %s is %s", async (status, reason) => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    h.fake.failNext(/^POST \/containers\/create/, status);
    await expect(h.engine.createAppStackComponents({ plan })).rejects.toMatchObject({ reason });
  });
});

describe("createAppStackComponents recreating one component (#352)", () => {
  const plan = appStackTestPlan();

  it("replaces the one component even when it is current, and nothing else: its volume and the other component stay", async () => {
    const h = await setup();
    await deployed(h);
    const oldWeb = idOf(h, WEB);
    const oldWorker = idOf(h, WORKER);
    await expect(h.engine.createAppStackComponents({ plan, recreate: "web" })).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "replaced" },
        { componentKey: "worker", outcome: "unchanged" },
      ],
      removedComponents: [],
    });
    expect(mutations(h.fake.log)).toEqual([
      `POST /containers/${oldWeb}/stop?t=10`,
      `DELETE /containers/${oldWeb}?force=true&v=true`,
      `POST /containers/create?name=${WEB}`,
    ]);
    expect(idOf(h, WEB)).not.toBe(oldWeb);
    expect(h.fake.containers.get(WEB)?.State.Status).toBe("created");
    expect(idOf(h, WORKER)).toBe(oldWorker);
    expect(h.fake.containers.get(WORKER)?.State.Running).toBe(true);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    expect(await exists(secretDir(h, "worker"))).toBe(true);
    // The body is the one the plan gives, as for any create.
    expect(h.fake.bodies.get(`POST /containers/create?name=${WEB}`)?.at(-1)).toEqual(buildAppStackContainerCreatePayload(plan, "web", { secretsRootDir: h.root }));
  });

  it("creates a component that is missing, which finishes a recreation that was interrupted", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.containers.delete(WEB);
    const oldWorker = idOf(h, WORKER);
    await expect(h.engine.createAppStackComponents({ plan, recreate: "web" })).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "created" },
        { componentKey: "worker", outcome: "unchanged" },
      ],
      removedComponents: [],
    });
    expect(mutations(h.fake.log)).toEqual([`POST /containers/create?name=${WEB}`]);
    expect(idOf(h, WORKER)).toBe(oldWorker);
  });

  it("leaves a sibling whose hash changed, and a container the plan no longer names, as they are", async () => {
    const h = await setup();
    await deployed(h);
    const oldWorker = idOf(h, WORKER);
    const oldWeb = idOf(h, WEB);
    // The worker differs from the plan asked: a deploy would replace it, a recreation of the web does not.
    const changed = await h.engine.createAppStackComponents({ plan: withWorkerEnv("other"), recreate: "web" });
    expect(changed.components).toEqual([
      { componentKey: "web", outcome: "replaced" },
      { componentKey: "worker", outcome: "unchanged" },
    ]);
    expect(idOf(h, WORKER)).toBe(oldWorker);
    expect(idOf(h, WEB)).not.toBe(oldWeb);
    h.fake.log.length = 0;
    // A container of the application that the plan does not name is not removed.
    const only = appStackTestPlan({ components: [appStackTestPlan().components[0]!], volumes: [] });
    await expect(h.engine.createAppStackComponents({ plan: only, recreate: "web" })).resolves.toMatchObject({ removedComponents: [] });
    expect(h.fake.containers.has(WORKER)).toBe(true);
    expect(await exists(secretDir(h, "worker"))).toBe(true);
  });

  it("refuses a key the plan does not name, before any request, with the mark of a refusal before a change", async () => {
    const h = await setup();
    await deployed(h);
    const err = await h.engine.createAppStackComponents({ plan, recreate: "cache" }).then(
      () => null,
      (e: unknown) => e as { reason?: unknown; beforeChange?: unknown },
    );
    expect(err).toMatchObject({ reason: "STACK_PLAN_INVALID", beforeChange: true });
    expect(h.fake.log).toEqual([]);
  });

  it("never pulls: a missing image is a refusal and the old container stays", async () => {
    const h = await setup({ pullMissingImages: true });
    await deployed(h);
    const oldWeb = idOf(h, WEB);
    h.fake.images.delete(IMAGE);
    h.fake.log.length = 0;
    await expect(h.engine.createAppStackComponents({ plan, recreate: "web" })).rejects.toMatchObject({
      reason: "STACK_IMAGE_MISSING",
      beforeChange: true,
    });
    expect(h.fake.log.some((line) => line.includes("/images/create"))).toBe(false);
    expect(mutations(h.fake.log)).toEqual([]);
    expect(idOf(h, WEB)).toBe(oldWeb);
  });

  it("is refused while a task or a backup of the application runs, and then nothing is removed", async () => {
    const h = await setup();
    await deployed(h);
    const withDeps = (extra: object) =>
      new AppStackEngine({ ...h, request: h.fake.request, secretsRootDir: h.root, pullMissingImages: true, allowlist: TEST_ALLOWLIST, ...extra });
    for (const extra of [{ taskRunning: () => true }, { backupLanes: { holdAppStackLane: () => null } }]) {
      await expect(withDeps(extra).createAppStackComponents({ plan, recreate: "web" })).rejects.toMatchObject({
        reason: "STACK_BUSY",
        beforeChange: true,
      });
    }
    expect(mutations(h.fake.log)).toEqual([]);
  });
});

describe("a create refused before its first removal or create says so (#111)", () => {
  const plan = appStackTestPlan();
  type Refusal = { readonly beforeChange?: unknown; readonly reason?: unknown; readonly code?: unknown };
  const refusalOf = async (call: Promise<unknown>): Promise<Refusal> => {
    const err = await call.then(
      () => null,
      (e: unknown) => e as Refusal,
    );
    expect(err).not.toBeNull();
    return err as Refusal;
  };
  const markOf = async (call: Promise<unknown>) => (await refusalOf(call)).beforeChange === true;
  const JOB = `hp_bk_op_${"7".repeat(32)}-apply_rs_data`;

  const refusing = (name: string, arrange: (h: Harness) => Promise<unknown>, asked: ApprovedStackPlan = plan) => [name, arrange, asked] as const;
  it.each([
    refusing("no network", async (_h: Harness) => undefined),
    refusing(
      "no volume",
      async (h: Harness) => {
        await h.engine.prepareAppStack({ plan });
        h.fake.volumes.clear();
      },
    ),
    refusing("no image", async (h: Harness) => void (await h.engine.prepareAppStack({ plan }))),
    refusing(
      "an image of another digest",
      async (h: Harness) => {
        await h.engine.prepareAppStack({ plan });
        h.fake.images.set(IMAGE, { repoDigests: [] });
      },
    ),
    refusing(
      "a foreign container holding a derived name",
      async (h: Harness) => {
        h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
        await h.engine.prepareAppStack({ plan });
        await foreignContainer(h, WORKER);
      },
    ),
    refusing(
      "a container of another organisation under the stack id",
      async (h: Harness) => {
        h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
        await h.engine.prepareAppStack({ plan });
        await foreignContainer(h, "intruder", { [APP_STACK_LABELS.stackId]: ID, [APP_STACK_LABELS.organizationId]: "org_other" });
      },
    ),
    refusing(
      "a plan asking for more processors than the server has",
      async (h: Harness) => {
        await deployed(h);
        h.fake.info.NCPU = 1;
      },
      rehash({ ...plan, components: plan.components.map((c) => ({ ...c, resources: { ...c.resources, cpuMilli: 1_001 } })) }),
    ),
  ])("refuses with %s: it carries the mark and nothing was removed or created", async (_name, arrange, asked) => {
    const h = await setup();
    await arrange(h);
    h.fake.log.length = 0;
    expect(await markOf(h.engine.createAppStackComponents({ plan: asked }))).toBe(true);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("a plan the executor refuses, a plan that does not match its hash and a secret entry outside the plan carry it", async () => {
    const h = await setup();
    const tampered = { ...plan, components: plan.components.map((c) => ({ ...c, environment: [] })) };
    const invalid = { ...plan, components: plan.components.map((c) => ({ ...c, resources: { ...c.resources, cpuMilli: 16_001 } })) };
    for (const refused of [tampered, invalid]) {
      expect(await markOf(h.engine.createAppStackComponents({ plan: refused }))).toBe(true);
    }
    const extra = [{ parameterKey: "not_in_plan", version: 1, content: SECRET }];
    expect(await markOf(h.engine.createAppStackComponents({ plan, secretContents: extra }))).toBe(true);
    expect(h.fake.log).toEqual([]);
  });

  it("a body refused by the hardening check, which has no reason, carries it", async () => {
    const h = await setup({ secretsRootDir: "/var/run/hp-app-engine-test" });
    const [webComponent, workerComponent] = plan.components;
    await prepared(h, appStackTestPlan({ components: [webComponent!, { ...workerComponent!, secretFiles: [] }] }));
    const webWithSecret = { ...webComponent!, secretFiles: [{ envName: "SHARED_KEY_FILE", parameterKey: "shared_key", version: 1 }] };
    const err = await refusalOf(h.engine.createAppStackComponents({ plan: appStackTestPlan({ components: [webWithSecret], volumes: [] }) }));
    expect([err.code, err.reason, err.beforeChange]).toEqual(["HOST_POLICY_DENIED", undefined, true]);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("a change of the same application that is running, a task, a backup lane and a backup job container carry it", async () => {
    const h = await setup();
    await prepared(h);
    const held = h.fake.hold(/^GET \/networks\/hp_appnet_/);
    const first = h.engine.prepareAppStack({ plan });
    expect(await markOf(h.engine.createAppStackComponents({ plan }))).toBe(true);
    held.release();
    await first;

    const withDeps = (extra: object) =>
      new AppStackEngine({ ...h, request: h.fake.request, secretsRootDir: h.root, pullMissingImages: true, allowlist: TEST_ALLOWLIST, ...extra });
    expect(await markOf(withDeps({ taskRunning: () => true }).createAppStackComponents({ plan }))).toBe(true);
    expect(await markOf(withDeps({ backupLanes: { holdAppStackLane: () => null } }).createAppStackComponents({ plan }))).toBe(true);

    await foreignContainer(h, JOB, { "io.hostingpanel.role": "site_job", "io.hostingpanel.app_backup_of": ID });
    await h.fake.request("POST", `/containers/${JOB}/start`);
    h.fake.log.length = 0;
    expect(await markOf(h.engine.createAppStackComponents({ plan }))).toBe(true);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("an engine that cannot be read before the change is not marked: it is not a refusal", async () => {
    const h = await setup();
    await prepared(h);
    h.fake.failNext(/^GET \/info/, 500);
    expect(await markOf(h.engine.createAppStackComponents({ plan }))).toBe(false);
    h.fake.images.delete(IMAGE);
    h.fake.failNext(/^GET \/images\//, 500);
    expect(await markOf(h.engine.createAppStackComponents({ plan }))).toBe(false);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it.each([
    [409, "STACK_NAMESPACE_CONFLICT"],
    [404, "STACK_COMPONENT_NOT_READY"],
    [500, undefined],
  ])("a create answered %s after the first container was created does not carry it", async (status, reason) => {
    const h = await setup();
    h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
    await h.engine.prepareAppStack({ plan });
    h.fake.failNext(new RegExp(`^POST /containers/create\\?name=${WORKER}`), status);
    const err = await refusalOf(h.engine.createAppStackComponents({ plan }));
    expect([err.reason, err.beforeChange === true]).toEqual([reason, false]);
    expect(h.fake.containers.has(WEB)).toBe(true);
  });

  it("a refusal after a stale component was removed does not carry it", async () => {
    const h = await setup();
    await deployed(h);
    const only = appStackTestPlan({ components: [appStackTestPlan().components[0]!], volumes: [] });
    const changed = rehash({ ...only, components: only.components.map((c) => ({ ...c, environment: [{ name: "APP_MODE", value: "staging" }] })) });
    h.fake.failNext(new RegExp(`^POST /containers/create\\?name=${WEB}`), 409);
    expect(await markOf(h.engine.createAppStackComponents({ plan: changed }))).toBe(false);
    expect(h.fake.containers.has(WORKER)).toBe(false);
  });

  it("a refusal of start or restart never carries it", async () => {
    const h = await setup();
    await prepared(h);
    const web = { plan, componentKey: "worker", secretFileContents: SECRETS };
    expect(await markOf(h.engine.startAppStackComponent(web))).toBe(false);
    expect(await markOf(h.engine.restartAppStackComponent(web))).toBe(false);
  });
});

describe("start and restart (5.11)", () => {
  const plan = appStackTestPlan();

  it.each([
    ["a component outside the plan", { componentKey: "ghost", secretFileContents: [] }, "STACK_PLAN_INVALID", "The component is not part of the plan"],
    ["a missing secret", { componentKey: "worker", secretFileContents: [] }, "STACK_SECRET_MISSING", "A secret of component worker is missing"],
    [
      "a stale secret version",
      { componentKey: "worker", secretFileContents: [{ ...SECRETS[0]!, version: 2 }] },
      "STACK_PLAN_INVALID",
      "A secret entry is not part of the plan",
    ],
  ])("refuses %s with no request", async (_name, req, reason, message) => {
    const h = await setup();
    await expect(h.engine.startAppStackComponent({ plan, ...req })).rejects.toMatchObject({ reason, message });
    await expect(h.engine.restartAppStackComponent({ plan, ...req })).rejects.toMatchObject({ reason, message });
    expect(h.fake.log).toEqual([]);
  });

  it("refuses a dependent whose dependency is not running and writes no secret", async () => {
    const h = await setup();
    await prepared(h);
    await expect(
      h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }),
    ).rejects.toMatchObject({ reason: "STACK_COMPONENT_NOT_READY", code: "RESOURCE_LOCKED", message: "Component web is not running" });
    expect(mutations(h.fake.log)).toEqual([]);
    expect(await exists(secretDir(h, "worker"))).toBe(false);
  });

  it("refuses a component that is not created", async () => {
    const h = await setup();
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).rejects.toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      message: "Component web is not created",
    });
  });

  it("refuses a component that is removed between the read and the start as not created", async () => {
    const h = await setup();
    await prepared(h);
    const held = h.fake.hold(/^POST \/containers\/[^/]+\/start$/);
    const starting = h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    const refused = expect(starting).rejects.toMatchObject({ reason: "STACK_COMPONENT_NOT_READY", message: "Component web is not created" });
    await vi.waitFor(() => expect(h.fake.log).toContain(`POST /containers/${idOf(h, WEB)}/start`));
    h.fake.containers.delete(WEB);
    held.release();
    await refused;
  });

  it("refuses a start that is answered 404 for a missing network, with no network or id in the text", async () => {
    const h = await setup();
    await prepared(h);
    h.fake.networks.delete(NET);
    const error = await h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }).catch((err: unknown) => err);
    expect(error).toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      code: "RESOURCE_LOCKED",
      message: "Component web is attached to a network that is missing",
    });
    expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WEB)}/start`]);
  });

  it("refuses a foreign container under the derived name", async () => {
    const h = await setup();
    await foreignContainer(h, WEB);
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).rejects.toMatchObject({
      reason: "STACK_NAMESPACE_CONFLICT",
    });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("refuses a container created from another plan", async () => {
    const h = await setup();
    await prepared(h);
    await h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    await expect(
      h.engine.startAppStackComponent({ plan: withWorkerEnv("other"), componentKey: "worker", secretFileContents: SECRETS }),
    ).rejects.toMatchObject({ reason: "STACK_COMPONENT_NOT_READY", message: "Component worker was created from another plan" });
  });

  it("starts after the dependency, writes the secret files first, and a second start is a no-op", async () => {
    const h = await setup();
    await prepared(h);
    const stray = secretDir(h, "web");
    await mkdir(stray, { recursive: true });
    await writeFile(path.join(stray, "old"), "x");
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).resolves.toEqual({
      componentKey: "web",
      outcome: "started",
    });
    expect(await exists(stray)).toBe(false);
    await expect(
      h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }),
    ).resolves.toEqual({ componentKey: "worker", outcome: "started" });
    const file = path.join(secretDir(h, "worker"), "shared_key");
    expect(await readFile(file, "utf8")).toBe(SECRET);
    expect((await stat(file)).mode & 0o777).toBe(0o444);
    expect(h.fake.containers.get(WORKER)?.State.Running).toBe(true);
    expect(JSON.stringify(h.fake.bodies.get(`POST /containers/create?name=${WORKER}`))).not.toContain(SECRET);
    h.fake.log.length = 0;
    await expect(
      h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }),
    ).resolves.toEqual({ componentKey: "worker", outcome: "already_running" });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  describe("a start on a component Docker reads as running (#349)", () => {
    /** Docker keeps Running true while a container is restarting under its restart policy. */
    const loops = (h: Harness, name: string) => {
      const container = h.fake.containers.get(name);
      if (container) container.State = { ...container.State, Status: "restarting", Running: true, Restarting: true };
    };
    const fresh = [{ ...SECRETS[0]!, content: "rewritten-secret-77" }];

    it("writes the secret files and restarts a component that loops", async () => {
      const h = await setup();
      await deployed(h);
      loops(h, WORKER);
      await rm(secretDir(h, "worker"), { recursive: true, force: true });
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: fresh })).resolves.toEqual({
        componentKey: "worker",
        outcome: "restarted",
      });
      expect(await readFile(path.join(secretDir(h, "worker"), "shared_key"), "utf8")).toBe("rewritten-secret-77");
      expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WORKER)}/restart?t=10`]);
      expect(h.fake.containers.get(WORKER)?.State).toMatchObject({ Running: true, Restarting: false });
      expect(JSON.stringify(h.fake.log)).not.toContain("rewritten-secret-77");
    });

    it("restarts a component that loops even when its files are all there", async () => {
      const h = await setup();
      await deployed(h);
      loops(h, WORKER);
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS })).resolves.toEqual({
        componentKey: "worker",
        outcome: "restarted",
      });
      expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WORKER)}/restart?t=10`]);
    });

    it("writes the secret files and restarts a running component whose files are gone", async () => {
      const h = await setup();
      await deployed(h);
      await rm(secretDir(h, "worker"), { recursive: true, force: true });
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: fresh })).resolves.toEqual({
        componentKey: "worker",
        outcome: "restarted",
      });
      expect(await readFile(path.join(secretDir(h, "worker"), "shared_key"), "utf8")).toBe("rewritten-secret-77");
      expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WORKER)}/restart?t=10`]);
    });

    it("treats a file that is not a regular file as missing", async () => {
      const h = await setup();
      await deployed(h);
      await rm(path.join(secretDir(h, "worker"), "shared_key"));
      await mkdir(path.join(secretDir(h, "worker"), "shared_key"));
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: fresh })).resolves.toMatchObject({
        outcome: "restarted",
      });
      expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WORKER)}/restart?t=10`]);
    });

    it("leaves alone a running component with every file present, and one without secret files", async () => {
      const h = await setup();
      await deployed(h);
      loops(h, WEB);
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS })).resolves.toEqual({
        componentKey: "worker",
        outcome: "already_running",
      });
      await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).resolves.toEqual({
        componentKey: "web",
        outcome: "already_running",
      });
      expect(mutations(h.fake.log)).toEqual([]);
    });

    it("repairs only on secret files: environment secrets live in the container and outlive the folder", async () => {
      const v2 = appStackTestPlanV2();
      const DB = `hp_app_${ID}_db`;
      const dbSecrets = [v2SecretEntry("db_password"), v2SecretEntry("db_root_password")];
      const webSecrets = [v2SecretEntry("app_key"), v2SecretEntry("db_password")];
      const h = await setup();
      for (const c of v2.components) h.fake.images.set(c.image, { repoDigests: [c.image] });
      await h.engine.prepareAppStack({ plan: v2 });
      await h.engine.createAppStackComponents({ plan: v2, secretContents: [...V2_CREATE_SECRETS] });
      await h.engine.startAppStackComponent({ plan: v2, componentKey: "db", secretFileContents: dbSecrets });
      await h.engine.startAppStackComponent({ plan: v2, componentKey: "web", secretFileContents: webSecrets });
      h.fake.log.length = 0;
      // db has environment secrets only: with an empty folder, or looping, there is nothing a restart would write back.
      await rm(secretDir(h, "db"), { recursive: true, force: true });
      await expect(h.engine.startAppStackComponent({ plan: v2, componentKey: "db", secretFileContents: dbSecrets })).resolves.toEqual({
        componentKey: "db",
        outcome: "already_running",
      });
      loops(h, DB);
      await expect(h.engine.startAppStackComponent({ plan: v2, componentKey: "db", secretFileContents: dbSecrets })).resolves.toEqual({
        componentKey: "db",
        outcome: "already_running",
      });
      expect(mutations(h.fake.log)).toEqual([]);
      // web has a secret file as well: with its folder gone, it is repaired.
      await rm(secretDir(h, "web"), { recursive: true, force: true });
      await expect(h.engine.startAppStackComponent({ plan: v2, componentKey: "web", secretFileContents: webSecrets })).resolves.toEqual({
        componentKey: "web",
        outcome: "restarted",
      });
      expect(mutations(h.fake.log)).toEqual([`POST /containers/${idOf(h, WEB)}/restart?t=10`]);
    });

    it("names no secret, path or id in the error when the files cannot be written", async () => {
      const h = await setup();
      await deployed(h);
      loops(h, WORKER);
      await rm(h.root, { recursive: true, force: true });
      await writeFile(h.root, "x");
      const error = await h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: fresh }).catch((err: unknown) => err);
      expect(error).toMatchObject({ message: "Could not prepare the secret files of component worker" });
      expect(JSON.stringify(error)).not.toContain("rewritten-secret-77");
      expect(mutations(h.fake.log)).toEqual([]);
    });
  });

  it("restart rewrites the secret files before /restart and also starts a stopped component", async () => {
    const h = await setup();
    await deployed(h);
    await h.engine.stopAppStack(REF);
    await h.fake.request("POST", `/containers/${WEB}/start`);
    const held = h.fake.hold(/\/restart\?t=10$/);
    const fresh = [{ ...SECRETS[0]!, content: "rotated-secret-99" }];
    const pending = h.engine.restartAppStackComponent({ plan, componentKey: "worker", secretFileContents: fresh });
    await vi.waitFor(() => expect(h.fake.log.at(-1)).toBe(`POST /containers/${idOf(h, WORKER)}/restart?t=10`));
    expect(await readFile(path.join(secretDir(h, "worker"), "shared_key"), "utf8")).toBe("rotated-secret-99");
    held.release();
    await expect(pending).resolves.toEqual({ componentKey: "worker", outcome: "restarted" });
    expect(h.fake.containers.get(WORKER)?.State.Running).toBe(true);
  });

  it("start and restart leave alone a container built before the body version label", async () => {
    const h = await setup();
    await deployed(h);
    olderBody(h, WEB);
    olderBody(h, WORKER);
    const ids = [idOf(h, WEB), idOf(h, WORKER)];
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).resolves.toEqual({
      componentKey: "web",
      outcome: "already_running",
    });
    await expect(
      h.engine.restartAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }),
    ).resolves.toEqual({ componentKey: "worker", outcome: "restarted" });
    await h.engine.stopAppStack(REF);
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).resolves.toEqual({
      componentKey: "web",
      outcome: "started",
    });
    await expect(
      h.engine.restartAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }),
    ).resolves.toEqual({ componentKey: "worker", outcome: "restarted" });
    expect(h.fake.log.filter((line) => line.startsWith("DELETE ") || line.startsWith("POST /containers/create"))).toEqual([]);
    expect([idOf(h, WEB), idOf(h, WORKER)]).toEqual(ids);
    expect(h.fake.containers.get(WEB)?.Labels[APP_STACK_LABELS.bodyVersion]).toBeUndefined();
  });

  it("a secret write failure names no value", async () => {
    const blocker = path.join(await mkdtemp(path.join(os.tmpdir(), "hp-app-engine-file-")), "not-a-dir");
    await writeFile(blocker, "x");
    cleanups.push(() => rm(path.dirname(blocker), { recursive: true, force: true }));
    const h = await setup({ secretsRootDir: blocker });
    await deployedWithout(h);
    const err = await h.engine
      .startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS })
      .catch((e: Error) => e);
    expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "Could not prepare the secret files of component worker" });
    expect(h.fake.log.some((line) => line.endsWith("/start"))).toBe(false);
  });

  it.each([
    [404, { reason: "STACK_COMPONENT_NOT_READY" }],
    [500, { code: "DOCKER_ENGINE_UNAVAILABLE" }],
  ])("a start answered %s", async (status, expected) => {
    const h = await setup();
    await prepared(h);
    h.fake.failNext(/\/start$/, status);
    await expect(h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).rejects.toMatchObject(expected);
  });
});

/** Web running, worker created; the secrets root may be unusable. */
async function deployedWithout(h: Harness) {
  const plan = appStackTestPlan();
  h.fake.images.set(IMAGE, { repoDigests: [IMAGE] });
  await h.engine.prepareAppStack({ plan });
  await h.engine.createAppStackComponents({ plan });
  await h.fake.request("POST", `/containers/${WEB}/start`);
  h.fake.log.length = 0;
}

describe("the order of a stop and a remove after an upgrade moved the positions (#100)", () => {
  /** An older version put web after worker's position: web, which worker uses, carries the later label. */
  async function shifted() {
    const h = await setup();
    await deployed(h);
    h.fake.containers.get(WEB)!.Labels[APP_STACK_LABELS.startIndex] = "2";
    h.fake.containers.get(WORKER)!.Labels[APP_STACK_LABELS.startIndex] = "1";
    h.fake.log.length = 0;
    return h;
  }
  const stopLines = (h: Harness, ...names: string[]) => names.map((name) => `POST /containers/${idOf(h, name)}/stop?t=10`);

  it("a request without an order goes by the labels, as before", async () => {
    const h = await shifted();
    await expect(h.engine.stopAppStack(REF)).resolves.toEqual({
      components: [
        { componentKey: "web", outcome: "stopped" },
        { componentKey: "worker", outcome: "stopped" },
      ],
    });
    expect(mutations(h.fake.log)).toEqual(stopLines(h, WEB, WORKER));
  });

  it("an order stops what uses a component before it, whatever the labels say", async () => {
    const h = await shifted();
    await expect(h.engine.stopAppStack({ ...REF, order: ["web", "worker"] })).resolves.toEqual({
      components: [
        { componentKey: "worker", outcome: "stopped" },
        { componentKey: "web", outcome: "stopped" },
      ],
    });
    expect(mutations(h.fake.log)).toEqual(stopLines(h, WORKER, WEB));
  });

  it("a container whose key is not in the order goes first, and so do all of them when none is", async () => {
    const h = await setup();
    await deployed(h);
    await h.engine.stopAppStack({ ...REF, order: ["worker"] });
    expect(mutations(h.fake.log)).toEqual(stopLines(h, WEB, WORKER));
    const other = await shifted();
    await other.engine.stopAppStack({ ...REF, order: ["ghost"] });
    expect(mutations(other.fake.log)).toEqual(stopLines(other, WEB, WORKER));
  });

  it("a remove takes the containers in the same order, and by the labels without one", async () => {
    const removed = async (order?: string[]) => {
      const h = await shifted();
      const [web, worker] = [idOf(h, WEB), idOf(h, WORKER)];
      const result = await h.engine.removeAppStack({ ...REF, removeVolumes: false, ...(order === undefined ? {} : { order }) });
      const deleted = mutations(h.fake.log).filter((line) => line.startsWith("DELETE /containers/"));
      return { components: result.removedComponents, deleted: deleted.map((line) => (line.includes(web) ? "web" : line.includes(worker) ? "worker" : line)) };
    };
    await expect(removed(["web", "worker"])).resolves.toEqual({ components: ["worker", "web"], deleted: ["worker", "web"] });
    await expect(removed()).resolves.toEqual({ components: ["web", "worker"], deleted: ["web", "worker"] });
    await expect(removed(["worker"])).resolves.toEqual({ components: ["web", "worker"], deleted: ["web", "worker"] });
  });
});

describe("stopAppStack (5.12)", () => {
  it("stops in reverse start order, keeps secrets and routes, and a re-run is a no-op", async () => {
    const h = await setup();
    await deployed(h);
    await expect(h.engine.stopAppStack(REF)).resolves.toEqual({
      components: [
        { componentKey: "worker", outcome: "stopped" },
        { componentKey: "web", outcome: "stopped" },
      ],
    });
    expect(mutations(h.fake.log)).toEqual([
      `POST /containers/${idOf(h, WORKER)}/stop?t=10`,
      `POST /containers/${idOf(h, WEB)}/stop?t=10`,
    ]);
    expect(await exists(secretDir(h, "worker"))).toBe(true);
    expect(h.routes.remove).not.toHaveBeenCalled();
    h.fake.log.length = 0;
    const again = await h.engine.stopAppStack(REF);
    expect(again.components.map((c) => c.outcome)).toEqual(["already_stopped", "already_stopped"]);
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("skips a container that vanished and fails on an engine error", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.failNext(new RegExp(`/containers/${idOf(h, WORKER)}/stop`), 404);
    await expect(h.engine.stopAppStack(REF)).resolves.toEqual({ components: [{ componentKey: "web", outcome: "stopped" }] });
    h.fake.failNext(/\/stop/, 500);
    await expect(h.engine.stopAppStack(REF)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
  });

  it("refuses a container labelled with the stack id that is not own", async () => {
    const h = await setup();
    await deployed(h);
    await foreignContainer(h, "lookalike", { [APP_STACK_LABELS.stackId]: ID, [APP_STACK_LABELS.organizationId]: ORG, [APP_STACK_LABELS.managed]: "true" });
    await expect(h.engine.stopAppStack(REF)).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(mutations(h.fake.log)).toEqual([]);
  });
});

describe("publishAppStackRoutes and unpublishAppStackRoutes (5.13, 5.14)", () => {
  const plan = appStackTestPlan();

  it.each([
    ["a route outside the plan ingress", [{ ...ROUTES[0]!, componentKey: "worker" }], "STACK_PLAN_INVALID", "The route is not an ingress of the plan"],
    ["a manual certificate", [{ ...ROUTES[0]!, hosts: [{ ...HOST, source: "manual" as const }] }], "STACK_UNSUPPORTED_FEATURE", undefined],
    [
      "a path rule outside the plan ingress",
      [{ ...ROUTES[0]!, hosts: [{ ...HOST, paths: [{ pathPrefix: "/api", componentKey: "worker", internalPort: 9000, stripPrefix: false }] }] }],
      "STACK_PLAN_INVALID",
      "A path of the route is not an ingress of the plan",
    ],
  ])("refuses %s with no request", async (_name, routes, reason, message) => {
    const h = await setup();
    await expect(h.engine.publishAppStackRoutes({ plan, routes })).rejects.toMatchObject({
      reason,
      message: message ?? "Only automatic certificates are supported for applications",
    });
    expect(h.fake.log).toEqual([]);
    expect(h.routes.write).not.toHaveBeenCalled();
  });

  it("refuses a target that is not running", async () => {
    const h = await setup();
    await prepared(h);
    await expect(h.engine.publishAppStackRoutes({ plan, routes: ROUTES })).rejects.toMatchObject({ reason: "STACK_COMPONENT_NOT_READY" });
    expect(h.proxy.ensure).not.toHaveBeenCalled();
    expect(h.routes.write).not.toHaveBeenCalled();
  });

  it("a path rule waits for its own target, and the options reach the route file as sent (ADR-0037)", async () => {
    const h = await setup();
    const [web, worker] = plan.components;
    const two = appStackTestPlan({
      components: [web!, { ...worker!, expose: [9000], healthcheck: { ...web!.healthcheck!, port: 9000 } }],
      ingress: [{ componentKey: "web", port: 8080 }, { componentKey: "worker", port: 9000 }],
    });
    const routes: AppStackRouteWire[] = [
      {
        componentKey: "web",
        internalPort: 8080,
        hosts: [
          {
            ...HOST,
            compress: true,
            protection: { username: "team", passwordHash: "$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/" },
            paths: [{ pathPrefix: "/jobs", componentKey: "worker", internalPort: 9000, stripPrefix: true }],
          },
          { hostname: "www.example.org", tls: true, httpsRedirect: true, redirectTo: "https://shop.example.org" },
        ],
      },
    ];
    await prepared(h, two);
    await h.engine.startAppStackComponent({ plan: two, componentKey: "web", secretFileContents: [] });
    h.fake.log.length = 0;
    await expect(h.engine.publishAppStackRoutes({ plan: two, routes })).rejects.toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      message: "Component worker is not ready to receive traffic",
    });
    expect(h.proxy.ensure).not.toHaveBeenCalled();
    expect(h.routes.write).not.toHaveBeenCalled();
    await h.engine.startAppStackComponent({ plan: two, componentKey: "worker", secretFileContents: SECRETS });
    await expect(h.engine.publishAppStackRoutes({ plan: two, routes })).resolves.toMatchObject({ routeCount: 1, changed: true });
    expect(h.routes.write).toHaveBeenCalledWith(ID, routes);
  });

  it("attaches the proxy before writing; a second publish writes nothing new", async () => {
    const h = await setup();
    await deployed(h);
    await expect(h.engine.publishAppStackRoutes({ plan, routes: ROUTES })).resolves.toEqual({
      routeCount: 1,
      hostnames: ["shop.example.org"],
      changed: true,
    });
    expect(mutations(h.fake.log)).toEqual(["PROXY ensure", `POST /networks/${EDGE}/connect`, "ROUTES write"]);
    expect(h.fake.bodies.get(`POST /networks/${EDGE}/connect`)).toEqual([{ Container: PROXY }]);
    expect(h.fake.networks.get(EDGE)?.members.has(PROXY)).toBe(true);
    h.fake.log.length = 0;
    await expect(h.engine.publishAppStackRoutes({ plan, routes: ROUTES })).resolves.toMatchObject({ changed: false });
    expect(mutations(h.fake.log)).toEqual(["PROXY ensure", `POST /networks/${EDGE}/connect`, "ROUTES write"]);
  });

  it("a failed proxy connect writes no route file", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.failNext(/\/connect$/, 500);
    await expect(h.engine.publishAppStackRoutes({ plan, routes: ROUTES })).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(h.routes.write).not.toHaveBeenCalled();
  });

  it("an empty route set removes the file without touching the proxy; unpublish is idempotent", async () => {
    const h = await setup();
    await deployed(h);
    await h.engine.publishAppStackRoutes({ plan, routes: ROUTES });
    h.proxy.ensure.mockClear();
    h.fake.log.length = 0;
    await expect(h.engine.publishAppStackRoutes({ plan, routes: [] })).resolves.toEqual({ routeCount: 0, hostnames: [], changed: true });
    expect(h.proxy.ensure).not.toHaveBeenCalled();
    await h.engine.publishAppStackRoutes({ plan, routes: ROUTES });
    h.fake.log.length = 0;
    await expect(h.engine.unpublishAppStackRoutes(REF)).resolves.toEqual({ routeCount: 0, hostnames: [], changed: true });
    await expect(h.engine.unpublishAppStackRoutes(REF)).resolves.toEqual({ routeCount: 0, hostnames: [], changed: false });
    expect(mutations(h.fake.log)).toEqual(["ROUTES remove", "ROUTES remove"]);
    expect(h.fake.networks.get(EDGE)?.members.has(PROXY)).toBe(true);
  });

  it("unpublish refuses a stack id labelled by another organisation", async () => {
    const h = await setup();
    await h.fake.request("POST", "/volumes/create", { Name: VOL, Labels: appStackVolumeLabels({ stackId: ID, organizationId: "org_other" }, "data") });
    await expect(h.engine.unpublishAppStackRoutes(REF)).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(h.routes.remove).not.toHaveBeenCalled();
  });
});

describe("removeAppStack (5.15)", () => {
  const plan = appStackTestPlan();

  it("removes routes, containers, networks in order and keeps volumes unless asked", async () => {
    const h = await setup();
    await deployed(h);
    await h.engine.publishAppStackRoutes({ plan, routes: ROUTES });
    const [web, worker] = [idOf(h, WEB), idOf(h, WORKER)];
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: false })).resolves.toEqual({
      removedComponents: ["worker", "web"],
      removedNetworks: ["app_edge", "app_internal"],
      removedVolumes: [],
      retainedVolumes: ["data"],
    });
    expect(mutations(h.fake.log)).toEqual([
      "ROUTES remove",
      `POST /containers/${worker}/stop?t=10`,
      `DELETE /containers/${worker}?force=true&v=true`,
      `POST /containers/${web}/stop?t=10`,
      `DELETE /containers/${web}?force=true&v=true`,
      `POST /networks/${EDGE}/disconnect`,
      `DELETE /networks/${EDGE}`,
      `DELETE /networks/${NET}`,
    ]);
    expect(h.fake.bodies.get(`POST /networks/${EDGE}/disconnect`)).toEqual([{ Container: PROXY, Force: true }]);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    expect(await readdir(h.root)).toEqual([]);
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: false })).resolves.toEqual({
      removedComponents: [],
      removedNetworks: [],
      removedVolumes: [],
      retainedVolumes: ["data"],
    });
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: true })).resolves.toMatchObject({ removedVolumes: ["data"] });
    expect(h.fake.volumes.has(VOL)).toBe(false);
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: true })).resolves.toEqual({
      removedComponents: [],
      removedNetworks: [],
      removedVolumes: [],
      retainedVolumes: [],
    });
    expect(mutations(h.fake.log)).toEqual(["ROUTES remove"]);
  });

  it("a volume still mounted is STACK_VOLUME_IN_USE", async () => {
    const h = await setup();
    await deployed(h);
    await foreignContainer(h, "borrower", {}, { HostConfig: { Mounts: [{ Type: "volume", Source: VOL, Target: "/x" }] } });
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: true })).rejects.toMatchObject({
      reason: "STACK_VOLUME_IN_USE",
      code: "RESOURCE_LOCKED",
      message: "A stack volume is still in use",
    });
  });

  it("a network used by a foreign container stops the removal", async () => {
    const h = await setup();
    await deployed(h);
    await foreignContainer(h, "squatter", {}, { HostConfig: { NetworkMode: NET } });
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: true })).rejects.toMatchObject({
      reason: "STACK_NAMESPACE_CONFLICT",
      message: "A stack network is still used by another container",
    });
    expect(h.fake.log.some((line) => line.startsWith("DELETE /volumes"))).toBe(false);
  });

  it("a refusal at a network, after the containers were removed, is not marked as one before the change (#325)", async () => {
    const h = await setup();
    await deployed(h);
    await foreignContainer(h, "squatter", {}, { HostConfig: { NetworkMode: NET } });
    const err = await h.engine.removeAppStack({ ...REF, removeVolumes: true }).then(
      () => undefined,
      (e: unknown) => e as { readonly reason?: unknown; readonly beforeChange?: unknown },
    );
    expect(err).toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(err?.beforeChange === true).toBe(false);
    expect(h.fake.containers.has(WEB)).toBe(false);
    expect(h.fake.containers.has(WORKER)).toBe(false);
  });

  it("refuses everything when a labelled object is not own", async () => {
    const h = await setup();
    await deployed(h);
    await h.fake.request("POST", "/networks/create", { Name: "elsewhere", Labels: { [APP_STACK_LABELS.stackId]: ID } });
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStack({ ...REF, removeVolumes: true })).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(mutations(h.fake.log)).toEqual([]);
    expect(h.routes.remove).not.toHaveBeenCalled();
  });
});

describe("removeAppStackComponents (5.15b)", () => {
  const plan = appStackTestPlan();

  it("removes only the named own containers and their secret dirs", async () => {
    const h = await setup();
    await deployed(h);
    await h.engine.publishAppStackRoutes({ plan, routes: ROUTES });
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStackComponents({ plan, componentKeys: ["worker", "ghost"] })).resolves.toEqual({
      removedComponents: ["worker"],
    });
    expect(h.fake.containers.has(WORKER)).toBe(false);
    expect(h.fake.containers.has(WEB)).toBe(true);
    expect(await exists(secretDir(h, "worker"))).toBe(false);
    expect(h.fake.volumes.has(VOL)).toBe(true);
    expect([...h.fake.networks.keys()]).toEqual(expect.arrayContaining([NET, EDGE]));
    expect(h.stored.has(ID)).toBe(true);
    expect(mutations(h.fake.log).every((line) => line.includes("/containers/"))).toBe(true);
    h.fake.log.length = 0;
    await expect(h.engine.removeAppStackComponents({ plan, componentKeys: ["worker"] })).resolves.toEqual({ removedComponents: [] });
    expect(mutations(h.fake.log)).toEqual([]);
  });

  it("a 409 delete waits for the concurrent removal", async () => {
    const h = await setup();
    await deployed(h);
    const id = idOf(h, WORKER);
    h.fake.failNext(new RegExp(`^DELETE /containers/${id}`), 409);
    h.fake.failNext(new RegExp(`^GET /containers/${id}/json`), 404);
    await expect(h.engine.removeAppStackComponents({ plan, componentKeys: ["worker"] })).resolves.toEqual({ removedComponents: ["worker"] });
  });
});

describe("getAppStackStatus (5.16)", () => {
  it("observes with GETs only and probes running components on the private network", async () => {
    const h = await setup();
    await deployed(h);
    const result = await h.engine.getAppStackStatus(REF);
    expect(AppStackStatusIpcResultSchema.parse(result)).toEqual(result);
    expect(result).toMatchObject({
      stackId: ID,
      observedAt: "2026-11-22T03:00:00.000Z",
      networks: { internal: true, edge: true },
      volumes: ["data"],
      routes: { published: false, hostnames: [] },
    });
    expect(result.components.map((c) => [c.componentKey, c.state, c.health, c.probe])).toEqual([
      ["web", "running", "healthy", "passed"],
      ["worker", "running", "healthy", "none"],
    ]);
    expect(result.components[0]).toMatchObject({ revisionId: "astr_0123456789abcdef", restartCount: 0, exitCode: null, oomKilled: false });
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.probe).toHaveBeenCalledWith({
      address: h.fake.containers.get(WEB)?.networks.get(NET),
      componentKey: "web",
      health: { kind: "http", port: 8080, timeoutSeconds: 3, path: "/healthz" },
    });
    expect(h.fake.log.every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("maps states, a failed probe and malformed labels", async () => {
    const h = await setup({ probe: async () => "failed" });
    await deployed(h);
    await h.engine.publishAppStackRoutes({ plan: appStackTestPlan(), routes: ROUTES });
    const web = h.fake.containers.get(WEB)!;
    const worker = h.fake.containers.get(WORKER)!;
    let result = await h.engine.getAppStackStatus(REF);
    expect(result.components[0]).toMatchObject({ health: "unhealthy", probe: "failed" });
    expect(result.routes).toEqual({ published: true, hostnames: ["shop.example.org"] });
    web.Labels[APP_STACK_LABELS.health] = "http:8080:99:/x";
    web.Labels[APP_STACK_LABELS.componentHash] = "bogus";
    worker.State = { ...worker.State, Status: "exited", Running: false, ExitCode: 137, OOMKilled: true };
    result = await h.engine.getAppStackStatus(REF);
    expect(result.components[0]).toMatchObject({ state: "running", health: "unhealthy", probe: "failed", componentHash: null });
    expect(result.components[1]).toMatchObject({ state: "exited", health: "stopped", probe: "not_run", exitCode: 137, oomKilled: true });
    web.State = { ...web.State, Restarting: true, Status: "restarting" };
    worker.State = { ...worker.State, Status: "dead" };
    result = await h.engine.getAppStackStatus(REF);
    expect(result.components.map((c) => [c.state, c.health, c.probe])).toEqual([
      ["restarting", "unhealthy", "not_run"],
      ["dead", "stopped", "not_run"],
    ]);
  });

  it("says whether each container was built by an earlier release of the builder, and never shows the label (#172)", async () => {
    const h = await setup();
    await deployed(h);
    const web = h.fake.containers.get(WEB)!;
    const worker = h.fake.containers.get(WORKER)!;
    const read = async () => {
      const result = await h.engine.getAppStackStatus(REF);
      expect(AppStackStatusIpcResultSchema.parse(result)).toEqual(result);
      expect(JSON.stringify(result)).not.toContain(APP_STACK_LABELS.bodyVersion);
      return result.components.map((c) => [c.componentKey, c.bodyCurrent]);
    };
    const current = String(APP_STACK_CONTAINER_BODY_VERSION);
    expect(web.Labels[APP_STACK_LABELS.bodyVersion]).toBe(current);
    expect(await read()).toEqual([["web", true], ["worker", true]]);

    // A container of a release before the label, and one of a lower number: older.
    delete web.Labels[APP_STACK_LABELS.bodyVersion];
    worker.Labels[APP_STACK_LABELS.bodyVersion] = String(APP_STACK_CONTAINER_BODY_VERSION - 1);
    expect(await read()).toEqual([["web", false], ["worker", false]]);

    // A higher number is never said to be older, and neither is a value that is no number.
    web.Labels[APP_STACK_LABELS.bodyVersion] = String(APP_STACK_CONTAINER_BODY_VERSION + 1);
    worker.Labels[APP_STACK_LABELS.bodyVersion] = "not-a-number";
    expect(await read()).toEqual([["web", true], ["worker", true]]);

    // It does not depend on what the container does: an exited one is read the same.
    delete web.Labels[APP_STACK_LABELS.bodyVersion];
    web.State = { ...web.State, Status: "exited", Running: false, ExitCode: 0 };
    expect(await read()).toEqual([["web", false], ["worker", true]]);
    expect(h.fake.log.every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("a created component is stopped and never started", async () => {
    const h = await setup();
    await prepared(h);
    const result = await h.engine.getAppStackStatus(REF);
    expect(result.components[0]).toMatchObject({ state: "created", health: "stopped", probe: "not_run", startedAt: null });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.fake.log.every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("refuses when a labelled object is not own", async () => {
    const h = await setup();
    await foreignContainer(h, "lookalike", { [APP_STACK_LABELS.stackId]: ID });
    await expect(h.engine.getAppStackStatus(REF)).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
  });

  describe("a component that checks its health by a command (#45)", () => {
    const COMMAND = ["healthcheck.sh", "--connect"];
    const withCommand = { ...REF, healthCommands: [{ componentKey: "web", command: COMMAND, intervalSeconds: 10 }] };
    /** The web container checks by a command: its label says so, with the time limit it keeps. */
    const checksByCommand = (h: Harness) => {
      h.fake.containers.get(WEB)!.Labels[APP_STACK_LABELS.health] = "exec:4";
    };

    it("hands the check the container it listed, its start, the limit of its label and the command of the request, and never probes a port", async () => {
      const h = await setup({ healthExec: async () => "passed" });
      await deployed(h);
      checksByCommand(h);
      const result = await h.engine.getAppStackStatus(withCommand);
      expect(AppStackStatusIpcResultSchema.parse(result)).toEqual(result);
      expect(result.components.map((c) => [c.componentKey, c.health, c.probe])).toEqual([
        ["web", "healthy", "passed"],
        ["worker", "healthy", "none"],
      ]);
      expect(h.healthExec).toHaveBeenCalledTimes(1);
      expect(h.healthExec).toHaveBeenCalledWith({
        containerId: idOf(h, WEB),
        startedAt: h.fake.containers.get(WEB)!.State.StartedAt,
        timeoutSeconds: 4,
        command: COMMAND,
        intervalSeconds: 10,
      });
      expect(h.probe).not.toHaveBeenCalled();
      // The engine only reads: whatever runs a command is not this call.
      expect(h.fake.log.every((line) => line.startsWith("GET "))).toBe(true);
    });

    it("reports a check that has not finished its first run as not run, and never as a failed one (#365)", async () => {
      const h = await setup({ healthExec: async () => "not_run" });
      await deployed(h);
      checksByCommand(h);
      const result = await h.engine.getAppStackStatus(withCommand);
      expect(AppStackStatusIpcResultSchema.parse(result)).toEqual(result);
      // The contract has no word between healthy and unhealthy: a running component that is not healthy reads as before
      // for a reader that does not look at the probe, and the probe says why.
      expect(result.components[0]).toMatchObject({ componentKey: "web", state: "running", health: "unhealthy", probe: "not_run" });
    });

    it("reports a command that failed as unhealthy, and a check that could not be made the same", async () => {
      const failed = await setup({ healthExec: async () => "failed" });
      await deployed(failed);
      checksByCommand(failed);
      expect((await failed.engine.getAppStackStatus(withCommand)).components[0]).toMatchObject({ health: "unhealthy", probe: "failed" });

      // No check wired at all: never healthy for a health nothing checked, and never a port probe instead.
      const none = await setup();
      await deployed(none);
      checksByCommand(none);
      expect((await none.engine.getAppStackStatus(withCommand)).components[0]).toMatchObject({ health: "unhealthy", probe: "failed" });
      expect(none.probe).not.toHaveBeenCalled();
    });

    it("runs nothing for a label that says exec when the request has no command for it", async () => {
      const h = await setup({ healthExec: async () => "passed" });
      await deployed(h);
      checksByCommand(h);
      for (const req of [REF, { ...REF, healthCommands: [] }, { ...REF, healthCommands: [{ componentKey: "worker", command: COMMAND, intervalSeconds: 10 }] }]) {
        const result = await h.engine.getAppStackStatus(req);
        expect(result.components[0]).toMatchObject({ health: "unhealthy", probe: "failed" });
      }
      expect(h.healthExec).not.toHaveBeenCalled();
      expect(h.probe).not.toHaveBeenCalled();
    });

    it("lets the label decide: a command for a component whose label says http is not run, and the port is probed as before", async () => {
      const h = await setup({ healthExec: async () => "failed" });
      await deployed(h);
      const result = await h.engine.getAppStackStatus(withCommand);
      expect(result.components[0]).toMatchObject({ health: "healthy", probe: "passed" });
      expect(h.healthExec).not.toHaveBeenCalled();
      expect(h.probe).toHaveBeenCalledTimes(1);
    });

    it("checks nothing in a component that is not running, and ignores a command for a key with no container", async () => {
      const h = await setup({ healthExec: async () => "passed" });
      await deployed(h);
      checksByCommand(h);
      h.fake.containers.get(WEB)!.State = { ...h.fake.containers.get(WEB)!.State, Status: "exited", Running: false, ExitCode: 1 };
      const result = await h.engine.getAppStackStatus({
        ...withCommand,
        healthCommands: [...withCommand.healthCommands, { componentKey: "ghost", command: COMMAND, intervalSeconds: 10 }],
      });
      expect(result.components[0]).toMatchObject({ state: "exited", health: "stopped", probe: "not_run" });
      expect(result.components).toHaveLength(2);
      expect(h.healthExec).not.toHaveBeenCalled();
    });

    it("keeps a malformed exec label as a failed check", async () => {
      const h = await setup({ healthExec: async () => "passed" });
      await deployed(h);
      for (const label of ["exec", "exec:", "exec:0", "exec:31", "exec:4:/x", "EXEC:4"]) {
        h.fake.containers.get(WEB)!.Labels[APP_STACK_LABELS.health] = label;
        expect((await h.engine.getAppStackStatus(withCommand)).components[0]).toMatchObject({ health: "unhealthy", probe: "failed" });
      }
      expect(h.healthExec).not.toHaveBeenCalled();
    });
  });
});

describe("getAppStackWritableSizes (issue #47)", () => {
  const LIST = `GET /containers/json?all=true&size=true&filters=${enc(JSON.stringify({ label: [`${APP_STACK_LABELS.stackId}=${ID}`] }))}`;
  const sizes = (h: Harness) => h.engine.getAppStackWritableSizes(REF);

  it("asks the Engine once, for the containers of this application only, with their sizes", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.containers.get(WEB)!.sizeRw = 3_000_000_000;
    await sizes(h);
    expect(h.fake.log).toEqual([LIST]);
    expect(h.probe).not.toHaveBeenCalled();
  });

  it("maps SizeRw to the component key, a zero to 0 and an absent size to null, by key", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.containers.get(WORKER)!.sizeRw = 0;
    await expect(sizes(h)).resolves.toEqual({ components: [{ componentKey: "web", writableBytes: null }, { componentKey: "worker", writableBytes: 0 }] });
    h.fake.containers.get(WEB)!.sizeRw = 2_147_483_649;
    const result = await sizes(h);
    expect(result.components).toEqual([{ componentKey: "web", writableBytes: 2_147_483_649 }, { componentKey: "worker", writableBytes: 0 }]);
    expect(AppStackWritableSizesIpcResultSchema.parse(result)).toEqual(result);
  });

  it.each([[-1], [1.5], ["10"], [null], [Number.MAX_SAFE_INTEGER + 2]])("a size the Engine could not compute (%s) is null", async (size) => {
    const h = await setup();
    await deployed(h);
    h.fake.containers.get(WEB)!.sizeRw = size;
    expect((await sizes(h)).components[0]).toEqual({ componentKey: "web", writableBytes: null });
  });

  it("drops a container that carries the label and is not own, and every other application's", async () => {
    const h = await setup();
    await deployed(h);
    await foreignContainer(h, "lookalike", { [APP_STACK_LABELS.stackId]: ID });
    await foreignContainer(h, "other", { [APP_STACK_LABELS.stackId]: "stk_fedcba9876543210" });
    h.fake.containers.get("lookalike")!.sizeRw = 9_000_000_000;
    h.fake.containers.get("other")!.sizeRw = 9_000_000_000;
    h.fake.containers.get(WEB)!.sizeRw = 5;
    await expect(sizes(h)).resolves.toEqual({ components: [{ componentKey: "web", writableBytes: 5 }, { componentKey: "worker", writableBytes: null }] });
  });

  it("returns no container id, and only reads", async () => {
    const h = await setup();
    await deployed(h);
    h.fake.containers.get(WEB)!.sizeRw = 7;
    const result = await sizes(h);
    expect(Object.keys(result)).toEqual(["components"]);
    for (const component of result.components) expect(Object.keys(component).sort()).toEqual(["componentKey", "writableBytes"]);
    for (const container of h.fake.containers.values()) expect(JSON.stringify(result)).not.toContain(container.Id);
    expect(h.fake.log.every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("an application with no container has no component, and an Engine that refuses the list is an error", async () => {
    const h = await setup();
    await expect(sizes(h)).resolves.toEqual({ components: [] });
    h.fake.failNext(/^GET \/containers\/json/, 500);
    await expect(sizes(h)).rejects.toBeDefined();
  });
});

describe("getAppStackComponentLogs (5.17)", () => {
  const AT = "2026-11-22T03:00:00.000000000Z";
  const logs = (h: Harness) => h.fake.containers.get(WORKER)?.logs ?? [];
  const read = (h: Harness, tail = 50) => h.engine.getAppStackComponentLogs({ ...REF, componentKey: "worker", tail });

  it("returns the masked tail of an own component", async () => {
    const h = await setup();
    await deployed(h);
    logs(h).push({ stream: "stdout", payload: "dropped\n" }, { stream: "stdout", payload: `${AT} key=${SECRET} ok\r\n` }, { stream: "stderr", payload: "plain\n" });
    await expect(read(h, 2)).resolves.toEqual([
      { at: AT, stream: "stdout", text: "key=[REDACTED] ok" },
      { at: null, stream: "stderr", text: "plain" },
    ]);
    expect(h.fake.log).toEqual([`GET /containers/${enc(WORKER)}/json`, `GET /containers/${idOf(h, WORKER)}/logs?stdout=1&stderr=1&timestamps=1&tail=2`]);
    expect(h.readLogs).not.toHaveBeenCalled();
  });

  it("cleans each line before it masks it, and keeps a value masked that a hidden character was put inside (#229)", async () => {
    const h = await setup();
    await deployed(h);
    // The component's own value holds a direction character: the line may show it raw, or already cleaned.
    await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: "pass\u202Eword-9981" });
    const readable = "arabic مرحبا hebrew שלום èéü 👨\u200D👩\tcol";
    logs(h).push(
      { stream: "stdout", payload: `${AT} key=pass\u202Eword-9981 ok\n` },
      { stream: "stdout", payload: `${AT} key=password-9981 ok\n` },
      { stream: "stdout", payload: `${AT} key=pa\u2066ssword-9981 ok\n` },
      { stream: "stderr", payload: `GET /evil\u202Etxt.exe 200\u0007\n` },
      { stream: "stdout", payload: `${AT} ${readable}\n` },
    );
    expect(await read(h)).toEqual([
      { at: AT, stream: "stdout", text: "key=[REDACTED] ok" },
      { at: AT, stream: "stdout", text: "key=[REDACTED] ok" },
      { at: AT, stream: "stdout", text: "key=[REDACTED] ok" },
      { at: null, stream: "stderr", text: "GET /eviltxt.exe 200" },
      { at: AT, stream: "stdout", text: readable },
    ]);
  });

  it("masks the value of the component when the line printed it with a direction character inside", async () => {
    const h = await setup();
    await deployed(h);
    logs(h).push({ stream: "stdout", payload: `${AT} key=${SECRET.slice(0, 7)}\u202E${SECRET.slice(7)} ok\n` });
    expect((await read(h)).map((line) => line.text)).toEqual(["key=[REDACTED] ok"]);
  });

  it("masks a value of the component when only its cleaned form is six characters long", async () => {
    const h = await setup();
    await deployed(h);
    await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: "abc\u202E\u202Edef" });
    logs(h).push({ stream: "stdout", payload: `${AT} key=abcdef\n` });
    expect((await read(h)).map((line) => line.text)).toEqual(["key=[REDACTED]"]);
  });

  it("refuses a value whose cleaned form is shorter than six characters, which a cleaned line would show as it is (#229)", async () => {
    const h = await setup();
    await deployed(h);
    await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: "a\u202E\u202E\u202Ebcde" });
    logs(h).push({ stream: "stdout", payload: `${AT} key=abcde\n` });
    await expect(read(h)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "The logs of component worker cannot be masked" });
    expect(h.fake.log.some((line) => line.includes("/logs?"))).toBe(false);
  });

  it("masks a value that crosses the 2 000-character cut of its line", async () => {
    const h = await setup();
    await deployed(h);
    logs(h).push({ stream: "stdout", payload: `${AT} ${"x".repeat(1_990)}${SECRET}@cache\n` });
    expect((await read(h))[0]?.text).toBe(`${"x".repeat(1_990)}[REDACTED]`);
  });

  it("joins a line Docker split into frames and drops the line the 2 MiB read limit cut", async () => {
    const h = await setup();
    await deployed(h);
    logs(h).push({ stream: "stdout", payload: `${AT} key=${SECRET.slice(0, 7)}` }, { stream: "stdout", payload: `${AT} ${SECRET.slice(7)} done\n` });
    expect(await read(h)).toEqual([{ at: AT, stream: "stdout", text: "key=[REDACTED] done" }]);
    // The read keeps the first 2 MiB: the second frame's payload starts at byte 8 + filler + 8 and is cut 8 characters into the value.
    const filler = 2 * 1024 * 1024 - 8 - 8 - "key=".length - 8;
    logs(h).splice(0, 2, { stream: "stdout", payload: "x".repeat(filler - 1) + "\n" }, { stream: "stderr", payload: `key=${SECRET}\n` });
    expect(await read(h)).toEqual([{ at: null, stream: "stdout", text: "x".repeat(2_000) }]);
  });

  describe("a value Docker split into 16 KiB frames", () => {
    const ASCII = "Kx9vQ2mT7pLw4rZs8nBd3hFj6yGc1aVe5uXo0iNk";
    const WIDE = "秘密钥匙安全口令保护数据";
    const frame = (stream: 1 | 2, payload: Buffer | string) => {
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(Buffer.byteLength(payload), 4);
      return Buffer.concat([header, Buffer.from(payload)]);
    };
    /** A frame of 16 KiB of message ending with the value's first `split` bytes, then its continuation frame. */
    const splitLine = (value: string, split: number, lead = 16_384 - split) => {
      const bytes = Buffer.from(value);
      return [
        frame(1, Buffer.concat([Buffer.from(`${AT} `), Buffer.alloc(lead, "m"), bytes.subarray(0, split)])),
        frame(1, Buffer.concat([Buffer.from(`${AT} `), bytes.subarray(split), Buffer.from(" end\n")])),
      ] as const;
    };
    /** Filler before `frames` so the read limit cuts them `cut` bytes in. */
    const cutAt = (frames: readonly Buffer[], cut: number) =>
      Buffer.concat([frame(1, `${".".repeat(LOG_READ_MAX_BYTES - cut - 9)}\n`), ...frames]);
    const serve = (h: Harness, body: Buffer) =>
      h.request.mockImplementation(async (method, endpointPath, payload, options) =>
        endpointPath.includes("/logs?")
          ? { statusCode: 200, body: body.subarray(0, options?.maxBodyBytes) }
          : h.fake.request(method, endpointPath, payload, options),
      );
    /** Every six consecutive characters of the value that a line shows. */
    const leaks = (lines: readonly ServiceLogLine[], value: string) =>
      Array.from({ length: value.length - 5 }, (_, i) => value.slice(i, i + 6)).filter((piece) => lines.some((line) => line.text.includes(piece)));

    async function stack() {
      const h = await setup();
      await deployed(h);
      // The folder is written whole: the file the worker's container was given stays, or the read is refused (BUG-43).
      await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: SECRET, ascii: ASCII, wide: WIDE });
      return h;
    }

    it("drops the continuation the read limit cut instead of returning a middle piece of the value", async () => {
      const h = await stack();
      const frames = splitLine(ASCII, 15);
      serve(h, cutAt(frames, frames[0].length + 8 + `${AT} `.length + 18));
      const lines = await read(h);
      expect(leaks(lines, ASCII)).toEqual([]);
      expect(lines).toEqual([{ at: null, stream: "stdout", text: ".".repeat(2_000) }]);
    });

    it("masks a value of three-byte characters split inside a character", async () => {
      const h = await stack();
      serve(h, Buffer.concat(splitLine(WIDE, 3 * 5 + 1, 4)));
      expect(await read(h)).toEqual([{ at: AT, stream: "stdout", text: "mmmm[REDACTED] end" }]);
    });

    it("never returns six consecutive characters of the value over 300 seeded layouts", { timeout: 60_000 }, async () => {
      const h = await stack();
      let seed = 20_261_122;
      const random = (n: number) => {
        seed = (seed * 48_271) % 2_147_483_647;
        return Math.floor((seed / 2_147_483_647) * n);
      };
      for (let run = 0; run < 300; run++) {
        const value = run % 2 === 0 ? ASCII : WIDE;
        const size = Buffer.byteLength(value);
        const frames = splitLine(value, 1 + random(size - 1));
        const length = frames[0].length + frames[1].length;
        const cut = 16_384 - 64 + random(length - 16_384 + 64 + 32);
        const body = cut > length ? Buffer.concat([frame(2, "plain\n"), ...frames]) : cutAt(frames, cut);
        serve(h, body);
        expect(leaks(await read(h), value), `run ${String(run)}, cut ${String(cut)}`).toEqual([]);
      }
    });
  });

  describe("a value it could not mask (BUG-43)", () => {
    const unmaskable = (key: string) => ({ code: "DOCKER_ENGINE_UNAVAILABLE", message: `The logs of component ${key} cannot be masked` });
    const readOf = (h: Harness, componentKey: string) => h.engine.getAppStackComponentLogs({ ...REF, componentKey, tail: 50 });
    const readLogs = (h: Harness) => h.fake.log.some((line) => line.includes("/logs?"));
    const TOKEN = "t0ken-value-77";
    /** worker is given two secret files. */
    const twoFiles = () => {
      const plan = appStackTestPlan();
      return rehash({
        ...plan,
        components: plan.components.map((c) =>
          c.key === "worker" ? { ...c, secretFiles: [{ envName: "API_TOKEN_FILE", parameterKey: "api_token", version: 1 }, ...c.secretFiles] } : c,
        ),
      });
    };
    async function twoFilesDeployed(h: Harness) {
      const plan = twoFiles();
      await prepared(h, plan);
      await h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
      await h.engine.startAppStackComponent({
        plan,
        componentKey: "worker",
        secretFileContents: [...SECRETS, { parameterKey: "api_token", version: 1, content: TOKEN }],
      });
      logs(h).push({ stream: "stdout", payload: `${AT} key=${SECRET} token=${TOKEN}\n` });
      h.fake.log.length = 0;
    }
    /** What Docker does after a host reboot emptied the tmpfs: it makes each missing bind source a directory. */
    async function recreatedByDocker(h: Harness) {
      for (const entry of await readdir(h.root)) await rm(path.join(h.root, entry), { recursive: true, force: true });
      for (const container of h.fake.containers.values()) {
        for (const bind of container.HostConfig?.Binds ?? []) await mkdir(bind.split(":")[0] ?? "", { recursive: true });
      }
    }

    it("masks every file of a container given two secret files, when the folder holds both", async () => {
      const h = await setup();
      await twoFilesDeployed(h);
      expect((await readOf(h, "worker")).map((line) => line.text)).toEqual(["key=[REDACTED] token=[REDACTED]"]);
    });

    it("refuses, before any log read, when one file the container was given is missing", async () => {
      const h = await setup();
      await twoFilesDeployed(h);
      await rm(path.join(secretDir(h, "worker"), "api_token"));
      await expect(readOf(h, "worker")).rejects.toMatchObject(unmaskable("worker"));
      expect(readLogs(h)).toBe(false);
    });

    it("refuses when the folder is gone, and when Docker recreated each bind source as a directory", async () => {
      const h = await setup();
      await twoFilesDeployed(h);
      await rm(secretDir(h, "worker"), { recursive: true, force: true });
      await expect(readOf(h, "worker")).rejects.toMatchObject(unmaskable("worker"));
      await recreatedByDocker(h);
      expect((await readdir(secretDir(h, "worker"))).sort()).toEqual(["api_token", "shared_key"]);
      await expect(readOf(h, "worker")).rejects.toMatchObject(unmaskable("worker"));
      expect(readLogs(h)).toBe(false);
    });

    it("reads a container given no secret file, with its folder and without", async () => {
      const h = await setup();
      await deployed(h);
      const web = h.fake.containers.get(WEB)!;
      web.logs.push({ stream: "stdout", payload: `${AT} GET / 200\n` });
      expect(web.HostConfig).toEqual({ Binds: [] });
      await expect(exists(secretDir(h, "web"))).resolves.toBe(false);
      await expect(readOf(h, "web")).resolves.toEqual([{ at: AT, stream: "stdout", text: "GET / 200" }]);
      await mkdir(secretDir(h, "web"));
      await expect(readOf(h, "web")).resolves.toEqual([{ at: AT, stream: "stdout", text: "GET / 200" }]);
      // Docker's answer for a container created without binds: no list, or null.
      for (const host of [{ Binds: null }, {}]) {
        web.HostConfig = host as FakeHostConfig;
        await expect(readOf(h, "web")).resolves.toEqual([{ at: AT, stream: "stdout", text: "GET / 200" }]);
      }
    });

    it("never counts or reads a bind to another target, wherever its source is", async () => {
      const h = await setup();
      await deployed(h);
      const elsewhere = path.join(h.root, "elsewhere");
      await mkdir(elsewhere);
      await writeFile(path.join(elsewhere, "token"), TOKEN);
      const web = h.fake.containers.get(WEB)!;
      web.HostConfig = {
        Binds: [
          `${path.join(elsewhere, "token")}:/etc/token:ro`,
          `${path.join(secretDir(h, "worker"), "shared_key")}:/srv/shared_key:ro`,
          `${path.join(secretDir(h, "web"), "sub", "x")}:/run/secrets-old/x:ro`,
          `${path.join(elsewhere, "missing")}:/run/secretsx`,
          "app_data:/var/lib/data",
        ],
      };
      web.logs.push({ stream: "stdout", payload: `${AT} token=${TOKEN}\n` });
      await expect(readOf(h, "web")).resolves.toEqual([{ at: AT, stream: "stdout", text: `token=${TOKEN}` }]);
    });

    it("refuses, before any log read, a secret file bound from anywhere but that file of the component's folder", async () => {
      // The container reads /run/secrets/<key> whatever its source: one made before the secrets root moved, or given
      // another folder's file, is refused, though the component's own folder holds the file.
      const h = await setup();
      await deployed(h);
      logs(h).push({ stream: "stdout", payload: `${AT} key=${SECRET}\n` });
      const worker = h.fake.containers.get(WORKER)!;
      const own = worker.HostConfig?.Binds ?? [];
      const file = path.join(secretDir(h, "worker"), "shared_key");
      expect(own).toEqual([`${file}:/run/secrets/shared_key:ro`]);
      const earlier = path.join(h.root, "earlier-root", `app_${ID}__worker`);
      await mkdir(earlier, { recursive: true });
      await writeFile(path.join(earlier, "shared_key"), SECRET);
      for (const bind of [
        `${path.join(earlier, "shared_key")}:/run/secrets/shared_key:ro`, // an earlier secrets root
        `${path.join(secretDir(h, "web"), "shared_key")}:/run/secrets/shared_key:ro`, // another component's folder
        `${path.join(h.root, "elsewhere", "token")}:/run/secrets/token:ro`,
        `${path.join(secretDir(h, "worker"), "sub", "x")}:/run/secrets/x:ro`, // a nested path of its folder
        `${secretDir(h, "worker")}:/run/secrets:ro`, // the folder itself
        `${file}:/run/secrets/shared_key`, // writable
        `${file}:/run/secrets/shared_key:rw`,
        `${file}:/run//secrets/shared_key:ro`, // the same target spelled otherwise
        `${path.join(h.root, "elsewhere")}:/run:ro`, // a folder that holds /run/secrets
      ]) {
        worker.HostConfig = { Binds: [bind] };
        await expect(readOf(h, "worker"), bind).rejects.toMatchObject(unmaskable("worker"));
      }
      expect(readLogs(h)).toBe(false);
      worker.HostConfig = { Binds: own };
      expect((await readOf(h, "worker")).map((line) => line.text)).toEqual(["key=[REDACTED]"]);
    });

    it("refuses an inspect whose binds cannot be read", async () => {
      const h = await setup();
      await deployed(h);
      logs(h).push({ stream: "stdout", payload: `${AT} key=${SECRET}\n` });
      const worker = h.fake.containers.get(WORKER)!;
      const own = worker.HostConfig?.Binds ?? [];
      for (const host of [
        { Binds: [...own, "no-target"] },
        { Binds: [...own, `${path.join(secretDir(h, "worker"), "shared_key")}:`] },
        { Binds: [...own, 42] },
        { Binds: own.join(",") },
        null,
      ]) {
        worker.HostConfig = host as FakeHostConfig;
        await expect(readOf(h, "worker")).rejects.toMatchObject(unmaskable("worker"));
      }
      expect(readLogs(h)).toBe(false);
      worker.HostConfig = { Binds: own };
      expect((await readOf(h, "worker")).map((line) => line.text)).toEqual(["key=[REDACTED]"]);
    });

    it("refuses a container built with a secret file the plan it was first installed from did not have", async () => {
      // The reviewer's case: an upgrade gives web its first secret file, then a reboot; the API's stored "applied" plan
      // may still be the older one, and the executor asks it nothing.
      const h = await setup();
      await deployed(h);
      const plan = appStackTestPlan();
      const upgraded = rehash({
        ...plan,
        components: plan.components.map((c) =>
          c.key === "web" ? { ...c, secretFiles: [{ envName: "WEB_TOKEN_FILE", parameterKey: "web_token", version: 1 }] } : c,
        ),
      });
      await h.engine.createAppStackComponents({ plan: upgraded });
      await h.engine.startAppStackComponent({ plan: upgraded, componentKey: "web", secretFileContents: [{ parameterKey: "web_token", version: 1, content: TOKEN }] });
      h.fake.containers.get(WEB)?.logs.push({ stream: "stdout", payload: `${AT} token=${TOKEN}\n` });
      expect((await readOf(h, "web")).map((line) => line.text)).toEqual(["token=[REDACTED]"]);
      await rm(secretDir(h, "web"), { recursive: true, force: true });
      const gone = await readOf(h, "web").then(() => null, (err: unknown) => err);
      expect(gone).toMatchObject(unmaskable("web"));
      await recreatedByDocker(h);
      const recreated = await readOf(h, "web").then(() => null, (err: unknown) => err);
      expect(recreated).toMatchObject(unmaskable("web"));
      expect(JSON.stringify([String(gone), String(recreated)])).not.toContain(TOKEN);
    });

    it("refuses a stored value shorter than six characters, which it would show as it is", async () => {
      const h = await setup();
      await deployed(h);
      await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: "abcde" });
      logs(h).push({ stream: "stdout", payload: `${AT} key=abcde\n` });
      await expect(readOf(h, "worker")).rejects.toMatchObject(unmaskable("worker"));
      expect(readLogs(h)).toBe(false);
    });

    it("masks the value as a URL or a form writes it", async () => {
      const h = await setup();
      await deployed(h);
      const value = "Pa ss&wd+42/x";
      await writeAppStackComponentSecrets(h.root, ID, "worker", { shared_key: value });
      logs(h).push(
        { stream: "stdout", payload: `${AT} GET /login?p=${encodeURIComponent(value)}&next=/\n` },
        { stream: "stdout", payload: `${AT} body p=${encodeURIComponent(value).replace(/%20/g, "+")}&ok=1\n` },
        { stream: "stdout", payload: `${AT} plain ${value} end\n` },
      );
      expect((await readOf(h, "worker")).map((line) => line.text)).toEqual([
        "GET /login?p=[REDACTED]&next=/",
        "body p=[REDACTED]&ok=1",
        "plain [REDACTED] end",
      ]);
    });
  });

  it.each([
    [404, { code: "NOT_FOUND", message: "Component not found" }],
    [500, { code: "DOCKER_ENGINE_UNAVAILABLE", message: "Failed to read service logs (HTTP 500)" }],
  ])("a log read answered %s is refused", async (status, error) => {
    const h = await setup();
    await deployed(h);
    h.fake.failNext(/\/logs\?/, status);
    await expect(read(h)).rejects.toMatchObject(error);
  });

  it("an absent component is NOT_FOUND and a foreign one a conflict", async () => {
    const h = await setup();
    await expect(h.engine.getAppStackComponentLogs({ ...REF, componentKey: "web", tail: 5 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Component not found",
    });
    await foreignContainer(h, WEB);
    await expect(h.engine.getAppStackComponentLogs({ ...REF, componentKey: "web", tail: 5 })).rejects.toMatchObject({
      reason: "STACK_NAMESPACE_CONFLICT",
    });
    expect(h.readLogs).not.toHaveBeenCalled();
  });
});

describe("busy lock", () => {
  it("refuses a second change of the same stack while one runs; reads and other stacks pass", async () => {
    const h = await setup();
    await deployed(h);
    const plan = appStackTestPlan();
    const held = h.fake.hold(/^GET \/networks\/hp_appnet_/);
    const first = h.engine.prepareAppStack({ plan });
    for (const call of [
      () => h.engine.prepareAppStack({ plan }),
      () => h.engine.stopAppStack(REF),
      () => h.engine.removeAppStack({ ...REF, removeVolumes: false }),
      () => h.engine.unpublishAppStackRoutes(REF),
    ]) {
      await expect(call()).rejects.toMatchObject({
        reason: "STACK_BUSY",
        code: "RESOURCE_LOCKED",
        message: "Another change of this application stack is running",
      });
    }
    await expect(h.engine.getAppStackStatus(REF)).resolves.toMatchObject({ stackId: ID });
    await expect(h.engine.stopAppStack({ stackId: "stk_other", organizationId: ORG })).resolves.toEqual({ components: [] });
    held.release();
    await first;
    await expect(h.engine.prepareAppStack({ plan })).resolves.toBeDefined();
  });

  it("a status read says the stack is being changed while a change holds it, and not before or after (issue #97)", async () => {
    const h = await setup();
    await deployed(h);
    const plan = appStackTestPlan();
    await expect(h.engine.getAppStackStatus(REF)).resolves.toMatchObject({ changing: false });
    const held = h.fake.hold(/^GET \/networks\/hp_appnet_/);
    const change = h.engine.prepareAppStack({ plan });
    const during = await h.engine.getAppStackStatus(REF);
    expect(during.changing).toBe(true);
    expect(AppStackStatusIpcResultSchema.parse(during)).toEqual(during);
    // The read took no lock and changed nothing it reports, and the Engine's own ids stay out of the answer.
    expect(h.engine.isChanging(ID)).toBe(true);
    for (const container of h.fake.containers.values()) expect(JSON.stringify(during)).not.toContain(container.Id);
    held.release();
    await change;
    const after = await h.engine.getAppStackStatus(REF);
    expect(after.changing).toBe(false);
    expect(h.engine.isChanging(ID)).toBe(false);
    await expect(h.engine.prepareAppStack({ plan })).resolves.toBeDefined();
  });

  it("a status read that began during a change still says so when the change ends while it reads (issue #97)", async () => {
    const h = await setup();
    await deployed(h);
    const plan = appStackTestPlan();
    const change = h.fake.hold(/^GET \/networks\/hp_appnet_/);
    const changing = h.engine.prepareAppStack({ plan });
    // The read lists containers and networks, then waits on the volumes while the change finishes: its listing is
    // from before the end of the change, so it must not report a stack that is no longer held.
    const reading = h.fake.hold(/^GET \/volumes\?filters=/);
    const status = h.engine.getAppStackStatus(REF);
    await vi.waitFor(() => expect(h.fake.log.some((line) => line.startsWith("GET /volumes?filters="))).toBe(true));
    change.release();
    await changing;
    expect(h.engine.isChanging(ID)).toBe(false);
    reading.release();
    expect((await status).changing).toBe(true);
    expect((await h.engine.getAppStackStatus(REF)).changing).toBe(false);
  });

  it("is released after a failure", async () => {
    const h = await setup();
    h.fake.failNext(/^GET \/networks/, 500);
    await expect(h.engine.prepareAppStack({ plan: appStackTestPlan() })).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    await expect(h.engine.prepareAppStack({ plan: appStackTestPlan() })).resolves.toBeDefined();
  });
});

describe("the backup lane of the application (ADR-0038 K4)", () => {
  /** The runner's side of the lane: a copy, restore or removal job of the application holds it while `job` is true. */
  function backupLanes() {
    const held = new Set<string>();
    const state = { job: false, asked: [] as string[] };
    const holdAppStackLane = (stackId: string): (() => void) | null => {
      state.asked.push(stackId);
      if (state.job || held.has(stackId)) return null;
      held.add(stackId);
      return () => void held.delete(stackId);
    };
    return { held, state, holdAppStackLane };
  }
  const withLanes = (h: Harness, lanes: ReturnType<typeof backupLanes>) =>
    new AppStackEngine({ ...h, request: h.fake.request, secretsRootDir: h.root, pullMissingImages: true, allowlist: TEST_ALLOWLIST, backupLanes: lanes });
  const plan = appStackTestPlan();
  const web = { plan, componentKey: "web", secretFileContents: [] };

  it("refuses start, restart, create and remove with no Engine request while a job holds it; the other calls do not ask", async () => {
    const h = await setup();
    await prepared(h);
    const lanes = backupLanes();
    const engine = withLanes(h, lanes);
    lanes.state.job = true;
    for (const call of [
      () => engine.startAppStackComponent(web),
      () => engine.restartAppStackComponent(web),
      () => engine.createAppStackComponents({ plan }),
      () => engine.removeAppStack({ ...REF, removeVolumes: false }),
      () => engine.removeAppStackComponents({ plan, componentKeys: ["worker"] }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        reason: "STACK_BUSY",
        code: "RESOURCE_LOCKED",
        message: "A backup or a restore of this application is running",
      });
    }
    expect(h.fake.log).toEqual([]);
    expect(lanes.state.asked).toEqual([ID, ID, ID, ID, ID]);
    expect(h.fake.containers.has(WORKER)).toBe(true);
    // Stopping, reading and preparing never make the application write to its volumes.
    await engine.stopAppStack(REF);
    await engine.unpublishAppStackRoutes(REF);
    await engine.pullAppStackImage({ plan, image: IMAGE });
    await engine.prepareAppStack({ plan });
    await engine.getAppStackStatus(REF);
    expect(lanes.state.asked).toHaveLength(5);
  });

  it("is held for the whole change and given back after it, also after a refusal or a failure", async () => {
    const h = await setup();
    await prepared(h);
    const lanes = backupLanes();
    const engine = withLanes(h, lanes);
    const held = h.fake.hold(/^POST \/containers\/[^/]+\/start$/);
    const starting = engine.startAppStackComponent(web);
    await vi.waitFor(() => expect(h.fake.log.some((line) => line.endsWith("/start"))).toBe(true));
    expect([...lanes.held]).toEqual([ID]);
    held.release();
    await expect(starting).resolves.toMatchObject({ outcome: "started" });
    expect(lanes.held.size).toBe(0);
    await expect(engine.startAppStackComponent({ ...web, componentKey: "other" })).rejects.toMatchObject({ reason: "STACK_PLAN_INVALID" });
    expect(lanes.held.size).toBe(0);
    h.fake.failNext(/^POST \/containers\/[^/]+\/restart/, 500);
    await expect(engine.restartAppStackComponent(web)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(lanes.held.size).toBe(0);
    await expect(engine.removeAppStack({ ...REF, removeVolumes: true })).resolves.toBeDefined();
    expect(lanes.held.size).toBe(0);
  });

  /** A job container of the application's backups that outlived its job (its kill or its removal failed). */
  const JOB = `hp_bk_op_${"7".repeat(32)}-apply_rs_data`;

  it("refuses start, restart, create and remove while a job container of its backups runs, whether a job holds the lane or not", async () => {
    const h = await setup();
    await prepared(h);
    await foreignContainer(h, JOB, { "io.hostingpanel.role": "site_job", "io.hostingpanel.app_backup_of": ID });
    await h.fake.request("POST", `/containers/${JOB}/start`);
    h.fake.log.length = 0;
    const lanes = backupLanes();
    for (const engine of [h.engine, withLanes(h, lanes)]) {
      for (const call of [
        () => engine.startAppStackComponent(web),
        () => engine.restartAppStackComponent(web),
        () => engine.createAppStackComponents({ plan }),
        () => engine.removeAppStack({ ...REF, removeVolumes: false }),
        () => engine.removeAppStackComponents({ plan, componentKeys: ["worker"] }),
      ]) {
        await expect(call()).rejects.toMatchObject({ reason: "STACK_BUSY", code: "RESOURCE_LOCKED" });
      }
      // One list of the job containers per call, all states, and nothing else reaches Docker.
      expect(h.fake.log).toEqual([JOB_LIST, JOB_LIST, JOB_LIST, JOB_LIST, JOB_LIST]);
      h.fake.log.length = 0;
    }
    expect(lanes.held.size).toBe(0);

    // A stopped job container writes nothing.
    await h.fake.request("POST", `/containers/${JOB}/stop`);
    h.fake.log.length = 0;
    await expect(h.engine.startAppStackComponent(web)).resolves.toMatchObject({ outcome: "started" });
    expect(h.fake.log[0]).toBe(JOB_LIST);
    expect(h.fake.containers.get(WEB)?.State.Running).toBe(true);
  });

  it("refuses with no change when Docker cannot list the job containers of its backups", async () => {
    const h = await setup();
    await prepared(h);
    h.fake.failNext(/app_backup_of/, 500);
    await expect(h.engine.startAppStackComponent(web)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(h.fake.log).toEqual([JOB_LIST]);
  });
});

describe("idempotency (5.18)", () => {
  it("a second identical call issues only the mutating requests of the table", async () => {
    const h = await setup();
    const plan = appStackTestPlan();
    h.fake.pullable.add(IMAGE);
    const twice = async (call: () => Promise<unknown>) => {
      await call();
      h.fake.log.length = 0;
      await call();
      return mutations(h.fake.log).filter((line) => !line.startsWith("ROUTES") && !line.startsWith("PROXY"));
    };
    expect(await twice(() => h.engine.pullAppStackImage({ plan, image: IMAGE }))).toEqual([]);
    expect(await twice(() => h.engine.prepareAppStack({ plan }))).toEqual([]);
    expect(await twice(() => h.engine.createAppStackComponents({ plan }))).toEqual([]);
    expect(await twice(() => h.engine.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }))).toEqual([]);
    expect(await twice(() => h.engine.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: SECRETS }))).toEqual([]);
    expect(await twice(() => h.engine.restartAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }))).toEqual([
      `POST /containers/${idOf(h, WEB)}/restart?t=10`,
    ]);
    expect(await twice(() => h.engine.publishAppStackRoutes({ plan, routes: ROUTES }))).toEqual([`POST /networks/${EDGE}/connect`]);
    expect(h.routes.write).toHaveLastResolvedWith({ changed: false, hostnames: ["shop.example.org"] });
    expect(await twice(() => h.engine.unpublishAppStackRoutes(REF))).toEqual([]);
    expect(await twice(() => h.engine.stopAppStack(REF))).toEqual([]);
    expect(await twice(() => h.engine.removeAppStackComponents({ plan, componentKeys: ["worker"] }))).toEqual([]);
    expect(await twice(() => h.engine.removeAppStack({ ...REF, removeVolumes: true }))).toEqual([]);
  });
});

describe("the files of an application (ADR-0045)", () => {
  const LIST = { ...REF, volumeKey: "data", op: "list", path: "" } as const;
  const LIST_RESULT = { entries: [], truncated: false };
  const CONTAINER_LIST = `GET /containers/json?all=true&filters=${enc(JSON.stringify({ label: [`${APP_STACK_LABELS.stackId}=${ID}`] }))}`;
  const plan = appStackTestPlan();
  const web = { plan, componentKey: "web", secretFileContents: [] };

  /** The executor's side: the count, the helpers, and what runs a request (here, a double that can be held). */
  function files(h: Harness) {
    const ops = new AppStackFileOps();
    const gate = { waiting: false, releases: [] as Array<() => void>, release: () => gate.releases.splice(0).forEach((resolve) => resolve()) };
    const run = vi.fn(async (_req: unknown): Promise<unknown> => {
      if (gate.waiting) await new Promise<void>((resolve) => gate.releases.push(resolve));
      return LIST_RESULT;
    });
    const removeIdleHelpers = vi.fn(async (_stackId: string) => void h.fake.log.push("HELPERS remove"));
    return { ops, run, removeIdleHelpers, gate };
  }
  const withFiles = (h: Harness, f: ReturnType<typeof files>, extra: Partial<ConstructorParameters<typeof AppStackEngine>[0]> = {}) =>
    new AppStackEngine({
      ...h, request: h.fake.request, secretsRootDir: h.root, pullMissingImages: true, allowlist: TEST_ALLOWLIST,
      appFiles: { ops: f.ops, run: f.run, removeIdleHelpers: f.removeIdleHelpers }, ...extra,
    } as ConstructorParameters<typeof AppStackEngine>[0]);
  const lane = () => {
    const held = new Set<string>();
    const state = { job: false };
    return { held, state, holdAppStackLane: (id: string) => (state.job || held.has(id) ? null : (held.add(id), () => void held.delete(id))) };
  };

  it("is not offered by an executor wired without it", async () => {
    const h = await setup();
    await prepared(h);
    await expect(h.engine.appStackFiles(LIST)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    expect(h.fake.log).toEqual([]);
  });

  it("runs an operation when every component is at rest, and holds the count for as long as it runs", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const engine = withFiles(h, f);
    f.gate.waiting = true;
    const running = engine.appStackFiles(LIST);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    expect(f.ops.active(ID)).toBe(1);
    expect(engine.isChanging(ID)).toBe(true);
    expect(engine.isChanging("stk_other")).toBe(false);
    f.gate.release();
    await expect(running).resolves.toEqual(LIST_RESULT);
    expect(f.ops.active(ID)).toBe(0);
    expect(engine.isChanging(ID)).toBe(false);
    expect(f.run).toHaveBeenCalledWith(LIST);
    // It reads the application's containers and its backup jobs' and changes nothing.
    expect(h.fake.log).toEqual([CONTAINER_LIST, JOB_LIST]);
  });

  it("lets operations of one application run together, each with its own count", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const engine = withFiles(h, f);
    f.gate.waiting = true;
    const first = engine.appStackFiles(LIST);
    const second = engine.appStackFiles({ ...LIST, op: "mkdir", path: "a" });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    expect(f.ops.active(ID)).toBe(2);
    f.gate.release();
    await Promise.all([first, second]);
    expect(f.ops.active(ID)).toBe(0);
  });

  it("gives the count back when the operation fails, and when it is refused", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const engine = withFiles(h, f);
    f.run.mockRejectedValueOnce(new Error("boom"));
    await expect(engine.appStackFiles(LIST)).rejects.toThrow("boom");
    expect(f.ops.active(ID)).toBe(0);
    h.fake.failNext(/^GET \/containers\/json/, 500);
    await expect(engine.appStackFiles(LIST)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(f.ops.active(ID)).toBe(0);
    expect(f.run).toHaveBeenCalledTimes(1);
  });

  it("refuses while a component runs, although the API said it was stopped: the executor looks at the containers", async () => {
    const h = await setup();
    await deployed(h);
    const f = files(h);
    const engine = withFiles(h, f);
    await expect(engine.appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY", code: "RESOURCE_LOCKED" });
    expect(f.run).not.toHaveBeenCalled();
    expect(f.ops.active(ID)).toBe(0);
    // One component at rest is not enough.
    await h.fake.request("POST", `/containers/${idOf(h, WORKER)}/stop`);
    await expect(engine.appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY" });
    await h.fake.request("POST", `/containers/${idOf(h, WEB)}/stop`);
    await expect(engine.appStackFiles(LIST)).resolves.toEqual(LIST_RESULT);
    expect(f.run).toHaveBeenCalledTimes(1);
  });

  it("refuses for any state of a component that is not a rest state", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const engine = withFiles(h, f);
    const web$ = h.fake.containers.get(WEB);
    for (const status of ["running", "restarting", "paused", "removing"]) {
      if (web$ !== undefined) web$.State.Status = status;
      await expect(engine.appStackFiles(LIST), status).rejects.toMatchObject({ reason: "STACK_BUSY" });
    }
    for (const status of ["created", "exited", "dead"]) {
      if (web$ !== undefined) web$.State.Status = status;
      await expect(engine.appStackFiles(LIST), status).resolves.toEqual(LIST_RESULT);
    }
  });

  it("refuses while another change of the application runs, while a task runs and while the backup lane is held", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);

    const held = h.fake.hold(/^POST \/containers\/[^/]+\/start$/);
    const engine = withFiles(h, f);
    const starting = engine.startAppStackComponent(web);
    await vi.waitFor(() => expect(h.fake.log.some((line) => line.endsWith("/start"))).toBe(true));
    await expect(engine.appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY", message: "Another change of this application stack is running" });
    held.release();
    await starting;
    expect(f.run).not.toHaveBeenCalled();
    expect(f.ops.active(ID)).toBe(0);
    await h.fake.request("POST", `/containers/${idOf(h, WEB)}/stop`);

    const g = files(h);
    const tasked = withFiles(h, g, { taskRunning: () => true });
    await expect(tasked.appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY", message: "A task of this application stack is running" });

    const lanes = lane();
    const laned = withFiles(h, g, { backupLanes: lanes });
    lanes.state.job = true;
    await expect(laned.appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY", message: "A backup or a restore of this application is running" });
    lanes.state.job = false;
    await expect(laned.appStackFiles(LIST)).resolves.toEqual(LIST_RESULT);
    // The lane is only looked at: it is free again, so a backup can start between two file operations.
    expect(lanes.held.size).toBe(0);
    expect(g.run).toHaveBeenCalledTimes(1);
  });

  it("refuses while a job container of the application's backups runs", async () => {
    const h = await setup();
    await prepared(h);
    const job = `hp_bk_op_${"7".repeat(32)}-apply_rs_data`;
    await foreignContainer(h, job, { "io.hostingpanel.role": "site_job", "io.hostingpanel.app_backup_of": ID });
    await h.fake.request("POST", `/containers/${job}/start`);
    const f = files(h);
    await expect(withFiles(h, f).appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_BUSY", message: "A backup job of this application is still running" });
    expect(f.run).not.toHaveBeenCalled();
    expect(f.ops.active(ID)).toBe(0);
  });

  it("refuses to look at a container that is labelled with the application and is not its own", async () => {
    const h = await setup();
    await prepared(h);
    await foreignContainer(h, "hp_intruder", { [APP_STACK_LABELS.stackId]: ID });
    const f = files(h);
    await expect(withFiles(h, f).appStackFiles(LIST)).rejects.toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("refuses a request that is not an application's", async () => {
    const h = await setup();
    const f = files(h);
    for (const stackId of ["", "Stk_1", "stk 1", "stk/../x"]) {
      await expect(withFiles(h, f).appStackFiles({ ...LIST, stackId }), stackId).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(h.fake.log).toEqual([]);
    expect(f.run).not.toHaveBeenCalled();
  });

  it("start, restart, create and remove refuse while an operation runs, with no Engine request, and remove the idle helpers first otherwise", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const engine = withFiles(h, f);
    f.gate.waiting = true;
    const running = engine.appStackFiles(LIST);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    h.fake.log.length = 0;
    for (const call of [
      () => engine.startAppStackComponent(web),
      () => engine.restartAppStackComponent(web),
      () => engine.createAppStackComponents({ plan }),
      () => engine.removeAppStack({ ...REF, removeVolumes: false }),
      () => engine.removeAppStackComponents({ plan, componentKeys: ["worker"] }),
    ]) {
      await expect(call()).rejects.toMatchObject({ reason: "STACK_BUSY", code: "RESOURCE_LOCKED", message: "A file operation of this application is running" });
    }
    expect(h.fake.log).toEqual([]);
    expect(f.removeIdleHelpers).not.toHaveBeenCalled();
    // The calls that never make a container write are not held up.
    await engine.stopAppStack(REF);
    await engine.getAppStackStatus(REF);
    f.gate.release();
    await running;

    h.fake.log.length = 0;
    await expect(engine.startAppStackComponent(web)).resolves.toMatchObject({ outcome: "started" });
    // The helpers go before the first look at the backup jobs, and before any change.
    expect(h.fake.log.slice(0, 2)).toEqual(["HELPERS remove", JOB_LIST]);
    expect(f.removeIdleHelpers).toHaveBeenCalledWith(ID);
    expect(f.removeIdleHelpers).toHaveBeenCalledTimes(1);

    h.fake.log.length = 0;
    await expect(engine.removeAppStack({ ...REF, removeVolumes: true })).resolves.toBeDefined();
    expect(h.fake.log.slice(0, 2)).toEqual(["HELPERS remove", JOB_LIST]);
    expect(h.fake.log.findIndex((line) => line.startsWith("DELETE /volumes"))).toBeGreaterThan(1);
    expect(f.removeIdleHelpers).toHaveBeenCalledTimes(2);
  });

  it("does not remove the helpers of a change that its own checks refused", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    const lanes = lane();
    lanes.state.job = true;
    const engine = withFiles(h, f, { backupLanes: lanes });
    await expect(engine.startAppStackComponent(web)).rejects.toMatchObject({ reason: "STACK_BUSY" });
    await expect(engine.startAppStackComponent({ ...web, componentKey: "nope" })).rejects.toMatchObject({ reason: "STACK_PLAN_INVALID" });
    expect(f.removeIdleHelpers).not.toHaveBeenCalled();
  });

  it("a failed removal of the helpers refuses the change", async () => {
    const h = await setup();
    await prepared(h);
    const f = files(h);
    f.removeIdleHelpers.mockRejectedValueOnce(new Error("no docker"));
    const engine = withFiles(h, f);
    await expect(engine.startAppStackComponent(web)).rejects.toThrow("no docker");
    expect(mutations(h.fake.log)).toEqual([]);
  });
});
