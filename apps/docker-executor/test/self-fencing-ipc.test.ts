import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKey,
} from "@hosting-panel/contracts";
import { createApprovedServiceSpec, type SiteJobRequest } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  ExecutorCodedError,
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
  SignedDockerExecutorIpcClient,
  WORDPRESS_INSTALL_SCRIPT,
  buildSiteJobContainerPayload,
  type IngressCapableDockerExecutor,
} from "../src/index.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";
import { TEST_ALLOWLIST, appStackTestPlan } from "./support/app-stack-plans.js";

const HMAC_SECRET = "0123456789abcdef0123456789abcdef-self-fencing-ipc";
const HMAC_SIGNING_KEY: IpcSigningKey = {
  keyId: "hmac-v1",
  algorithm: "hmac-sha256",
  secret: HMAC_SECRET,
};
const HMAC_VERIFICATION_KEY: IpcVerificationKey = {
  keyId: "hmac-v1",
  algorithm: "hmac-sha256",
  secret: HMAC_SECRET,
};

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanupTasks.length > 0) {
    await cleanupTasks.pop()?.();
  }
});

async function startIpc(executor: IngressCapableDockerExecutor) {
  const server = new DockerExecutorIpcServer({
    executor,
    keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
    transport: "loopback-test",
  });
  cleanupTasks.push(() => server.stop());
  const bound = await server.start();
  const client = new SignedDockerExecutorIpcClient({
    signingKey: HMAC_SIGNING_KEY,
    transport: "loopback-test",
    port: bound.port,
  });
  const rawSigned = async (
    method: "GET" | "POST" | "DELETE",
    pathWithQuery: string,
    body?: unknown,
  ) => {
    const text = body !== undefined ? JSON.stringify(body) : "";
    const headers = signIpcRequest({
      method,
      pathWithQuery,
      body: body !== undefined ? text : null,
      key: HMAC_SIGNING_KEY,
    });
    const res = await fetch(`http://127.0.0.1:${String(bound.port)}${pathWithQuery}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: text } : {}),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  return { server, bound, client, rawSigned };
}

function makeServiceSpec(serviceInstanceId = "svc_fence_1", containerName = "hp_site_fence_web") {
  return createApprovedServiceSpec({
    serviceInstanceId,
    siteId: "site_fence_1",
    organizationId: "org_fence_1",
    image: "nginx:1.27-alpine",
    containerName,
    env: {},
    portBindings: [],
    resourceLimits: null,
    resolvedSecrets: { APP_SECRET: "keep-secret-during-fencing" },
  });
}

function wpInstallRequest(extraParams: Record<string, string> = {}): SiteJobRequest {
  return {
    jobId: "job_wp_fence_1",
    kind: "wordpress.install",
    siteId: "site_a",
    organizationId: "org_a",
    serviceInstanceId: "svc_a",
    params: {
      phpVersion: "8.4",
      dbName: "wp_site_a",
      dbUser: "wp_site_a",
      siteUrl: "http://example.com",
      title: "My site",
      adminUser: "admin",
      adminEmail: "admin@example.com",
      ...extraParams,
    },
    resolvedSecrets: { HP_DB_PASSWORD: "a".repeat(64) },
  };
}

describe("self-fencing IPC round-trip", () => {
  it("registers, lists, renews, rejects stale epochs with 409, fences on expiry, fences on superseded epoch, and releases cleanly", async () => {
    let clockMs = 100_000;
    const events: unknown[] = [];
    const adapter = new InMemoryDockerSimulatorAdapter({
      nowMs: () => clockMs,
      selfFencing: {
        nowMs: () => clockMs,
        logger: () => undefined,
        onEvent: (event) => events.push(event),
      },
    });
    await adapter.deployService(makeServiceSpec("svc_fence_1", "hp_site_fence_web"));
    const { client, rawSigned } = await startIpc(adapter);

    // 1. registerFencingLease -> listFencingLeases returns active lease
    const registered = await client.registerFencingLease({
      workloadId: "wl_fence_1",
      replicaId: "rep_primary",
      containerNames: ["hp_site_fence_web"],
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });
    expect(registered).toEqual({
      workloadId: "wl_fence_1",
      replicaId: "rep_primary",
      containerNames: ["hp_site_fence_web"],
      fencingEpoch: 2,
      leaseExpiresAtMs: 110_000,
      status: "active",
    });

    const listed = await client.listFencingLeases();
    expect(listed.leases).toEqual([registered]);

    // 2. renewFencingLease extends leaseExpiresAtMs (fenced: false)
    clockMs = 105_000;
    const renewed = await client.renewFencingLease({
      workloadId: "wl_fence_1",
      fencingEpoch: 2,
      leaseTtlMs: 15_000,
    });
    expect(renewed).toEqual({ fenced: false, leaseExpiresAtMs: 120_000 });

    // 3. Stale epoch on register or renew returns HTTP 409 STALE_FENCING_EPOCH
    await expect(
      client.registerFencingLease({
        workloadId: "wl_fence_1",
        replicaId: "rep_stale",
        containerNames: ["hp_site_fence_web"],
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ExecutorIpcClientError &&
        err.statusCode === 409 &&
        err.code === "STALE_FENCING_EPOCH"
      );
    });

    await expect(
      client.renewFencingLease({
        workloadId: "wl_fence_1",
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ExecutorIpcClientError &&
        err.statusCode === 409 &&
        err.code === "STALE_FENCING_EPOCH"
      );
    });

    // Rejects mismatched path workloadId and encoded slashes
    const mismatch = await rawSigned("POST", "/v1/fencing/leases/wl_other/renew", {
      workloadId: "wl_fence_1",
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    const slashRes = await rawSigned("DELETE", "/v1/fencing/leases/wl%2Fbad");
    expect(slashRes.status).toBe(400);
    expect(slashRes.json).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    // 4. Expiry sweep stops the simulated container without purging secrets
    clockMs = 120_001;
    const swept = await adapter.sweepExpiredFencingLeases();
    expect(swept).toHaveLength(1);
    expect(swept[0]?.status).toBe("fenced");
    const inspectAfterExpiry = adapter.getSimulatedContainerInspect("svc_fence_1");
    expect(inspectAfterExpiry?.State?.Running).toBe(false);
    expect(inspectAfterExpiry?.State?.Status).toBe("exited");
    expect(adapter.hasActiveVirtualSecret("svc_fence_1", "APP_SECRET")).toBe(true);

    const afterExpiryRenew = await client.renewFencingLease({
      workloadId: "wl_fence_1",
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });
    expect(afterExpiryRenew).toEqual({ fenced: true, reason: "lease_expired" });

    // 5. Superseded higher epoch fences the older lease and stops the container
    await adapter.deployService(makeServiceSpec("svc_fence_2", "hp_site_fence_2_web"));
    await client.registerFencingLease({
      workloadId: "wl_fence_2",
      replicaId: "rep_old",
      containerNames: ["hp_site_fence_2_web"],
      fencingEpoch: 3,
      leaseTtlMs: 30_000,
    });
    const superseded = await client.renewFencingLease({
      workloadId: "wl_fence_2",
      fencingEpoch: 4,
      leaseTtlMs: 30_000,
    });
    expect(superseded).toEqual({ fenced: true, reason: "superseded_epoch" });
    const inspectAfterSupersede = adapter.getSimulatedContainerInspect("svc_fence_2");
    expect(inspectAfterSupersede?.State?.Running).toBe(false);
    expect(inspectAfterSupersede?.State?.Status).toBe("exited");
    expect(events).toHaveLength(2);

    // 6. releaseFencingLease removes the lease cleanly
    expect(await client.releaseFencingLease("wl_fence_1")).toEqual({ released: true });
    expect(await client.releaseFencingLease("wl_fence_1")).toEqual({ released: false });
    expect((await client.listFencingLeases()).leases.map((l) => l.workloadId)).toEqual([
      "wl_fence_2",
    ]);
  });

  it("attaches selfFencingLifecycleHook to DockerExecutorIpcServer and starts/stops cleanly", async () => {
    const adapter = new InMemoryDockerSimulatorAdapter({
      selfFencing: { logger: () => undefined },
    });
    const startSpy = vi.spyOn(adapter.selfFencingLifecycleHook, "start");
    const stopSpy = vi.spyOn(adapter.selfFencingLifecycleHook, "stop");

    const server = new DockerExecutorIpcServer({
      executor: adapter,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "loopback-test",
    });
    server.attachLifecycleHook(adapter.selfFencingLifecycleHook);

    await server.start();
    expect(startSpy).toHaveBeenCalledTimes(1);

    await server.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("returns NOT_SUPPORTED when an executor does not implement fencing lease methods", async () => {
    const base = new InMemoryDockerSimulatorAdapter();
    const unsupported: IngressCapableDockerExecutor = {
      isRuntimeAvailable: true,
      deployService: (spec) => base.deployService(spec),
      restartService: (id, secrets) => base.restartService(id, secrets),
      stopService: (id) => base.stopService(id),
      deleteService: (id) => base.deleteService(id),
      getObservedState: (id, siteId) => base.getObservedState(id, siteId),
      runSiteJob: (req) => base.runSiteJob(req),
      purgeSite: (siteId) => base.purgeSite(siteId),
      applySiteRoutes: (req) => base.applySiteRoutes(req),
      getCertificateStatus: (req) => base.getCertificateStatus(req),
      applyMailRelay: (req) => base.applyMailRelay(req),
      getMailRelayStatus: (req) => base.getMailRelayStatus(req),
      sendTestMail: (req) => base.sendTestMail(req),
      sendPanelMail: (req) => base.sendPanelMail(req),
      applyDnsProvider: (req) => base.applyDnsProvider(req),
      siteFiles: (req) => base.siteFiles(req),
      siteDatabases: (req) => base.siteDatabases(req),
      backups: (req) => base.backups(req),
      manualTls: (req) => base.manualTls(req),
      applySftpAccess: (req) => base.applySftpAccess(req),
      getSftpStatus: () => base.getSftpStatus(),
      getServiceLogs: (id, tail) => base.getServiceLogs(id, tail),
      getPanelContainers: () => base.getPanelContainers(),
      getPanelContainerLogs: (req) => base.getPanelContainerLogs(req),
      restartPanelContainer: (req) => base.restartPanelContainer(req),
      applyPanelContainerPin: (component) => base.applyPanelContainerPin(component),
      openTerminal: (req) => base.openTerminal(req),
      writeTerminal: (req) => base.writeTerminal(req),
      readTerminal: (req) => base.readTerminal(req),
      closeTerminal: (req) => base.closeTerminal(req),
      listTerminals: () => base.listTerminals(),
    };

    const { client } = await startIpc(unsupported);

    for (const call of [
      () => client.listFencingLeases(),
      () =>
        client.registerFencingLease({
          workloadId: "wl_1",
          replicaId: "rep_1",
          containerNames: ["c1"],
          fencingEpoch: 1,
          leaseTtlMs: 10_000,
        }),
      () =>
        client.renewFencingLease({
          workloadId: "wl_1",
          fencingEpoch: 1,
          leaseTtlMs: 10_000,
        }),
      () => client.releaseFencingLease("wl_1"),
    ]) {
      await expect(call()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ExecutorIpcClientError &&
          err.statusCode === 422 &&
          err.code === "NOT_SUPPORTED",
      );
    }
  });
});

describe("DockerEngineSocketAdapter self-fencing wiring", () => {
  it("stops containers via POST /containers/:name/stop?t=10 on superseded epoch, accepts 204/304/404, and maps stale epoch errors", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-docker-fencing-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));
    const socketPath = path.join(tmpDir, "docker.sock");
    const statusByContainer = new Map<string, number>([
      ["hp_fence_204", 204],
      ["hp_fence_304", 304],
      ["hp_fence_404", 404],
    ]);
    const requests: Array<{ method: string; url: string }> = [];
    const server = http.createServer((req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      requests.push({ method, url });
      const match = /^\/v1\.45\/containers\/([^/]+)\/stop\?t=10$/.exec(url);
      if (method === "POST" && match?.[1]) {
        const status = statusByContainer.get(decodeURIComponent(match[1])) ?? 404;
        res.writeHead(status);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanupTasks.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: socketPath,
      secretsRootDir: path.join(tmpDir, "secrets"),
      ingressRootDir: path.join(tmpDir, "ingress"),
    });
    cleanupTasks.push(async () => {
      await adapter.selfFencingLifecycleHook.stop?.();
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const reg = await adapter.registerFencingLease({
      workloadId: "wl_engine_1",
      replicaId: "rep_1",
      containerNames: ["hp_fence_204", "hp_fence_304", "hp_fence_404"],
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });
    expect(reg.status).toBe("active");

    await expect(
      adapter.registerFencingLease({
        workloadId: "wl_engine_1",
        replicaId: "rep_stale",
        containerNames: ["hp_fence_204"],
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ExecutorCodedError && err.code === "STALE_FENCING_EPOCH",
    );

    const renew = await adapter.renewFencingLease({
      workloadId: "wl_engine_1",
      fencingEpoch: 3,
      leaseTtlMs: 10_000,
    });
    expect(renew).toEqual({ fenced: true, reason: "superseded_epoch" });

    expect(requests).toEqual([
      { method: "POST", url: "/v1.45/containers/hp_fence_204/stop?t=10" },
      { method: "POST", url: "/v1.45/containers/hp_fence_304/stop?t=10" },
      { method: "POST", url: "/v1.45/containers/hp_fence_404/stop?t=10" },
    ]);
    expect(requests.some((r) => r.method === "DELETE")).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    expect(await adapter.releaseFencingLease("wl_engine_1")).toEqual({ released: true });
    expect(await adapter.listFencingLeases()).toEqual({ leases: [] });
  });
});

describe("WORDPRESS_INSTALL_SCRIPT external HP_DB_HOST support", () => {
  const ctx = {
    executorUser: "990:990",
    secretBinds: [] as readonly string[],
    secretFileEnv: [] as readonly string[],
    rootKeyHostPath: "/etc/hosting-panel/mariadb-root.key",
  };

  it("defaults --dbhost to hp-mariadb when HP_DB_HOST is omitted and uses validated dbHost when provided", async () => {
    expect(WORDPRESS_INSTALL_SCRIPT).toContain('--dbhost="${HP_DB_HOST:-hp-mariadb}"');

    const defaultPayload = buildSiteJobContainerPayload(wpInstallRequest(), ctx);
    expect(defaultPayload.Env.some((entry) => entry.startsWith("HP_DB_HOST="))).toBe(false);

    const customPayload = buildSiteJobContainerPayload(
      wpInstallRequest({ dbHost: "db-ha.internal:3307" }),
      ctx,
    );
    expect(customPayload.Env).toContain("HP_DB_HOST=db-ha.internal:3307");

    for (const invalidHost of [
      "",
      "db host",
      "db;id",
      "$(whoami)",
      "db`id`",
      "db\nhost",
      "-leading-dash",
      "db.internal:0",
      "db.internal:99999",
      "a".repeat(256),
    ]) {
      expect(() =>
        buildSiteJobContainerPayload(wpInstallRequest({ dbHost: invalidHost }), ctx),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }

    // Run WORDPRESS_INSTALL_SCRIPT with a wp shim to verify runtime shell expansion.
    const dir = await mkdtemp(path.join(os.tmpdir(), "hp-wp-dbhost-"));
    cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "wp-includes"), { recursive: true });
    await writeFile(path.join(dir, "wp-includes", "version.php"), "<?php\n");
    await writeFile(path.join(dir, ".htaccess"), "# BEGIN WordPress\n# BEGIN hosting-panel\n");
    const secretsDir = path.join(dir, "secrets");
    await mkdir(secretsDir, { recursive: true });
    await writeFile(path.join(secretsDir, "HP_DB_PASSWORD"), "a".repeat(64));
    const logPath = path.join(dir, "wp.log");
    await writeFile(
      path.join(dir, "wp"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${logPath}"`,
        'if [ "$1 $2" = "config create" ]; then printf "hp-pending-db-password" > wp-config.php; fi',
        'if [ "$1 $2" = "core is-installed" ]; then exit 0; fi',
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    await writeFile(path.join(dir, "php"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const runWithDbHost = async (hpDbHost?: string) => {
      await writeFile(logPath, "");
      await rm(path.join(dir, "wp-config.php"), { force: true });
      const script = WORDPRESS_INSTALL_SCRIPT.replaceAll(
        "/run/secrets/HP_DB_PASSWORD",
        path.join(secretsDir, "HP_DB_PASSWORD"),
      );
      execFileSync("sh", ["-c", script], {
        cwd: dir,
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          HP_DB_NAME: "wp_site_a",
          HP_DB_USER: "wp_site_a",
          HP_HTACCESS_WORDPRESS: "# BEGIN WordPress",
          HP_HTACCESS_PANEL: "# BEGIN hosting-panel",
          ...(hpDbHost !== undefined ? { HP_DB_HOST: hpDbHost } : {}),
        },
        stdio: "pipe",
      });
      return readFile(logPath, "utf8");
    };

    expect(await runWithDbHost(undefined)).toContain("--dbhost=hp-mariadb");
    expect(await runWithDbHost("db-ha.internal:3307")).toContain("--dbhost=db-ha.internal:3307");
  });

  it("validates external dbName/dbUser/HP_DB_PASSWORD strictly, escapes PHP single-quoted literals, and keeps local mode strict", async () => {
    const extHost = "db.external.example:3306";
    const extPassword = `p'w\\d$x" !@#;\\'end\\`;

    // Accepts valid external dbName, dbUser, and special-character password when dbHost is set.
    const extPayload = buildSiteJobContainerPayload(
      {
        ...wpInstallRequest({
          dbHost: extHost,
          dbName: "Prod-WP_01",
          dbUser: "wp-admin.01",
        }),
        resolvedSecrets: { HP_DB_PASSWORD: extPassword },
      },
      ctx,
    );
    expect(extPayload.Env).toContain(`HP_DB_HOST=${extHost}`);
    expect(extPayload.Env).toContain("HP_DB_NAME=Prod-WP_01");
    expect(extPayload.Env).toContain("HP_DB_USER=wp-admin.01");
    expect(extPayload.Env.some((entry) => entry.includes(extPassword))).toBe(false);

    // Accepts upper bounds (128-char dbName/dbUser, 512-byte password).
    expect(() =>
      buildSiteJobContainerPayload(
        {
          ...wpInstallRequest({
            dbHost: extHost,
            dbName: "D".repeat(128),
            dbUser: "u".repeat(128),
          }),
          resolvedSecrets: { HP_DB_PASSWORD: "P".repeat(512) },
        },
        ctx,
      ),
    ).not.toThrow();

    // Still rejects external identifiers and non-hex passwords when dbHost is omitted.
    expect(() =>
      buildSiteJobContainerPayload(wpInstallRequest({ dbName: "Prod-WP_01" }), ctx),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() =>
      buildSiteJobContainerPayload(wpInstallRequest({ dbUser: "wp-admin.01" }), ctx),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() =>
      buildSiteJobContainerPayload(
        { ...wpInstallRequest(), resolvedSecrets: { HP_DB_PASSWORD: extPassword } },
        ctx,
      ),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));

    // Rejects invalid external dbName/dbUser/password even when dbHost is present.
    for (const badId of ["", "-leading", "bad name", "bad;id", "bad'id", "bad\\id", "a".repeat(129)]) {
      expect(() =>
        buildSiteJobContainerPayload(wpInstallRequest({ dbHost: extHost, dbName: badId }), ctx),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildSiteJobContainerPayload(wpInstallRequest({ dbHost: extHost, dbUser: badId }), ctx),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
    for (const badPw of ["", "a".repeat(513), "bad\rpw", "bad\npw", "bad\0pw", "é".repeat(257)]) {
      expect(() =>
        buildSiteJobContainerPayload(
          {
            ...wpInstallRequest({ dbHost: extHost }),
            resolvedSecrets: { HP_DB_PASSWORD: badPw },
          },
          ctx,
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }

    // Rejects dbHost on non-wordpress.install jobs and keeps db.provision password strict.
    for (const kind of ["db.provision", "db.drop", "db.import"] as const) {
      expect(() =>
        buildSiteJobContainerPayload(
          {
            jobId: "job_db_ext_1",
            kind,
            siteId: "site_a",
            organizationId: "org_a",
            params:
              kind === "db.import"
                ? { step: "prepare", importId: "0".repeat(32), dbHost: extHost }
                : { dbName: "wp_site_a", dbUser: "wp_site_a", dbHost: extHost },
            ...(kind === "db.provision"
              ? { resolvedSecrets: { HP_DB_PASSWORD: "a".repeat(64) } }
              : {}),
          },
          ctx,
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
    expect(() =>
      buildSiteJobContainerPayload(
        {
          jobId: "job_db_ext_2",
          kind: "db.provision",
          siteId: "site_a",
          organizationId: "org_a",
          params: { dbName: "wp_site_a", dbUser: "wp_site_a" },
          resolvedSecrets: { HP_DB_PASSWORD: extPassword },
        },
        ctx,
      ),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));

    // Execute WORDPRESS_INSTALL_SCRIPT under /bin/sh to verify password guard and exact php -r argv.
    const dir = await mkdtemp(path.join(os.tmpdir(), "hp-wp-ext-pw-"));
    cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "wp-includes"), { recursive: true });
    await writeFile(path.join(dir, "wp-includes", "version.php"), "<?php\n");
    await writeFile(path.join(dir, ".htaccess"), "# BEGIN WordPress\n# BEGIN hosting-panel\n");
    const secretsDir = path.join(dir, "secrets");
    await mkdir(secretsDir, { recursive: true });
    const secretFile = path.join(secretsDir, "HP_DB_PASSWORD");
    const phpFlagPath = path.join(dir, "php.flag");
    const phpCodePath = path.join(dir, "php.code");
    await writeFile(
      path.join(dir, "wp"),
      [
        "#!/bin/sh",
        'if [ "$1 $2" = "config create" ]; then printf "define( \'DB_PASSWORD\', \'hp-pending-db-password\' );\\n" > wp-config.php; fi',
        'if [ "$1 $2" = "core is-installed" ]; then exit 0; fi',
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    await writeFile(
      path.join(dir, "php"),
      `#!/bin/sh\nprintf '%s' "$1" > "${phpFlagPath}"\nprintf '%s' "$2" > "${phpCodePath}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const runScript = async (pw: string | Buffer, hpDbHost?: string) => {
      await writeFile(secretFile, pw);
      await rm(path.join(dir, "wp-config.php"), { force: true });
      await rm(phpFlagPath, { force: true });
      await rm(phpCodePath, { force: true });
      const script = WORDPRESS_INSTALL_SCRIPT.replaceAll("/run/secrets/HP_DB_PASSWORD", secretFile);
      try {
        execFileSync("sh", ["-c", script], {
          cwd: dir,
          env: {
            PATH: `${dir}:/usr/bin:/bin`,
            HP_DB_NAME: "Prod-WP_01",
            HP_DB_USER: "wp-admin.01",
            HP_HTACCESS_WORDPRESS: "# BEGIN WordPress",
            HP_HTACCESS_PANEL: "# BEGIN hosting-panel",
            ...(hpDbHost !== undefined ? { HP_DB_HOST: hpDbHost } : {}),
          },
          stdio: "pipe",
        });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? -1;
      }
    };

    expect(await runScript(extPassword, undefined)).toBe(64);
    expect(await runScript("", extHost)).toBe(64);
    expect(await runScript("a".repeat(513), extHost)).toBe(64);
    expect(await runScript("bad\rpw", extHost)).toBe(64);
    expect(await runScript("bad\npw", extHost)).toBe(64);
    expect(await runScript(Buffer.from("bad\0pw"), extHost)).toBe(64);

    expect(await runScript(extPassword, extHost)).toBe(0);
    expect(await readFile(phpFlagPath, "utf8")).toBe("-r");
    const receivedPhpCode = await readFile(phpCodePath, "utf8");
    expect(receivedPhpCode).toBe(
      '$c = file_get_contents("wp-config.php"); $p = file_get_contents("' +
        secretFile +
        '"); if (!is_string($p) || $p === "") exit(1); $c = str_replace("hp-pending-db-password", addcslashes(rtrim($p, "\\r\\n"), "\'\\\\"), $c, $n); if ($n !== 1 || file_put_contents("wp-config.php", $c) === false) exit(1);',
    );

    // Confirm PHP single-quoted escaping round-trips both local hex and adversarial external passwords.
    const phpAddCSlashesSingleQuote = (raw: string) =>
      raw.replace(/[\r\n]+$/, "").replaceAll("\\", "\\\\").replaceAll("'", "\\'");
    const phpDecodeSingleQuoted = (escaped: string) =>
      escaped.replace(/\\(['\\])/g, "$1");
    for (const sample of ["a".repeat(64), extPassword, "O'Brien\\$100\"test\\", "x\\'y\\\\z"]) {
      const escaped = phpAddCSlashesSingleQuote(sample);
      // No unescaped single quote remains inside the single-quoted PHP literal.
      expect(escaped.replace(/\\\\|\\'/g, "")).not.toContain("'");
      // Literal never ends with an odd number of backslashes that would escape the closing quote.
      const trailingSlashes = /\\*$/.exec(escaped)?.[0].length ?? 0;
      expect(trailingSlashes % 2).toBe(0);
      expect(phpDecodeSingleQuoted(escaped)).toBe(sample);
    }
  });

  it("attaches the site edge network for wordpress.install with dbHost and keeps local installs isolated", async () => {
    const createNetwork = (socketPath: string, Name: string) =>
      new Promise<void>((resolve, reject) => {
        const req = http.request({ socketPath, path: "/networks/create", method: "POST" }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        });
        req.on("error", reject);
        req.end(JSON.stringify({ Name }));
      });
    const setupAdapter = async () => {
      const tmpBaseDir = await mkdtemp(path.join(os.tmpdir(), "hp-wp-ext-net-"));
      cleanupTasks.push(() => rm(tmpBaseDir, { recursive: true, force: true }));
      const mockDaemon = await startMockDockerDaemon({ waitStatusCode: 0 });
      cleanupTasks.push(() => mockDaemon.close());
      const adapter = new DockerEngineSocketAdapter({
        dockerSocketPath: mockDaemon.socketPath,
        secretsRootDir: path.join(tmpBaseDir, "secrets"),
        ingressRootDir: path.join(tmpBaseDir, "ingress"),
        pullMissingImages: false,
        sharedDbRootKeyFile: path.join(tmpBaseDir, "mariadb-root.key"),
        backupWorkDir: path.join(tmpBaseDir, "backups"),
      });
      return { adapter, mockDaemon };
    };

    // 1. Local wordpress.install (no dbHost) never connects the edge network.
    const local = await setupAdapter();
    await createNetwork(local.mockDaemon.socketPath, "hp_edge_site_a_net");
    await local.adapter.runSiteJob(wpInstallRequest());
    expect(local.mockDaemon.networkConnectCalls).toEqual([]);

    // 2. External wordpress.install connects hp_edge_site_a_net after create and before start.
    const ext = await setupAdapter();
    await createNetwork(ext.mockDaemon.socketPath, "hp_edge_site_a_net");
    const extRes = await ext.adapter.runSiteJob({
      ...wpInstallRequest({
        dbHost: "db.external.example:3306",
        dbName: "Prod-WP_01",
        dbUser: "wp-admin.01",
      }),
      resolvedSecrets: { HP_DB_PASSWORD: `p'w\\d$x" !@#` },
    });
    expect(extRes.exitCode).toBe(0);
    expect(ext.mockDaemon.networkConnectCalls.filter((c) => c.network === "hp_edge_site_a_net")).toHaveLength(1);
    const paths = ext.mockDaemon.requestedPaths;
    const createIdx = paths.findIndex((p) => /\/containers\/create/.test(p));
    const connectIdx = paths.findIndex((p) => /\/networks\/hp_edge_site_a_net\/connect/.test(p));
    const startIdx = paths.findIndex((p) => /\/containers\/[^/]+\/start/.test(p));
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeLessThan(connectIdx);
    expect(connectIdx).toBeLessThan(startIdx);

    // 3. Missing edge network fails closed for external DB install and removes the container.
    const missing = await setupAdapter();
    const err = await missing.adapter
      .runSiteJob({
        ...wpInstallRequest({ dbHost: "db.external.example:3306" }),
        resolvedSecrets: { HP_DB_PASSWORD: `p'w\\d$x" !@#` },
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
      message: "Could not connect the site tools to the external database network",
    });
    expect(missing.mockDaemon.requestedPaths.some((p) => /\/containers\/[^/]+\/start/.test(p))).toBe(false);
    expect(
      [...missing.mockDaemon.containers.values()].filter(
        (c) => c.labels["io.hostingpanel.role"] === "site_job",
      ),
    ).toEqual([]);
  });
});

describe("InMemoryDockerSimulatorAdapter self-fencing for appStacks", () => {
  it("stops simulated app stack containers (with or without leading slash) when fencing leases expire", async () => {
    let clockMs = 200_000;
    const plan = appStackTestPlan();
    const webImage = plan.components[0]!.image;
    const adapter = new InMemoryDockerSimulatorAdapter({
      appImageAllowlist: TEST_ALLOWLIST,
      nowMs: () => clockMs,
      selfFencing: {
        nowMs: () => clockMs,
        logger: () => undefined,
      },
    });
    await adapter.pullAppStackImage({ plan, image: webImage });
    await adapter.prepareAppStack({ plan });
    await adapter.createAppStackComponents({ plan });
    await adapter.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    await adapter.startAppStackComponent({
      plan,
      componentKey: "worker",
      secretFileContents: [{ parameterKey: "shared_key", version: 1, content: "s3cr3t-content" }],
    });

    const webContainerName = `hp_app_${plan.stackId}_web`;
    const workerContainerName = `hp_app_${plan.stackId}_worker`;
    await adapter.registerFencingLease({
      workloadId: "wl_app_web",
      replicaId: "rep_1",
      containerNames: [webContainerName],
      fencingEpoch: 1,
      leaseTtlMs: 10_000,
    });
    await adapter.registerFencingLease({
      workloadId: "wl_app_worker",
      replicaId: "rep_2",
      containerNames: [`/${workerContainerName}`],
      fencingEpoch: 1,
      leaseTtlMs: 20_000,
    });

    clockMs = 210_001;
    await adapter.sweepExpiredFencingLeases();
    expect(adapter.appStacks.getAppStackSnapshot(plan.stackId)?.containers.web?.state).toBe("exited");
    expect(adapter.appStacks.getAppStackSnapshot(plan.stackId)?.containers.worker?.state).toBe("running");

    clockMs = 220_001;
    await adapter.sweepExpiredFencingLeases();
    expect(adapter.appStacks.getAppStackSnapshot(plan.stackId)?.containers.worker?.state).toBe("exited");
    expect(
      adapter.appStacks.appStackMutations.filter((m) => m.kind === "container_stop").map((m) => m.name),
    ).toEqual([webContainerName, workerContainerName]);
  });
});
