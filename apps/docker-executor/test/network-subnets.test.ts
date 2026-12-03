import { afterEach, describe, expect, it } from "vitest";
import { DockerSocketHttpClient } from "../src/docker-engine-adapter.js";
import {
  APP_INTERNAL_NETWORK_PREFIX,
  NETWORK_RANGE_ATTEMPTS,
  PLATFORM_NETWORK_RANGE,
  SMALL_NETWORK_PREFIX,
  createNetworkInRange,
  type NetworkRangeRequest,
} from "../src/network-subnets.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";
import { ipamOverlaps, POOL_OVERLAP_MESSAGE } from "./support/ipam.js";

type Seed = { Name: string; Subnets?: string[] };

/** A daemon that keeps the subnets it was told and answers as the Engine does for an overlap. */
function fakeDaemon(seed: Seed[] = [], options?: { raceCreates?: number; listStatus?: number; createStatus?: number; createMessage?: string }) {
  const networks = seed.map((n) => ({ Name: n.Name, IPAM: { Config: (n.Subnets ?? []).map((Subnet) => ({ Subnet })) } }));
  const posts: Array<Record<string, unknown>> = [];
  let races = options?.raceCreates ?? 0;
  const request: NetworkRangeRequest = (method, endpointPath, body) => {
    const reply = (statusCode: number, json: unknown) => Promise.resolve({ statusCode, body: Buffer.from(JSON.stringify(json)) });
    if (method === "GET" && endpointPath === "/networks") {
      if (options?.listStatus !== undefined) return reply(options.listStatus, { message: "engine broke" });
      return reply(200, networks.map((n) => ({ Name: n.Name, Driver: "bridge", IPAM: { Driver: "default", Config: n.IPAM.Config } })));
    }
    if (method === "POST" && endpointPath === "/networks/create") {
      const create = body as { Name: string; IPAM?: { Config?: Array<{ Subnet?: string }> } };
      posts.push(create as Record<string, unknown>);
      if (options?.createStatus !== undefined) return reply(options.createStatus, { message: options.createMessage ?? "no" });
      if (races > 0) {
        races -= 1;
        return reply(403, { message: POOL_OVERLAP_MESSAGE });
      }
      if (ipamOverlaps(create.IPAM, networks.map((n) => n.IPAM))) return reply(403, { message: POOL_OVERLAP_MESSAGE });
      networks.push({ Name: create.Name, IPAM: { Config: create.IPAM?.Config?.map((c) => ({ Subnet: c.Subnet ?? "" })) ?? [] } });
      return reply(201, { Id: "net" });
    }
    return reply(404, { message: "not found" });
  };
  const subnets = () => posts.map((p) => (p.IPAM as { Config: Array<{ Subnet: string }> }).Config[0]?.Subnet);
  return { request, posts, subnets, networks };
}

const body = { Name: "hp_site_a_net", Driver: "bridge", Internal: true, CheckDuplicate: true, Labels: { a: "b" } };

describe("the platform range", () => {
  it("is 172.16.0.0/16, in blocks of /28 and /27 for the application's own network", () => {
    expect(PLATFORM_NETWORK_RANGE).toBe("172.16.0.0/16");
    expect(SMALL_NETWORK_PREFIX).toBe(28);
    expect(APP_INTERNAL_NETWORK_PREFIX).toBe(27);
  });
});

