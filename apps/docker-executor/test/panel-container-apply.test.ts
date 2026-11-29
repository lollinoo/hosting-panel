import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAIL_RELAY_IMAGE,
  PHPMYADMIN_IMAGE,
  PINNED_PANEL_CONTAINERS,
  SFTP_IMAGE,
  SHARED_MARIADB_IMAGE,
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKey,
} from "@hosting-panel/contracts";
import type { DockerExecutorPort, PinnedPanelContainer } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  InMemoryDockerSimulatorAdapter,
  PHPMYADMIN_CONFIG_SHA256_LABEL,
  SHARED_DB_CONFIG_SHA256_LABEL,
  SignedDockerExecutorIpcClient,
} from "../src/index.js";
import { DockerSocketHttpClient, PANEL_APPLY_PULL_TOTAL_MS } from "../src/docker-engine-adapter.js";
import { writeSftpState } from "../src/sftp-platform.js";
import { type MockDockerContainerRecord, startMockDockerDaemon } from "./mock-docker-daemon.js";

const KEY = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: "0123456789abcdef0123456789abcdef-m5d-apply" } as const;
const TRAEFIK = "example/proxy:9.9.9";
const OLD = "example/older:0.0.1";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) await task();
});

function record(name: string, image: string, extra?: Partial<MockDockerContainerRecord>): MockDockerContainerRecord {
  return {
    id: `${name}_id`, name, image, env: [], labels: {}, running: true, status: "running",
    restartCount: 0, hostConfig: {}, networks: {}, ...extra,
  };
}

async function setup() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-m5d-apply-"));
  cleanup.push(() => rm(tmp, { recursive: true, force: true }));
  const mockDaemon = await startMockDockerDaemon();
  cleanup.push(() => mockDaemon.close());
  await mkdir(path.join(tmp, "db"), { recursive: true });
  await writeFile(path.join(tmp, "db.key"), "k".repeat(64));
  const adapter = new DockerEngineSocketAdapter({
    dockerSocketPath: mockDaemon.socketPath,
    secretsRootDir: path.join(tmp, "secrets"),
    ingressRootDir: path.join(tmp, "ingress"),
    mailRelaySecretDir: path.join(tmp, "mail"),
    sftpStateDir: path.join(tmp, "sftp"),
    sharedDbDataDir: path.join(tmp, "db"),
    sharedDbRootKeyFile: path.join(tmp, "db.key"),
    phpMyAdminConfigDir: path.join(tmp, "pma"),
    executorUid: (process.getuid?.() ?? 1000) + 1,
    pullMissingImages: false,
    traefikImage: TRAEFIK,
  });
  const byName = (name: string) => [...mockDaemon.containers.values()].find((c) => c.name === name);
  return { adapter, mockDaemon, byName };
}

async function ipc(executor: DockerExecutorPort) {
  const server = new DockerExecutorIpcServer({ executor, keyring: { [KEY.keyId]: KEY as IpcVerificationKey }, transport: "loopback-test" });
  cleanup.push(() => server.stop());
  const { port } = await server.start();
  const client = new SignedDockerExecutorIpcClient({ signingKey: KEY as IpcSigningKey, transport: "loopback-test", port });
  const raw = async (body: unknown) => {
    const text = JSON.stringify(body);
    const headers = signIpcRequest({ method: "POST", pathWithQuery: "/v1/panel/apply", body: text, key: KEY as IpcSigningKey });
    const res = await fetch(`http://127.0.0.1:${String(port)}/v1/panel/apply`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: text,
    });
    return { status: res.status, body: (await res.json()) as { error?: { code?: string } } };
  };
  return { client, raw };
}

describe("imageCurrent in getPanelContainers", () => {
  it("compares the image each container was created from with its pin; a missing one is null", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.containers.set("i", record("hp_ingress_proxy", TRAEFIK));
    mockDaemon.containers.set("d", record("hp_mariadb", SHARED_MARIADB_IMAGE));
    mockDaemon.containers.set("s", record("hp_sftp", OLD));
    mockDaemon.containers.set("m", record("hp_mail_relay", MAIL_RELAY_IMAGE));
    const rows = await adapter.getPanelContainers();
    expect(rows.map((r) => [r.component, r.imageCurrent])).toEqual([
      ["ingress_proxy", true],
      ["shared_database", true],
      ["phpmyadmin", null],
      ["sftp", false],
      ["mail_relay", true],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/example\/|mariadb:|sha256/);
  });
});

