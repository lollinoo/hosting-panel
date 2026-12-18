import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import {
  BACKUPS_RESULT_SCHEMAS,
  BackupsIpcRequestSchema,
  type BackupDispatchTarget,
  type BackupRepoKeyScope,
  type BackupTarget,
  type BackupsIpcRequest,
} from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAppStackBackupCopyContainerPayload,
  buildAppStackRepoContainerPayload,
  buildAppStackRestoreContainerPayload,
} from "../src/app-stack-backup-jobs.js";
import {
  backupRepoSegments,
  buildResticRepositoryUrl,
  resolveBackupRepository,
  type GuardedLocalRepo,
} from "../src/backup-jobs.js";
import {
  BackupRunner,
  DEFAULT_BACKUP_NETWORK_NAME,
  type BackupRunnerDeps,
  type DockerRequest,
} from "../src/backup-runner.js";
import {
  ExecutorCodedError,
  InMemoryDockerSimulatorAdapter,
  SimulatedBackups,
  SimulatedSharedS3Store,
} from "../src/index.js";
import { APP_STACK_LABELS, appStackVolumeName } from "../src/app-stacks/names.js";

const S3_TARGET: BackupTarget = {
  endpoint: "https://s3.example.com:9000",
  region: "eu-central-1",
  bucket: "hosting-backups",
  prefix: "prod/cluster",
  accessKeyId: "AKIAEXAMPLE123",
  secretAccessKey: "sentinel-s3-secret-value-12345",
};
const S3_NO_PREFIX: BackupTarget = { ...S3_TARGET, prefix: "" };
const LOCAL_TARGET: BackupDispatchTarget = { kind: "local", targetId: `bkt_${"a".repeat(32)}` };

const SITE_ID = "site_tenant_1";
const SERVICE_ID = "svc_tenant_1";
const STACK_ID = "stk_0123456789abcdef01234567";
const ORG_ID = "org_acme_42";

const OP = (n: number, suffix = ""): string => `op_${n.toString(16).padStart(32, "0")}${suffix}`;
const SNAP_1 = "1".repeat(64);
const SNAP_2 = "2".repeat(64);

const HOST_KEY_A = "a".repeat(64);
const HOST_KEY_B = "b".repeat(64);
const TENANT_KEY_V1 = "sentinel-tenant-key-v1-0123456789abcdef";
const TENANT_KEY_V2 = "sentinel-tenant-key-v2-fedcba9876543210";
const WRONG_TENANT_KEY = "sentinel-wrong-tenant-key-00000000000000";

const SCOPE_V1: BackupRepoKeyScope = { organizationId: ORG_ID, keyVersion: 1 };
const SCOPE_V2: BackupRepoKeyScope = { organizationId: ORG_ID, keyVersion: 2 };

const SECRET_BINDS = ["/run/secrets/job/RESTIC_PASSWORD:/run/secrets/RESTIC_PASSWORD:ro"];
const SECRET_FILE_ENV = ["RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD"];

const coded = (code: string) => expect.objectContaining({ code });

