import {
  APP_STACK_KEY_PATTERN,
  appVolumeBackupProblem,
  type ApprovedStackPlan,
  APP_STACK_RESTORE_JOB_ID_PATTERN,
  APP_TEMPLATE_LIMITS,
  BACKUP_COPY_JOB_ID_PATTERN,
  BACKUP_JOB_ID_PATTERN,
} from "@hosting-panel/contracts";
import { cloudRepository } from "./cloud-backup.js";
import { appStackContainerName, appStackVolumeName } from "./app-stacks/names.js";
import {
  BACKUP_DISK_FREE_FLOOR_BYTES,
  BACKUP_DUMP_SIZE_FACTOR,
  BACKUP_HOSTNAME,
  BACKUP_REPO_JOB_SCRIPT,
  BACKUP_REPO_LOCAL_JOB_SCRIPT,
  type BackupContainerCreatePayload,
  type BackupContainerSpec,
  type ResolvedBackupRepository,
  assertAppStackRepoId,
  backupRepoSegments,
  assertSafeBindPath,
  buildResticBasePayload,
  buildBackupHostConfig,
  localizeResticScript,
} from "./backup-jobs.js";
import { RESTORE_EXIT_NO_SPACE } from "./restore-jobs.js";
import { ExecutorCodedError, SITE_JOB_ROLE } from "./traefik-config.js";

/**
 * Job containers of application backups (ADR-0038 K4). The files of a volume belong to any user and may be closed
 * to everyone else, so these jobs run as `0:0` with every capability dropped and only the listed ones added back.
 * Everything else is the hardening of the site jobs: the shared base payload is called, never changed.
 */
export const APP_STACK_JOB_USER = "0:0" as const;
/** Read files that are not the user's. */
export const APP_STACK_BACKUP_COPY_CAPABILITIES = ["DAC_READ_SEARCH"] as const;
/** Write back owners, modes and special bits. */
export const APP_STACK_RESTORE_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"] as const;
/**
 * Names the application a job works for. Deliberately not `io.hostingpanel.stack_id`: the stack engine treats any
 * resource carrying that label and not created by it as a namespace conflict.
 */
export const APP_STACK_BACKUP_OF_LABEL = "io.hostingpanel.app_backup_of" as const;
/** Container states in which a container writes nothing: of an application, or of a backup job of it. */
export const APP_STACK_REST_STATES: ReadonlySet<string> = new Set(["created", "exited", "dead"]);
const SNAPSHOT_ID_PATTERN = /^[0-9a-f]{64}$/;
const MAX_FORGET_SNAPSHOTS = 100;
/** One listing container per job id, and a forget names at most this many job ids. */
const MAX_LISTED_JOBS = 100;

type WithCapabilities = BackupContainerSpec & {
  readonly payload: { readonly HostConfig: { readonly CapAdd: readonly string[] } };
};

interface JobIds {
  readonly jobId: string;
  readonly stackId: string;
  readonly repo: ResolvedBackupRepository;
  readonly secretBinds: readonly string[];
  readonly secretFileEnv: readonly string[];
}

function assertJobId(jobId: string): string {
  if (typeof jobId !== "string" || !BACKUP_JOB_ID_PATTERN.test(jobId)) {
    throw new ExecutorCodedError("Invalid backup jobId", "VALIDATION_ERROR");
  }
  return jobId;
}

function assertCopyJobId(jobId: string): string {
  if (typeof jobId !== "string" || !BACKUP_COPY_JOB_ID_PATTERN.test(jobId)) {
    throw new ExecutorCodedError("Invalid backup copy jobId", "VALIDATION_ERROR");
  }
  return jobId;
}

function assertSnapshotId(snapshotId: string): string {
  if (typeof snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
    throw new ExecutorCodedError("Invalid snapshot id", "VALIDATION_ERROR");
  }
  return snapshotId;
}

function assertVolumeKey(volumeKey: string): string {
  if (typeof volumeKey !== "string" || !APP_STACK_KEY_PATTERN.test(volumeKey)) {
    throw new ExecutorCodedError("Invalid volume key", "VALIDATION_ERROR");
  }
  return volumeKey;
}

/** The repository of a job must be the application's own: `stacks/<stackId>` and nothing else. */
function assertOwnRepository(repo: ResolvedBackupRepository, stackId: string): void {
  const own = repo.kind === "cloud"
    ? repo.cloudScope?.kind === "stack" && repo.cloudScope.stackId === stackId &&
      repo.repository === cloudRepository(backupRepoSegments(repo.cloudScope))
    : repo.repository.endsWith(`/stacks/${stackId}`);
  if (!own) {
    throw new ExecutorCodedError("The repository does not belong to this application", "HOST_POLICY_DENIED");
  }
}

