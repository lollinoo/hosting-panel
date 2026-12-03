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
import type { HostRouteReader } from "../src/host-routes.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";
import { noRoutes, routesOf } from "./support/host-routes.js";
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
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(res.statusCode).toBe(201);
    expect(daemon.posts).toEqual([{ ...body, IPAM: { Config: [{ Subnet: "172.16.0.0/28" }] } }]);
  });

  it("takes the next aligned block of the asked size", async () => {
    const daemon = fakeDaemon();
    await createNetworkInRange(daemon.request, { ...body, Name: "one" }, APP_INTERNAL_NETWORK_PREFIX, noRoutes);
    await createNetworkInRange(daemon.request, { ...body, Name: "two" }, SMALL_NETWORK_PREFIX, noRoutes);
    await createNetworkInRange(daemon.request, { ...body, Name: "three" }, APP_INTERNAL_NETWORK_PREFIX, noRoutes);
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
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(daemon.subnets()).toEqual(["172.16.0.32/28"]);
  });

  it("never gives a /27 a block that a smaller network sits in", async () => {
    const daemon = fakeDaemon([{ Name: "a", Subnets: ["172.16.0.16/28"] }]);
    await createNetworkInRange(daemon.request, body, APP_INTERNAL_NETWORK_PREFIX, noRoutes);
    expect(daemon.subnets()).toEqual(["172.16.0.32/27"]);
  });

  it("reuses a block that was freed in the middle of the range", async () => {
    const daemon = fakeDaemon([
      { Name: "a", Subnets: ["172.16.0.0/28"] },
      { Name: "c", Subnets: ["172.16.0.32/28"] },
    ]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(daemon.subnets()).toEqual(["172.16.0.16/28"]);
  });

  it("reaches the last block of the range", async () => {
    const used = Array.from({ length: 4095 }, (_, i) => `172.16.${String(Math.floor((i * 16) / 256))}.${String((i * 16) % 256)}/28`);
    const daemon = fakeDaemon([{ Name: "all", Subnets: used }]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(daemon.subnets()).toEqual(["172.16.255.240/28"]);
  });

  it("tries the next block when the Engine answers that the pool overlaps (a lost race)", async () => {
    const daemon = fakeDaemon([], { raceCreates: 2 });
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(res.statusCode).toBe(201);
    expect(daemon.subnets()).toEqual(["172.16.0.0/28", "172.16.0.16/28", "172.16.0.32/28"]);
  });

  it("gives up after a bounded number of overlap answers with the refusal of a full range", async () => {
    const daemon = fakeDaemon([], { raceCreates: 1000 });
    await expect(createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes)).rejects.toMatchObject({
      reason: "STACK_NETWORK_RANGE_FULL",
      code: "HOST_POLICY_DENIED",
    });
    expect(daemon.posts).toHaveLength(NETWORK_RANGE_ATTEMPTS);
    expect(NETWORK_RANGE_ATTEMPTS).toBeGreaterThan(1);
    expect(NETWORK_RANGE_ATTEMPTS).toBeLessThanOrEqual(16);
  });

  it("refuses with its own reason, and posts nothing, when no block is free", async () => {
    const daemon = fakeDaemon([{ Name: "wide", Subnets: ["172.16.0.0/16"] }]);
    const err = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AppStackExecutorError", reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
    expect(String((err as Error).message)).not.toContain("172.16");
    expect(daemon.posts).toEqual([]);
  });

  it("is full for a /27 while a /28 still fits when every aligned /27 holds a /28", async () => {
    const halves = Array.from({ length: 2048 }, (_, i) => `172.16.${String(Math.floor((i * 32) / 256))}.${String((i * 32) % 256)}/28`);
    const daemon = fakeDaemon([{ Name: "halves", Subnets: halves }]);
    await expect(createNetworkInRange(daemon.request, body, APP_INTERNAL_NETWORK_PREFIX, noRoutes)).rejects.toMatchObject({ reason: "STACK_NETWORK_RANGE_FULL" });
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(daemon.subnets()).toEqual(["172.16.0.16/28"]);
  });

  it.each([
    [409, "network with name x already exists"],
    [500, "engine broke"],
    [403, "something else was refused"],
    [400, "invalid parameter"],
  ])("hands any other answer (%i) back to the caller unchanged, without a retry", async (createStatus, createMessage) => {
    const daemon = fakeDaemon([], { createStatus, createMessage });
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(res.statusCode).toBe(createStatus);
    expect(daemon.posts).toHaveLength(1);
  });

  it("avoids the blocks of networks the list shows by their address blocks alone (no name, no id), as the acceptance gates show the others", async () => {
    const posts: Array<Record<string, unknown>> = [];
    const request: NetworkRangeRequest = (method, endpointPath, requestBody) => {
      const reply = (statusCode: number, json: unknown) => Promise.resolve({ statusCode, body: Buffer.from(JSON.stringify(json)) });
      if (method === "GET" && endpointPath === "/networks") {
        return reply(200, [{ IPAM: { Config: [{ Subnet: "172.16.0.0/28" }, { Subnet: "172.16.0.16/28" }] } }, { IPAM: { Config: [] } }, { IPAM: {} }, {}]);
      }
      posts.push(requestBody as Record<string, unknown>);
      return reply(201, { Id: "net" });
    };
    await createNetworkInRange(request, body, SMALL_NETWORK_PREFIX, noRoutes);
    expect(posts).toEqual([{ ...body, IPAM: { Config: [{ Subnet: "172.16.0.32/28" }] } }]);
  });

  it("an engine that cannot list its networks is unavailable, not a full range", async () => {
    const daemon = fakeDaemon([], { listStatus: 500 });
    await expect(createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, noRoutes)).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
    });
    expect(daemon.posts).toEqual([]);
  });
});

