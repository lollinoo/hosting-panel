import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BackupTarget } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BackupRunner,
  DEFAULT_BACKUP_NETWORK_NAME,
  MAX_SELF_FENCING_LEASE_TTL_MS,
  MIN_SELF_FENCING_LEASE_TTL_MS,
  SelfFencingWatchdog,
  resolveEffectiveBackupKey,
  type BackupRunnerDeps,
  type DockerRequest,
  type FencedLeaseRecord,
  type SelfFencingEvent,
  type SelfFencingStopFn,
} from "../src/index.js";

const cleanupTasks: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task();
  }
});

const ACCESS_KEY_SENTINEL = "HP_TENANT_ACCESS_KEY_991";
const SECRET_KEY_SENTINEL = "HP_TENANT_SECRET_KEY_882";

const VALID_TARGET: BackupTarget = {
  endpoint: "https://storage.example.com:9000",
  region: "eu-central-1",
  bucket: "tenant-backups",
  prefix: "prod",
  accessKeyId: ACCESS_KEY_SENTINEL,
  secretAccessKey: SECRET_KEY_SENTINEL,
};

describe("SelfFencingWatchdog", () => {
  it("registers leases and extends expiry on renewal without triggering fencing", async () => {
    let clockMs = 10_000;
    const stopped: string[] = [];
    const events: SelfFencingEvent[] = [];

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        stopped.push(name);
      },
      now: () => clockMs,
      onEvent: (evt) => events.push(evt),
      logger: () => undefined,
    });

    const registered = watchdog.registerLease({
      workloadId: "wl_stateful_1",
      replicaId: "rep_primary_1",
      containerNames: ["hp_wl_1_db", "hp_wl_1_app"],
      fencingEpoch: 1,
      leaseTtlMs: 10_000,
    });

    expect(registered).toEqual({
      workloadId: "wl_stateful_1",
      replicaId: "rep_primary_1",
      containerNames: ["hp_wl_1_db", "hp_wl_1_app"],
      fencingEpoch: 1,
      leaseExpiresAtMs: 20_000,
      status: "active",
    });

    clockMs = 18_000;
    await expect(watchdog.sweepExpiredLeases()).resolves.toEqual([]);
    expect(stopped).toEqual([]);

    const renewed = await watchdog.renewLease({
      workloadId: "wl_stateful_1",
      fencingEpoch: 1,
      leaseTtlMs: 15_000,
    });
    expect(renewed).toEqual({ fenced: false, leaseExpiresAtMs: 33_000 });

    // Advance past original expiry (20_000) but still before renewed expiry (33_000)
    clockMs = 32_999;
    await expect(watchdog.sweepExpiredLeases()).resolves.toEqual([]);
    expect(stopped).toEqual([]);
    expect(events).toEqual([]);
    expect(watchdog.listLeases()).toEqual([
      {
        workloadId: "wl_stateful_1",
        replicaId: "rep_primary_1",
        containerNames: ["hp_wl_1_db", "hp_wl_1_app"],
        fencingEpoch: 1,
        leaseExpiresAtMs: 33_000,
        status: "active",
      },
    ]);
  });

  it("self-fences every container and emits a sanitized event when a lease expires", async () => {
    let clockMs = 1_000;
    const stopped: string[] = [];
    const events: SelfFencingEvent[] = [];
    const logged: Array<SelfFencingEvent & { readonly component: "hp-docker-executor"; readonly timestamp: string }> = [];
    let observedStatusDuringStop: FencedLeaseRecord["status"] | undefined;

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        observedStatusDuringStop = watchdog.listLeases()[0]?.status;
        stopped.push(name);
      },
      now: () => clockMs,
      onEvent: (evt) => events.push(evt),
      logger: (entry) => logged.push(entry),
    });

    watchdog.registerLease({
      workloadId: "wl_warm_failover",
      replicaId: "rep_node_a",
      containerNames: ["hp_wl_primary", "hp_wl_sidecar"],
      fencingEpoch: 3,
      leaseTtlMs: 5_000,
    });

    // Advance clock right to expiry boundary (1_000 + 5_000 = 6_000)
    clockMs = 6_000;
    const fenced = await watchdog.sweepExpiredLeases();

    expect(observedStatusDuringStop).toBe("fencing");
    expect(stopped).toEqual(["hp_wl_primary", "hp_wl_sidecar"]);
    expect(fenced).toEqual([
      {
        workloadId: "wl_warm_failover",
        replicaId: "rep_node_a",
        containerNames: ["hp_wl_primary", "hp_wl_sidecar"],
        fencingEpoch: 3,
        leaseExpiresAtMs: 6_000,
        status: "fenced",
      },
    ]);
    expect(watchdog.listLeases()[0]?.status).toBe("fenced");
    expect(events).toEqual([
      {
        event: "self_fencing_triggered",
        workloadId: "wl_warm_failover",
        replicaId: "rep_node_a",
        fencingEpoch: 3,
        reason: "lease_expired",
      },
    ]);
    expect(logged).toHaveLength(1);
    const serializedLog = JSON.stringify(logged[0]);
    expect(serializedLog).not.toContain("hp_wl_primary");
    expect(serializedLog).not.toContain("/var/run/docker.sock");
    expect(serializedLog).not.toContain("/etc/hosting-panel");

    // Repeated sweep is idempotent and does not re-stop or re-emit
    await expect(watchdog.sweepExpiredLeases()).resolves.toEqual([]);
    expect(stopped).toEqual(["hp_wl_primary", "hp_wl_sidecar"]);
    expect(events).toHaveLength(1);
  });

  it("continues fencing remaining containers if stopping one container throws", async () => {
    let clockMs = 0;
    const attempts: string[] = [];
    const events: SelfFencingEvent[] = [];

    const stopContainer: SelfFencingStopFn = async (name) => {
      attempts.push(name);
      if (name === "hp_wl_failing") {
        throw new Error("container stop failed");
      }
    };

    const watchdog = new SelfFencingWatchdog({
      stopContainer,
      now: () => clockMs,
      onEvent: (evt) => events.push(evt),
      logger: () => undefined,
    });

    watchdog.registerLease({
      workloadId: "wl_multi_container",
      replicaId: "rep_1",
      containerNames: ["hp_wl_failing", "hp_wl_second", "hp_wl_third"],
      fencingEpoch: 1,
      leaseTtlMs: 2_000,
    });

    clockMs = 2_500;
    await watchdog.sweepExpiredLeases();

    expect(attempts).toEqual(["hp_wl_failing", "hp_wl_second", "hp_wl_third"]);
    expect(watchdog.listLeases()[0]?.status).toBe("fenced");
    expect(events).toHaveLength(1);
  });

  it("enforces monotonic fencingEpoch on registration and renewal and immediately fences on superseded epoch", async () => {
    const clockMs = 50_000;
    const stopped: string[] = [];
    const events: SelfFencingEvent[] = [];

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        stopped.push(name);
      },
      now: () => clockMs,
      onEvent: (evt) => events.push(evt),
      logger: () => undefined,
    });

    watchdog.registerLease({
      workloadId: "wl_epoch_test",
      replicaId: "rep_a",
      containerNames: ["hp_epoch_c1", "hp_epoch_c2"],
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });

    // Stale registration (epoch 1 < current epoch 2) must throw STALE_FENCING_EPOCH
    expect(() =>
      watchdog.registerLease({
        workloadId: "wl_epoch_test",
        replicaId: "rep_stale",
        containerNames: ["hp_stale_c"],
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      }),
    ).toThrow("STALE_FENCING_EPOCH");
    expect(watchdog.listLeases()[0]?.fencingEpoch).toBe(2);
    expect(watchdog.listLeases()[0]?.replicaId).toBe("rep_a");

    // Stale renewal (epoch 1 < current epoch 2) must reject with STALE_FENCING_EPOCH
    await expect(
      watchdog.renewLease({
        workloadId: "wl_epoch_test",
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      }),
    ).rejects.toThrow("STALE_FENCING_EPOCH");
    expect(stopped).toEqual([]);
    expect(watchdog.listLeases()[0]?.status).toBe("active");

    // Higher epoch notification (epoch 3 > current epoch 2) triggers immediate fencing
    const supersededResult = await watchdog.renewLease({
      workloadId: "wl_epoch_test",
      fencingEpoch: 3,
      leaseTtlMs: 10_000,
    });
    expect(supersededResult).toEqual({ fenced: true, reason: "superseded_epoch" });
    expect(stopped).toEqual(["hp_epoch_c1", "hp_epoch_c2"]);
    expect(watchdog.listLeases()[0]?.status).toBe("fenced");
    expect(events).toEqual([
      {
        event: "self_fencing_triggered",
        workloadId: "wl_epoch_test",
        replicaId: "rep_a",
        fencingEpoch: 2,
        reason: "superseded_epoch",
      },
    ]);

    // Same fenced epoch cannot resurrect itself via re-registration
    expect(() =>
      watchdog.registerLease({
        workloadId: "wl_epoch_test",
        replicaId: "rep_a",
        containerNames: ["hp_epoch_c1"],
        fencingEpoch: 2,
        leaseTtlMs: 10_000,
      }),
    ).toThrow("STALE_FENCING_EPOCH");

    // Subsequent renewal on the fenced lease at old epoch reports fenced rather than extending
    await expect(
      watchdog.renewLease({
        workloadId: "wl_epoch_test",
        fencingEpoch: 2,
        leaseTtlMs: 10_000,
      }),
    ).resolves.toEqual({ fenced: true, reason: "superseded_epoch" });

    // Higher epoch registration cleanly promotes a new active lease
    const promoted = watchdog.registerLease({
      workloadId: "wl_epoch_test",
      replicaId: "rep_b",
      containerNames: ["hp_epoch_c1_new"],
      fencingEpoch: 3,
      leaseTtlMs: 10_000,
    });
    expect(promoted.status).toBe("active");
    expect(promoted.fencingEpoch).toBe(3);
    expect(promoted.replicaId).toBe("rep_b");
  });

  it("stops epoch 1 containers when registerLease advances directly to epoch 2 while epoch 1 is active", async () => {
    const clockMs = 20_000;
    const stopped: string[] = [];
    const events: SelfFencingEvent[] = [];

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        await Promise.resolve();
        stopped.push(name);
      },
      now: () => clockMs,
      onEvent: (evt) => events.push(evt),
      logger: () => undefined,
    });

    watchdog.registerLease({
      workloadId: "wl_direct_epoch_bump",
      replicaId: "rep_epoch1",
      containerNames: ["hp_v1_app", "hp_v1_sidecar"],
      fencingEpoch: 1,
      leaseTtlMs: 10_000,
    });

    const epoch2 = watchdog.registerLease({
      workloadId: "wl_direct_epoch_bump",
      replicaId: "rep_epoch2",
      containerNames: ["hp_v2_app"],
      fencingEpoch: 2,
      leaseTtlMs: 10_000,
    });

    expect(epoch2).toEqual({
      workloadId: "wl_direct_epoch_bump",
      replicaId: "rep_epoch2",
      containerNames: ["hp_v2_app"],
      fencingEpoch: 2,
      leaseExpiresAtMs: 30_000,
      status: "active",
    });

    await watchdog.stop();

    expect(stopped).toEqual(["hp_v1_app", "hp_v1_sidecar"]);
    expect(events).toEqual([
      {
        event: "self_fencing_triggered",
        workloadId: "wl_direct_epoch_bump",
        replicaId: "rep_epoch1",
        fencingEpoch: 1,
        reason: "superseded_epoch",
      },
    ]);
    expect(watchdog.listLeases()).toEqual([epoch2]);
  });

  it("releases leases cleanly without triggering fencing and validates epoch/TTL bounds", async () => {
    let clockMs = 1_000;
    const stopped: string[] = [];

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        stopped.push(name);
      },
      now: () => clockMs,
      logger: () => undefined,
    });

    expect(() =>
      watchdog.registerLease({
        workloadId: "wl_bad_epoch",
        replicaId: "rep_1",
        containerNames: ["c1"],
        fencingEpoch: 0,
        leaseTtlMs: 5_000,
      }),
    ).toThrow();

    expect(() =>
      watchdog.registerLease({
        workloadId: "wl_bad_ttl_low",
        replicaId: "rep_1",
        containerNames: ["c1"],
        fencingEpoch: 1,
        leaseTtlMs: MIN_SELF_FENCING_LEASE_TTL_MS - 1,
      }),
    ).toThrow();

    expect(() =>
      watchdog.registerLease({
        workloadId: "wl_bad_ttl_high",
        replicaId: "rep_1",
        containerNames: ["c1"],
        fencingEpoch: 1,
        leaseTtlMs: MAX_SELF_FENCING_LEASE_TTL_MS + 1,
      }),
    ).toThrow();

    watchdog.registerLease({
      workloadId: "wl_clean_stop",
      replicaId: "rep_1",
      containerNames: ["hp_clean_c"],
      fencingEpoch: 1,
      leaseTtlMs: MIN_SELF_FENCING_LEASE_TTL_MS,
    });

    expect(watchdog.releaseLease("wl_clean_stop")).toBe(true);
    expect(watchdog.releaseLease("wl_clean_stop")).toBe(false);
    expect(watchdog.listLeases()).toEqual([]);

    clockMs = 100_000;
    await expect(watchdog.sweepExpiredLeases()).resolves.toEqual([]);
    expect(stopped).toEqual([]);
  });

  it("runs background sweep timer with .unref() and stops cleanly", async () => {
    vi.useFakeTimers();
    let clockMs = 1_000;
    const stopped: string[] = [];

    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      const handle = realSetInterval(fn, ms);
      const originalUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return originalUnref();
      };
      return handle;
    }) as typeof globalThis.setInterval);

    const watchdog = new SelfFencingWatchdog({
      stopContainer: async (name) => {
        stopped.push(name);
      },
      now: () => clockMs,
      logger: () => undefined,
    });

    watchdog.registerLease({
      workloadId: "wl_bg_timer",
      replicaId: "rep_bg",
      containerNames: ["hp_bg_c1"],
      fencingEpoch: 1,
      leaseTtlMs: 3_000,
    });

    watchdog.start(1_000);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    clockMs = 4_500;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(stopped).toEqual(["hp_bg_c1"]);
    expect(watchdog.listLeases()[0]?.status).toBe("fenced");

    await watchdog.stop();
  });
});