function ids(input: JobIds): { readonly jobId: string; readonly stackId: string } {
  const jobId = assertJobId(input.jobId);
  const stackId = assertAppStackRepoId(input.stackId);
  assertOwnRepository(input.repo, stackId);
  return { jobId, stackId };
}

function withCapabilities(payload: BackupContainerCreatePayload, capabilities: readonly string[]): WithCapabilities["payload"] {
  return { ...payload, HostConfig: { ...payload.HostConfig, CapAdd: [...capabilities] } };
}

/**
 * Whether a job container of an application's backups may still read or write its volumes (ADR-0038 K4): one carrying
 * its label is in a state other than created, exited or dead. A job container outlives its job when its kill or its
 * removal failed, or when the clean-up at executor start could not remove it. One Engine list, stopped containers
 * included; a list that fails or cannot be read throws. The backup runner asks it before a copy or a restore, the
 * stack engine before a start, restart, create or remove, whether or not the application's lane is held.
 */
export async function appStackBackupJobAwake(
  request: (method: "GET", endpointPath: string) => Promise<{ readonly statusCode: number; readonly body: Buffer }>,
  stackId: string,
): Promise<boolean> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`${APP_STACK_BACKUP_OF_LABEL}=${stackId}`] }));
  const listed = await request("GET", `/containers/json?all=true&filters=${filters}`);
  let jobs: unknown = null;
  if (listed.statusCode === 200) {
    try {
      jobs = JSON.parse(listed.body.toString("utf8")) as unknown;
    } catch {
      jobs = null;
    }
  }
  if (!Array.isArray(jobs)) {
    throw new ExecutorCodedError("Docker could not list the backup jobs of the application", "DOCKER_ENGINE_UNAVAILABLE");
  }
  return jobs.some((raw) => {
    const state = ((raw ?? {}) as { readonly State?: unknown }).State;
    return typeof state !== "string" || !APP_STACK_REST_STATES.has(state);
  });
}

/** Labels of a job container: a job like the sites' (removed at executor start), never a stack resource. */
export function buildAppStackJobLabels(stackId: string, jobId: string): Readonly<Record<string, string>> {
  return {
    "io.hostingpanel.managed": "true",
    "io.hostingpanel.role": SITE_JOB_ROLE,
    "io.hostingpanel.job_id": assertJobId(jobId),
    [APP_STACK_BACKUP_OF_LABEL]: assertAppStackRepoId(stackId),
  };
}

/** The folder of a job container that holds the volumes, one folder per volume key. */
const APP_STACK_BACKUP_DATA_ROOT = "/data";

/** Where a volume is mounted in a job container; the same path is the folder of that volume inside a snapshot. */
export const appStackBackupDataPath = (volumeKey: string): string =>
  `${APP_STACK_BACKUP_DATA_ROOT}/${assertVolumeKey(volumeKey)}`;

/** The volumes of one job, in the order asked: 1..8 keys, each once. */
function volumeBinds(stackId: string, volumeKeys: readonly string[], readOnly: boolean): { binds: string[]; paths: string[] } {
  if (
    volumeKeys.length === 0 ||
    volumeKeys.length > APP_TEMPLATE_LIMITS.volumes ||
    new Set(volumeKeys).size !== volumeKeys.length
  ) {
    throw new ExecutorCodedError("Invalid volume key list", "VALIDATION_ERROR");
  }
  const paths = volumeKeys.map(appStackBackupDataPath);
  const binds = volumeKeys.map(
    (key, i) => `${appStackVolumeName(stackId, key)}:${paths[i] ?? ""}${readOnly ? ":ro" : ""}`,
  );
  return { binds, paths };
}

/** Unlock (and for a backup create) the application's repository. No capability: it never reads a volume. */
export function buildAppStackRepoContainerPayload(input: JobIds & { readonly init: boolean }): BackupContainerSpec {
  const { jobId, stackId } = ids(input);
  return {
    containerName: `hp_bk_${jobId}_repo`,
    payload: buildResticBasePayload({
      repo: input.repo,
      secretBinds: input.secretBinds,
      secretFileEnv: input.secretFileEnv,
      labels: buildAppStackJobLabels(stackId, jobId),
      user: APP_STACK_JOB_USER,
      extraEnv: [...input.repo.env, `HP_INIT=${input.init ? "1" : "0"}`],
      entrypoint: [
        "/bin/sh",
        "-c",
        input.repo.kind === "local" ? BACKUP_REPO_LOCAL_JOB_SCRIPT : BACKUP_REPO_JOB_SCRIPT,
      ],
    }),
  };
}

