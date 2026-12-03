import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApprovedServiceSpec } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DockerEngineSocketAdapter, MANAGED_DOCKER_LABELS, getSiteEdgeNetworkName } from "../src/index.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";

const SVC = "svc_expect";
const SITE = "site_expect";

const specFor = (revision: number, image = "wordpress:6-php8.3-apache") =>
  createApprovedServiceSpec({
    serviceInstanceId: SVC,
    siteId: SITE,
    organizationId: "org_expect",
    image,
    containerName: "hp-site-expect",
    env: {},
    resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
    pidsLimit: 128,
    revisionNumber: revision,
    specHash: `hash_rev_${String(revision)}`,
    domains: ["expect.hosting.example"],
    exposeHttp: true,
    internalPort: 80,
    volumeMounts: [{ volumeSuffix: "html", containerPath: "/var/www/html" }],
  });

/** What the panel's executor expects of a service after a deploy, seen only through the observed state. */
describe("the executor expects the container it created, even when the deploy fails after the create", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) await cleanupTasks.pop()?.();
  });

  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-expect-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      ingressHttpPort: 18080,
      sitePhpDir: path.join(tmp, "site-php"),
      pullMissingImages: false,
      backupWorkDir: path.join(tmp, "backups"),
    });
    await adapter.deployService(specFor(1));
    expect(await adapter.getObservedState(SVC)).toMatchObject({
      observedRevisionHash: "hash_rev_1",
      outOfBandModified: false,
    });
    return { adapter, mockDaemon };
  }

  const revision2 = { observedRevisionHash: "hash_rev_2", outOfBandModified: false };

  it("a start that answers 500 after the replace is not a change made outside the panel", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failStarts.remaining = 1;
    await expect(adapter.deployService(specFor(2))).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(await adapter.getObservedState(SVC)).toMatchObject(revision2);
  });

  it("a route that cannot be written after a successful start is not a change made outside the panel", async () => {
    const { adapter } = await setup();
    const manager = adapter["ingressManager"];
    const original = manager.upsertServiceRoute.bind(manager);
    manager.upsertServiceRoute = () => Promise.reject(new Error("route file cannot be written"));
    try {
      await expect(adapter.deployService(specFor(2))).rejects.toThrow("route file cannot be written");
    } finally {
      manager.upsertServiceRoute = original;
    }
    expect(await adapter.getObservedState(SVC)).toMatchObject({ ...revision2, observedStatus: "running" });
  });

  it("a join of the edge network that fails after the create is not a change made outside the panel", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.brokenNetworks.connect.add(getSiteEdgeNetworkName(SITE));
    await expect(adapter.deployService(specFor(2))).rejects.toThrow();
    expect(await adapter.getObservedState(SVC)).toMatchObject(revision2);
  });

  it("a create that fails leaves no container, so there is nothing to observe", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failCreates.remaining = 1;
    await expect(adapter.deployService(specFor(2))).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(await adapter.getObservedState(SVC)).toBeNull();
  });

  it("a container changed by hand after a successful deploy is still reported as changed", async () => {
    const { adapter, mockDaemon } = await setup();
    await adapter.deployService(specFor(2));
    expect(await adapter.getObservedState(SVC)).toMatchObject(revision2);
    const record = [...mockDaemon.containers.values()].find((c) => c.name === "hp-site-expect");
    expect(record).toBeDefined();
    record!.image = "wordpress:6-php8.3-tampered";
    expect(await adapter.getObservedState(SVC)).toMatchObject({ outOfBandModified: true });
  });

  it("a spec hash label changed by hand after a failed deploy is still reported as changed", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failStarts.remaining = 1;
    await expect(adapter.deployService(specFor(2))).rejects.toThrow();
    const record = [...mockDaemon.containers.values()].find((c) => c.name === "hp-site-expect");
    expect(record).toBeDefined();
    record!.labels[MANAGED_DOCKER_LABELS.specHash] = "hash_by_hand";
    expect(await adapter.getObservedState(SVC)).toMatchObject({ outOfBandModified: true });
  });

  it("the next successful deploy of the same revision restores the whole answer", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failStarts.remaining = 1;
    await expect(adapter.deployService(specFor(2))).rejects.toThrow();
    await adapter.deployService(specFor(2));
    expect(await adapter.getObservedState(SVC)).toMatchObject({ ...revision2, observedStatus: "running" });
  });
});