describe("resolveEffectiveBackupKey & BackupRunner transient tenant override", () => {
  it("prefers valid trimmed override without calling readLocalKey", async () => {
    const readLocalKey = vi.fn(async () => "a".repeat(64));

    const effective = await resolveEffectiveBackupKey(
      "  tenant-specific-backup-key-0123456789  ",
      readLocalKey,
    );

    expect(effective).toBe("tenant-specific-backup-key-0123456789");
    expect(readLocalKey).not.toHaveBeenCalled();
  });

  it("rejects short, blank, or control-character overrides without falling back to disk or echoing secrets", async () => {
    const readLocalKey = vi.fn(async () => "a".repeat(64));
    const shortSecret = "short-key-12345"; // 15 chars

    await expect(resolveEffectiveBackupKey("", readLocalKey)).rejects.toThrow();
    await expect(resolveEffectiveBackupKey("                ", readLocalKey)).rejects.toThrow();
    await expect(
      resolveEffectiveBackupKey(shortSecret, readLocalKey).catch((err: unknown) => {
        expect(err instanceof Error ? err.message : "").not.toContain(shortSecret);
        throw err;
      }),
    ).rejects.toThrow();
    await expect(
      resolveEffectiveBackupKey("tenant-key-with-\n-newline-123456", readLocalKey),
    ).rejects.toThrow();

    expect(readLocalKey).not.toHaveBeenCalled();
  });

  it("falls back to readLocalKey when override is undefined", async () => {
    const localKey = "b".repeat(64);
    const readLocalKey = vi.fn(async () => localKey);

    const effective = await resolveEffectiveBackupKey(undefined, readLocalKey);

    expect(effective).toBe(localKey);
    expect(readLocalKey).toHaveBeenCalledTimes(1);
  });

  it("writes transient backupKeyOverride only to the ephemeral 0700 tmpfs secret file and wipes it after the job without creating backup.key", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-tenant-backup-key-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const secretsRootDir = path.join(tmpDir, "secrets");
    await mkdir(secretsRootDir, { recursive: true, mode: 0o700 });
    await chmod(secretsRootDir, 0o700);

    // Intentionally do NOT create backupKeyFile on disk
    const backupKeyFile = path.join(tmpDir, "backup.key");
    const sharedDbRootKeyFile = path.join(tmpDir, "mariadb-root.key");

    const tenantOverride = "tenant-99-ephemeral-restic-key-0123456789";
    let seenResticPasswordFileContent: string | null = null;
    let seenSecretDirMode: number | null = null;
    let seenContainerEnv: readonly string[] = [];
    let seenContainerBinds: readonly string[] = [];

    const request: DockerRequest = async (method, reqPath, body) => {
      if (method === "POST" && reqPath.startsWith("/containers/create")) {
        const payload = body as { Env?: readonly string[]; HostConfig?: { Binds?: readonly string[] } };
        seenContainerEnv = payload.Env ?? [];
        seenContainerBinds = payload.HostConfig?.Binds ?? [];

        const pwBind = seenContainerBinds.find((entry) => entry.endsWith(":/run/secrets/RESTIC_PASSWORD:ro"));
        if (pwBind) {
          const hostFile = pwBind.slice(0, pwBind.indexOf(":/run/secrets/RESTIC_PASSWORD:ro"));
          const dirStat = await stat(path.dirname(hostFile));
          seenSecretDirMode = dirStat.mode & 0o777;
          seenResticPasswordFileContent = await readFile(hostFile, "utf8");
        }

        return { statusCode: 201, body: Buffer.from(JSON.stringify({ Id: "container_test_1" }), "utf8") };
      }
      if (method === "POST" && reqPath.endsWith("/start")) {
        return { statusCode: 204, body: Buffer.alloc(0) };
      }
      if (method === "POST" && reqPath.endsWith("/wait")) {
        return { statusCode: 200, body: Buffer.from(JSON.stringify({ StatusCode: 0 }), "utf8") };
      }
      if (method === "DELETE") {
        return { statusCode: 204, body: Buffer.alloc(0) };
      }
      return { statusCode: 404, body: Buffer.alloc(0) };
    };

    const deps: BackupRunnerDeps = {
      request,
      ensureImage: async () => undefined,
      ensureBackupNetwork: async () => undefined,
      listSiteDatabases: async () => [],
      secretsRootDir,
      backupKeyFile,
      sharedDbRootKeyFile,
      sharedDbNetworkName: "hp_db_net",
      backupNetworkName: DEFAULT_BACKUP_NETWORK_NAME,
      executorUser: "990:990",
      backupWorkDir: path.join(tmpDir, "backup-work"),
      fetch: vi.fn(async () => new Response("<ListBucketResult/>", { status: 200 })) as unknown as typeof globalThis.fetch,
    };

    const runner = new BackupRunner(deps);

    // Without override and with no backup.key on disk, falls back to key_file_missing
    await expect(runner.run({ action: "test", target: VALID_TARGET })).resolves.toEqual({
      outcome: "failed",
      problem: "key_file_missing",
    });

    // Invalid short override is rejected immediately
    await expect(
      runner.run({ action: "test", target: VALID_TARGET }, { backupKeyOverride: "too-short" }),
    ).rejects.toThrow();

    // Valid transient override succeeds without touching disk backup.key
    const result = await runner.run(
      { action: "test", target: VALID_TARGET },
      { backupKeyOverride: `  ${tenantOverride}  ` },
    );

    expect(result).toEqual({ outcome: "ok", problem: null });
    expect(seenSecretDirMode).toBe(0o700);
    expect(seenResticPasswordFileContent).toBe(tenantOverride);
    expect(seenContainerEnv).toContain("RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD");
    expect(JSON.stringify(seenContainerEnv)).not.toContain(tenantOverride);
    // Ephemeral secret dir was wiped cleanly
    expect(await readdir(secretsRootDir)).toEqual([]);
    // /etc/hosting-panel/backup.key (backupKeyFile) was NEVER created or persisted
    await expect(access(backupKeyFile)).rejects.toThrow();
  });
});