describe("createNetworkInRange and the host's routes (Docker checks a requested subnet only against its own networks)", () => {
  it("skips a block that a route of the host overlaps, whatever its size", async () => {
    const daemon = fakeDaemon();
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/28", "172.16.0.16/29", "10.0.0.0/8"));
    expect(daemon.subnets()).toEqual(["172.16.0.32/28"]);
  });

  it("skips a /28 inside a wider route, and a /27 that a narrower route sits in", async () => {
    const wide = fakeDaemon();
    await createNetworkInRange(wide.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/24"));
    expect(wide.subnets()).toEqual(["172.16.1.0/28"]);
    const narrow = fakeDaemon();
    await createNetworkInRange(narrow.request, body, APP_INTERNAL_NETWORK_PREFIX, routesOf("172.16.0.8/32", "172.16.0.40/32"));
    expect(narrow.subnets()).toEqual(["172.16.0.64/27"]);
  });

  it("is not stopped by a route outside the range", async () => {
    const daemon = fakeDaemon();
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.17.0.0/16", "192.168.0.0/16", "172.15.255.0/24", "172.17.0.1/32"));
    expect(daemon.subnets()).toEqual(["172.16.0.0/28"]);
  });

  it("combines the routes with the networks the Engine lists", async () => {
    const daemon = fakeDaemon([{ Name: "a", Subnets: ["172.16.0.0/28"] }]);
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.16/28"));
    expect(daemon.subnets()).toEqual(["172.16.0.32/28"]);
  });

  it("takes a block that a route of an existing Docker network names, as the list already holds it", async () => {
    const daemon = fakeDaemon([{ Name: "a", Subnets: ["172.16.0.0/28"] }]);
    // The route Docker adds for its own network says nothing new: the block is skipped once, by the list.
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/28"));
    expect(daemon.subnets()).toEqual(["172.16.0.16/28"]);
  });

  it.each(["172.16.0.0/16", "172.16.0.0/12", "172.0.0.0/8"])(
    "falls back to the Engine's own pick, with no IPAM key at all, when a route (%s) covers the whole range",
    async (route) => {
      const daemon = fakeDaemon();
      const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf(route), () => undefined);
      expect(res.statusCode).toBe(201);
      expect(daemon.posts).toEqual([body]);
      expect("IPAM" in (daemon.posts[0] ?? {})).toBe(false);
    },
  );

  it("falls back for a /27 that routes alone keep from every block, and never asks for a block that a route overlaps", async () => {
    const held = Array.from({ length: 2048 }, (_, i) => `172.16.${String(Math.floor((i * 32) / 256))}.${String(((i * 32) % 256) + 16)}/32`);
    const all = fakeDaemon();
    const entries: Array<Record<string, unknown>> = [];
    const res = await createNetworkInRange(all.request, body, APP_INTERNAL_NETWORK_PREFIX, routesOf(...held), (entry) => void entries.push(entry));
    expect(res.statusCode).toBe(201);
    expect(all.posts).toEqual([body]);
    expect(entries).toEqual([{ event: "network_range_routed_fallback" }]);

    // One /27 that no route touches is still asked for by its address, and nothing falls back.
    const one = fakeDaemon();
    await createNetworkInRange(one.request, body, APP_INTERNAL_NETWORK_PREFIX, routesOf(...held.slice(0, -1)), (entry) => void entries.push(entry));
    expect(one.subnets()).toEqual(["172.16.255.224/27"]);
    expect(entries).toHaveLength(1);
  });

  it("falls back when the networks of the Engine take half of the range and a route the other half", async () => {
    const daemon = fakeDaemon([{ Name: "low", Subnets: ["172.16.0.0/17"] }]);
    const entries: Array<Record<string, unknown>> = [];
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.128.0/17"), (entry) => void entries.push(entry));
    expect(res.statusCode).toBe(201);
    expect(daemon.posts).toEqual([body]);
    expect(entries).toEqual([{ event: "network_range_routed_fallback" }]);
  });

  it.each([[[] as string[]], [["172.16.0.0/12"]], [["172.16.0.0/17"]]])(
    "stays a full range, and posts nothing, when the networks of the Engine fill it (routes %j)",
    async (routes) => {
      const daemon = fakeDaemon([
        { Name: "low", Subnets: ["172.16.0.0/17"] },
        { Name: "high", Subnets: ["172.16.128.0/17"] },
      ]);
      const entries: Array<Record<string, unknown>> = [];
      const err = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf(...routes), (entry) => void entries.push(entry)).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: "AppStackExecutorError", reason: "STACK_NETWORK_RANGE_FULL", code: "HOST_POLICY_DENIED" });
      expect(daemon.posts).toEqual([]);
      expect(entries).toEqual([]);
    },
  );

  it("hands the Engine's answer of the fallback back unchanged, a refusal that names an overlap included", async () => {
    for (const [createStatus, createMessage] of [
      [409, "network with name x already exists"],
      [500, "engine broke"],
      [403, POOL_OVERLAP_MESSAGE],
    ] as const) {
      const daemon = fakeDaemon([], { createStatus, createMessage });
      const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/12"), () => undefined);
      expect(res.statusCode).toBe(createStatus);
      expect(daemon.posts).toEqual([body]);
    }
  });

  it("logs the fallback once for every log it is given, with the event alone", async () => {
    const entries: Array<Record<string, unknown>> = [];
    const log = (entry: Record<string, unknown>) => void entries.push(entry);
    for (let call = 0; call < 2; call += 1) {
      await createNetworkInRange(fakeDaemon().request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/12"), log);
    }
    expect(entries).toEqual([{ event: "network_range_routed_fallback" }]);
    expect(Object.keys(entries[0] ?? {})).toEqual(["event"]);
  });

  it("does not fail the create when the log throws", async () => {
    const daemon = fakeDaemon();
    const res = await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/12"), () => {
      throw new Error("stderr is closed");
    });
    expect(res.statusCode).toBe(201);
    expect(daemon.posts).toEqual([body]);
  });

  it("keeps the limit of lost races, with routes that leave blocks free", async () => {
    const daemon = fakeDaemon([], { raceCreates: 1000 });
    await expect(createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.0/24"), () => undefined)).rejects.toMatchObject({
      reason: "STACK_NETWORK_RANGE_FULL",
    });
    expect(daemon.posts).toHaveLength(NETWORK_RANGE_ATTEMPTS);
  });

  it("reads the routes after the list and before the first create, once per call", async () => {
    const order: string[] = [];
    const daemon = fakeDaemon();
    const request: NetworkRangeRequest = (method, endpointPath, requestBody) => {
      order.push(`${method} ${endpointPath}`);
      return daemon.request(method, endpointPath, requestBody);
    };
    const reader: HostRouteReader = () => {
      order.push("routes");
      return Promise.resolve([]);
    };
    await createNetworkInRange(request, body, SMALL_NETWORK_PREFIX, reader);
    expect(order).toEqual(["GET /networks", "routes", "POST /networks/create"]);
  });

  it("still tries the next block when the Engine answers an overlap, and keeps skipping the routes", async () => {
    const daemon = fakeDaemon([], { raceCreates: 1 });
    await createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, routesOf("172.16.0.16/28"));
    expect(daemon.subnets()).toEqual(["172.16.0.0/28", "172.16.0.32/28"]);
  });

  it("an engine that cannot list its networks is unavailable before the routes are read", async () => {
    const daemon = fakeDaemon([], { listStatus: 500 });
    let read = 0;
    await expect(
      createNetworkInRange(daemon.request, body, SMALL_NETWORK_PREFIX, () => {
        read += 1;
        return Promise.resolve([]);
      }),
    ).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(read).toBe(0);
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
