/**
 * A login for the registry of an image (ADR-0036 §8.12). The executor turns it into the `X-Registry-Auth` header of the
 * two Engine requests that reach a registry, only when the login is the one of the host of that image's name, and never
 * lets the token out in an answer or an error.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { ApprovedStackPlanV2, AppStackRegistryAuth } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppStackEngine } from "../src/app-stacks/index.js";
import { DockerEngineSocketAdapter, DockerSocketHttpClient } from "../src/docker-engine-adapter.js";
import { InMemoryDockerSimulatorAdapter } from "../src/index.js";
import { createAppStackFakeEngine } from "./support/app-stack-fake-engine.js";
import { TEST_ALLOWLIST, appStackTestPlanV2 } from "./support/app-stack-plans.js";

const DIGEST = `sha256:${"d".repeat(64)}`;
const TOKEN = "SENTINEL-REGISTRY-TOKEN-0123456789";
const enc = encodeURIComponent;

const loginFor = (host: string): AppStackRegistryAuth => ({ host, username: "deploy-bot", token: TOKEN });
/** Padded base64url, as the Engine reads it: Go's `base64.URLEncoding` keeps the `=` and drops a login without it. */
const headerFor = (host: string): string =>
  Buffer.from(JSON.stringify({ username: "deploy-bot", password: TOKEN, serveraddress: host }), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
const decode = (value: string): unknown => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

const PULL_FAILED = {
  reason: "STACK_IMAGE_PULL_FAILED",
  code: "DOCKER_ENGINE_UNAVAILABLE",
  message: "Could not download the software of the application",
};
const LOOKUP_FAILED = {
  reason: "STACK_IMAGE_PULL_FAILED",
  code: "DOCKER_ENGINE_UNAVAILABLE",
  message: "Could not find the software of the application in its registry",
};

/** The version 2 test plan whose web component runs `image`. */
function planWith(image: string): ApprovedStackPlanV2 {
  const base = appStackTestPlanV2();
  return appStackTestPlanV2({ components: base.components.map((c) => (c.key === "web" ? { ...c, image } : c)) });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup() {
  const fake = createAppStackFakeEngine();
  const root = await mkdtemp(path.join(os.tmpdir(), "hp-app-registry-login-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const request = vi.fn(fake.request);
  const engine = new AppStackEngine({
    request,
    secretsRootDir: root,
    pullMissingImages: true,
    allowlist: TEST_ALLOWLIST,
    routes: { write: vi.fn(async () => ({ changed: false, hostnames: [] })), remove: vi.fn(async () => false), read: vi.fn(async () => []) },
    proxy: { containerName: "hp_ingress_proxy_test", ensure: vi.fn(async () => undefined) },
    readLogs: vi.fn(async () => []),
    probe: vi.fn(async () => "passed" as const),
    now: () => new Date("2026-11-22T03:00:00.000Z"),
  });
  return { fake, request, engine };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** Every request that carried a login: its method, its path and the header value, and nothing else of it. */
const withLogin = (h: Harness) =>
  h.request.mock.calls.flatMap((call) => {
    const value = call[3]?.registryAuth;
    return value === undefined ? [] : [[call[0], call[1], value] as const];
  });

describe("the pull with a login", () => {
  it.each([
    ["a registry host", `ghcr.io/acme/blog@${DIGEST}`, "ghcr.io"],
    ["a registry host with a port", `registry.example.com:5000/acme/blog@${DIGEST}`, "registry.example.com:5000"],
    ["a Docker Hub name with an owner", `acme/blog@${DIGEST}`, "docker.io"],
    ["a Docker Hub library name", `mariadb@${DIGEST}`, "docker.io"],
    ["a Docker Hub name that says its host", `index.docker.io/acme/blog@${DIGEST}`, "docker.io"],
  ])("sends the login as X-Registry-Auth on the pull of %s, and on no other request", async (_name, image, host) => {
    const plan = planWith(image);
    const h = await setup();
    h.fake.pullable.add(image);
    await expect(h.engine.pullAppStackImage({ plan, image, registryAuth: loginFor(host) })).resolves.toEqual({ image, pulled: true });
    expect(h.fake.log).toEqual([`GET /images/${enc(image)}/json`, `POST /images/create?fromImage=${enc(image)}`, `GET /images/${enc(image)}/json`]);
    const carried = withLogin(h);
    expect(carried).toHaveLength(1);
    expect(carried[0]![0]).toBe("POST");
    expect(carried[0]![1]).toBe(`/images/create?fromImage=${enc(image)}`);
    expect(decode(carried[0]![2])).toEqual({ username: "deploy-bot", password: TOKEN, serveraddress: host });
    expect(carried[0]![2]).toBe(headerFor(host));
    // A header without its padding is read by the Engine as no login at all: the pull goes anonymous.
    expect(carried[0]![2]).toMatch(/^[A-Za-z0-9_-]+={0,2}$/);
    expect(carried[0]![2].length % 4).toBe(0);
    // No other part of the request carries it: not a body, not the query, not the other options.
    for (const [, endpoint, body, options] of h.request.mock.calls) {
      expect(endpoint).not.toContain(TOKEN);
      expect(JSON.stringify(body ?? null)).not.toContain(TOKEN);
      expect(JSON.stringify({ ...options, registryAuth: undefined })).not.toContain(TOKEN);
    }
  });

  it("sends nothing without a login: the request is the one it was", async () => {
    const image = `ghcr.io/acme/blog@${DIGEST}`;
    const h = await setup();
    h.fake.pullable.add(image);
    await expect(h.engine.pullAppStackImage({ plan: planWith(image), image })).resolves.toEqual({ image, pulled: true });
    expect(withLogin(h)).toEqual([]);
    expect(h.request.mock.calls.every((call) => call[3] === undefined || !("registryAuth" in call[3]))).toBe(true);
  });

  it("an image already on the server is not pulled, and the login is sent nowhere", async () => {
    const image = `ghcr.io/acme/blog@${DIGEST}`;
    const h = await setup();
    h.fake.images.set(image, { repoDigests: [image] });
    await expect(h.engine.pullAppStackImage({ plan: planWith(image), image, registryAuth: loginFor("ghcr.io") })).resolves.toEqual({
      image,
      pulled: false,
    });
    expect(h.fake.log).toEqual([`GET /images/${enc(image)}/json`]);
    expect(withLogin(h)).toEqual([]);
  });

  it.each([
    ["another registry", `ghcr.io/acme/blog@${DIGEST}`, "quay.io"],
    ["Docker Hub for an image of a registry", `ghcr.io/acme/blog@${DIGEST}`, "docker.io"],
    ["a registry for a Docker Hub image", `acme/blog@${DIGEST}`, "ghcr.io"],
    ["a registry for a Docker Hub library image", `mariadb@${DIGEST}`, "ghcr.io"],
    ["the same registry on another port", `registry.example.com:5000/acme/blog@${DIGEST}`, "registry.example.com"],
    ["a registry whose name is a longer one", `ghcr.io/acme/blog@${DIGEST}`, "myghcr.io"],
  ])("refuses %s before any request to the Engine, even for an image that is on the server", async (_name, image, host) => {
    const plan = planWith(image);
    for (const local of [false, true]) {
      const h = await setup();
      h.fake.pullable.add(image);
      if (local) h.fake.images.set(image, { repoDigests: [image] });
      const err = await h.engine.pullAppStackImage({ plan, image, registryAuth: loginFor(host) }).catch((e: Error) => e);
      expect(err, `${host} for ${image}`).toMatchObject(PULL_FAILED);
      expect(`${String(err)} ${JSON.stringify(err)}`).not.toContain(TOKEN);
      expect(h.request).not.toHaveBeenCalled();
      expect(h.fake.log).toEqual([]);
    }
  });

  it("an image outside the plan is refused first, with the plan's own words", async () => {
    const image = `ghcr.io/acme/blog@${DIGEST}`;
    const h = await setup();
    await expect(
      h.engine.pullAppStackImage({ plan: planWith(image), image: `ghcr.io/acme/other@${DIGEST}`, registryAuth: loginFor("quay.io") }),
    ).rejects.toMatchObject({ reason: "STACK_PLAN_INVALID", message: "The image is not part of the plan" });
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each([
    ["a pull that fails with the token in the registry's own words", { status: 401, message: `unauthorized: ${TOKEN}` }],
    ["a pull whose answer repeats the token", { status: 500, message: `Get "https://ghcr.io/v2/": basic auth ${TOKEN}` }],
  ])("%s ends with the fixed words and never the token", async (_name, { status, message }) => {
    const image = `ghcr.io/acme/blog@${DIGEST}`;
    const h = await setup();
    h.fake.pullable.add(image);
    h.fake.failNext(/^POST \/images\/create/, status, JSON.stringify({ message }));
    const err = await h.engine.pullAppStackImage({ plan: planWith(image), image, registryAuth: loginFor("ghcr.io") }).catch((e: Error) => e);
    expect(err).toMatchObject(PULL_FAILED);
    expect(`${String(err)} ${JSON.stringify(err)} ${JSON.stringify(Object.getOwnPropertyNames(err))}`).not.toContain(TOKEN);
  });

  it("an image the executor refuses to pull stays refused with a login, and no request leaves for the registry", async () => {
    const image = `registry.internal:5000/acme/blog@${DIGEST}`;
    const h = await setup();
    h.fake.pullable.add(image);
    // The host of a private registry never passes the host rule of a login, so the schema never lets such a login in;
    // an engine called directly refuses the pull for the registry itself.
    const err = await h.engine
      .pullAppStackImage({ plan: planWith(image), image, registryAuth: loginFor("registry.internal:5000") })
      .catch((e: Error) => e);
    expect(err).toMatchObject({ reason: "STACK_IMAGE_NOT_ALLOWED" });
    expect(h.fake.log.filter((line) => line.startsWith("POST /images/create"))).toEqual([]);
    expect(withLogin(h)).toEqual([]);
  });
});

describe("the lookup with a login", () => {
  const lookupOptions = (host?: string) => ({
    timeoutMs: 30_000,
    ...(host === undefined ? {} : { registryAuth: headerFor(host) }),
  });

  it.each([
    ["a registry host", "ghcr.io/acme/blog:2.4", "ghcr.io"],
    ["a registry host with a port", "registry.example.com:5000/acme/blog:2.4", "registry.example.com:5000"],
    ["a Docker Hub name", "acme/blog:2.4", "docker.io"],
    ["a Docker Hub library name", "mariadb", "docker.io"],
    ["a Docker Hub name that says its host", "docker.io/library/mariadb:11", "docker.io"],
  ])("sends the login as X-Registry-Auth on the lookup of %s, once", async (_name, image, host) => {
    const h = await setup();
    h.fake.registry.set(image, { Descriptor: { digest: DIGEST } });
    await expect(h.engine.resolveAppStackImage({ image, registryAuth: loginFor(host) })).resolves.toEqual({ image, digest: DIGEST });
    expect(h.request).toHaveBeenCalledExactlyOnceWith("GET", `/distribution/${enc(image)}/json`, undefined, lookupOptions(host));
  });

  it("sends nothing without a login: the options are the ones they were", async () => {
    const h = await setup();
    h.fake.registry.set("ghcr.io/acme/blog:2.4", { Descriptor: { digest: DIGEST } });
    await h.engine.resolveAppStackImage({ image: "ghcr.io/acme/blog:2.4" });
    expect(h.request).toHaveBeenCalledExactlyOnceWith("GET", `/distribution/${enc("ghcr.io/acme/blog:2.4")}/json`, undefined, { timeoutMs: 30_000 });
    expect("registryAuth" in (h.request.mock.calls[0]![3] ?? {})).toBe(false);
  });

  it.each([
    ["another registry", "ghcr.io/acme/blog:2.4", "quay.io"],
    ["Docker Hub for an image of a registry", "ghcr.io/acme/blog:2.4", "docker.io"],
    ["a registry for a Docker Hub image", "acme/blog:2.4", "ghcr.io"],
    ["a registry for a Docker Hub library image", "mariadb", "ghcr.io"],
    ["the same registry on another port", "registry.example.com:5000/acme/blog", "registry.example.com"],
  ])("refuses %s before any request to the Engine", async (_name, image, host) => {
    const h = await setup();
    h.fake.registry.set(image, { Descriptor: { digest: DIGEST } });
    const err = await h.engine.resolveAppStackImage({ image, registryAuth: loginFor(host) }).catch((e: Error) => e);
    expect(err).toMatchObject(LOOKUP_FAILED);
    expect(`${String(err)} ${JSON.stringify(err)}`).not.toContain(TOKEN);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("a reference that is not valid is refused as one, with or without a login, and no request leaves", async () => {
    const h = await setup();
    for (const image of ["ghcr.io/Acme/Blog", "ghcr.io/acme/blog:2.4 --privileged", `ghcr.io/acme/blog@${DIGEST}`, "localhost:5000/acme/blog"]) {
      await expect(h.engine.resolveAppStackImage({ image, registryAuth: loginFor("ghcr.io") }), image).rejects.toMatchObject({
        reason: "STACK_PLAN_INVALID",
        message: "The image reference is not valid",
      });
    }
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each([
    ["a refusal that repeats the token", [401, JSON.stringify({ message: `unauthorized: ${TOKEN}` })]],
    ["an Engine error that repeats the token", [500, JSON.stringify({ message: `token ${TOKEN}` })]],
    ["an answer that is the token", [200, TOKEN]],
  ] as Array<[string, [number, string]]>)("%s ends with the fixed words and never the token", async (_name, [status, body]) => {
    const image = "ghcr.io/acme/blog:2.4";
    const h = await setup();
    h.fake.failNext(/^GET \/distribution\//, status, body);
    const err = await h.engine.resolveAppStackImage({ image, registryAuth: loginFor("ghcr.io") }).catch((e: Error) => e);
    expect(err).toMatchObject(LOOKUP_FAILED);
    expect(`${String(err)} ${JSON.stringify(err)} ${JSON.stringify(Object.getOwnPropertyNames(err))}`).not.toContain(TOKEN);
  });
});

describe("the simulator with a login", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const simulator = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-sim-registry-login-"));
    dirs.push(dir);
    return new InMemoryDockerSimulatorAdapter({ appImageAllowlist: TEST_ALLOWLIST, secretsRootDir: dir });
  };

  it("accepts the login of the image's host and refuses any other like the engine, before anything changes", async () => {
    const sim = simulator();
    const image = `ghcr.io/acme/blog@${DIGEST}`;
    const plan = planWith(image);
    await expect(sim.pullAppStackImage({ plan, image, registryAuth: loginFor("quay.io") })).rejects.toMatchObject(PULL_FAILED);
    expect(sim.appStacks.appStackMutations).toEqual([]);
    sim.appStacks.loadAppStackImage(image);
    await expect(sim.pullAppStackImage({ plan, image, registryAuth: loginFor("docker.io") })).rejects.toMatchObject(PULL_FAILED);
    await expect(sim.pullAppStackImage({ plan, image, registryAuth: loginFor("ghcr.io") })).resolves.toEqual({ image, pulled: false });

    await expect(sim.resolveAppStackImage({ image: "ghcr.io/acme/blog:2.4", registryAuth: loginFor("ghcr.io") })).resolves.toMatchObject({
      image: "ghcr.io/acme/blog:2.4",
    });
    await expect(sim.resolveAppStackImage({ image: "mariadb", registryAuth: loginFor("docker.io") })).resolves.toMatchObject({ image: "mariadb" });
    for (const [lookup, host] of [["ghcr.io/acme/blog:2.4", "quay.io"], ["mariadb", "ghcr.io"], ["acme/blog", "ghcr.io"]] as const) {
      const err = await sim.resolveAppStackImage({ image: lookup, registryAuth: loginFor(host) }).catch((e: Error) => e);
      expect(err, `${host} for ${lookup}`).toMatchObject(LOOKUP_FAILED);
      expect(`${String(err)} ${JSON.stringify(err)}`).not.toContain(TOKEN);
    }
  });
});

describe("the request to the Engine's socket", () => {
  async function engineSocket(answer: (url: string, count: number) => [number, string]) {
    const socketPath = path.join(os.tmpdir(), `hp-reg-login-${randomBytes(5).toString("hex")}.sock`);
    const seen: Array<{ url: string; auth: string | undefined; host: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      seen.push({
        url: req.url ?? "",
        auth: req.headers["x-registry-auth"] as string | undefined,
        host: req.headers.host,
      });
      const [status, body] = answer(req.url ?? "", seen.length);
      req.resume();
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(socketPath, { force: true });
    });
    return { socketPath, seen };
  }

  it("the header goes on the request that asked for it, on the retry without the version too, and on no request after", async () => {
    const { socketPath, seen } = await engineSocket((url, count) =>
      count === 1 ? [400, JSON.stringify({ message: "client version 1.45 is too new. Maximum supported API version is 1.43" })] : [200, "{}"],
    );
    const client = new DockerSocketHttpClient({ socketPath });
    await client.request("POST", "/images/create?fromImage=x", undefined, { registryAuth: headerFor("ghcr.io") });
    expect(seen.map((s) => [s.url, s.auth])).toEqual([
      ["/v1.45/images/create?fromImage=x", headerFor("ghcr.io")],
      ["/images/create?fromImage=x", headerFor("ghcr.io")],
    ]);
    // The fixed headers are the ones they were.
    expect(seen.every((s) => s.host === "docker")).toBe(true);

    await client.request("GET", "/images/x/json");
    await client.request("GET", "/distribution/x/json", undefined, { timeoutMs: 1_000 });
    expect(seen.slice(2).map((s) => [s.url, s.auth])).toEqual([
      ["/images/x/json", undefined],
      ["/distribution/x/json", undefined],
    ]);
  });

  it("the whole way: the adapter, its engine and the socket carry the login of a lookup to the Engine and nowhere else", async () => {
    const image = "ghcr.io/acme/blog:2.4";
    const { socketPath, seen } = await engineSocket((url) =>
      url.includes("/distribution/") ? [200, JSON.stringify({ Descriptor: { digest: DIGEST } })] : [404, JSON.stringify({ message: "no such image" })],
    );
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-adapter-registry-login-"));
    cleanups.push(async () => rm(dir, { recursive: true, force: true }));
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: socketPath,
      dockerApiPrefix: "",
      secretsRootDir: path.join(dir, "secrets"),
      ingressRootDir: path.join(dir, "ingress"),
      pullMissingImages: true,
      appImageAllowlist: TEST_ALLOWLIST,
    });
    await expect(adapter.resolveAppStackImage({ image, registryAuth: loginFor("ghcr.io") })).resolves.toEqual({ image, digest: DIGEST });
    await expect(adapter.resolveAppStackImage({ image })).resolves.toEqual({ image, digest: DIGEST });
    expect(seen.map((s) => [s.url, s.auth])).toEqual([
      [`/distribution/${enc(image)}/json`, headerFor("ghcr.io")],
      [`/distribution/${enc(image)}/json`, undefined],
    ]);
    await expect(adapter.resolveAppStackImage({ image, registryAuth: loginFor("quay.io") })).rejects.toMatchObject(LOOKUP_FAILED);
    expect(seen).toHaveLength(2);
  });
});