describe("applyPanelContainerPin on the fake daemon", () => {
  it("recreates the shared database and phpMyAdmin created from an older image and answers imageCurrent true", async () => {
    const { adapter, byName } = await setup();
    await adapter.ensureSharedDatabase();
    await adapter.ensurePhpMyAdmin();
    for (const [name, label, component] of [
      ["hp_mariadb", SHARED_DB_CONFIG_SHA256_LABEL, "shared_database"],
      ["hp_phpmyadmin", PHPMYADMIN_CONFIG_SHA256_LABEL, "phpmyadmin"],
    ] as const) {
      const before = byName(name)!;
      // What an executor of an older release left: another image, and the hash of that older payload.
      before.image = OLD;
      before.labels[label] = "0".repeat(64);
      expect((await adapter.getPanelContainers()).find((r) => r.component === component)?.imageCurrent).toBe(false);
      const answer = await adapter.applyPanelContainerPin(component);
      expect(answer).toMatchObject({ component, state: "running", imageCurrent: true });
      expect(byName(name)?.id).not.toBe(before.id);
      expect(byName(name)?.image).toBe(component === "phpmyadmin" ? PHPMYADMIN_IMAGE : SHARED_MARIADB_IMAGE);
      expect(JSON.stringify(answer)).not.toMatch(/example\/|sha256|_id/);
    }
  });

  it("maps each pinned name to its shipped ensure, and a missing container is NOT_FOUND with nothing ensured", async () => {
    const { adapter, mockDaemon } = await setup();
    const ensures = {
      ingress_proxy: vi.spyOn(adapter, "ensureIngressProxy").mockResolvedValue({} as never),
      shared_database: vi.spyOn(adapter, "ensureSharedDatabase").mockResolvedValue({} as never),
      phpmyadmin: vi.spyOn(adapter, "ensurePhpMyAdmin").mockResolvedValue(undefined),
      sftp: vi.spyOn(adapter, "ensureSftpFromState").mockResolvedValue(null),
    };
    for (const c of PINNED_PANEL_CONTAINERS) {
      await expect(adapter.applyPanelContainerPin(c)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    for (const spy of Object.values(ensures)) expect(spy).not.toHaveBeenCalled();
    for (const name of ["hp_ingress_proxy", "hp_mariadb", "hp_phpmyadmin", "hp_sftp"]) {
      mockDaemon.containers.set(name, record(name, OLD));
    }
    for (const c of PINNED_PANEL_CONTAINERS) {
      await expect(adapter.applyPanelContainerPin(c)).resolves.toMatchObject({ component: c });
      expect(ensures[c]).toHaveBeenCalledTimes(1);
    }
    expect(ensures.phpmyadmin).toHaveBeenCalledWith({ ifPresent: true });
  });
});

describe("the pull of an Applica (issue #97)", () => {
  /** The total of an apply's pull is the time left of its 840 s, so a little of it is gone when the pull starts. */
  const expectTotalLeft = (options: { readonly timeoutMs?: number; readonly totalTimeoutMs?: number } | undefined, wantedMs: number) => {
    expect(options?.timeoutMs).toBe(240_000);
    expect(options?.totalTimeoutMs).toBeLessThanOrEqual(wantedMs);
    expect(options?.totalTimeoutMs).toBeGreaterThan(wantedMs - 10_000);
  };
  const isInspectOf = (args: Parameters<DockerSocketHttpClient["request"]>, image: string) =>
    args[0] === "GET" && args[1] === `/images/${encodeURIComponent(image)}/json`;

  /** Every container exists on an older image, and the Engine has none of the pinned ones: each apply must pull. */
  async function setupPulling() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-apply-pull-"));
    cleanup.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon({ pullBody: '{"status":"Pulling"}\n' });
    cleanup.push(() => mockDaemon.close());
    await mkdir(path.join(tmp, "db"), { recursive: true });
    await writeFile(path.join(tmp, "db.key"), "k".repeat(64));
    await mkdir(path.join(tmp, "sftp"), { mode: 0o700 });
    await writeSftpState(path.join(tmp, "sftp"), [
      { username: "s1a2b3c4d_web", passwordHash: "$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1", siteId: "site_a", serviceInstanceId: "svc_a" },
    ]);
    mockDaemon.volumeLabels.set("hp_vol_svc_a_html", { "io.hostingpanel.site_id": "site_a" });
    for (const name of ["hp_ingress_proxy", "hp_mariadb", "hp_phpmyadmin", "hp_sftp"]) {
      mockDaemon.containers.set(name, record(name, OLD));
    }
    // The SFTP state folder must belong to the executor and the database folder must not: two uids, one daemon.
    const adapterOf = (executorUid: number) =>
      new DockerEngineSocketAdapter({
        dockerSocketPath: mockDaemon.socketPath,
        secretsRootDir: path.join(tmp, "secrets"),
        ingressRootDir: path.join(tmp, "ingress"),
        mailRelaySecretDir: path.join(tmp, "mail"),
        sftpStateDir: path.join(tmp, "sftp"),
        sharedDbDataDir: path.join(tmp, "db"),
        sharedDbRootKeyFile: path.join(tmp, "db.key"),
        phpMyAdminConfigDir: path.join(tmp, "pma"),
        executorUid,
        traefikImage: TRAEFIK,
      });
    const ownUid = process.getuid?.() ?? 1000;
    const adapter = adapterOf(ownUid + 1);
    const sftpAdapter = adapterOf(ownUid);
    // A clock the test can push forward, as the wait behind an SFTP change does; it still runs on its own.
    let skewMs = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs);
    const advanceClock = (ms: number) => {
      skewMs += ms;
    };
    const original = DockerSocketHttpClient.prototype.request;
    const request = vi.spyOn(DockerSocketHttpClient.prototype, "request");
    /** The pulls started since the last call, as [image, options]. */
    const pulls = () => {
      const seen = request.mock.calls
        .filter(([, endpointPath]) => endpointPath.includes("/images/create"))
        .map(([, endpointPath, , options]) => [decodeURIComponent(endpointPath.split("fromImage=")[1] ?? ""), options] as const);
      request.mockClear();
      return seen;
    };
    return { adapter, sftpAdapter, mockDaemon, pulls, request, original, advanceClock };
  }

  it("gives the pinned image of the component it applies 840 s in all, and keeps 240 s without data", async () => {
    const { adapter, sftpAdapter, pulls } = await setupPulling();
    const pinned = { ingress_proxy: TRAEFIK, shared_database: SHARED_MARIADB_IMAGE, phpmyadmin: PHPMYADMIN_IMAGE, sftp: SFTP_IMAGE } as const;
    for (const component of PINNED_PANEL_CONTAINERS) {
      pulls();
      await (component === "sftp" ? sftpAdapter : adapter).applyPanelContainerPin(component);
      const [pull, ...others] = pulls();
      expect(others, component).toEqual([]);
      expect(pull?.[0], component).toBe(pinned[component]);
      expectTotalLeft(pull?.[1], 840_000);
    }
    // The API waits 900 s for the call: the pull gets that minus a minute for the recreate.
    expect(PANEL_APPLY_PULL_TOTAL_MS).toBe(840_000);
  });

  it("leaves a pull of the same image by anything else at 240 s while an apply waits on its own pull", async () => {
    const { adapter, pulls, request, original } = await setupPulling();
    pulls();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let atPull: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (atPull = resolve));
    let held = false;
    // Holds the apply's own pull of the database image; the executor's prewarm pulls the same image meanwhile.
    request.mockImplementation(function (this: DockerSocketHttpClient, ...args: Parameters<DockerSocketHttpClient["request"]>) {
      if (!held && args[1].includes("/images/create") && decodeURIComponent(args[1]).includes(SHARED_MARIADB_IMAGE)) {
        held = true;
        atPull();
        return gate.then(() => original.apply(this, args));
      }
      return original.apply(this, args);
    });
    const apply = adapter.applyPanelContainerPin("shared_database");
    await reached;
    await adapter.prewarmSiteImages();
    release();
    await apply;
    const totals = pulls().filter(([image]) => image === SHARED_MARIADB_IMAGE).map(([, options]) => options?.totalTimeoutMs);
    expect(totals).toHaveLength(2);
    expect(totals[0]).toBeGreaterThan(830_000);
    expect(totals[1]).toBe(240_000);
  });

  it("gives the pull only the time left of the 840 s counted from the start of the apply, not 840 s from the pull", async () => {
    const { adapter, pulls, request, original, advanceClock } = await setupPulling();
    pulls();
    let waited = false;
    // The apply has waited 100 s (behind an SFTP change, or for a restart) when it reaches the image.
    request.mockImplementation(function (this: DockerSocketHttpClient, ...args: Parameters<DockerSocketHttpClient["request"]>) {
      if (!waited && isInspectOf(args, SHARED_MARIADB_IMAGE)) {
        waited = true;
        advanceClock(100_000);
      }
      return original.apply(this, args);
    });
    await adapter.applyPanelContainerPin("shared_database");
    const [pull, ...others] = pulls();
    expect(others).toEqual([]);
    expect(pull?.[0]).toBe(SHARED_MARIADB_IMAGE);
    expectTotalLeft(pull?.[1], 740_000);
  });

  it("fails as a pull that ran out of time does, without starting the pull, when the 840 s are gone", async () => {
    const { adapter, mockDaemon, pulls, request, original, advanceClock } = await setupPulling();
    pulls();
    request.mockImplementation(function (this: DockerSocketHttpClient, ...args: Parameters<DockerSocketHttpClient["request"]>) {
      if (isInspectOf(args, SHARED_MARIADB_IMAGE)) advanceClock(PANEL_APPLY_PULL_TOTAL_MS);
      return original.apply(this, args);
    });
    await expect(adapter.applyPanelContainerPin("shared_database")).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
      message: "Docker Engine socket request timed out",
    });
    expect(pulls()).toEqual([]);
    // Nothing was recreated: the container is the one it was.
    expect([...mockDaemon.containers.values()].find((c) => c.name === "hp_mariadb")?.image).toBe(OLD);
  });

  it("is back to 240 s for a pull of the same image once the apply is over", async () => {
    const { adapter, pulls, request, original } = await setupPulling();
    await adapter.applyPanelContainerPin("shared_database");
    pulls();
    // The Engine has lost the image again, as when the executor starts after an image prune.
    request.mockImplementation(function (this: DockerSocketHttpClient, ...args: Parameters<DockerSocketHttpClient["request"]>) {
      if (isInspectOf(args, SHARED_MARIADB_IMAGE)) return Promise.resolve({ statusCode: 404, body: Buffer.from("{}") });
      return original.apply(this, args);
    });
    await adapter.ensureSharedDatabase();
    expect(pulls()).toEqual([[SHARED_MARIADB_IMAGE, { timeoutMs: 240_000, totalTimeoutMs: 240_000 }]]);
  });
});