/** Builds a single Docker multiplexed stdout frame so BackupRunner parses restic JSON summaries. */
function dockerStdoutFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function pollUntilSettled(runner: BackupRunner, jobId: string) {
  for (let i = 0; i < 100; i += 1) {
    const st = await runner.run({ action: "status", jobId });
    if (st.state !== "running") return st;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for job ${jobId} to settle`);
}

describe("versioned per-tenant backup repository subpaths", () => {
  it("preserves legacy segments when keyScope is omitted and builds tenants/<org>/v<N> paths when provided", () => {
    expect(backupRepoSegments({ kind: "panel" })).toEqual(["panel"]);
    expect(backupRepoSegments({ kind: "site", siteId: SITE_ID })).toEqual(["sites", SITE_ID]);
    expect(backupRepoSegments({ kind: "stack", stackId: STACK_ID })).toEqual(["stacks", STACK_ID]);

    expect(backupRepoSegments({ kind: "site", siteId: SITE_ID, keyScope: SCOPE_V1 })).toEqual([
      "tenants",
      ORG_ID,
      "v1",
      "sites",
      SITE_ID,
    ]);
    expect(backupRepoSegments({ kind: "site", siteId: SITE_ID, keyScope: SCOPE_V2 })).toEqual([
      "tenants",
      ORG_ID,
      "v2",
      "sites",
      SITE_ID,
    ]);
    expect(backupRepoSegments({ kind: "stack", stackId: STACK_ID, keyScope: SCOPE_V1 })).toEqual([
      "tenants",
      ORG_ID,
      "v1",
      "stacks",
      STACK_ID,
    ]);

    // Boundary valid values
    expect(
      backupRepoSegments({
        kind: "site",
        siteId: SITE_ID,
        keyScope: { organizationId: "a", keyVersion: 1 },
      }),
    ).toEqual(["tenants", "a", "v1", "sites", SITE_ID]);
    expect(
      backupRepoSegments({
        kind: "stack",
        stackId: STACK_ID,
        keyScope: { organizationId: "A".repeat(64), keyVersion: 1_000_000 },
      }),
    ).toEqual(["tenants", "A".repeat(64), "v1000000", "stacks", STACK_ID]);
  });

  it("rejects invalid keyScope organizationId and keyVersion with VALIDATION_ERROR", () => {
    for (const badOrg of ["", "../escape", "-bad", "_bad", "org/sub", "org space", "a".repeat(65)]) {
      expect(() =>
        backupRepoSegments({ kind: "site", siteId: SITE_ID, keyScope: { organizationId: badOrg, keyVersion: 1 } }),
      ).toThrow(coded("VALIDATION_ERROR"));
      expect(() =>
        backupRepoSegments({ kind: "stack", stackId: STACK_ID, keyScope: { organizationId: badOrg, keyVersion: 1 } }),
      ).toThrow(coded("VALIDATION_ERROR"));
    }

    for (const badVersion of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_001]) {
      expect(() =>
        backupRepoSegments({
          kind: "site",
          siteId: SITE_ID,
          keyScope: { organizationId: ORG_ID, keyVersion: badVersion },
        }),
      ).toThrow(coded("VALIDATION_ERROR"));
      expect(() =>
        backupRepoSegments({
          kind: "stack",
          stackId: STACK_ID,
          keyScope: { organizationId: ORG_ID, keyVersion: badVersion },
        }),
      ).toThrow(coded("VALIDATION_ERROR"));
    }
  });

  it("resolves S3 and local tenant repositories and satisfies app-stack assertOwnRepository", () => {
    const s3SiteUrl = buildResticRepositoryUrl(S3_TARGET, { kind: "site", siteId: SITE_ID, keyScope: SCOPE_V1 });
    expect(s3SiteUrl).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v1/sites/${SITE_ID}`,
    );

    const s3StackNoPrefixUrl = buildResticRepositoryUrl(S3_NO_PREFIX, {
      kind: "stack",
      stackId: STACK_ID,
      keyScope: SCOPE_V2,
    });
    expect(s3StackNoPrefixUrl).toBe(
      `s3:${S3_NO_PREFIX.endpoint}/${S3_NO_PREFIX.bucket}/tenants/${ORG_ID}/v2/stacks/${STACK_ID}`,
    );

    const resolvedS3Stack = resolveBackupRepository(
      S3_TARGET,
      { kind: "stack", stackId: STACK_ID, keyScope: SCOPE_V1 },
      { backupNetworkName: DEFAULT_BACKUP_NETWORK_NAME },
    );
    expect(resolvedS3Stack.repository).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`,
    );

    const localContainerPath = `/backup/repository/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`;
    const guardedLocal: GuardedLocalRepo = {
      hostDir: `/var/lib/hosting-panel/local-repos/${LOCAL_TARGET.targetId}/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`,
      containerPath: localContainerPath,
      executorGid: 987,
      availableBytes: 5_000_000_000,
      totalBytes: 10_000_000_000,
    };
    const resolvedLocalStack = resolveBackupRepository(
      LOCAL_TARGET,
      { kind: "stack", stackId: STACK_ID, keyScope: SCOPE_V1 },
      { backupNetworkName: DEFAULT_BACKUP_NETWORK_NAME, local: guardedLocal },
    );
    expect(resolvedLocalStack.repository).toBe(localContainerPath);

    // Both S3 and local versioned tenant stack repositories pass assertOwnRepository cleanly.
    for (const repo of [resolvedS3Stack, resolvedLocalStack]) {
      const repoSpec = buildAppStackRepoContainerPayload({
        jobId: OP(1),
        stackId: STACK_ID,
        init: true,
        repo,
        secretBinds: SECRET_BINDS,
        secretFileEnv: SECRET_FILE_ENV,
      });
      expect(repoSpec.payload.Env).toContain(`RESTIC_REPOSITORY=${repo.repository}`);

      const copySpec = buildAppStackBackupCopyContainerPayload({
        jobId: OP(1),
        stackId: STACK_ID,
        volumeKeys: ["data"],
        repo,
        secretBinds: SECRET_BINDS,
        secretFileEnv: SECRET_FILE_ENV,
      });
      expect(copySpec.payload.Env).toContain(`RESTIC_REPOSITORY=${repo.repository}`);

      const restoreSpec = buildAppStackRestoreContainerPayload({
        jobId: OP(1, "-apply"),
        stackId: STACK_ID,
        volumeKey: "data",
        snapshotId: SNAP_1,
        repo,
        secretBinds: SECRET_BINDS,
        secretFileEnv: SECRET_FILE_ENV,
      });
      expect(restoreSpec.payload.Env).toContain(`RESTIC_REPOSITORY=${repo.repository}`);
    }
  });
});

describe("BackupRunner IPC backupKeyOverride, repoKeyScope, per-source stackRestore, and probeOnly", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  interface CapturedContainer {
    readonly name: string;
    readonly env: readonly string[];
    readonly resticRepository: string | null;
    readonly resticPassword: string | null;
  }

  async function createRunnerHarness(opts?: {
    readonly writeLocalKey?: string;
    readonly fetchImpl?: typeof globalThis.fetch;
    readonly onContainerWait?: (containerName: string, callIndex: number) => {
      readonly exitCode: number;
      readonly stdout?: string;
    };
  }) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-runner-tenant-"));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const secretsRootDir = path.join(tmpDir, "secrets");
    await mkdir(secretsRootDir, { recursive: true, mode: 0o700 });
    await chmod(secretsRootDir, 0o700);

    const backupKeyFile = path.join(tmpDir, "backup.key");
    if (opts?.writeLocalKey !== undefined) {
      await writeFile(backupKeyFile, `${opts.writeLocalKey}\n`, { mode: 0o600 });
    }
    const sharedDbRootKeyFile = path.join(tmpDir, "mariadb-root.key");
    await writeFile(sharedDbRootKeyFile, "db-root-sentinel\n", { mode: 0o600 });

    const containers: CapturedContainer[] = [];
    const containerStdout = new Map<string, string>();
    const containerExitCodes = new Map<string, number>();
    let seq = 0;

    const ensureImage = vi.fn(async () => undefined);
    const ensureBackupNetwork = vi.fn(async () => undefined);
    const fetchSpy = vi.fn(
      opts?.fetchImpl ??
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          if (method === "GET") return new Response("<ListBucketResult/>", { status: 200 });
          if (method === "PUT") return new Response(null, { status: 200 });
          if (method === "DELETE") return new Response(null, { status: 204 });
          return new Response(null, { status: 200 });
        }),
    );

    const request: DockerRequest = async (method, reqPath, body) => {
      if (method === "GET" && reqPath.startsWith("/containers/json")) {
        return { statusCode: 200, body: Buffer.from("[]", "utf8") };
      }
      if (method === "GET" && reqPath.startsWith("/volumes/")) {
        const volName = decodeURIComponent(reqPath.slice("/volumes/".length));
        const stackVol = appStackVolumeName(STACK_ID, "data");
        if (volName === stackVol) {
          return {
            statusCode: 200,
            body: Buffer.from(
              JSON.stringify({
                Name: stackVol,
                Driver: "local",
                Labels: {
                  [APP_STACK_LABELS.managed]: "true",
                  [APP_STACK_LABELS.stackId]: STACK_ID,
                  [APP_STACK_LABELS.organizationId]: ORG_ID,
                  [APP_STACK_LABELS.volumeKey]: "data",
                },
                Options: {},
              }),
              "utf8",
            ),
          };
        }
        return { statusCode: 200, body: Buffer.from(JSON.stringify({ Name: volName }), "utf8") };
      }
      if (method === "POST" && reqPath === "/volumes/create") {
        return { statusCode: 201, body: Buffer.from("{}", "utf8") };
      }
      if (method === "POST" && reqPath.startsWith("/containers/create")) {
        const name = new URL(`http://localhost${reqPath}`).searchParams.get("name") ?? "";
        const payload = body as { Env?: readonly string[]; HostConfig?: { Binds?: readonly string[] } };
        const env = payload.Env ?? [];
        const binds = payload.HostConfig?.Binds ?? [];
        const repoEnv = env.find((e) => e.startsWith("RESTIC_REPOSITORY="));
        let resticPassword: string | null = null;
        const pwBind = binds.find((b) => b.endsWith(":/run/secrets/RESTIC_PASSWORD:ro"));
        if (pwBind) {
          const hostFile = pwBind.slice(0, pwBind.indexOf(":/run/secrets/RESTIC_PASSWORD:ro"));
          resticPassword = await readFile(hostFile, "utf8");
        }
        const callIndex = seq;
        seq += 1;
        const id = `cid_${String(seq)}`;
        containers.push({
          name,
          env,
          resticRepository: repoEnv ? repoEnv.slice("RESTIC_REPOSITORY=".length) : null,
          resticPassword,
        });
        const custom = opts?.onContainerWait?.(name, callIndex);
        containerExitCodes.set(id, custom?.exitCode ?? 0);
        if (custom?.stdout !== undefined) {
          containerStdout.set(id, custom.stdout);
        } else if (name.endsWith("_up")) {
          containerStdout.set(
            id,
            JSON.stringify({
              message_type: "summary",
              snapshot_id: SNAP_1,
              data_added: 128,
              total_bytes_processed: 1024,
              files_new: 4,
              files_changed: 0,
              files_unmodified: 0,
              total_duration: 0.25,
            }) + "\n",
          );
        }
        return { statusCode: 201, body: Buffer.from(JSON.stringify({ Id: id }), "utf8") };
      }
      if (method === "POST" && reqPath.endsWith("/start")) {
        return { statusCode: 204, body: Buffer.alloc(0) };
      }
      if (method === "POST" && reqPath.endsWith("/wait")) {
        const id = reqPath.split("/")[2] ?? "";
        const exitCode = containerExitCodes.get(id) ?? 0;
        return { statusCode: 200, body: Buffer.from(JSON.stringify({ StatusCode: exitCode }), "utf8") };
      }
      if (method === "GET" && reqPath.includes("/logs?")) {
        const id = reqPath.split("/")[2] ?? "";
        const out = containerStdout.get(id) ?? "";
        return { statusCode: 200, body: out ? dockerStdoutFrame(out) : Buffer.alloc(0) };
      }
      if (method === "DELETE") {
        return { statusCode: 204, body: Buffer.alloc(0) };
      }
      return { statusCode: 404, body: Buffer.alloc(0) };
    };

    const deps: BackupRunnerDeps = {
      request,
      ensureImage,
      ensureBackupNetwork,
      listSiteDatabases: async () => [],
      secretsRootDir,
      backupKeyFile,
      sharedDbRootKeyFile,
      sharedDbNetworkName: "hp_db_net",
      backupNetworkName: DEFAULT_BACKUP_NETWORK_NAME,
      executorUser: "990:990",
      backupWorkDir: path.join(tmpDir, "work"),
      fetch: fetchSpy as unknown as typeof globalThis.fetch,
    };

    const runner = new BackupRunner(deps);
    return { runner, containers, ensureImage, ensureBackupNetwork, fetchSpy, secretsRootDir, backupKeyFile };
  }

  it("threads request-level backupKeyOverride and repoKeyScope into site start and forget without backup.key", async () => {
    const { runner, containers, secretsRootDir, backupKeyFile } = await createRunnerHarness();

    await runner.run({
      action: "start",
      jobId: OP(1),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      backupKeyOverride: `  ${TENANT_KEY_V1}  `,
      repoKeyScope: SCOPE_V1,
    });
    const done = await pollUntilSettled(runner, OP(1));
    expect(done.state).toBe("succeeded");
    expect(done.snapshot?.snapshotId).toBe(SNAP_1);

    const expectedRepo = `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v1/sites/${SITE_ID}`;
    expect(containers.length).toBeGreaterThanOrEqual(2);
    for (const c of containers) {
      expect(c.resticRepository).toBe(expectedRepo);
      expect(c.resticPassword).toBe(TENANT_KEY_V1);
      expect(JSON.stringify(c.env)).not.toContain(TENANT_KEY_V1);
    }

    // options.backupKeyOverride takes precedence over request.backupKeyOverride when both are provided.
    const beforeForget = containers.length;
    await runner.run(
      {
        action: "forget",
        jobId: OP(2, "-forget"),
        siteId: SITE_ID,
        target: S3_TARGET,
        snapshotIds: [SNAP_1],
        backupKeyOverride: TENANT_KEY_V1,
        repoKeyScope: SCOPE_V2,
      },
      { backupKeyOverride: TENANT_KEY_V2 },
    );
    const forgetDone = await pollUntilSettled(runner, OP(2, "-forget"));
    expect(forgetDone.state).toBe("succeeded");

    const forgetContainers = containers.slice(beforeForget);
    expect(forgetContainers.length).toBeGreaterThanOrEqual(2);
    const expectedV2Repo = `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v2/sites/${SITE_ID}`;
    for (const c of forgetContainers) {
      expect(c.resticRepository).toBe(expectedV2Repo);
      expect(c.resticPassword).toBe(TENANT_KEY_V2);
    }

    // Secrets were wiped and backup.key was never created.
    expect(await readdir(secretsRootDir)).toEqual([]);
    await expect(access(backupKeyFile)).rejects.toThrow();
  });

  it("threads repoKeyScope and backupKeyOverride into site restore, site archive, stackForget, and stackArchive", async () => {
    const { runner, containers, backupKeyFile } = await createRunnerHarness({
      onContainerWait: (name) => {
        if (name.endsWith("_ls_0")) {
          return { exitCode: 0, stdout: "[]" };
        }
        // Fail archive/restore after container creation (restic exit 12) so we inspect container Env/secrets cleanly.
        if (name.endsWith("_zip") || name.endsWith("_tar") || name.includes("_fetch")) {
          return { exitCode: 12 };
        }
        return { exitCode: 0 };
      },
    });

    // Site restore
    const beforeRestore = containers.length;
    await runner.run({
      action: "restore",
      jobId: OP(20),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      snapshotId: SNAP_1,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    await pollUntilSettled(runner, OP(20));
    const restoreFetch = containers.slice(beforeRestore).find((c) => c.resticRepository !== null);
    expect(restoreFetch?.resticRepository).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v1/sites/${SITE_ID}`,
    );
    expect(restoreFetch?.resticPassword).toBe(TENANT_KEY_V1);

    // Site archive
    const beforeArchive = containers.length;
    await runner.run({
      action: "archive",
      jobId: OP(21),
      siteId: SITE_ID,
      target: S3_TARGET,
      snapshotId: SNAP_1,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    await pollUntilSettled(runner, OP(21));
    const archiveContainer = containers.slice(beforeArchive).find((c) => c.resticRepository !== null);
    expect(archiveContainer?.resticRepository).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v2/sites/${SITE_ID}`,
    );
    expect(archiveContainer?.resticPassword).toBe(TENANT_KEY_V2);

    // Stack forget
    const beforeStackForget = containers.length;
    await runner.run({
      action: "stackForget",
      jobId: OP(22, "-forget"),
      stackId: STACK_ID,
      target: S3_TARGET,
      snapshotIds: [SNAP_1],
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    expect((await pollUntilSettled(runner, OP(22, "-forget"))).state).toBe("succeeded");
    const stackForgetContainers = containers.slice(beforeStackForget);
    expect(stackForgetContainers.length).toBeGreaterThanOrEqual(2);
    for (const c of stackForgetContainers) {
      expect(c.resticRepository).toBe(
        `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`,
      );
      expect(c.resticPassword).toBe(TENANT_KEY_V1);
    }

    // Stack archive
    const beforeStackArchive = containers.length;
    await runner.run({
      action: "stackArchive",
      jobId: OP(23),
      stackId: STACK_ID,
      target: S3_TARGET,
      snapshotId: SNAP_2,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    await pollUntilSettled(runner, OP(23));
    const stackArchiveContainer = containers.slice(beforeStackArchive).find((c) => c.resticRepository !== null);
    expect(stackArchiveContainer?.resticRepository).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/tenants/${ORG_ID}/v2/stacks/${STACK_ID}`,
    );
    expect(stackArchiveContainer?.resticPassword).toBe(TENANT_KEY_V2);

    await expect(access(backupKeyFile)).rejects.toThrow();
  });

  it("rejects invalid request-level, option-level, and fallback backupKeyOverride without echoing secret bytes", async () => {
    const { runner, containers } = await createRunnerHarness();

    const shortSecret = "TINY_KEY_LEAK";
    const ctrlSecret = "CTRL_KEY_LEAK_012345\n6789";

    const invalidCalls: Array<() => Promise<unknown>> = [
      () =>
        runner.run({
          action: "test",
          target: S3_TARGET,
          backupKeyOverride: shortSecret,
        }),
      () =>
        runner.run({
          action: "test",
          target: S3_TARGET,
          backupKeyOverride: ctrlSecret,
        }),
      () => runner.run({ action: "test", target: S3_TARGET }, { backupKeyOverride: shortSecret }),
      () => runner.run({ action: "test", target: S3_TARGET }, { backupKeyOverride: ctrlSecret }),
      () =>
        runner.run({
          action: "start",
          jobId: OP(3),
          siteId: SITE_ID,
          serviceInstanceId: SERVICE_ID,
          target: S3_TARGET,
          repoKeyScope: SCOPE_V1,
        }),
      () =>
        runner.run({
          action: "stackRestore",
          jobId: OP(4, "-apply"),
          stackId: STACK_ID,
          organizationId: ORG_ID,
          volumeKeys: ["data"],
          target: S3_TARGET,
          snapshotId: SNAP_1,
          backupKeyOverride: TENANT_KEY_V1,
          repoKeyScope: SCOPE_V1,
          fallback: {
            snapshotId: SNAP_2,
            target: S3_TARGET,
            backupKeyOverride: ctrlSecret,
            repoKeyScope: SCOPE_V2,
          },
        }),
    ];

    for (const call of invalidCalls) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExecutorCodedError);
      expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
      expect((err as Error).message).not.toContain("TINY_KEY_LEAK");
      expect((err as Error).message).not.toContain("CTRL_KEY_LEAK");
    }
    expect(containers).toEqual([]);
  });

  it("runs S3 test with probeOnly: true without reading backup.key or touching <prefix>/panel", async () => {
    const { runner, containers, ensureImage, ensureBackupNetwork, fetchSpy, backupKeyFile } =
      await createRunnerHarness();

    // Without probeOnly and without backup.key, Control Plane test fails with key_file_missing.
    await expect(runner.run({ action: "test", target: S3_TARGET })).resolves.toEqual({
      outcome: "failed",
      problem: "key_file_missing",
    });

    // With probeOnly: true, remote worker S3 probe succeeds without backup.key and without Docker.
    const probeResult = await runner.run({ action: "test", target: S3_TARGET, probeOnly: true });
    expect(probeResult).toEqual({ outcome: "ok", problem: null });
    expect(() => BACKUPS_RESULT_SCHEMAS.test.parse(probeResult)).not.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(3); // GET list, PUT probe, DELETE probe
    expect(ensureImage).not.toHaveBeenCalled();
    expect(ensureBackupNetwork).not.toHaveBeenCalled();
    expect(containers).toEqual([]);
    await expect(access(backupKeyFile)).rejects.toThrow();

    // Verify S3 probe failure is surfaced cleanly without touching Docker.
    const failHarness = await createRunnerHarness({
      fetchImpl: async () =>
        new Response("<Error><Code>InvalidAccessKeyId</Code></Error>", { status: 403 }),
    });
    await expect(
      failHarness.runner.run({ action: "test", target: S3_TARGET, probeOnly: true }),
    ).resolves.toEqual({ outcome: "failed", problem: "auth_failed" });
    expect(failHarness.ensureImage).not.toHaveBeenCalled();
    expect(failHarness.containers).toEqual([]);
  });

  it("rejects test with probeOnly: true on a local target at both IPC schema and executeTest layers", async () => {
    const { runner, containers, ensureImage, ensureBackupNetwork, fetchSpy, backupKeyFile } =
      await createRunnerHarness({ writeLocalKey: HOST_KEY_A });

    const localProbeReq: BackupsIpcRequest = { action: "test", target: LOCAL_TARGET, probeOnly: true };

    const schemaErr = await runner.run(localProbeReq).catch((e: unknown) => e);
    expect(schemaErr).toBeInstanceOf(ExecutorCodedError);
    expect((schemaErr as ExecutorCodedError).code).toBe("VALIDATION_ERROR");

    // Defense-in-depth inside executeTest rejects even if schema parsing is bypassed.
    const parseSpy = vi
      .spyOn(BackupsIpcRequestSchema, "safeParse")
      .mockReturnValueOnce({ success: true, data: localProbeReq });
    const guardErr = await runner.run(localProbeReq).catch((e: unknown) => e);
    parseSpy.mockRestore();
    expect(guardErr).toBeInstanceOf(ExecutorCodedError);
    expect((guardErr as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
    expect((guardErr as Error).message).toBe("Probe-only backup tests are only supported for S3 targets");

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ensureImage).not.toHaveBeenCalled();
    expect(ensureBackupNetwork).not.toHaveBeenCalled();
    expect(containers).toEqual([]);
    await expect(access(backupKeyFile)).resolves.toBeUndefined();

    // Test lock remains free so a valid S3 probe succeeds immediately afterwards.
    await expect(runner.run({ action: "test", target: S3_TARGET, probeOnly: true })).resolves.toEqual({
      outcome: "ok",
      problem: null,
    });
  });

  it("uses per-source backupKeyOverride and repoKeyScope on stackRestore primary and fallback (tenant-to-tenant and tenant-to-legacy)", async () => {
    let firstRestoreFailed = false;
    const { runner, containers } = await createRunnerHarness({
      writeLocalKey: HOST_KEY_A,
      onContainerWait: (name) => {
        if (name.includes("_rs_") && !firstRestoreFailed) {
          firstRestoreFailed = true;
          // Restic exit 12 (wrong_key) on first volume -> wroteNothing: true, triggers fallback.
          return { exitCode: 12 };
        }
        return { exitCode: 0 };
      },
    });

    // Safety copy for OP(10)
    await runner.run({
      action: "stackStart",
      jobId: OP(10),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    expect((await pollUntilSettled(runner, OP(10))).state).toBe("succeeded");

    // Case 1: Primary (v1, WRONG_TENANT_KEY) fails with exit 12 -> Fallback uses its own (v2, TENANT_KEY_V2).
    const beforeRestore1 = containers.length;
    await runner.run({
      action: "stackRestore",
      jobId: OP(10, "-apply"),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      snapshotId: SNAP_1,
      backupKeyOverride: WRONG_TENANT_KEY,
      repoKeyScope: SCOPE_V1,
      fallback: {
        snapshotId: SNAP_2,
        target: S3_TARGET,
        backupKeyOverride: TENANT_KEY_V2,
        repoKeyScope: SCOPE_V2,
      },
    });
    expect((await pollUntilSettled(runner, OP(10, "-apply"))).state).toBe("succeeded");

    const restore1Containers = containers.slice(beforeRestore1);
    expect(restore1Containers).toHaveLength(2);
    expect(restore1Containers[0]?.resticRepository).toContain(`/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`);
    expect(restore1Containers[0]?.resticPassword).toBe(WRONG_TENANT_KEY);
    expect(restore1Containers[1]?.resticRepository).toContain(`/tenants/${ORG_ID}/v2/stacks/${STACK_ID}`);
    expect(restore1Containers[1]?.resticPassword).toBe(TENANT_KEY_V2);

    // Case 2: Primary (v1, TENANT_KEY_V1) fails with exit 12 -> Legacy fallback (no key, no scope) uses host backup.key and legacy stacks/<stackId>.
    firstRestoreFailed = false;
    await runner.run({
      action: "stackStart",
      jobId: OP(11),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    expect((await pollUntilSettled(runner, OP(11))).state).toBe("succeeded");

    const beforeRestore2 = containers.length;
    await runner.run({
      action: "stackRestore",
      jobId: OP(11, "-apply"),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      snapshotId: SNAP_1,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
      fallback: {
        snapshotId: SNAP_2,
        target: S3_TARGET,
      },
    });
    expect((await pollUntilSettled(runner, OP(11, "-apply"))).state).toBe("succeeded");

    const restore2Containers = containers.slice(beforeRestore2);
    expect(restore2Containers).toHaveLength(2);
    expect(restore2Containers[0]?.resticRepository).toContain(`/tenants/${ORG_ID}/v1/stacks/${STACK_ID}`);
    expect(restore2Containers[0]?.resticPassword).toBe(TENANT_KEY_V1);
    expect(restore2Containers[1]?.resticRepository).toBe(
      `s3:${S3_TARGET.endpoint}/${S3_TARGET.bucket}/${S3_TARGET.prefix}/stacks/${STACK_ID}`,
    );
    expect(restore2Containers[1]?.resticPassword).toBe(HOST_KEY_A);
  });
});

describe("SimulatedSharedS3Store and cross-host encryption key enforcement", () => {
  it("enforces host-key isolation without tenant keys and cross-host restore with matching tenant keys across 2 adapters", async () => {
    const sharedS3Store = new SimulatedSharedS3Store();
    const hostA = new InMemoryDockerSimulatorAdapter({ sharedS3Store, hostBackupKey: HOST_KEY_A });
    const hostB = new InMemoryDockerSimulatorAdapter({ sharedS3Store, hostBackupKey: HOST_KEY_B });

    // Non-probeOnly test on Host A binds S3 panel repo to HOST_KEY_A.
    expect(await hostA.backups({ action: "test", target: S3_TARGET })).toEqual({ outcome: "ok", problem: null });
    // Non-probeOnly test on Host B fails with wrong_key against Host A's panel repo.
    expect(await hostB.backups({ action: "test", target: S3_TARGET })).toEqual({
      outcome: "failed",
      problem: "wrong_key",
    });
    // probeOnly: true on Host B skips panel key check and succeeds (while still honoring failNext + concurrency lock).
    expect(await hostB.backups({ action: "test", target: S3_TARGET, probeOnly: true })).toEqual({
      outcome: "ok",
      problem: null,
    });
    hostB.backupState.failNext("unreachable");
    expect(await hostB.backups({ action: "test", target: S3_TARGET, probeOnly: true })).toEqual({
      outcome: "failed",
      problem: "unreachable",
    });
    const [p1, p2] = await Promise.allSettled([
      hostB.backups({ action: "test", target: S3_TARGET, probeOnly: true }),
      hostB.backups({ action: "test", target: S3_TARGET, probeOnly: true }),
    ]);
    expect(p1).toEqual({ status: "fulfilled", value: { outcome: "ok", problem: null } });
    expect(p2.status).toBe("rejected");
    if (p2.status === "rejected") {
      expect((p2.reason as ExecutorCodedError).code).toBe("RESOURCE_LOCKED");
    }

    // 1. Host A backup WITHOUT tenant key -> Host B restore/archive/forget fails with wrong_key!
    await hostA.backups({
      action: "start",
      jobId: OP(1),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
    });
    const legacyDone = await hostA.backups({ action: "status", jobId: OP(1) });
    expect(legacyDone.state).toBe("succeeded");
    const legacySnap = legacyDone.snapshot!.snapshotId;

    await hostB.backups({
      action: "restore",
      jobId: OP(2),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      snapshotId: legacySnap,
    });
    expect(await hostB.backups({ action: "status", jobId: OP(2) })).toEqual({
      jobId: OP(2),
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
    });

    await hostB.backups({
      action: "forget",
      jobId: OP(3, "-forget"),
      siteId: SITE_ID,
      target: S3_TARGET,
      snapshotIds: [legacySnap],
    });
    expect(await hostB.backups({ action: "status", jobId: OP(3, "-forget") })).toMatchObject({
      state: "failed",
      failure: "wrong_key",
    });
    // Failed forget preserved the snapshot.
    expect(hostA.backupState.snapshots(SITE_ID, S3_TARGET)).toContain(legacySnap);

    // 2. Host A backup WITH tenant key v1 + repoKeyScope -> Host B restore WITH same key succeeds, wrong key fails!
    await hostA.backups({
      action: "start",
      jobId: OP(4),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    const v1Done = await hostA.backups({ action: "status", jobId: OP(4) });
    expect(v1Done.state).toBe("succeeded");
    const v1Snap = v1Done.snapshot!.snapshotId;

    await hostB.backups({
      action: "restore",
      jobId: OP(5),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      snapshotId: v1Snap,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    expect(await hostB.backups({ action: "status", jobId: OP(5) })).toEqual({
      jobId: OP(5),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });

    await hostB.backups({
      action: "restore",
      jobId: OP(6),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      snapshotId: v1Snap,
      backupKeyOverride: WRONG_TENANT_KEY,
      repoKeyScope: SCOPE_V1,
    });
    expect(await hostB.backups({ action: "status", jobId: OP(6) })).toEqual({
      jobId: OP(6),
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
    });

    // 3. Key rotation (v1 -> v2) isolates repos cleanly without wrong_key collision.
    await hostA.backups({
      action: "start",
      jobId: OP(7),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    const v2Done = await hostA.backups({ action: "status", jobId: OP(7) });
    expect(v2Done.state).toBe("succeeded");
    const v2Snap = v2Done.snapshot!.snapshotId;

    // Both v1 and v2 are independently restorable on Host B with their own keys & scopes.
    await hostB.backups({
      action: "restore",
      jobId: OP(8),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      snapshotId: v2Snap,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    expect((await hostB.backups({ action: "status", jobId: OP(8) })).state).toBe("succeeded");

    // Cross-version key mismatch on v2 fails with wrong_key.
    await hostB.backups({
      action: "archive",
      jobId: OP(9),
      siteId: SITE_ID,
      target: S3_TARGET,
      snapshotId: v2Snap,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V2,
    });
    expect(await hostB.backups({ action: "status", jobId: OP(9) })).toMatchObject({
      state: "failed",
      failure: "wrong_key",
    });

    // Forgetting all snapshots in v2 preserves the repo's bound keyHash (wrong key still fails afterwards).
    await hostB.backups({
      action: "forget",
      jobId: OP(10, "-forget"),
      siteId: SITE_ID,
      target: S3_TARGET,
      snapshotIds: [v2Snap],
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    expect((await hostB.backups({ action: "status", jobId: OP(10, "-forget") })).state).toBe("succeeded");
    expect(hostB.backupState.snapshots(SITE_ID, S3_TARGET, SCOPE_V2)).toEqual([]);

    await hostB.backups({
      action: "start",
      jobId: OP(11),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: S3_TARGET,
      backupKeyOverride: WRONG_TENANT_KEY,
      repoKeyScope: SCOPE_V2,
    });
    expect(await hostB.backups({ action: "status", jobId: OP(11) })).toMatchObject({
      state: "failed",
      failure: "wrong_key",
    });

    // 4. Local targets stay strictly instance-private even when sharedS3Store is shared.
    await hostA.backups({
      action: "start",
      jobId: OP(12),
      siteId: SITE_ID,
      serviceInstanceId: SERVICE_ID,
      target: LOCAL_TARGET,
    });
    const localSnapA = (await hostA.backups({ action: "status", jobId: OP(12) })).snapshot!.snapshotId;
    expect(hostA.backupState.snapshots(SITE_ID, LOCAL_TARGET)).toEqual([localSnapA]);
    expect(hostB.backupState.snapshots(SITE_ID, LOCAL_TARGET)).toEqual([]);
    expect([...sharedS3Store.repositories.keys()].some((k) => k.startsWith("local:"))).toBe(false);

    // 5. Plaintext keys never appear anywhere in simulator or store state.
    const dump = `${inspect(hostA, { depth: null, showHidden: true })}\n${inspect(hostB, { depth: null, showHidden: true })}\n${inspect(sharedS3Store, { depth: null, showHidden: true })}`;
    for (const secret of [HOST_KEY_A, HOST_KEY_B, TENANT_KEY_V1, TENANT_KEY_V2, WRONG_TENANT_KEY]) {
      expect(dump).not.toContain(secret);
    }
  });

  it("enforces per-source keys and wroteNothing on cross-host stackRestore with primary and fallback sources", async () => {
    const sharedS3Store = new SimulatedSharedS3Store();
    const simA = new SimulatedBackups({ sharedS3Store, hostBackupKey: HOST_KEY_A });
    const simB = new SimulatedBackups({ sharedS3Store, hostBackupKey: HOST_KEY_B });

    // Host A creates a v1 tenant stack backup and a v2 tenant stack backup on shared S3.
    await simA.handle({
      action: "stackStart",
      jobId: OP(1),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    const snapV1 = (await simA.handle({ action: "status", jobId: OP(1) })).snapshot!.snapshotId;

    await simA.handle({
      action: "stackStart",
      jobId: OP(2),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    const snapV2 = (await simA.handle({ action: "status", jobId: OP(2) })).snapshot!.snapshotId;

    // Host B also has a legacy local copy encrypted with HOST_KEY_B.
    await simB.handle({
      action: "stackStart",
      jobId: OP(3),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: LOCAL_TARGET,
    });
    const localLegacySnapB = (await simB.handle({ action: "status", jobId: OP(3) })).snapshot!.snapshotId;

    // Wrong key on stackRestore without fallback fails with wrong_key AND wroteNothing: true.
    await simB.handle({
      action: "stackStart",
      jobId: OP(4),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
    });
    expect((await simB.handle({ action: "status", jobId: OP(4) })).state).toBe("succeeded");

    await simB.handle({
      action: "stackRestore",
      jobId: OP(4, "-apply"),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      snapshotId: snapV1,
      backupKeyOverride: WRONG_TENANT_KEY,
      repoKeyScope: SCOPE_V1,
    });
    expect(await simB.handle({ action: "status", jobId: OP(4, "-apply") })).toEqual({
      jobId: OP(4, "-apply"),
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
      wroteNothing: true,
    });

    // Primary fails with wrong_key (wroteNothing: true) -> fallback uses its own v2 key + scope and succeeds!
    await simB.handle({
      action: "stackStart",
      jobId: OP(5),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      backupKeyOverride: TENANT_KEY_V2,
      repoKeyScope: SCOPE_V2,
    });
    expect((await simB.handle({ action: "status", jobId: OP(5) })).state).toBe("succeeded");

    await simB.handle({
      action: "stackRestore",
      jobId: OP(5, "-apply"),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      snapshotId: snapV1,
      backupKeyOverride: WRONG_TENANT_KEY,
      repoKeyScope: SCOPE_V1,
      fallback: {
        snapshotId: snapV2,
        target: S3_TARGET,
        backupKeyOverride: TENANT_KEY_V2,
        repoKeyScope: SCOPE_V2,
      },
    });
    expect(await simB.handle({ action: "status", jobId: OP(5, "-apply") })).toEqual({
      jobId: OP(5, "-apply"),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    expect(simB.appStackJobs().find((j) => j.jobId === OP(5, "-apply"))?.usedFallback).toBe(true);

    // Primary (tenant v1) fails with unreachable + wroteNothing -> fallback omits key & scope (legacy local copy on Host B) and succeeds!
    await simB.handle({
      action: "stackStart",
      jobId: OP(6),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: LOCAL_TARGET,
    });
    expect((await simB.handle({ action: "status", jobId: OP(6) })).state).toBe("succeeded");

    simB.failNext("unreachable", { wroteNothing: true });
    await simB.handle({
      action: "stackRestore",
      jobId: OP(6, "-apply"),
      stackId: STACK_ID,
      organizationId: ORG_ID,
      volumeKeys: ["data"],
      target: S3_TARGET,
      snapshotId: snapV1,
      backupKeyOverride: TENANT_KEY_V1,
      repoKeyScope: SCOPE_V1,
      fallback: {
        snapshotId: localLegacySnapB,
        target: LOCAL_TARGET,
      },
    });
    expect(await simB.handle({ action: "status", jobId: OP(6, "-apply") })).toEqual({
      jobId: OP(6, "-apply"),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    expect(simB.appStackJobs().find((j) => j.jobId === OP(6, "-apply"))?.usedFallback).toBe(true);

    // Validation parity: invalid option-level or request-level backupKeyOverride throws VALIDATION_ERROR without echoing secret.
    for (const badCall of [
      () => simB.handle({ action: "test", target: S3_TARGET }, { backupKeyOverride: "TOO_SHORT_LEAK" }),
      () => simB.handle({ action: "test", target: S3_TARGET, backupKeyOverride: "BAD\nLEAK_0123456789" } as BackupsIpcRequest),
    ]) {
      const err = await badCall().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExecutorCodedError);
      expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
      expect((err as Error).message).not.toContain("LEAK");
    }

    // Simulator parity: test with probeOnly: true on a local target is rejected at both schema and case "test" layers.
    const localProbeReq: BackupsIpcRequest = { action: "test", target: LOCAL_TARGET, probeOnly: true };
    const simSchemaErr = await simB.handle(localProbeReq).catch((e: unknown) => e);
    expect(simSchemaErr).toBeInstanceOf(ExecutorCodedError);
    expect((simSchemaErr as ExecutorCodedError).code).toBe("VALIDATION_ERROR");

    const simParseSpy = vi
      .spyOn(BackupsIpcRequestSchema, "safeParse")
      .mockReturnValueOnce({ success: true, data: localProbeReq });
    const simGuardErr = await simB.handle(localProbeReq).catch((e: unknown) => e);
    simParseSpy.mockRestore();
    expect(simGuardErr).toBeInstanceOf(ExecutorCodedError);
    expect((simGuardErr as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
    expect((simGuardErr as Error).message).toBe("Probe-only backup tests are only supported for S3 targets");

    // Test lock remains free and local test without probeOnly still succeeds.
    expect(await simB.handle({ action: "test", target: LOCAL_TARGET })).toMatchObject({
      outcome: "ok",
      problem: null,
    });
  });
});