/** Copies every asked volume, mounted read-only, into one snapshot tagged with the job id. */
export function buildAppStackBackupCopyContainerPayload(
  input: JobIds & { readonly volumeKeys: readonly string[]; readonly stages?: ReadonlyMap<string, string> },
): WithCapabilities {
  const { jobId, stackId } = ids(input);
  const { binds, paths } = volumeBinds(stackId, input.volumeKeys, true);
  input.volumeKeys.forEach((key, index) => {
    const suffix = input.stages?.get(key);
    if (suffix !== undefined) binds[index] = `${appDatabaseStageName(suffix)}:${appStackBackupDataPath(key)}:ro`;
  });
  return {
    containerName: `hp_bk_${jobId}_up`,
    payload: withCapabilities(
      buildResticBasePayload({
        repo: input.repo,
        secretBinds: input.secretBinds,
        secretFileEnv: input.secretFileEnv,
        labels: buildAppStackJobLabels(stackId, jobId),
        user: APP_STACK_JOB_USER,
        binds,
        cmd: [...input.repo.resticOptions, "backup", "-q", "--json", "--host", BACKUP_HOSTNAME, "--tag", jobId, ...paths],
      }),
      APP_STACK_BACKUP_COPY_CAPABILITIES,
    ),
  };
}

/** Forgets the incomplete snapshot a copy left behind when some file could not be read. */
export function buildAppStackPartialSnapshotDropContainerPayload(
  input: JobIds & { readonly snapshotId: string },
): BackupContainerSpec {
  const { jobId, stackId } = ids(input);
  return {
    containerName: `hp_bk_${jobId}_drop`,
    payload: buildResticBasePayload({
      repo: input.repo,
      secretBinds: input.secretBinds,
      secretFileEnv: input.secretFileEnv,
      labels: buildAppStackJobLabels(stackId, jobId),
      user: APP_STACK_JOB_USER,
      cmd: [...input.repo.resticOptions, "forget", assertSnapshotId(input.snapshotId)],
    }),
  };
}

/**
 * Writes one volume back from a snapshot, deleting what the backup does not hold. restic restores the snapshot's
 * `/data` onto the container's `/data` and takes only the folder of this volume (`--include`): that folder is the
 * volume's own, so its owner, mode and time come back with the files (`<snapshot>:/data/<key>` would restore only what
 * is inside it; real-Docker check: infra/linux/accept-app-stack-backups.mjs). With `--include`, `--delete` removes
 * only what is under that folder. One container per volume, so a job never mounts more data than it writes. The
 * repository is only read (`--no-lock`; a local one is mounted read-only by the caller).
 */
export function buildAppStackRestoreContainerPayload(
  input: JobIds & { readonly volumeKey: string; readonly snapshotId: string; readonly sourceStackId?: string },
): WithCapabilities {
  const stackId = assertAppStackRepoId(input.stackId);
  const { jobId } = ids({ ...input, stackId: input.sourceStackId ?? stackId });
  if (input.sourceStackId !== undefined && input.repo.mounts.some((mount) => !mount.ReadOnly)) {
    throw new ExecutorCodedError("The source repository must be read-only", "HOST_POLICY_DENIED");
  }
  if (!APP_STACK_RESTORE_JOB_ID_PATTERN.test(jobId)) {
    throw new ExecutorCodedError("Invalid restore jobId", "VALIDATION_ERROR");
  }
  const snapshotId = assertSnapshotId(input.snapshotId);
  const { binds } = volumeBinds(stackId, [input.volumeKey], false);
  return {
    containerName: `hp_bk_${jobId}_rs_${input.volumeKey}`,
    payload: withCapabilities(
      buildResticBasePayload({
        repo: input.repo,
        secretBinds: input.secretBinds,
        secretFileEnv: input.secretFileEnv,
        labels: buildAppStackJobLabels(stackId, jobId),
        user: APP_STACK_JOB_USER,
        binds,
        cmd: [
          ...input.repo.resticOptions,
          "restore",
          `${snapshotId}:${APP_STACK_BACKUP_DATA_ROOT}`,
          "--target",
          APP_STACK_BACKUP_DATA_ROOT,
          "--include",
          `/${input.volumeKey}`,
          "--delete",
          "--no-lock",
          "--json",
        ],
      }),
      APP_STACK_RESTORE_CAPABILITIES,
    ),
  };
}