describe("createNetworkInRange", () => {
  it("creates the network in the first block of the range, keeping the rest of the body", async () => {
    const daemon = fakeDaemon();
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(res.statusCode).toBe(201);
    expect(daemon.posts).toEqual([{ ...body, IPAM: { Config: [{ Subnet: "172.16.0.0/28" }] } }]);
  });

  it("takes the next aligned block of the asked size", async () => {
    const daemon = fakeDaemon();
    await createNetworkInRange(daemon.request, { ...body, Name: "one" }, APP_INTERNAL_NETWORK_PREFIX);
    await createNetworkInRange(daemon.request, { ...body, Name: "two" }, SMALL_NETWORK_PREFIX);
    await createNetworkInRange(daemon.request, { ...body, Name: "three" }, APP_INTERNAL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.0.0/27", "172.16.0.32/28", "172.16.0.64/27"]);
  });

  it("skips blocks that existing networks hold, whatever their size, and ignores the ones outside the range", async () => {
    const daemon = fakeDaemon([
      { Name: "a", Subnets: ["172.16.0.0/28"] },
      { Name: "b", Subnets: ["172.16.0.16/29"] },
      { Name: "outside", Subnets: ["172.17.0.0/16", "10.240.1.0/24"] },
      { Name: "v6", Subnets: ["fd00:1::/64"] },
      { Name: "none" },
      { Name: "bad", Subnets: ["not-a-subnet", "172.16.0.300/28", "172.16.0.0/40"] },
    ]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.0.32/28"]);
  });

  it("never gives a /27 a block that a smaller network sits in", async () => {
    const daemon = fakeDaemon([{ Name: "a", Subnets: ["172.16.0.16/28"] }]);
    await createNetworkInRange(daemon.request, body, APP_INTERNAL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.0.32/27"]);
  });

  it("reuses a block that was freed in the middle of the range", async () => {
    const daemon = fakeDaemon([
      { Name: "a", Subnets: ["172.16.0.0/28"] },
      { Name: "c", Subnets: ["172.16.0.32/28"] },
    ]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.0.16/28"]);
  });

  it("reaches the last block of the range", async () => {
    const used = Array.from({ length: 4095 }, (_, i) => `172.16.${String(Math.floor((i * 16) / 256))}.${String((i * 16) % 256)}/28`);
    const daemon = fakeDaemon([{ Name: "all", Subnets: used }]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.255.240/28"]);
  });

  it("tries the next block when the Engine answers that the pool overlaps (a lost race)", async () => {
    const daemon = fakeDaemon([], { raceCreates: 2 });
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(res.statusCode).toBe(201);
    expect(daemon.subnets()).toEqual(["172.16.0.0/28", "172.16.0.16/28", "172.16.0.32/28"]);
  });

  it("gives up after a bounded number of overlap answers with the refusal of a full range", async () => {
    const daemon = fakeDaemon([], { raceCreates: 1000 });
    await expect(createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX)).rejects.toMatchObject({
      reason: "STACK_NETWORK_RANGE_FULL",
      code: "HOST_POLICY_DENIED",
    });
    expect(daemon.posts).toHaveLength(NETWORK_RANGE_ATTEMPTS);
    expect(NETWORK_RANGE_ATTEMPTS).toBeGreaterThan(1);
    expect(NETWORK_RANGE_ATTEMPTS).toBeLessThanOrEqual(16);
  });

  it("refuses with its own reason, and posts nothing, when no block is free", async () => {
    const daemon = fakeDaemon([{ Name: "wide", Subnets: ["172.16.0.0/16"] }]);
    const err = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AppStackExecutorError", reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
    expect(String((err as Error).message)).not.toContain("172.16");
    expect(daemon.posts).toEqual([]);
  });

  it("is full for a /27 while a /28 still fits when every aligned /27 holds a /28", async () => {
    const halves = Array.from({ length: 2048 }, (_, i) => `172.16.${String(Math.floor((i * 32) / 256))}.${String((i * 32) % 256)}/28`);
    const daemon = fakeDaemon([{ Name: "halves", Subnets: halves }]);
    await expect(createNetworkInRange(daemon.request, body, APP_INTERNAL_NETWORK_PREFIX)).rejects.toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL" });
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(daemon.subnets()).toEqual(["172.16.0.16/28"]);
  });

  it.each([
    [409, "network with name x already exists"],
    [500, "engine broke"],
    [403, "something else was refused"],
    [400, "invalid parameter"],
  ])("hands any other answer (%i) back to the caller unchanged, without a retry", async (createStatus, createMessage) => {
    const daemon = fakeDaemon([], { createStatus, createMessage });
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX);
    expect(res.statusCode).toBe(createStatus);
    expect(daemon.posts).toHaveLength(1);
  });

  it("an engine that cannot list its networks is unavailable, not a full range", async () => {
    const daemon = fakeDaemon([], { listStatus: 500 });
    await expect(createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX)).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
    });
    expect(daemon.posts).toEqual([]);
  });
});

describe("the mock daemon keeps an IPAM config", () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const task of cleanup.splice(0)) await task();
  });

  it("returns it from the list and from the inspect, and refuses an overlap with 403", async () => {
    const daemon = await startMockDockerDaemon();
    cleanup.push(() => daemon.close());
    const client = new DockerSocketHttpClient({ socketPath: daemon.socketPath, apiPrefix: "" });
    const create = (name: string, subnet?: string) =>
      client.request("POST", "/networks/create", { Name: name, Driver: "bridge", ...(subnet ? { IPAM: { Config: [{ Subnet: subnet }] } } : {}) });

    expect((await create("kept", "172.16.0.0/28")).statusCode).toBe(201);
    expect((await create("plain")).statusCode).toBe(201);

    const list = JSON.parse((await client.request("GET", "/networks")).body.toString("utf8")) as Array<{ Name: string; IPAM: { Config: unknown[] } }>;
    expect(list.find((n) => n.Name === "kept")?.IPAM.Config).toEqual([{ Subnet: "172.16.0.0/28" }]);
    expect(list.find((n) => n.Name === "plain")?.IPAM.Config).toEqual([]);
    const one = JSON.parse((await client.request("GET", "/networks/kept")).body.toString("utf8")) as { IPAM: { Config: unknown[] } };
    expect(one.IPAM.Config).toEqual([{ Subnet: "172.16.0.0/28" }]);

    const overlap = await create("clash", "172.16.0.0/27");
    expect(overlap.statusCode).toBe(403);
    expect(overlap.body.toString("utf8")).toContain("overlaps");
    expect(daemon.createdNetworks.map((n) => n.Name)).toEqual(["kept", "plain"]);
  });

  it("answers the next network creates that name a subnet with an overlap, when told to (a race)", async () => {
    const daemon = await startMockDockerDaemon();
    cleanup.push(() => daemon.close());
    daemon.overlapNetworkCreates.remaining = 1;
    const client = new DockerSocketHttpClient({ socketPath: daemon.socketPath, apiPrefix: "" });
    const create = (name: string, subnet: string) =>
      client.request("POST", "/networks/create", { Name: name, Driver: "bridge", IPAM: { Config: [{ Subnet: subnet }] } });
    expect((await create("a", "172.16.0.0/28")).statusCode).toBe(403);
    expect((await create("a", "172.16.0.0/28")).statusCode).toBe(201);
  });
});
