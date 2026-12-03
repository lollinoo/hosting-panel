import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApprovedServiceSpec } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DockerEngineSocketAdapter } from "../src/index.js";
import type { HostRouteReader } from "../src/host-routes.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";
import { noRoutes, routesOf } from "./support/host-routes.js";
import { subnetsOverlap } from "./support/ipam.js";

const cleanupTasks: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) await task();
});

async function setup(hostRoutes: HostRouteReader = noRoutes) {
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
    hostRoutes,
  });
  /** A site reached over HTTP by default; `http: false` is a site with no domain and no HTTP exposure. */
  const deploy = (siteId: string, options?: { http?: boolean; domains?: string[] }) => {
    const http = options?.http ?? true;
    const domains = http ? (options?.domains ?? [`${siteId.replace(/_/g, "-")}.hosting.example`]) : [];
    return adapter.deployService(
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
        exposeHttp: http,
        internalPort: 3000,
        resolvedSecrets: {},
      }),
    );
  };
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

  it("skips the blocks that a route of the host overlaps (a VPN or a LAN inside the range)", async () => {
    const { deploy, subnetOf } = await setup(routesOf("172.16.0.0/28", "172.16.0.40/32"));
    await deploy("site_alpha");
    expect(subnetOf("hp_site_site_alpha_net")).toBe("172.16.0.16/28");
    expect(subnetOf("hp_edge_site_alpha_net")).toBe("172.16.0.48/28");
  });

  it("creates the networks with no subnet, for Docker to pick, when a route of the host covers the range", async () => {
    const { daemon, deploy, network } = await setup(routesOf("172.16.0.0/12"));
    await expect(deploy("site_alpha")).resolves.toMatchObject({ status: "succeeded" });
    expect(network("hp_site_site_alpha_net")).toBeDefined();
    expect(network("hp_edge_site_alpha_net")).toBeDefined();
    expect(daemon.createdNetworks.filter((n) => n.IPAM !== undefined)).toEqual([]);
    expect([...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web")).toHaveLength(1);
  });

  it("refuses, with the reason of a full range and before any container, when the range has no free block", async () => {
    const { daemon, deploy } = await setup();
    daemon.createdNetworks.push({ Name: "wide", IPAM: { Config: [{ Subnet: "172.16.0.0/16" }] } });
    const err = await deploy("site_alpha").catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
    expect([...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web")).toEqual([]);
  });

  it("leaves the running container as it was when the range is full for the edge network of a site that is newly reached over HTTP", async () => {
    const { daemon, deploy } = await setup();
    await deploy("site_alpha", { http: false });
    const before = [...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web");
    expect(before).toHaveLength(1);
    expect(before[0]?.running).toBe(true);
    expect(daemon.createdNetworks.some((n) => n.Name === "hp_edge_site_alpha_net")).toBe(false);

    // The server has no block left for a second network now.
    daemon.createdNetworks.push({ Name: "wide", IPAM: { Config: [{ Subnet: "172.16.0.0/16" }] } });
    await expect(deploy("site_alpha")).rejects.toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });

    const after = [...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web");
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));
    expect(after[0]?.running).toBe(true);
    expect(daemon.createdNetworks.some((n) => n.Name === "hp_edge_site_alpha_net")).toBe(false);
  });

  it("redeploys over HTTP as before when the edge network can be created", async () => {
    const { daemon, deploy, subnetOf } = await setup();
    await deploy("site_alpha", { http: false });
    const first = [...daemon.containers.values()].find((c) => c.name === "hp-site-alpha-web");
    await expect(deploy("site_alpha")).resolves.toMatchObject({ status: "succeeded" });
    const second = [...daemon.containers.values()].filter((c) => c.name === "hp-site-alpha-web");
    expect(second).toHaveLength(1);
    expect(second[0]?.id).not.toBe(first?.id);
    expect(second[0]?.running).toBe(true);
    expect(subnetOf("hp_edge_site_alpha_net")).toBe("172.16.0.16/28");
  });
});