/** Forgets and prunes the listed snapshots of the application's repository. */
export function buildAppStackForgetContainerPayload(
  input: JobIds & { readonly snapshotIds: readonly string[] },
): BackupContainerSpec {
  const { jobId, stackId } = ids(input);
  if (input.snapshotIds.length === 0 || input.snapshotIds.length > MAX_FORGET_SNAPSHOTS) {
    throw new ExecutorCodedError("Invalid snapshot id list", "VALIDATION_ERROR");
  }
  return {
    containerName: `hp_bk_${jobId}_forget`,
    payload: buildResticBasePayload({
      repo: input.repo,
      secretBinds: input.secretBinds,
      secretFileEnv: input.secretFileEnv,
      labels: buildAppStackJobLabels(stackId, jobId),
      user: APP_STACK_JOB_USER,
      cmd: [...input.repo.resticOptions, "forget", "--prune", ...input.snapshotIds.map(assertSnapshotId)],
    }),
  };
}

/**
 * Lists the snapshots one copy's job tagged (`restic backup --tag <jobId>`), for a copy that never recorded the id of its
 * snapshot. One tag a call: several `--tag` flags would select the union, and a list in one flag the intersection.
 */
export function buildAppStackJobSnapshotsContainerPayload(
  input: JobIds & { readonly copyJobId: string; readonly index: number },
): BackupContainerSpec {
  const { jobId, stackId } = ids(input);
  const copyJobId = assertCopyJobId(input.copyJobId);
  if (!Number.isInteger(input.index) || input.index < 0 || input.index >= MAX_LISTED_JOBS) {
    throw new ExecutorCodedError("Invalid snapshot listing index", "VALIDATION_ERROR");
  }
  return {
    containerName: `hp_bk_${jobId}_ls_${String(input.index)}`,
    payload: buildResticBasePayload({
      repo: input.repo,
      secretBinds: input.secretBinds,
      secretFileEnv: input.secretFileEnv,
      labels: buildAppStackJobLabels(stackId, jobId),
      user: APP_STACK_JOB_USER,
      cmd: [...input.repo.resticOptions, "snapshots", "-q", "--tag", copyJobId, "--json"],
    }),
  };
}

/**
 * Streams the data folders of one snapshot into a tar on the archives folder (#61). The folders are the template's
 * volume keys under `/data` in the snapshot, so the tar holds `<volumeKey>/...` with the owner, mode and time of each
 * file. The size is checked first (restore size plus the free-space floor, exit 75 when it does not fit), the dump goes
 * to a `.part` file and is renamed only when whole. `--no-lock` on every restic call: a local repository is mounted
 * read-only, and a read must not take a lock in a repository a backup of the application may be writing to.
 */
export const APP_STACK_ARCHIVE_SCRIPT = [
  "set -eu",
  'RO="-o s3.bucket-lookup=path"',
  'stats=$(restic $RO -o "s3.region=$HP_REGION" --no-lock stats --json --mode restore-size "$HP_SNAP")',
  "need=$(printf '%s\\n' \"$stats\" | sed -n 's/.*\"total_size\":\\([0-9]*\\).*/\\1/p')",
  '[ -n "$need" ]',
  'free=$(df -Pk /a | awk \'NR==2{print $4}\')',
  `[ $((free * 1024)) -ge $((need + HP_FLOOR)) ] || exit ${String(RESTORE_EXIT_NO_SPACE)}`,
  'rm -f "/a/$HP_JOB.part"',
  `restic $RO -o "s3.region=$HP_REGION" --no-lock dump --archive tar "$HP_SNAP:${APP_STACK_BACKUP_DATA_ROOT}" / > "/a/$HP_JOB.part"`,
  'sync "/a/$HP_JOB.part"',
  'mv -Tf "/a/$HP_JOB.part" "/a/$HP_JOB.tar"',
  "sync /a",
].join("\n");

function assertExecutorUser(executorUser: string): string {
  if (typeof executorUser !== "string" || !/^\d+:\d+$/.test(executorUser)) {
    throw new ExecutorCodedError("Invalid executor user uid:gid", "VALIDATION_ERROR");
  }
  return executorUser;
}

/**
 * The tar archive job of one snapshot (#61). It reads the snapshot in the repository and no volume of the
 * application: as the executor's user, no capability, a read-only root, the archives folder at `/a` as its only
 * writable place; a local repository is mounted read-only and has no network. The snapshot id reaches it only in its
 * environment.
 */
