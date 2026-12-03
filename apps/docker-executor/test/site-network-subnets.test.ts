import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApprovedServiceSpec } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DockerEngineSocketAdapter } from "../src/index.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";
import { subnetsOverlap } from "./support/ipam.js";

const cleanupTasks: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) await task();
});

async function setup() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-site-subnets-"));
  cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
  const daemon = await startMockDockerDaemon();
  cleanupTasks.push(() => daemon.close());
  const adapter = new DockerEngineSocketAdapter({
    dockerSocketPath: daemon.socketPath,
    secretsRootDir: path.join(tmp, "secrets"),
    ingressRootDir: path.join(tmp, "ingress"),
    ingressHttpPort: 18080,
    pullMissingImages: false,
  });
  const deploy = (siteId: string, domains: string[] = [`${siteId.replace(/_/g, "-")}.hosting.example`]) =>
    adapter.deployService(
      createApprovedServiceSpec({
        serviceInstanceId: `svc_${siteId}`,
        siteId,
        organizationId: "org_alpha",
        image: "ghcr.io/example/webapp:1.4.2",
        containerName: `hp-${siteId.replace(/_/g, "-")}-web`,
        env: {},
        resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
        pidsLimit: 192,
        revisionNumber: 1,
        specHash: "hash_a",
        domains,
        exposeHttp: true,
        internalPort: 3000,
        resolvedSecrets: {},
      }),
    );
  const network = (name: string) => daemon.createdNetworks.find((n) => n.Name === name);
  const subnetOf = (name: string) => network(name)?.IPAM?.Config?.[0]?.Subnet;
  return { daemon, adapter, deploy, network, subnetOf };
}

describe("a site's networks take a small subnet from the platform range (ADR-0044)", () => {
  it("creates the internal and the edge network as /28 blocks of 172.16.0.0/16, and no platform network with one", async () => {
    const { daemon, deploy, subnetOf, network } = await setup();
    await expect(deploy("site_alpha")).resolves.toMatchObject({ status: "succeeded" });
    expect(subnetOf("hp_site_site_alpha_net")).toBe("172.16.0.0/28");
    expect(subnetOf("hp_edge_site_alpha_net")).toBe("172.16.0.16/28");
    // The platform's own bridges stay on Docker's pools.
    const platform = daemon.createdNetworks.filter((n) => !/^hp_(site|edge)_/.test(n.Name));
    expect(platform.length).toBeGreaterThan(0);
    expect(platform.filter((n) => n.IPAM !== undefined)).toEqual([]);
    expect(network("hp_site_site_alpha_net")?.IPAM?.Config).toHaveLength(1);
  });

  it("gives every site its own blocks, never overlapping", async () => {
    const { deploy, subnetOf } = await setup();
    await deploy("site_alpha");
    await deploy("site_beta");
    const all = ["hp_site_site_alpha_net", "hp_edge_site_alpha_net", "hp_site_site_beta_net", "hp_edge_site_beta_net"].map((n) => subnetOf(n) ?? "");
    expect(all).toEqual(["172.16.0.0/28", "172.16.0.16/28", "172.16.0.32/28", "172.16.0.48/28"]);
    for (const [i, a] of all.entries()) for (const b of all.slice(i + 1)) expect(subnetsOverlap(a, b)).toBe(false);
  });

  it("skips the blocks that other networks hold", async () => {
    const { daemon, deploy, subnetOf } = await setup();
    daemon.createdNetworks.push({ Name: "somebody", IPAM: { Config: [{ Subnet: "172.16.0.0/27" }] } });
    await deploy("site_alpha");
    expect(subnetOf("hp_site_site_alpha_net")).toBe("172.16.0.32/28");
    expect(subnetOf("hp_edge_site_alpha_net")).toBe("172.16.0.48/28");
  });

  it("tries the next block when the Engine says the pool overlaps", async () => {
    const { daemon, deploy, subnetOf } = await setup();
    daemon.overlapNetworkCreates.remaining = 1;
    await deploy("site_alpha");
    expect(subnetOf("hp_site_site_alpha_net")).toBe("172.16.0.16/28");
  });

  it("leaves the networks of a site that exists as they are", async () => {
    const { daemon, deploy, network } = await setup();
    await deploy("site_alpha");
    const before = JSON.stringify(daemon.createdNetworks);
    await deploy("site_alpha");
    expect(JSON.stringify(daemon.createdNetworks)).toBe(before);
    expect(daemon.createdNetworks.filter((n) => n.Name === "hp_site_site_alpha_net")).toHaveLength(1);
    expect(network("hp_edge_site_alpha_net")?.IPAM?.Config).toEqual([{ Subnet: "172.16.0.16/28" }]);
  });

  it("refuses, with the reason of a full range and before any container, when the range has no free block", async () => {
    const { daemon, deploy } = await setup();
    daemon.createdNetworks.push({ Name: "wide", IPAM: { Config: [{ Subnet: "172.16.0.0/16" }] } });
    const err = await deploy("site_alpha").catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
    expect([...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web")).toEqual([]);
  });
});