describe("the apply route", () => {
  it("takes only one of the four pinned names: mail_relay, an unknown name or any other key never reaches the daemon", async () => {
    const { adapter, mockDaemon } = await setup();
    const { client, raw } = await ipc(adapter);
    const mark = mockDaemon.requestedPaths.length;
    await expect(adapter.applyPanelContainerPin("mail_relay" as PinnedPanelContainer)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(client.applyPanelContainerPin("../hp_web" as PinnedPanelContainer)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    for (const body of [
      { component: "mail_relay" },
      { component: "sftp", image: OLD },
      { component: "sftp", tag: "latest" },
      { component: ["sftp"] },
      {},
    ]) {
      const res = await raw(body);
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_ERROR");
    }
    expect(mockDaemon.requestedPaths.slice(mark)).toEqual([]);
  });

  it("over the signed IPC with the simulator: true by default, false by the hook, true after apply; missing is NOT_FOUND", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const { client } = await ipc(sim);
    expect((await client.getPanelContainers()).map((r) => r.imageCurrent)).toEqual([true, true, null, null, null]);
    sim.setPanelContainer("shared_database", { imageCurrent: false });
    expect((await client.getPanelContainers())[1]?.imageCurrent).toBe(false);
    await expect(client.applyPanelContainerPin("shared_database")).resolves.toEqual({
      component: "shared_database", state: "running", expected: true, startedAt: null, restartCount: 0, imageCurrent: true,
    });
    expect((await client.getPanelContainers())[1]?.imageCurrent).toBe(true);
    await expect(client.applyPanelContainerPin("phpmyadmin")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