export function buildAppStackArchiveContainerPayload(
  input: JobIds & {
    readonly snapshotId: string;
    readonly executorUser: string;
    readonly archivesHostDir: string;
  },
): BackupContainerSpec {
  const { jobId, stackId } = ids(input);
  const snapshotId = assertSnapshotId(input.snapshotId);
  const executorUser = assertExecutorUser(input.executorUser);
  const archivesDir = assertSafeBindPath(input.archivesHostDir, "archivesHostDir");
  return {
    containerName: `hp_bk_${jobId}_tar`,
    payload: buildResticBasePayload({
      repo: input.repo,
      secretBinds: input.secretBinds,
      secretFileEnv: input.secretFileEnv,
      labels: buildAppStackJobLabels(stackId, jobId),
      user: executorUser,
      binds: [`${archivesDir}:/a`],
      extraEnv: [
        ...input.repo.env,
        `HP_SNAP=${snapshotId}`,
        `HP_JOB=${jobId}`,
        `HP_FLOOR=${String(BACKUP_DISK_FREE_FLOOR_BYTES)}`,
      ],
      entrypoint: [
        "/bin/sh",
        "-c",
        input.repo.kind === "local" ? localizeResticScript(APP_STACK_ARCHIVE_SCRIPT) : APP_STACK_ARCHIVE_SCRIPT,
      ],
    }),
  };
}

/** Only the executor allocates these random, single-use staging volume names. */
export function appDatabaseStageName(suffix: string): string {
  if (!/^[a-f0-9]{32}$/.test(suffix)) throw new ExecutorCodedError("Invalid database staging id", "HOST_POLICY_DENIED");
  return `hp_bk_maria_${suffix}`;
}

// Use only the image-generated credential. Ignore every other directive from the live data volume.
const MARIA_BACKUP = [
  "set -eu",
  "umask 077",
  "file=/var/lib/mysql/.my-healthcheck.cnf",
  "test -f \"$file\" && test ! -L \"$file\" || exit 1",
  "used=$(du -sk --apparent-size /var/lib/mysql)",
  "used=${used%%[[:space:]]*}",
  "free=$(df --output=avail -k /run/mysqld | tail -n 1)",
  `test "$free" -ge "$((used * ${BACKUP_DUMP_SIZE_FACTOR} + ${BACKUP_DISK_FREE_FLOOR_BYTES / 1024}))" || exit 75`,
  "chmod 0700 /run/mysqld",
  "printf '[client]\\nuser=healthcheck\\n' >/tmp/client.cnf",
  "grep -E '^password=[[:graph:]]{32}$' \"$file\" >>/tmp/client.cnf",
  "mariadb-backup --defaults-file=/tmp/client.cnf --backup --protocol=tcp --host=127.0.0.1 --port=3306 --target-dir=/run/mysqld",
  "cp --no-dereference \"$file\" /run/mysqld/.my-healthcheck.cnf",
].join("\n");

/** A local physical backup or its offline prepare pass. Neither gets repository access. */
export function buildAppMariaBackupJob(
  plan: ApprovedStackPlan,
  jobId: string,
  volumeKey: string,
  suffix: string,
  phase: "backup" | "prepare",
): BackupContainerSpec {
  const volume = plan.volumes.find((v) => v.key === volumeKey);
  const component = plan.components.find((c) => c.volumes.some((m) => m.volumeKey === volumeKey));
  if (volume?.backup !== "mariadb" || !component || appVolumeBackupProblem(volume, plan.components)) {
    throw new ExecutorCodedError("Invalid database backup plan", "HOST_POLICY_DENIED");
  }
  const stage = appDatabaseStageName(suffix);
  const source = appStackVolumeName(plan.stackId, volumeKey);
  const backup = phase === "backup";
  const config = buildBackupHostConfig("none", backup
    ? [`${source}:/var/lib/mysql:ro`, `${stage}:/run/mysqld`]
    : [`${stage}:/var/lib/mysql`]);
  return {
    containerName: `hp_bk_${assertCopyJobId(jobId)}_${volumeKey}_${phase}`,
    payload: {
      Image: component.image,
      Entrypoint: backup
        ? ["/bin/bash", "-ec", MARIA_BACKUP]
        : ["/usr/bin/mariadb-backup", "--no-defaults", "--prepare", "--target-dir=/var/lib/mysql"],
      User: "999:999",
      Env: [],
      Labels: buildAppStackJobLabels(plan.stackId, jobId),
      HostConfig: backup
        ? { ...config, NetworkMode: `container:${appStackContainerName(plan.stackId, component.key)}` }
        : config,
    },
  };
}
