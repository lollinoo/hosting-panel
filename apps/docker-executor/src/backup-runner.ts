import { encryptRecoveryKey } from "./recovery-kit.js";
import type { DockerExecTarget } from "./docker-exec.js";
import { ArchiveUploads, unpackJob } from "./archive-import.js";
import { challengeJob, forgetArchives, ownerCopy } from "./owner-archive.js";
import { SEND_CLOUD_SNAPSHOT, cloudHost, cloudQuota, cloudSecrets, withCloudTools } from "./cloud-backup.js";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import {
  BackupsIpcRequestSchema,
  appStackCanCopyLive,
  type ApprovedStackPlan,
  LEGACY_SITE_TYPE,
  RESTIC_IMAGE,
  RCLONE_IMAGE,
  SHARED_MARIADB_IMAGE,
  SITE_DATABASE_NAME_PATTERN,
  SITE_FILE_CHUNK_BYTES,
  type BackupFailureClass,
  type BackupJobStatus,
  type BackupRepoKeyScope,
  type BackupSiteIdle,
  type BackupSiteState,
  type BackupsIpcRequest,
  type BackupsResultByAction,
  type BackupRepositoryTarget,
  type BackupTestResult,
  type SiteTypeKey,
  isLocalBackupTarget,
} from "@hosting-panel/contracts";
import {
  BACKUP_DISK_FREE_FLOOR_BYTES,
  BACKUP_FORGET_TIMEOUT_MS,
  BACKUP_DUMP_TIMEOUT_MS,
  BACKUP_MAX_RUNNING_JOBS,
  BACKUP_REPO_STEP_TIMEOUT_MS,
  BACKUP_STAGING_VOLUME_ROLE,
  BACKUP_STATUS_MAX,
  BACKUP_STATUS_TTL_MS,
  BACKUP_TEST_BUDGET_MS,
  BACKUP_UPLOAD_TIMEOUT_MS,
  type BackupContainerSpec,
  type BackupResticRepoKind,
  type GuardedLocalRepo,
  type ResolvedBackupRepository,
  backupRepoSegments,
  assertSafeBindPath,
  buildResticBasePayload,
  BACKUP_HOSTNAME,
  buildJobLabels,
  buildAwsSharedCredentials,
  buildBackupDumpContainerPayload,
  buildBackupForgetContainerPayload,
  buildBackupRepoContainerPayload,
  buildBackupStagingVolumePayload,
  buildBackupUploadContainerPayload,
  buildPartialSnapshotDropContainerPayload,
  classifyDumpExitCode,
  classifyResticExitCode,
  parseBackupKeyFileContent,
  parseResticSummary,
  resolveBackupRepository,
} from "./backup-jobs.js";
import {
  BACKUP_ARCHIVE_TIMEOUT_MS,
  BACKUP_ARCHIVE_TTL_MS,
  BACKUP_RESTORE_FETCH_TIMEOUT_MS,
  BACKUP_RESTORE_FILES_TIMEOUT_MS,
  BACKUP_RESTORE_FINISH_TIMEOUT_MS,
  BACKUP_RESTORE_PREPARE_TIMEOUT_MS,
  BACKUP_RESTORE_SETTLE_START_MS,
  BACKUP_RESTORE_SWITCH_TIMEOUT_MS,
  BACKUP_RESTORE_UNDO_TIMEOUT_MS,
  RESTORE_EXIT_INVALID_OBJECT_NAME,
  RESTORE_JOB_ID_PATTERN,
  SITE_DELETE_SCHEMA_DROP_BUDGET_MS,
  RestoreEarlierUnsettledError,
  isGateOffNote,
  isUndoIncompleteNote,
  buildArchiveContainerPayload,
  buildRestoreFetchContainerPayload,
  buildRestoreFetchFilesContainerPayload,
  buildRestoreGateContainerPayload,
  buildRestoreFilesContainerPayload,
  buildRestoreFilesFinishContainerPayload,
  buildRestoreCleanupContainerPayload,
  buildRestoreDropContainerPayload,
  buildRestoreFinishContainerPayload,
  buildRestoreOwnContainerPayload,
  buildRestorePrepareContainerPayload,
  buildRestoreSwitchContainerPayload,
  buildRestoreUndoDbContainerPayload,
  buildRestoreUndoFilesContainerPayload,
  classifyArchiveExitCode,
  classifyRestoreFetchExitCode,
  classifyRestoreFinishExitCode,
  classifyRestorePrepareExitCode,
  classifyRestoreUndoExitCode,
  readRestoreNote,
  writeRestoreNote,
  type RestoreNote,
} from "./restore-jobs.js";
import {
  appStackRestoreNoteStatus,
  sweepAppStackRestoreNotes,
  writeAppStackRestoreNote,
} from "./app-stack-restore-notes.js";
import {
  APP_STACK_REST_STATES,
  appStackBackupJobAwake,
  appDatabaseStageName,
  buildAppMariaBackupJob,
  buildAppStackArchiveContainerPayload,
  buildAppStackBackupCopyContainerPayload,
  buildAppStackForgetContainerPayload,
  buildAppStackJobSnapshotsContainerPayload,
  buildAppStackPartialSnapshotDropContainerPayload,
  buildAppStackRepoContainerPayload,
  buildAppStackJobLabels,
  buildAppStackRestoreContainerPayload,
} from "./app-stack-backup-jobs.js";
import { appStackContainerIsCurrent } from "./app-stacks/container-payload.js";
import { assertExecutableAppStackPlan } from "./app-stacks/plan-check.js";
import { APP_STACK_COMPONENT_ROLE, APP_STACK_LABELS, appStackContainerName, appStackVolumeName, isOwnAppStackResource } from "./app-stacks/names.js";
import { purgeServiceSecrets, writeServiceSecrets } from "./docker-engine-adapter.js";
import {
  PANEL_DUMP_MAGIC,
  PANEL_FETCH_EXIT_NO_COPY,
  PANEL_FETCH_EXIT_NO_SPACE,
  PANEL_KEY_FILE_PATTERN,
  PANEL_LANE,
  PANEL_MASTER_KEY_SECRET,
  PANEL_RESTORE_DUMP_NAME,
  PANEL_RESTORE_KEY_NAME,
  buildPanelDropContainerPayload,
  buildPanelFetchContainerPayload,
  buildPanelFetchLocalContainerPayload,
  buildPanelKeepContainerPayload,
  buildPanelRepoContainerPayload,
  buildPanelUploadContainerPayload,
} from "./panel-jobs.js";
import { BACKUPS_TIMEOUT_MS } from "./client.js";
import { demuxDockerLogStream, readJobStdout } from "./docker-logs.js";
import {
  guardLocalTarget,
  initLocalTarget,
  type LocalTargetGuardDeps,
  type LocalTargetIntent,
  type LocalTargetResult,
} from "./local-target-guard.js";
import { probeS3, S3_PROBE_BUDGET_MS } from "./s3-probe.js";
import { DEFAULT_SHARED_DB_DATA_DIR } from "./shared-database.js";
import { resolveExecutorSiteType, type ExecutorSiteType } from "./site-types/index.js";
import {
  ExecutorCodedError,
  assertContainedPath,
  assertSafeIdentifier,
  getManagedVolumeName,
} from "./traefik-config.js";

export const DEFAULT_BACKUP_KEY_FILE = "/etc/hosting-panel/backup.key" as const;
export const DEFAULT_BACKUP_NETWORK_NAME = "hp_backup_net" as const;
export const DEFAULT_BACKUP_WORK_DIR = "/var/lib/hosting-panel/backups" as const;
export const DEFAULT_PANEL_DUMP_DIR = "/var/lib/hosting-panel/panel-dump" as const;
export const DEFAULT_BACKUP_LOCAL_ROOT = "/var/lib/hosting-panel/local-repos" as const;

/**
 * How long the checks before the copy or the restore of an application may take (#434). The API waits
 * `BACKUPS_TIMEOUT_MS` for the answer of that start and reads a lost answer as "the job may have started". A start whose
 * checks used more than this is refused, whatever they found, so a lost answer does not hide a job that starts later.
 * The 5 s left cover the answer's way back and any stall of the executor before it took the lane, which this count
 * does not see.
 */
const APP_STACK_START_CHECKS_BUDGET_MS = BACKUPS_TIMEOUT_MS - 5_000;

/** Directories a disaster-recovery repository (`--local-repo`) may never live in or above. */
const LOCAL_REPO_DENYLIST = ["/etc", "/proc", "/sys", "/dev", "/run", "/boot", "/root", "/var/lib/docker"] as const;
const LOCAL_REPO_DIR_CHARS = /^\/[A-Za-z0-9._@+/-]+$/;

export type DockerRequest = (
  method: string,
  path: string,
  body?: unknown,
  options?: { readonly timeoutMs?: number; readonly apiPrefix?: string },
) => Promise<{ readonly statusCode: number; readonly body: Buffer }>;

export interface BackupRunnerDeps {
  readonly execTarget?: DockerExecTarget;
  readonly request: DockerRequest;
  readonly ensureImage: (image: string) => Promise<void>;
  readonly ensureBackupNetwork: () => Promise<void>;
  readonly listSiteDatabases: (
    siteId: string,
  ) => Promise<readonly { name: string; sizeBytes: number }[]>;
  readonly secretsRootDir: string;
  readonly backupKeyFile: string;
  readonly sharedDbRootKeyFile: string;
  readonly sharedDbNetworkName: string;
  readonly backupNetworkName: string;
  readonly executorUser: string;
  readonly backupWorkDir?: string;
  readonly panelDumpDir?: string;
  readonly sharedDbDataDir?: string;
  readonly statfs?: (targetPath: string) => Promise<{
    readonly bavail: number | bigint;
    readonly bsize: number | bigint;
  }>;
  /** HP_BACKUP_LOCAL_ROOT, already validated. Absent/null: every local request answers local_target_unsafe. */
  readonly localRepoRoot?: string | null;
  /** Test seam of the local target guard (free space). */
  readonly localTargetStatfs?: LocalTargetGuardDeps["statfs"];
  /** Test seam of the local target guard (write probe). */
  readonly localTargetOpen?: LocalTargetGuardDeps["open"];
  readonly now?: () => number;
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveSiteType?: (key: SiteTypeKey) => ExecutorSiteType;
  /**
   * The files of the applications' volumes (ADR-0045): a copy or a restore of an application is refused while one of
   * its file operations runs, and removes its idle helpers before it looks at the application.
   */
  readonly appFiles?: {
    active(stackId: string): number;
    removeIdleHelpers(stackId: string): Promise<void>;
  };
}

type StartBackupRequest = Extract<BackupsIpcRequest, { action: "start" }>;
type ForgetBackupRequest = Extract<BackupsIpcRequest, { action: "forget" }>;
type TestBackupRequest = Extract<BackupsIpcRequest, { action: "test" }>;
type LocalInitRequest = Extract<BackupsIpcRequest, { action: "localInit" }>;
type RestoreBackupRequest = Extract<BackupsIpcRequest, { action: "restore" }>;
type ArchiveBackupRequest = Extract<BackupsIpcRequest, { action: "archive" }>;
type CloudCapture = StartBackupRequest | AppStackBackupRequest | PanelStartRequest;
type PanelStartRequest = Extract<BackupsIpcRequest, { action: "panelStart" }>;
type SiteStateRequest = Extract<BackupsIpcRequest, { action: "siteState" }>;
type AppStackBackupRequest = Extract<BackupsIpcRequest, { action: "stackStart" }>;
type AppStackRestoreRequest = Extract<BackupsIpcRequest, { action: "stackRestore" }>;
type AppStackForgetRequest = Extract<BackupsIpcRequest, { action: "stackForget" }>;
type AppStackArchiveRequest = Extract<BackupsIpcRequest, { action: "stackArchive" }>;

function cloudCaptureScope(req: CloudCapture): BackupResticRepoKind {
  if (req.action === "panelStart") return { kind: "panel" };
  const key = req.repoKeyScope ? { keyScope: req.repoKeyScope } : {};
  return req.action === "stackStart" ? { kind: "stack", stackId: req.stackId, ...key } : { kind: "site", siteId: req.siteId, ...key };
}

/** The job lane of an application. A site id never holds a colon, so the lane of a site is never this one. */
export const appStackBackupLane = (stackId: string): string => `stack:${stackId}`;

interface AppStackJobOutcome {
  readonly state: "succeeded" | "failed";
  readonly failure: BackupJobStatus["failure"];
  readonly snapshot: BackupJobStatus["snapshot"];
  /** A write-back that failed with no volume touched (ADR-0038 K5). */
  readonly wroteNothing?: true;
  /** The archive a tar job made, answered with the end of the job (#61). */
  readonly archive?: NonNullable<BackupJobStatus["archive"]>;
}
const appStackJobFailed = (failure: BackupFailureClass): AppStackJobOutcome => ({ state: "failed", failure, snapshot: null });
const appStackRestoreUntouched = (failure: BackupFailureClass): AppStackJobOutcome => ({ ...appStackJobFailed(failure), wroteNothing: true });
const APP_STACK_JOB_DONE: AppStackJobOutcome = { state: "succeeded", failure: null, snapshot: null };

interface AppStackJobContext {
  readonly stages: Map<string, string>;
  readonly createdRefs: string[];
  readonly secretIds: string[];
}

/** A Docker answer as JSON, or null when it is not JSON. */
function parseDockerJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

export type PanelFetchProblem = BackupFailureClass | "no_copy" | "refused";

/** A panel repository directory taken from the command line (`hp-restore-panel --local-repo`); never an IPC input. */
export interface LocalPanelRepoSource {
  readonly kind: "local_repo";
  readonly repoDir: string;
}
const isLocalPanelRepoSource = (source: BackupRepositoryTarget | LocalPanelRepoSource): source is LocalPanelRepoSource =>
  "kind" in source && source.kind === "local_repo";
export type PanelFetchResult =
  | { readonly ok: true; readonly snapshotId: string; readonly time: string }
  | { readonly ok: false; readonly problem: PanelFetchProblem };

/** Identity of the dump file: any change between the check and the upload fails the job. */
interface PanelDumpIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

const PANEL_KEY_BYTES = 64n;
const PANEL_FETCH_SNAP_LINE = /^HP_SNAP ([0-9a-f]{64}) (\S+)$/m;

interface JobRecord {
  status: BackupJobStatus;
  settledAtMs: number | null;
  readonly seq: number;
  /** The application, and the volumes of it, that a copy job (`stackStart`) saved. */
  readonly copyOf?: { readonly stackId: string; readonly volumeKeys: readonly string[] };
}

interface ReadyArchiveRecord {
  readonly jobId: string;
  /** What the archive belongs to, one archive each: a site id, or the lane of an application (#61). */
  readonly owner: string;
  /** A site's backup is a zip, an application's a tar. */
  readonly ext: "zip" | "tar";
  readonly sizeBytes: number;
  readonly readyAtMs: number;
  readonly expiresAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface SecretMounts {
  readonly secretBinds: readonly string[];
  readonly secretFileEnv: readonly string[];
}

type ContainerOutcome =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    };

type StepOutcome = ContainerOutcome | { readonly kind: "error" };

type PreparedRepository =
  | { readonly ok: true; readonly repo: ResolvedBackupRepository; readonly local?: GuardedLocalRepo }
  | { readonly ok: false; readonly problem: BackupFailureClass };

interface RestoreIds {
  readonly jobId: string;
  readonly siteId: string;
  readonly serviceInstanceId: string;
}

/** The note's siteType field: absent for the legacy type (R205 2.3). */
const noteSiteType = (key: string | undefined): { readonly siteType?: string } =>
  key === undefined || key === LEGACY_SITE_TYPE ? {} : { siteType: key };

/** What one `restic snapshots --json` of a single tag may print: it holds one snapshot, a few hundred bytes. */
const APP_STACK_SNAPSHOT_LISTING_MAX_BYTES = 256 * 1024;
const APP_STACK_FORGET_MAX_SNAPSHOTS = 100;
const LISTED_SNAPSHOT_ID_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The ids `restic snapshots --tag <tag> --json` printed, or null when the answer cannot be trusted: anything that is not
 * a plain list of snapshots, each with a full id and the tag asked for, is refused whole, so an id the tag did not select
 * is never forgotten.
 */
function parseTaggedSnapshotIds(stdout: string, tag: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const found: string[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { id, tags } = entry as { id?: unknown; tags?: unknown };
    if (typeof id !== "string" || !LISTED_SNAPSHOT_ID_PATTERN.test(id)) return null;
    if (!Array.isArray(tags) || !tags.includes(tag)) return null;
    found.push(id);
  }
  return found;
}

const cloneJobStatus = (status: BackupJobStatus): BackupJobStatus => {
  const cloned: BackupJobStatus = {
    jobId: status.jobId,
    state: status.state,
    failure: status.failure,
    snapshot: status.snapshot ? { ...status.snapshot } : null,
  };
  if (status.archive) {
    cloned.archive = { ...status.archive };
  }
  if (status.wroteNothing) cloned.wroteNothing = true;
  return cloned;
};

function toEngineError(err: unknown, fallbackMessage: string): ExecutorCodedError {
  if (err instanceof ExecutorCodedError) {
    return err;
  }
  return new ExecutorCodedError(fallbackMessage, "DOCKER_ENGINE_UNAVAILABLE");
}

export const MIN_BACKUP_KEY_OVERRIDE_LENGTH = 16 as const;
export const MAX_BACKUP_KEY_OVERRIDE_LENGTH = 4096 as const;

export interface BackupRunOptions {
  readonly backupKeyOverride?: string;
}

class LocalBackupKeyMissingError extends Error {
  public constructor() {
    super("Local backup key file is missing or malformed");
    this.name = "LocalBackupKeyMissingError";
  }
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and trims a transient per-tenant backup encryption key override.
 * Never logs or echoes the key material in error messages.
 */
export function validateBackupKeyOverride(override: string): string {
  if (typeof override !== "string") {
    throw new ExecutorCodedError("Backup key override must be a string", "VALIDATION_ERROR");
  }
  const trimmed = override.trim();
  if (trimmed.length < MIN_BACKUP_KEY_OVERRIDE_LENGTH) {
    throw new ExecutorCodedError(
      `Backup key override must be at least ${String(MIN_BACKUP_KEY_OVERRIDE_LENGTH)} characters`,
      "VALIDATION_ERROR",
    );
  }
  if (trimmed.length > MAX_BACKUP_KEY_OVERRIDE_LENGTH) {
    throw new ExecutorCodedError(
      `Backup key override must be at most ${String(MAX_BACKUP_KEY_OVERRIDE_LENGTH)} characters`,
      "VALIDATION_ERROR",
    );
  }
  if (hasControlCharacter(trimmed)) {
    throw new ExecutorCodedError(
      "Backup key override must not contain control characters",
      "VALIDATION_ERROR",
    );
  }
  return trimmed;
}

/**
 * Resolves the effective restic encryption key for a backup or restore operation.
 * When `override` is provided, trims and validates it without reading `/etc/hosting-panel/backup.key`.
 * When `override` is omitted (`undefined`), falls back to `readLocalKey()`.
 */
export async function resolveEffectiveBackupKey(
  override: string | undefined,
  readLocalKey: () => Promise<string>,
): Promise<string> {
  if (override !== undefined) {
    return validateBackupKeyOverride(override);
  }
  return await readLocalKey();
}

/** Coordinates backup target tests, site backup jobs, snapshot forgets, and orphan cleanup. */
export class BackupRunner {
  private readonly deps: BackupRunnerDeps;
  private readonly resolveSiteType: (key: SiteTypeKey) => ExecutorSiteType;
  private readonly backupWorkDir: string;
  private readonly restoresDir: string;
  private readonly appRestoresDir: string;
  private readonly uploads: ArchiveUploads;
  private readonly archivesDir: string;
  private readonly sharedDbDataDir: string;
  private readonly panelDumpDir: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly activeSiteIds = new Set<string>();
  private readonly activeArchiveJobIds = new Set<string>();
  private readonly readyArchives = new Map<string, ReadyArchiveRecord>();
  private readonly archiveByOwner = new Map<string, string>();
  private readonly pendingArchiveDeletes = new Map<string, Promise<void>>();
  private readonly settlingJobIds = new Set<string>();
  private readonly siteSettlePendingCount = new Map<string, number>();
  private activeJobCount = 0;
  private testInFlight = false;
  private nextSeq = 0;

  public constructor(deps: BackupRunnerDeps) {
    this.deps = deps;
    this.resolveSiteType = deps.resolveSiteType ?? resolveExecutorSiteType;
    this.backupWorkDir = path.resolve(deps.backupWorkDir ?? DEFAULT_BACKUP_WORK_DIR);
    this.restoresDir = path.join(this.backupWorkDir, "restores");
    this.appRestoresDir = path.join(this.backupWorkDir, "app-restores");
    this.uploads = new ArchiveUploads(path.join(this.backupWorkDir, "imports"));
    this.archivesDir = path.join(this.backupWorkDir, "archives");
    this.sharedDbDataDir = path.resolve(deps.sharedDbDataDir ?? DEFAULT_SHARED_DB_DATA_DIR);
    this.panelDumpDir = path.resolve(deps.panelDumpDir ?? DEFAULT_PANEL_DUMP_DIR);
  }

  private nowMs(): number {
    return (this.deps.now ?? Date.now)();
  }

  private logRunnerError(event: string, fields: Record<string, string | number>): void {
    console.error(
      JSON.stringify({
        component: "hp-docker-executor",
        event,
        ...fields,
        timestamp: new Date(this.nowMs()).toISOString(),
      }),
    );
  }

  private logInvalidObjectNameIfPresent(
    jobId: string,
    siteId: string,
    step: "prepare" | "switch" | "undo",
    outcome: StepOutcome,
  ): void {
    if (outcome.kind !== "exited" || outcome.exitCode !== RESTORE_EXIT_INVALID_OBJECT_NAME) {
      return;
    }
    // The script prints kind\tdb last, after any client error lines.
    const line = outcome.stderr.trim().split(/\r?\n/).at(-1) ?? "";
    const [rawKind, rawDb] = line.split("\t", 2);
    const objectKind =
      rawKind === "TABLE" ||
      rawKind === "VIEW" ||
      rawKind === "TRIGGER" ||
      rawKind === "ROUTINE" ||
      rawKind === "EVENT"
        ? rawKind
        : "unknown";
    const database =
      rawDb !== undefined && SITE_DATABASE_NAME_PATTERN.test(rawDb) ? rawDb : "unknown";
    this.logRunnerError("restore_invalid_object_name", {
      jobId,
      siteId,
      step,
      objectKind,
      database,
    });
  }

  private async ensureDir0700(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    const st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ExecutorCodedError("Backup work directory must be a regular directory", "HOST_POLICY_DENIED");
    }
    await chmod(dirPath, 0o700);
  }

  private async ensureBackupWorkDirs(): Promise<void> {
    await this.ensureDir0700(this.backupWorkDir);
    await this.ensureDir0700(this.restoresDir);
    await this.ensureDir0700(this.appRestoresDir);
    await this.ensureDir0700(this.archivesDir);
  }

  private async readSharedDbRootKey(): Promise<string | null> {
    try {
      const raw = await readFile(this.deps.sharedDbRootKeyFile, "utf8");
      const trimmed = raw.replace(/[\r\n]+$/, "");
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  /** The only writer of restic secrets: AWS credentials only for an S3 target, the repository password always. */
  private async writeResticSecrets(
    secretInstanceId: string,
    target: BackupRepositoryTarget | LocalPanelRepoSource,
    backupKey: string,
    trackedSecretIds: string[],
    staging = false,
    probe = false,
  ): Promise<SecretMounts> {
    if (typeof backupKey !== "string" || backupKey.trim().length === 0) {
      throw new ExecutorCodedError("Backup key must not be empty", "VALIDATION_ERROR");
    }
    trackedSecretIds.push(secretInstanceId);
    if (probe && "kind" in target && target.kind === "cloud") {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(backupKey, "hex"), nonce);
      const encrypted = Buffer.concat([nonce, cipher.update(randomBytes(768)), cipher.final(), cipher.getAuthTag()]);
      return writeServiceSecrets(this.deps.secretsRootDir, secretInstanceId, {
        ...cloudSecrets(target), CLOUD_PROBE_DATA: encrypted.toString("base64"),
      });
    }
    return writeServiceSecrets(this.deps.secretsRootDir, secretInstanceId, {
      ...("kind" in target
        ? target.kind === "cloud" && !staging ? cloudSecrets(target) : {}
        : { AWS_SHARED_CREDENTIALS: buildAwsSharedCredentials(target.accessKeyId, target.secretAccessKey) }),
      RESTIC_PASSWORD: backupKey,
    });
  }

  private cloudStagePath(req: CloudCapture): string {
    if (!("kind" in req.target) || req.target.kind !== "cloud") {
      throw new ExecutorCodedError("Expected a cloud destination", "VALIDATION_ERROR");
    }
    const source = req.transfer?.action === "send" ? req.transfer.sourceJobId : req.jobId;
    const binding = [req.target.targetId, source, ...backupRepoSegments(cloudCaptureScope(req))];
    return assertSafeBindPath(path.join(this.backupWorkDir, "transfers", createHash("sha256").update(binding.join("/")).digest("hex")), "transfer path");
  }

  /** Expire abandoned ciphertext after the retry window. Only executor-owned direct children qualify. */
  private async sweepCloudStages(): Promise<void> {
    const root = path.join(this.backupWorkDir, "transfers");
    // The installer sets the group bit. RestrictSUIDSGID prevents the daemon from adding it.
    await mkdir(root, { recursive: true, mode: 0o700 });
    const parent = await lstat(root);
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
      throw new ExecutorCodedError("Invalid transfer directory", "HOST_POLICY_DENIED");
    }
    for (const name of await readdir(root)) {
      if (!LISTED_SNAPSHOT_ID_PATTERN.test(name)) continue;
      const dir = path.join(root, name);
      if (this.activeSiteIds.has("send:" + dir)) continue;
      const stat = await lstat(dir).catch(() => null);
      if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || stat.mtimeMs > this.nowMs() - 86_400_000) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => this.logRunnerError("cloud_cleanup_failed", {}));
    }
  }

  private async prepareCloudStage(req: CloudCapture, extraBytes = 0): Promise<PreparedRepository> {
    const dir = this.cloudStagePath(req);
    await this.sweepCloudStages();
    const disk = await (this.deps.statfs ?? statfs)(path.dirname(dir));
    if (BigInt(disk.bavail) * BigInt(disk.bsize) < BigInt(BACKUP_DISK_FREE_FLOOR_BYTES + extraBytes)) {
      return { ok: false, problem: "no_space" };
    }
    await mkdir(dir, { mode: 0o770 });
    const stage = await lstat(dir);
    if ((stage.mode & 0o7777) !== 0o2770) await chmod(dir, 0o2770);
    const executorGid = String(stage.gid);
    const repository = req.action === "stackStart" ? `/stage/stacks/${req.stackId}` : "/stage";
    return { ok: true, repo: {
      kind: "local", networkMode: "none", repository, env: [], resticOptions: [],
      mounts: [{ Type: "bind", Source: dir, Target: repository, ReadOnly: false }], groupAdd: [executorGid],
    } };
  }

  private async sendCloudStage(req: CloudCapture, lane: string, entry: JobRecord, keyOverride?: string): Promise<void> {
    const refs: string[] = [];
    const ids: string[] = [];
    let snapshot: BackupJobStatus["snapshot"] = null;
    let problem: BackupJobStatus["failure"] = "other";
    const dir = this.cloudStagePath(req);
    try {
      if (req.transfer?.action !== "send") return;
      const { sourceJobId, snapshotId } = req.transfer;
      const stage = await lstat(dir);
      if (!stage.isDirectory() || stage.uid !== process.getuid?.() || (stage.mode & 7) !== 0 || (await realpath(dir)) !== dir) return;
      if (!(await lstat(path.join(dir, "locks"))).isDirectory()) return;
      if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") { problem = "tool_unavailable"; return; }
      const key = await this.resolveJobBackupKey(keyOverride);
      if (!key) { problem = "key_file_missing"; return; }
      const prepared = await this.prepareRepository(req.target, cloudCaptureScope(req), "backup", 0);
      if (!prepared.ok) { problem = prepared.problem; return; }
      const { repo } = prepared;
      await this.ensureNetworkFor(repo);
      const secrets = await this.writeResticSecrets(`job_bk_send_${req.jobId}`, req.target, key, ids);
      const job = {
        containerName: `hp_bk_${req.jobId}_send`,
        payload: buildResticBasePayload({
          ...secrets, repo, user: this.deps.executorUser,
          labels: { "io.hostingpanel.managed": "true", "io.hostingpanel.role": "site_job", "io.hostingpanel.job_id": req.jobId },
          // Restic locks both repositories during copy.
          binds: [`${dir}:/stage:ro`, `${dir}/locks:/stage/locks`],
          extraEnv: [`HP_SOURCE=${sourceJobId}`, `HP_SNAP=${snapshotId}`],
          entrypoint: ["/bin/sh", "-c", SEND_CLOUD_SNAPSHOT],
        }),
      };
      const exclusive = req.action !== "panelStart" && req.ownerArchive;
      const result = await this.runContainer(req.action === "panelStart" ? job : ownerCopy(job, req), refs, BACKUP_UPLOAD_TIMEOUT_MS, {
        captureStderr: true, captureStdout: true, wholeStdoutUpTo: APP_STACK_SNAPSHOT_LISTING_MAX_BYTES,
      });
      if (result.kind !== "exited") { problem = "tool_unavailable"; return; }
      problem = classifyResticExitCode(result.exitCode, result.stderr, "cloud");
      if (problem) return;
      const digest = exclusive ? result.stdout.slice(0, 64) : null;
      const listing = exclusive ? result.stdout.slice(65) : result.stdout;
      const found = parseTaggedSnapshotIds(listing, sourceJobId);
      if (found?.length !== 1) { problem = "other"; return; }
      // Restic records the source snapshot ID and summary even after an executor restart.
      const [copy] = JSON.parse(listing);
      if ((copy.original ?? copy.id) !== snapshotId) return;
      snapshot = parseResticSummary(JSON.stringify({
        ...copy.summary, message_type: "summary", snapshot_id: digest ?? found[0],
        total_duration: (Date.parse(copy.summary.backup_end) - Date.parse(copy.summary.backup_start)) / 1000,
      }));
      if (!snapshot) return;
      if (req.action === "panelStart") {
        const keep = await this.tryRunContainer(buildPanelKeepContainerPayload({
          ...secrets, repo, jobId: req.jobId, retentionDays: req.retentionDays,
        }), refs, BACKUP_FORGET_TIMEOUT_MS);
        if (keep.kind !== "exited" || keep.exitCode !== 0) this.logRunnerError("panel_keep_failed", { jobId: req.jobId });
      }
    } catch {
      problem = "other";
    } finally {
      await this.cleanupContainersAndSecrets(refs, null, ids);
      if (snapshot) await rm(dir, { recursive: true, force: true }).catch(() => this.logRunnerError("cloud_cleanup_failed", { jobId: req.jobId }));
      this.activeSiteIds.delete(lane);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, snapshot ? "succeeded" : "failed", snapshot ? null : problem ?? "other", snapshot);
    }
  }

  /** Guard deps of the local targets; the executor ids come from `executorUser` (`uid:gid`). */
  private localGuardDeps(): LocalTargetGuardDeps {
    const ids = /^(\d+):(\d+)$/.exec(this.deps.executorUser);
    return {
      root: ids === null ? null : (this.deps.localRepoRoot ?? null),
      executorUid: ids === null ? -1 : Number(ids[1]),
      executorGid: ids === null ? -1 : Number(ids[2]),
      ...(this.deps.localTargetStatfs ? { statfs: this.deps.localTargetStatfs } : {}),
      ...(this.deps.localTargetOpen ? { open: this.deps.localTargetOpen } : {}),
    };
  }

  /**
   * The repository of one job: S3 targets are probed (exact existing call), local targets pass the guard right before
   * the first container that binds them. Either way the result is the resolved repository the builders take.
   */
  private async prepareRepository(
    target: BackupRepositoryTarget,
    scope: BackupResticRepoKind,
    intent: LocalTargetIntent,
    extraBytes: number,
    s3BudgetMs?: number,
  ): Promise<PreparedRepository> {
    if (isLocalBackupTarget(target)) {
      return this.resolveGuarded(
        target,
        scope,
        await guardLocalTarget(this.localGuardDeps(), {
          targetId: target.targetId,
          scope,
          intent,
          requiredExtraBytes: extraBytes,
        }),
      );
    }
    if ("kind" in target) {
      const pinnedHost = await cloudHost(target.remote);
      const pulled = await this.tryEnsureImage(RCLONE_IMAGE, s3BudgetMs);
      if (pulled !== "ok") return { ok: false, problem: pulled };
      const repo = resolveBackupRepository(target, scope, { backupNetworkName: this.deps.backupNetworkName });
      return { ok: true, repo: pinnedHost ? { ...repo, pinnedHost } : repo };
    }
    const probe = await probeS3(target, {
      fetch: this.deps.fetch,
      now: () => new Date(this.nowMs()),
      ...(s3BudgetMs === undefined ? {} : { budgetMs: s3BudgetMs }),
    });
    if (probe.problem !== null) return { ok: false, problem: probe.problem };
    return {
      ok: true,
      repo: resolveBackupRepository(target, scope, { backupNetworkName: this.deps.backupNetworkName }),
    };
  }

  private resolveGuarded(
    target: BackupRepositoryTarget,
    scope: BackupResticRepoKind,
    guarded: LocalTargetResult<GuardedLocalRepo>,
  ): PreparedRepository {
    if (!guarded.ok) return { ok: false, problem: guarded.problem };
    return {
      ok: true,
      repo: resolveBackupRepository(target, scope, {
        backupNetworkName: this.deps.backupNetworkName,
        local: guarded.repo,
      }),
      local: guarded.repo,
    };
  }

  /** Only remote repositories need a network. */
  private async ensureNetworkFor(repo: ResolvedBackupRepository): Promise<void> {
    if (repo.kind !== "local") await this.deps.ensureBackupNetwork();
  }

  private async writeDbSecrets(
    secretInstanceId: string,
    trackedSecretIds: string[],
  ): Promise<SecretMounts | null> {
    const dbRootKey = await this.readSharedDbRootKey();
    if (dbRootKey === null) {
      return null;
    }
    trackedSecretIds.push(secretInstanceId);
    return writeServiceSecrets(this.deps.secretsRootDir, secretInstanceId, {
      MARIADB_ROOT: dbRootKey,
    });
  }

  private evictJobs(): void {
    const now = this.nowMs();
    const settled: Array<[string, JobRecord]> = [];
    for (const [id, entry] of this.jobs) {
      if (entry.settledAtMs === null) continue;
      if (now - entry.settledAtMs > BACKUP_STATUS_TTL_MS) {
        this.jobs.delete(id);
      } else {
        settled.push([id, entry]);
      }
    }
    if (this.jobs.size <= BACKUP_STATUS_MAX) return;
    settled.sort(
      (a, b) => (a[1].settledAtMs ?? 0) - (b[1].settledAtMs ?? 0) || a[1].seq - b[1].seq,
    );
    let excess = this.jobs.size - BACKUP_STATUS_MAX;
    for (const [id] of settled) {
      if (excess <= 0) break;
      this.jobs.delete(id);
      excess -= 1;
    }
  }

  private async readBackupKey(): Promise<string | null> {
    try {
      const raw = await readFile(this.deps.backupKeyFile, "utf8");
      return parseBackupKeyFileContent(raw);
    } catch {
      return null;
    }
  }

  private async resolveJobBackupKey(backupKeyOverride?: string): Promise<string | null> {
    try {
      return await resolveEffectiveBackupKey(backupKeyOverride, async () => {
        const local = await this.readBackupKey();
        if (local === null) {
          throw new LocalBackupKeyMissingError();
        }
        return local;
      });
    } catch (err) {
      if (err instanceof LocalBackupKeyMissingError) {
        return null;
      }
      throw err;
    }
  }

  private async callDocker(
    method: string,
    path: string,
    body?: unknown,
    options?: { readonly timeoutMs?: number; readonly apiPrefix?: string },
  ): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
    try {
      return await this.deps.request(method, path, body, options);
    } catch (err) {
      throw toEngineError(err, `Docker request failed (${method} ${path})`);
    }
  }

  private async tryEnsureImage(
    image: string,
    timeoutMs?: number,
  ): Promise<"ok" | "tool_unavailable" | "timeout"> {
    if (timeoutMs === undefined) {
      try {
        await this.deps.ensureImage(image);
        return "ok";
      } catch {
        return "tool_unavailable";
      }
    }
    if (timeoutMs <= 0) {
      return "timeout";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.deps.ensureImage(image).then(
          () => "ok" as const,
          () => "tool_unavailable" as const,
        ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async readContainerLogStream(
    containerRef: string,
    stream: "stdout" | "stderr",
    tail: number,
  ): Promise<string> {
    const qs = `stdout=${stream === "stdout" ? "1" : "0"}&stderr=${stream === "stderr" ? "1" : "0"}&tail=${String(tail)}`;
    const res = await this.callDocker(
      "GET",
      `/containers/${encodeURIComponent(containerRef)}/logs?${qs}`,
    );
    if (res.statusCode !== 200) return "";
    return demuxDockerLogStream(res.body)
      .map((line) => line.text)
      .join("\n");
  }

  /** Every byte a finished container wrote to stdout, unlike the tail above; "" when it is unreadable or past `ceiling`. */
  private async readWholeStdout(containerRef: string, ceiling: number): Promise<string> {
    const res = await this.callDocker(
      "GET",
      `/containers/${encodeURIComponent(containerRef)}/logs?stdout=1&stderr=0`,
    );
    if (res.statusCode !== 200) return "";
    return readJobStdout(res.body, ceiling) ?? "";
  }

  private async runContainer(
    spec: BackupContainerSpec,
    createdRefs: string[],
    timeoutMs: number,
    options?: {
      readonly captureStdout?: boolean;
      /** Reads the whole stdout, never a tail of it: "" when it is longer than this many bytes. */
      readonly wholeStdoutUpTo?: number;
      readonly captureStderr?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<ContainerOutcome> {
    const containerName = spec.containerName;
    let createRes: Awaited<ReturnType<DockerRequest>>;
    try {
      const cloud = spec.payload.Env.includes("CLOUD_CONFIG_FILE=/run/secrets/CLOUD_CONFIG");
      createRes = await this.callDocker(
        "POST",
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        cloud ? withCloudTools(spec.payload) : spec.payload,
        cloud ? { apiPrefix: "/v1.48" } : undefined,
      );
    } catch (err) {
      // Remove by name right away in case the engine created the container before failing.
      await this.deps
        .request("DELETE", `/containers/${encodeURIComponent(containerName)}?force=true&v=true`)
        .catch(() => undefined);
      throw err;
    }
    if (createRes.statusCode === 404) {
      return { kind: "not_found" };
    }
    if (createRes.statusCode !== 201) {
      throw new ExecutorCodedError("Failed to create backup container", "DOCKER_ENGINE_UNAVAILABLE");
    }

    let containerRef = containerName;
    try {
      const parsed = JSON.parse(createRes.body.toString("utf8")) as { Id?: unknown };
      if (typeof parsed.Id === "string" && parsed.Id.length > 0) {
        containerRef = parsed.Id;
      }
    } catch {
      containerRef = spec.containerName;
    }
    createdRefs.push(containerRef);

    const startRes = await this.callDocker(
      "POST",
      `/containers/${encodeURIComponent(containerRef)}/start`,
    );
    if (startRes.statusCode !== 204 && startRes.statusCode !== 304) {
      throw new ExecutorCodedError("Failed to start backup container", "DOCKER_ENGINE_UNAVAILABLE");
    }

    const waitMs = Math.max(1, Math.floor(timeoutMs));
    const waitPromise = this.callDocker(
      "POST",
      `/containers/${encodeURIComponent(containerRef)}/wait`,
      undefined,
      { timeoutMs: waitMs + 15_000 },
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), waitMs);
      // An abort (the fetch CLI stopped) ends the wait the same way as the timeout.
      if (options?.signal?.aborted) resolve("timeout");
      options?.signal?.addEventListener("abort", () => resolve("timeout"), { once: true });
    });

    try {
      const raced = await Promise.race([waitPromise, timeoutPromise]);
      if (raced === "timeout") {
        // Attach a rejection sink before kill so a late wait failure cannot leak unhandled.
        waitPromise.catch(() => undefined);
        await this.deps
          .request("POST", `/containers/${encodeURIComponent(containerRef)}/kill`)
          .catch(() => undefined);
        return { kind: "exited", exitCode: 124, stdout: "", stderr: "" };
      }

      if (raced.statusCode !== 200) {
        throw new ExecutorCodedError("Backup container wait failed", "DOCKER_ENGINE_UNAVAILABLE");
      }
      let exitCode: unknown;
      try {
        exitCode = (JSON.parse(raced.body.toString("utf8")) as { StatusCode?: unknown }).StatusCode;
      } catch {
        throw new ExecutorCodedError("Invalid backup container wait response", "DOCKER_ENGINE_UNAVAILABLE");
      }
      if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) {
        throw new ExecutorCodedError("Invalid backup container exit code", "DOCKER_ENGINE_UNAVAILABLE");
      }

      const stdout =
        options?.wholeStdoutUpTo !== undefined
          ? await this.readWholeStdout(containerRef, options.wholeStdoutUpTo)
          : options?.captureStdout
            ? await this.readContainerLogStream(containerRef, "stdout", 20)
            : "";
      const stderr =
        options?.captureStderr && exitCode !== 0
          ? await this.readContainerLogStream(containerRef, "stderr", 50)
          : "";
      return { kind: "exited", exitCode, stdout, stderr };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async tryRunContainer(
    spec: BackupContainerSpec,
    createdRefs: string[],
    timeoutMs: number,
    options?: { readonly captureStdout?: boolean; readonly captureStderr?: boolean },
  ): Promise<StepOutcome> {
    try {
      return await this.runContainer(spec, createdRefs, timeoutMs, options);
    } catch {
      return { kind: "error" };
    }
  }

  /**
   * Best effort: nothing it meets stops it. It returns what it could not remove (a request that failed, or an answer
   * other than "removed" or "already gone"), for a caller that goes on working and cleans up again later.
   */
  private async cleanupContainersAndSecrets(
    createdRefs: readonly string[],
    stagingVolumeName: string | null,
    secretInstanceIds: string | readonly string[] | null,
  ): Promise<{ readonly containers: string[]; readonly secretIds: string[] }> {
    const left: { containers: string[]; secretIds: string[] } = { containers: [], secretIds: [] };
    for (const ref of createdRefs) {
      const answer = await this.deps
        .request("DELETE", `/containers/${encodeURIComponent(ref)}?force=true&v=true`)
        .catch(() => null);
      if (answer === null || (answer.statusCode >= 300 && answer.statusCode !== 404)) left.containers.push(ref);
    }
    if (stagingVolumeName !== null) {
      await this.deps
        .request("DELETE", `/volumes/${encodeURIComponent(stagingVolumeName)}`)
        .catch(() => undefined);
    }
    const ids =
      secretInstanceIds === null
        ? []
        : typeof secretInstanceIds === "string"
          ? [secretInstanceIds]
          : secretInstanceIds;
    for (const secretId of ids) {
      const purged = await purgeServiceSecrets(this.deps.secretsRootDir, secretId).then(
        () => true,
        () => false,
      );
      if (!purged) left.secretIds.push(secretId);
    }
    return left;
  }

  /** `test` (any target) and `localInit` (creates the local target first, then tests it like `test`). */
  private async executeTest(
    req: TestBackupRequest | LocalInitRequest,
    backupKeyOverride?: string,
  ): Promise<BackupTestResult> {
    if (req.action === "test" && req.probeOnly === true && isLocalBackupTarget(req.target)) {
      throw new ExecutorCodedError(
        "Probe-only backup tests are only supported for S3 targets",
        "VALIDATION_ERROR",
      );
    }
    if (this.testInFlight) {
      throw new ExecutorCodedError("A storage test is already running", "RESOURCE_LOCKED");
    }
    this.testInFlight = true;
    const deadline = this.nowMs() + BACKUP_TEST_BUDGET_MS;
    const createdRefs: string[] = [];
    const secretIds: string[] = [];

    try {
      // Remote worker S3 probe verifies S3 connectivity/credentials/write+delete without touching backup.key or <prefix>/panel.
      if (req.action === "test" && req.probeOnly === true && !("kind" in req.target)) {
        const remainingBeforeS3 = deadline - this.nowMs();
        if (remainingBeforeS3 <= 0) {
          return { outcome: "failed", problem: "timeout" };
        }
        const probe = await probeS3(req.target, {
          fetch: this.deps.fetch,
          now: () => new Date(this.nowMs()),
          budgetMs: Math.min(S3_PROBE_BUDGET_MS, remainingBeforeS3),
        });
        return probe.problem !== null
          ? { outcome: "failed", problem: probe.problem }
          : { outcome: "ok", problem: null };
      }

      const cloudTest = "kind" in req.target && req.target.kind === "cloud";
      const backupKey = cloudTest ? randomBytes(32).toString("hex") : await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) {
        return { outcome: "failed", problem: "key_file_missing" };
      }

      const remainingBeforeS3 = deadline - this.nowMs();
      if (remainingBeforeS3 <= 0) {
        return { outcome: "failed", problem: "timeout" };
      }

      const panelScope: BackupResticRepoKind = { kind: "panel" };
      const prepared =
        req.action === "localInit"
          ? this.resolveGuarded(
              req.target,
              panelScope,
              await initLocalTarget(this.localGuardDeps(), req.target.targetId),
            )
          : await this.prepareRepository(
              req.target,
              panelScope,
              "test",
              0,
              Math.min(S3_PROBE_BUDGET_MS, remainingBeforeS3),
            );
      if (!prepared.ok) {
        return { outcome: "failed", problem: prepared.problem };
      }
      const { repo } = prepared;

      if (deadline - this.nowMs() <= 0) {
        return { outcome: "failed", problem: "timeout" };
      }

      const pullOutcome = await this.tryEnsureImage(RESTIC_IMAGE, deadline - this.nowMs());
      if (pullOutcome !== "ok") {
        return { outcome: "failed", problem: pullOutcome };
      }
      if (deadline - this.nowMs() <= 0) {
        return { outcome: "failed", problem: "timeout" };
      }

      try {
        await this.ensureNetworkFor(repo);
      } catch (err) {
        throw toEngineError(err, "Docker engine is unavailable for backup test");
      }

      const remainingAfterPrep = deadline - this.nowMs();
      if (remainingAfterPrep <= 0) {
        return { outcome: "failed", problem: "timeout" };
      }

      const testId = randomBytes(8).toString("hex");
      const { secretBinds, secretFileEnv } = await this.writeResticSecrets(
        `job_bk_test_${testId}`,
        req.target,
        backupKey,
        secretIds,
        false,
        cloudTest,
      );

      const spec = buildBackupRepoContainerPayload({
        mode: "test",
        testId,
        repo,
        // A local repository belongs to the executor's group: its test runs as the executor, an S3 one keeps the default.
        ...(repo.kind === "local" ? { user: this.deps.executorUser } : {}),
        secretBinds,
        secretFileEnv,
      });

      const outcome = await this.runContainer(spec, createdRefs, remainingAfterPrep, {
        ...(cloudTest ? { captureStdout: true } : {}),
        captureStderr: true,
      });
      if (outcome.kind === "not_found") {
        return { outcome: "failed", problem: "tool_unavailable" };
      }

      const problem = classifyResticExitCode(outcome.exitCode, outcome.stderr, repo.kind);
      if (problem !== null) {
        return { outcome: "failed", problem };
      }
      if (cloudTest) return { outcome: "ok", problem: null, ...cloudQuota(outcome.stdout) };
      return prepared.local === undefined
        ? { outcome: "ok", problem: null }
        : {
            outcome: "ok",
            problem: null,
            availableBytes: prepared.local.availableBytes,
            totalBytes: prepared.local.totalBytes,
            ...(this.deps.localRepoRoot ? { localRoot: this.deps.localRepoRoot } : {}),
          };
    } finally {
      await this.cleanupContainersAndSecrets(createdRefs, null, secretIds);
      this.testInFlight = false;
    }
  }

  private startBackgroundJob(
    siteId: string,
    jobId: string,
    runner: (entry: JobRecord) => Promise<void>,
  ): BackupJobStatus {
    this.evictJobs();
    const existing = this.jobs.get(jobId);
    if (existing) {
      return cloneJobStatus(existing.status);
    }
    this.takeJobLane(siteId);
    return this.launchJob(jobId, runner);
  }

  /**
   * Starts a restore, unless another job's restore of the same site is left at its switch with no end (issue #199).
   * The API closes a restore whose outcome it could not confirm; the next start of this executor would then run that
   * old undo over a restore started after it. The lane is taken before the notes are read, as for an application:
   * a worker of the old job that still runs refuses by the lane (a wait), and with the lane held no worker can end
   * the note under this read. A note at `prepare` or `switched` is safe for a new restore, and a `switched` one can
   * stay so for ever, so only `switch` refuses. Nothing is sent to Docker for the check.
   */
  private async startRestoreJob(
    req: RestoreBackupRequest,
    t: ExecutorSiteType,
    backupKeyOverride?: string,
  ): Promise<BackupJobStatus> {
    this.evictJobs();
    const existing = this.jobs.get(req.jobId);
    if (existing) return cloneJobStatus(existing.status);
    this.takeJobLane(req.siteId);
    try {
      const notes = await this.listRestoreNotesSafe({ logErrors: false });
      if (notes.some((n) => n.siteId === req.siteId && n.jobId !== req.jobId && n.stage === "switch")) {
        throw new RestoreEarlierUnsettledError();
      }
    } catch (err) {
      this.activeSiteIds.delete(req.siteId);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      throw err;
    }
    return this.launchJob(req.jobId, (entry) => this.runRestoreJob(req, t, entry, backupKeyOverride));
  }

  /** Takes the lane of a job and one running slot, or refuses. */
  private takeJobLane(lane: string): void {
    if (this.activeSiteIds.has(lane) || this.activeJobCount >= BACKUP_MAX_RUNNING_JOBS) {
      throw new ExecutorCodedError(
        "Another backup job is already in progress",
        "RESOURCE_LOCKED",
      );
    }
    this.activeSiteIds.add(lane);
    this.activeJobCount += 1;
  }

  /** Records a job whose lane is already taken and runs it in the background. */
  private launchJob(jobId: string, runner: (entry: JobRecord) => Promise<void>, copyOf?: JobRecord["copyOf"]): BackupJobStatus {
    const initial: BackupJobStatus = {
      jobId,
      state: "running",
      failure: null,
      snapshot: null,
    };
    this.nextSeq += 1;
    const entry: JobRecord = { status: initial, settledAtMs: null, seq: this.nextSeq, ...(copyOf === undefined ? {} : { copyOf }) };
    this.jobs.set(jobId, entry);

    void runner(entry);
    return cloneJobStatus(initial);
  }

  private settleEntry(
    entry: JobRecord,
    state: "succeeded" | "failed",
    failure: BackupJobStatus["failure"],
    snapshot: BackupJobStatus["snapshot"],
    archive?: BackupJobStatus["archive"],
  ): void {
    const next: BackupJobStatus = {
      jobId: entry.status.jobId,
      state,
      failure,
      snapshot: snapshot ? { ...snapshot } : null,
    };
    if (archive) {
      next.archive = { ...archive };
    }
    entry.status = next;
    entry.settledAtMs = this.nowMs();
  }

  private async runBackupJob(
    req: StartBackupRequest,
    t: ExecutorSiteType,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    const createdRefs: string[] = [];
    const secretIds: string[] = [];
    let stagingVolumeName: string | null = null;
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] = "other";
    let finalSnapshot: BackupJobStatus["snapshot"] = null;
    const scope: BackupResticRepoKind = {
      kind: "site",
      siteId: req.siteId,
      ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
    };
    const setOutcome = (
      state: "succeeded" | "failed",
      failure: BackupJobStatus["failure"],
      snapshot: BackupJobStatus["snapshot"],
    ): void => {
      finalState = state;
      finalFailure = failure;
      finalSnapshot = snapshot;
    };

    try {
      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) {
        setOutcome("failed", "key_file_missing", null);
        return;
      }

      // S3 is probed first as ever; a local target is guarded once the database sizes are known (below).
      let prepared: PreparedRepository | null = null;
      if (!isLocalBackupTarget(req.target) && !req.transfer) {
        prepared = await this.prepareRepository(req.target, scope, "backup", 0);
        if (!prepared.ok) {
          setOutcome("failed", prepared.problem, null);
          return;
        }
      }

      if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") {
        setOutcome("failed", "tool_unavailable", null);
        return;
      }
      if (prepared !== null) await this.ensureNetworkFor(prepared.repo);

      const siteVolume = getManagedVolumeName(req.serviceInstanceId, t.def.files.volumeSuffix);
      const siteVolRes = await this.callDocker(
        "GET",
        `/volumes/${encodeURIComponent(siteVolume)}`,
      );
      if (siteVolRes.statusCode !== 200) {
        setOutcome("failed", "other", null);
        return;
      }

      let databases: readonly { name: string; sizeBytes: number }[];
      try {
        databases = t.def.database === null ? [] : await this.deps.listSiteDatabases(req.siteId);
      } catch {
        setOutcome("failed", "database_dump_failed", null);
        return;
      }
      if (databases.length > 0 && (await this.tryEnsureImage(SHARED_MARIADB_IMAGE)) !== "ok") {
        setOutcome("failed", "tool_unavailable", null);
        return;
      }

      if (prepared === null) {
        const dumpBytes = databases.reduce(
          (sum, db) => sum + (Number.isFinite(db.sizeBytes) && db.sizeBytes > 0 ? Math.ceil(db.sizeBytes) : 0),
          0,
        );
        prepared = req.transfer ? await this.prepareCloudStage(req, dumpBytes) : await this.prepareRepository(req.target, scope, "backup", dumpBytes);
        if (!prepared.ok) {
          setOutcome("failed", prepared.problem, null);
          return;
        }
      }
      const { repo } = prepared;

      const { secretBinds, secretFileEnv } = await this.writeResticSecrets(
        `job_bk_${req.jobId}`,
        req.target,
        backupKey,
        secretIds,
        !!req.transfer,
      );

      const repoSpec = buildBackupRepoContainerPayload({
        mode: "job",
        jobId: req.jobId,
        siteId: req.siteId,
        init: true,
        repo,
        secretBinds,
        secretFileEnv,
      });
      const repoOutcome = await this.runContainer(
        repoSpec,
        createdRefs,
        BACKUP_REPO_STEP_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (repoOutcome.kind === "not_found") {
        setOutcome("failed", "tool_unavailable", null);
        return;
      }
      const repoProblem = classifyResticExitCode(repoOutcome.exitCode, repoOutcome.stderr, repo.kind);
      if (repoProblem !== null) {
        setOutcome("failed", repoProblem, null);
        return;
      }

      if (databases.length > 0) {
        const volPayload = buildBackupStagingVolumePayload({
          jobId: req.jobId,
          siteId: req.siteId,
        });
        const volName = volPayload.Name;
        let volCreate: Awaited<ReturnType<DockerRequest>>;
        try {
          volCreate = await this.callDocker("POST", "/volumes/create", volPayload);
        } catch (err) {
          // Remove by name right away in case the engine created the volume before failing.
          await this.deps
            .request("DELETE", `/volumes/${encodeURIComponent(volName)}`)
            .catch(() => undefined);
          throw err;
        }
        if (volCreate.statusCode !== 201) {
          setOutcome("failed", "other", null);
          return;
        }
        stagingVolumeName = volName;

        const dumpSpec = buildBackupDumpContainerPayload({
          jobId: req.jobId,
          siteId: req.siteId,
          databases,
          executorUser: this.deps.executorUser,
          sharedDbRootKeyFile: this.deps.sharedDbRootKeyFile,
          sharedDbNetworkName: this.deps.sharedDbNetworkName,
          stagingVolumeName,
        });
        const dumpOutcome = await this.runContainer(dumpSpec, createdRefs, BACKUP_DUMP_TIMEOUT_MS);
        if (dumpOutcome.kind === "not_found") {
          setOutcome("failed", "tool_unavailable", null);
          return;
        }
        const dumpProblem = classifyDumpExitCode(dumpOutcome.exitCode);
        if (dumpProblem !== null) {
          setOutcome("failed", dumpProblem, null);
          return;
        }
      }

      const uploadSpec = buildBackupUploadContainerPayload({
        jobId: req.jobId,
        siteId: req.siteId,
        serviceInstanceId: req.serviceInstanceId,
        siteType: t,
        repo,
        secretBinds,
        secretFileEnv,
        stagingVolumeName,
      });
      const uploadOutcome = await this.runContainer(
        uploadSpec,
        createdRefs,
        BACKUP_UPLOAD_TIMEOUT_MS,
        { captureStdout: true, captureStderr: true },
      );
      if (uploadOutcome.kind === "not_found") {
        setOutcome("failed", "tool_unavailable", null);
        return;
      }

      if (uploadOutcome.exitCode === 0) {
        const summary = parseResticSummary(uploadOutcome.stdout);
        if (summary === null) {
          setOutcome("failed", "other", null);
          return;
        }
        setOutcome("succeeded", null, summary);
        return;
      }

      if (uploadOutcome.exitCode === 3) {
        const partial = parseResticSummary(uploadOutcome.stdout);
        if (partial !== null) {
          try {
            const dropSpec = buildPartialSnapshotDropContainerPayload({
              jobId: req.jobId,
              siteId: req.siteId,
              snapshotId: partial.snapshotId,
              repo,
              secretBinds,
              secretFileEnv,
            });
            await this.runContainer(dropSpec, createdRefs, BACKUP_REPO_STEP_TIMEOUT_MS);
          } catch {
            // Partial snapshot forget is best-effort before reporting files_unreadable.
          }
        }
        setOutcome("failed", "files_unreadable", null);
        return;
      }

      const uploadProblem =
        classifyResticExitCode(uploadOutcome.exitCode, uploadOutcome.stderr, repo.kind) ?? "other";
      setOutcome("failed", uploadProblem, null);
    } catch {
      setOutcome("failed", "other", null);
    } finally {
      await this.cleanupContainersAndSecrets(createdRefs, stagingVolumeName, secretIds);
      this.activeSiteIds.delete(req.siteId);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      // Settle only after cleanup and locks are released so status polls never observe pre-release state.
      this.settleEntry(entry, finalState, finalFailure, finalSnapshot);
    }
  }

  private async runForgetJob(
    req: ForgetBackupRequest,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    const createdRefs: string[] = [];
    const secretIds: string[] = [];
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] = "other";
    const setOutcome = (
      state: "succeeded" | "failed",
      failure: BackupJobStatus["failure"],
    ): void => {
      finalState = state;
      finalFailure = failure;
    };

    try {
      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) {
        setOutcome("failed", "key_file_missing");
        return;
      }

      const scope: BackupResticRepoKind = {
        kind: "site",
        siteId: req.siteId,
        ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
      };
      const prepared = await this.prepareRepository(req.target, scope, "forget", 0);
      if (!prepared.ok) {
        setOutcome("failed", prepared.problem);
        return;
      }
      const { repo } = prepared;

      if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") {
        setOutcome("failed", "tool_unavailable");
        return;
      }
      await this.ensureNetworkFor(repo);

      const { secretBinds, secretFileEnv } = await this.writeResticSecrets(
        `job_bk_${req.jobId}`,
        req.target,
        backupKey,
        secretIds,
      );

      const repoSpec = buildBackupRepoContainerPayload({
        mode: "job",
        jobId: req.jobId,
        siteId: req.siteId,
        init: false,
        repo,
        secretBinds,
        secretFileEnv,
      });
      if (req.ownerObjects) {
        const removed = await this.runContainer(forgetArchives(repoSpec, req.ownerObjects, "zip"),
          createdRefs, BACKUP_FORGET_TIMEOUT_MS);
        if (removed.kind !== "not_found" && removed.exitCode === 0) setOutcome("succeeded", null);
        return;
      }
      const repoOutcome = await this.runContainer(
        repoSpec,
        createdRefs,
        BACKUP_REPO_STEP_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (repoOutcome.kind === "not_found") {
        setOutcome("failed", "tool_unavailable");
        return;
      }
      if (repoOutcome.exitCode === 10) {
        // Missing site repository means no remote snapshots remain to remove.
        setOutcome("succeeded", null);
        return;
      }
      const repoProblem = classifyResticExitCode(repoOutcome.exitCode, repoOutcome.stderr, repo.kind);
      if (repoProblem !== null) {
        setOutcome("failed", repoProblem);
        return;
      }

      const forgetSpec = buildBackupForgetContainerPayload({
        jobId: req.jobId,
        siteId: req.siteId,
        snapshotIds: req.snapshotIds,
        repo,
        secretBinds,
        secretFileEnv,
      });
      const forgetOutcome = await this.runContainer(
        forgetSpec,
        createdRefs,
        BACKUP_FORGET_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (forgetOutcome.kind === "not_found") {
        setOutcome("failed", "tool_unavailable");
        return;
      }
      const forgetProblem = classifyResticExitCode(forgetOutcome.exitCode, forgetOutcome.stderr, repo.kind);
      if (forgetProblem !== null) {
        setOutcome("failed", forgetProblem);
        return;
      }
      setOutcome("succeeded", null);
    } catch {
      setOutcome("failed", "other");
    } finally {
      await this.cleanupContainersAndSecrets(createdRefs, null, secretIds);
      this.activeSiteIds.delete(req.siteId);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, finalState, finalFailure, null);
    }
  }

  private async createStagingVolume(jobId: string, siteId: string): Promise<string | null> {
    const volPayload = buildBackupStagingVolumePayload({ jobId, siteId });
    const volName = volPayload.Name;
    let volCreate: Awaited<ReturnType<DockerRequest>>;
    try {
      volCreate = await this.callDocker("POST", "/volumes/create", volPayload);
    } catch (err) {
      // Remove by name right away in case the engine created the volume before failing.
      await this.deps
        .request("DELETE", `/volumes/${encodeURIComponent(volName)}`)
        .catch(() => undefined);
      throw err;
    }
    return volCreate.statusCode === 201 ? volName : null;
  }

  private async deleteStagingVolume(volumeName: string): Promise<void> {
    const delRes = await this.callDocker("DELETE", `/volumes/${encodeURIComponent(volumeName)}`);
    if (delRes.statusCode !== 204 && delRes.statusCode !== 404) {
      throw new ExecutorCodedError(
        "Failed to delete backup staging volume",
        "DOCKER_ENGINE_UNAVAILABLE",
      );
    }
  }

  private parseFetchDumpKiB(stdout: string): number | null {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i]!;
      if (/^\d+$/.test(candidate)) {
        const parsed = Number(candidate);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          return parsed;
        }
      }
    }
    return null;
  }

  private async checkDbDiskSpace(dumpKiB: number): Promise<"ok" | "no_space" | "error"> {
    try {
      const stats = await (this.deps.statfs ?? statfs)(this.sharedDbDataDir);
      const freeBytes = BigInt(stats.bavail) * BigInt(stats.bsize);
      const needBytes = BigInt(dumpKiB) * 1024n + BigInt(BACKUP_DISK_FREE_FLOOR_BYTES);
      return freeBytes >= needBytes ? "ok" : "no_space";
    } catch {
      return "error";
    }
  }

  /**
   * The step that removes the restore dir: the database finish, or the files finish of a type without a database.
   * `cleanup` is the finish without its gate step; a type without a gate has none to leave out.
   */
  private restoreFinishSpec(
    t: ExecutorSiteType,
    ids: RestoreIds,
    dbSecret: SecretMounts | null,
    step: "finish" | "cleanup" = "finish",
  ): BackupContainerSpec {
    const base = { jobId: ids.jobId, siteId: ids.siteId, serviceInstanceId: ids.serviceInstanceId, siteType: t };
    if (t.def.database === null) return buildRestoreFilesFinishContainerPayload(base);
    if (dbSecret === null) throw new ExecutorCodedError("Database secret missing", "INTERNAL_ERROR");
    return (step === "cleanup" ? buildRestoreCleanupContainerPayload : buildRestoreFinishContainerPayload)({
      ...base,
      sharedDbNetworkName: this.deps.sharedDbNetworkName,
      secretBinds: dbSecret.secretBinds,
      secretFileEnv: dbSecret.secretFileEnv,
    });
  }

  private async runPreSwitchUndoDb(
    t: ExecutorSiteType,
    input: RestoreIds & { readonly stagingVolumeName: string },
    dbSecret: SecretMounts | null,
    createdRefs: string[],
  ): Promise<void> {
    if (t.def.database === null) {
      await this.tryRunContainer(this.restoreFinishSpec(t, input, null), createdRefs, BACKUP_RESTORE_UNDO_TIMEOUT_MS);
      return;
    }
    if (dbSecret === null) return;
    const undoDbSpec = buildRestoreUndoDbContainerPayload({
      jobId: input.jobId,
      siteId: input.siteId,
      siteType: t,
      stagingVolumeName: input.stagingVolumeName,
      sharedDbNetworkName: this.deps.sharedDbNetworkName,
      secretBinds: dbSecret.secretBinds,
      secretFileEnv: dbSecret.secretFileEnv,
    });
    const undo = await this.tryRunContainer(undoDbSpec, createdRefs, BACKUP_RESTORE_UNDO_TIMEOUT_MS);
    if (undo.kind === "exited" && classifyRestoreUndoExitCode(undo.exitCode) === null) {
      await this.tryRunContainer(this.restoreGateSpec(t, input, "end"), createdRefs, BACKUP_RESTORE_UNDO_TIMEOUT_MS);
    }
  }

  /** The type's maintenance gate in its own container: the site volume only (C2). */
  private restoreGateSpec(t: ExecutorSiteType, ids: RestoreIds, step: "on" | "undo" | "end"): BackupContainerSpec {
    return buildRestoreGateContainerPayload({ step, jobId: ids.jobId, siteId: ids.siteId, serviceInstanceId: ids.serviceInstanceId, siteType: t });
  }

  private async runSwitchUndoSequence(
    t: ExecutorSiteType,
    input: RestoreIds & { readonly stagingVolumeName: string },
    dbSecret: SecretMounts | null,
    createdRefs: string[],
  ): Promise<"switch_undone" | "undo_incomplete"> {
    const undoFilesSpec = buildRestoreUndoFilesContainerPayload({
      jobId: input.jobId,
      siteId: input.siteId,
      siteType: t,
      serviceInstanceId: input.serviceInstanceId,
    });
    const filesOutcome = await this.tryRunContainer(
      undoFilesSpec,
      createdRefs,
      BACKUP_RESTORE_UNDO_TIMEOUT_MS,
    );
    if (
      filesOutcome.kind !== "exited" ||
      classifyRestoreUndoExitCode(filesOutcome.exitCode) !== null
    ) {
      return "undo_incomplete";
    }

    if (t.def.database === null) {
      const finish = await this.tryRunContainer(
        this.restoreFinishSpec(t, input, null),
        createdRefs,
        BACKUP_RESTORE_UNDO_TIMEOUT_MS,
      );
      return finish.kind === "exited" && classifyRestoreFinishExitCode(finish.exitCode) === null
        ? "switch_undone"
        : "undo_incomplete";
    }
    if (dbSecret === null) return "undo_incomplete";
    const gateOn = await this.tryRunContainer(this.restoreGateSpec(t, input, "undo"), createdRefs, BACKUP_RESTORE_UNDO_TIMEOUT_MS);
    if (gateOn.kind !== "exited" || gateOn.exitCode !== 0) return "undo_incomplete";
    const undoDbSpec = buildRestoreUndoDbContainerPayload({
      jobId: input.jobId,
      siteId: input.siteId,
      siteType: t,
      stagingVolumeName: input.stagingVolumeName,
      sharedDbNetworkName: this.deps.sharedDbNetworkName,
      secretBinds: dbSecret.secretBinds,
      secretFileEnv: dbSecret.secretFileEnv,
    });
    const dbOutcome = await this.tryRunContainer(
      undoDbSpec,
      createdRefs,
      BACKUP_RESTORE_UNDO_TIMEOUT_MS,
      { captureStderr: true },
    );
    this.logInvalidObjectNameIfPresent(input.jobId, input.siteId, "undo", dbOutcome);
    if (
      dbOutcome.kind !== "exited" ||
      classifyRestoreUndoExitCode(dbOutcome.exitCode) !== null
    ) {
      return "undo_incomplete";
    }
    const gateEnd = await this.tryRunContainer(this.restoreGateSpec(t, input, "end"), createdRefs, BACKUP_RESTORE_UNDO_TIMEOUT_MS);
    return gateEnd.kind === "exited" && gateEnd.exitCode === 0 ? "switch_undone" : "undo_incomplete";
  }

  private async listRestoreNotesSafe(opts: {
    readonly logErrors: boolean;
  }): Promise<readonly RestoreNote[]> {
    let entries;
    try {
      entries = await readdir(this.restoresDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    const notes: RestoreNote[] = [];
    for (const entry of sorted) {
      if (!entry.name.endsWith(".json")) continue;
      const stem = entry.name.slice(0, -".json".length);
      if (!RESTORE_JOB_ID_PATTERN.test(stem)) {
        if (opts.logErrors) {
          this.logRunnerError("restore_note_unreadable", { noteName: entry.name.slice(0, 48) });
        }
        continue;
      }
      try {
        const note = await readRestoreNote(this.restoresDir, stem);
        if (note) {
          notes.push(note);
        }
      } catch (err) {
        if (opts.logErrors) {
          this.logRunnerError("restore_note_unreadable", {
            jobId: stem,
            code: (err as { code?: string } | null)?.code ?? "VALIDATION_ERROR",
          });
        }
      }
    }
    return notes;
  }

  private notePathForJob(jobId: string): string {
    return assertContainedPath(this.restoresDir, path.join(this.restoresDir, `${jobId}.json`));
  }

  private endedRestoreNote(
    meta: RestoreIds & { readonly siteType?: string },
    state: "succeeded" | "failed",
    failure: BackupFailureClass | null,
  ): RestoreNote {
    return {
      v: 1,
      jobId: meta.jobId,
      siteId: meta.siteId,
      serviceInstanceId: meta.serviceInstanceId,
      ...noteSiteType(meta.siteType),
      stage: "ended",
      state,
      failure,
      endedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  /** True when the note is now ended or gone: a failed write deletes it, so a stale note never outlives the job (R124), then retries once in the freed room (R125). */
  private async writeEndedRestoreNote(ended: RestoreNote): Promise<boolean> {
    const log = (event: string) => (err: unknown) => {
      this.logRunnerError(event, {
        jobId: ended.jobId,
        code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
      });
      return false;
    };
    if (await writeRestoreNote(this.restoresDir, ended).then(() => true, log("restore_note_write_failed"))) return true;
    const removed = await unlink(this.notePathForJob(ended.jobId)).then(
      () => true,
      (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT" || log("restore_note_remove_failed")(err),
    );
    if (removed) await writeRestoreNote(this.restoresDir, ended).catch(log("restore_note_write_failed"));
    return removed;
  }

  /**
   * R79 (issue #243): the finish took the gate off and only its clean-up failed. A `switched` note without state may
   * have been written with the gate still on, so the note says the restore succeeded; a failed write leaves it as it
   * was, which is how it behaved before.
   */
  private async markRestoreGateOff(note: RestoreNote): Promise<void> {
    await writeRestoreNote(this.restoresDir, { ...note, stage: "switched", state: "succeeded" }).catch((err: unknown) => {
      this.logRunnerError("restore_note_write_failed", {
        jobId: note.jobId,
        code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
      });
    });
  }

  /**
   * Drops the temporary schemas of one restore in a container that mounts no volume (#261). With a `deadlineMs` (a time
   * of `nowMs`, a site delete's budget) the image check and the container share it: the image check ends on it, the
   * container gets what is left. Without one (the start's retry) the image check keeps its own limit and the container
   * gets `BACKUP_RESTORE_UNDO_TIMEOUT_MS`, as before the budget.
   * `ok` only on exit 0; `exitCode` is set when the container ran (124 when it ended on the deadline). A type without a
   * database has no schema to drop. It never throws.
   */
  private async dropRestoreSchemas(
    note: RestoreNote,
    deadlineMs?: number,
  ): Promise<{ readonly ok: boolean; readonly exitCode?: number }> {
    const createdRefs: string[] = [];
    const secretInstanceIds: string[] = [];
    try {
      const t = this.resolveSiteType((note.siteType ?? LEGACY_SITE_TYPE) as SiteTypeKey);
      if (t.def.database === null) return { ok: true };
      const imageMs = deadlineMs === undefined ? undefined : deadlineMs - this.nowMs();
      if ((await this.tryEnsureImage(SHARED_MARIADB_IMAGE, imageMs)) !== "ok") return { ok: false };
      const dbSecret = await this.writeDbSecrets(`job_bk_db_${note.jobId}`, secretInstanceIds);
      if (dbSecret === null) return { ok: false };
      const leftMs = deadlineMs === undefined ? BACKUP_RESTORE_UNDO_TIMEOUT_MS : deadlineMs - this.nowMs();
      if (leftMs <= 0) return { ok: false };
      const outcome = await this.tryRunContainer(
        buildRestoreDropContainerPayload({
          jobId: note.jobId,
          siteId: note.siteId,
          siteType: t,
          sharedDbNetworkName: this.deps.sharedDbNetworkName,
          secretBinds: dbSecret.secretBinds,
          secretFileEnv: dbSecret.secretFileEnv,
        }),
        createdRefs,
        leftMs,
      );
      if (outcome.kind !== "exited") return { ok: false };
      return outcome.exitCode === 0 ? { ok: true } : { ok: false, exitCode: outcome.exitCode };
    } catch {
      return { ok: false };
    } finally {
      await this.cleanupContainersAndSecrets(createdRefs, null, secretInstanceIds);
    }
  }

  /** Creates the missing site files volume and gives it to the type's owner; false when either step fails. */
  private async createSiteVolume(
    req: RestoreBackupRequest,
    t: ExecutorSiteType,
    createdRefs: string[],
  ): Promise<boolean> {
    const res = await this.callDocker("POST", "/volumes/create", {
      Name: getManagedVolumeName(req.serviceInstanceId, t.def.files.volumeSuffix),
      Labels: {
        "io.hostingpanel.managed": "true",
        "io.hostingpanel.site_id": req.siteId,
        "io.hostingpanel.service_instance_id": req.serviceInstanceId,
      },
    });
    if (res.statusCode !== 201 && res.statusCode !== 200) return false;
    const own = await this.tryRunContainer(
      buildRestoreOwnContainerPayload({
        jobId: req.jobId,
        siteId: req.siteId,
        siteType: t,
        serviceInstanceId: req.serviceInstanceId,
      }),
      createdRefs,
      BACKUP_RESTORE_PREPARE_TIMEOUT_MS,
    );
    return own.kind === "exited" && own.exitCode === 0;
  }

  /** Removes the site files volume this restore created; a failure leaves it empty (R122: no retry). */
  private async removeCreatedVolume(ended: RestoreNote, t: ExecutorSiteType): Promise<void> {
    const volume = getManagedVolumeName(ended.serviceInstanceId, t.def.files.volumeSuffix);
    const res = await this.deps
      .request("DELETE", `/volumes/${encodeURIComponent(volume)}`)
      .catch(() => null);
    if (res !== null && (res.statusCode === 204 || res.statusCode === 404)) return;
    this.logRunnerError("restore_created_volume_remove_failed", { jobId: ended.jobId });
  }

  private async readStatusFromNote(jobId: string): Promise<BackupJobStatus | null> {
    if (!RESTORE_JOB_ID_PATTERN.test(jobId)) return null;
    try {
      const note = await readRestoreNote(this.restoresDir, jobId);
      if (!note) return null;
      if (note.stage === "ended") {
        const isUndoIncomplete = note.state === "failed" && note.failure === "undo_incomplete";
        const endedMs = Date.parse(note.endedAt ?? "");
        if (
          !isUndoIncomplete &&
          (!Number.isFinite(endedMs) || this.nowMs() - endedMs > BACKUP_STATUS_TTL_MS)
        ) {
          return null;
        }
        return {
          jobId: note.jobId,
          state: note.state!,
          failure: note.failure ?? null,
          snapshot: null,
        };
      }
      if (note.stage === "switched") {
        return {
          jobId: note.jobId,
          state: "succeeded",
          failure: null,
          snapshot: null,
        };
      }
      return {
        jobId: note.jobId,
        state: "running",
        failure: null,
        snapshot: null,
      };
    } catch (err) {
      this.logRunnerError("restore_note_unreadable", {
        jobId,
        code: (err as { code?: string } | null)?.code ?? "VALIDATION_ERROR",
      });
      return null;
    }
  }

  private async cleanupSameSiteUndoIncomplete(
    siteId: string,
    currentJobId: string,
    dbSecret: SecretMounts | null,
    entry: JobRecord,
  ): Promise<void> {
    const notes = await this.listRestoreNotesSafe({ logErrors: false }).catch(() => []);
    for (const note of notes) {
      // A leftover of a deleted site has no volume to clean: the start drops its schemas (#264).
      if (
        note.siteId !== siteId ||
        note.jobId === currentJobId ||
        !isUndoIncompleteNote(note) ||
        note.siteDeleted === true
      ) {
        continue;
      }
      // The restore's result is final and each leftover's clean-up takes up to 30 minutes: answer now, so the API's
      // poll is not spent on it. The site's lane stays held until the clean-up ends (issue #236).
      if (entry.status.state === "running") this.settleEntry(entry, "succeeded", null, null);
      const cleanupRefs: string[] = [];
      try {
        const t = this.resolveSiteType((note.siteType ?? LEGACY_SITE_TYPE) as SiteTypeKey);
        // The clean-up step, not the finish: the gate belongs to the restore that just ended, and a leftover's clean-up
        // must never touch the maintenance page (#264).
        const cleanupOutcome = await this.tryRunContainer(
          this.restoreFinishSpec(t, note, dbSecret, "cleanup"),
          cleanupRefs,
          BACKUP_RESTORE_FINISH_TIMEOUT_MS,
        );
        // Anything but exit 0 (97, 11 and 124 too) leaves schemas behind, so its volume and note stay for the next restore.
        if (cleanupOutcome.kind !== "exited" || cleanupOutcome.exitCode !== 0) {
          this.logRunnerError("undo_incomplete_cleanup_failed", {
            jobId: note.jobId,
            ...(cleanupOutcome.kind === "exited" ? { exitCode: cleanupOutcome.exitCode } : {}),
          });
          continue;
        }
        await this.deleteStagingVolume(`hp_bk_${note.jobId}`);
        await unlink(this.notePathForJob(note.jobId)).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        });
      } catch (err) {
        this.logRunnerError("undo_incomplete_cleanup_failed", {
          jobId: note.jobId,
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
        });
      } finally {
        await this.cleanupContainersAndSecrets(cleanupRefs, null, null);
      }
    }
  }

  private async runRestoreJob(
    req: RestoreBackupRequest,
    t: ExecutorSiteType,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    const createdRefs: string[] = [];
    const secretInstanceIds: string[] = [];
    let stagingVolumeName: string | null = null;
    let noteCreated = false;
    let createdVolume = false;
    let keepOnUndoIncomplete = false;
    let leaveNoteSwitched = false;
    let filesSwitched = false;
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] = "restore_prepare_failed";
    const setOutcome = (
      state: "succeeded" | "failed",
      failure: BackupJobStatus["failure"],
    ): void => {
      finalState = state;
      finalFailure = failure;
    };

    try {
      await this.ensureBackupWorkDirs();
      await writeRestoreNote(this.restoresDir, {
        v: 1,
        jobId: req.jobId,
        siteId: req.siteId,
        serviceInstanceId: req.serviceInstanceId,
        ...noteSiteType(t.def.key),
        stage: "prepare",
      });
      noteCreated = true;

      stagingVolumeName = await this.createStagingVolume(req.jobId, req.siteId);
      if (stagingVolumeName === null) {
        setOutcome("failed", "restore_prepare_failed");
        return;
      }

      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) {
        setOutcome("failed", "key_file_missing");
        return;
      }

      const scope: BackupResticRepoKind = {
        kind: "site",
        siteId: req.siteId,
        ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
      };
      const prepared = await this.prepareRepository(req.target, scope, "restore", 0);
      if (!prepared.ok) {
        setOutcome("failed", prepared.problem);
        return;
      }
      const { repo } = prepared;

      if (
        (await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok" ||
        (t.def.database !== null && (await this.tryEnsureImage(SHARED_MARIADB_IMAGE)) !== "ok") ||
        (await this.tryEnsureImage(t.restore.filesImage)) !== "ok"
      ) {
        setOutcome("failed", "restore_prepare_failed");
        return;
      }

      await this.ensureNetworkFor(repo);

      const siteVolume = getManagedVolumeName(req.serviceInstanceId, t.def.files.volumeSuffix);
      const siteVolRes = await this.callDocker(
        "GET",
        `/volumes/${encodeURIComponent(siteVolume)}`,
      );
      if (siteVolRes.statusCode === 404 && req.createVolume) {
        // The flag goes on disk before the volume exists, so a crash never leaves an unknown volume.
        await writeRestoreNote(this.restoresDir, {
          v: 1,
          jobId: req.jobId,
          siteId: req.siteId,
          serviceInstanceId: req.serviceInstanceId,
          ...noteSiteType(t.def.key),
          stage: "prepare",
          createdVolume: true,
        });
        createdVolume = true;
        if (!(await this.createSiteVolume(req, t, createdRefs))) {
          setOutcome("failed", "restore_prepare_failed");
          return;
        }
      } else if (siteVolRes.statusCode !== 200) {
        setOutcome("failed", "restore_prepare_failed");
        return;
      }

      // Null exactly when the type has no database.
      const dbSecret =
        t.def.database === null ? null : await this.writeDbSecrets(`job_bk_db_${req.jobId}`, secretInstanceIds);
      if (t.def.database !== null && dbSecret === null) {
        setOutcome("failed", "restore_prepare_failed");
        return;
      }

      const resticSecret = await this.writeResticSecrets(
        `job_bk_rs_${req.jobId}`,
        req.target,
        backupKey,
        secretInstanceIds,
      );

      const fetchInput = {
        jobId: req.jobId,
        siteId: req.siteId,
        serviceInstanceId: req.serviceInstanceId,
        siteType: t,
        snapshotId: req.snapshotId,
        repo,
        secretBinds: resticSecret.secretBinds,
        secretFileEnv: resticSecret.secretFileEnv,
      };
      // C2: the dumps (staging only) first, so that the files fetch sees the space they took on a shared disk.
      const dumpsOutcome = await this.tryRunContainer(
        buildRestoreFetchContainerPayload({ ...fetchInput, stagingVolumeName }),
        createdRefs,
        BACKUP_RESTORE_FETCH_TIMEOUT_MS,
        { captureStdout: true, captureStderr: true },
      );
      const fetchOutcome =
        dumpsOutcome.kind === "exited" && dumpsOutcome.exitCode === 0
          ? await this.tryRunContainer(
              buildRestoreFetchFilesContainerPayload(fetchInput),
              createdRefs,
              BACKUP_RESTORE_FETCH_TIMEOUT_MS,
              { captureStderr: true },
            )
          : dumpsOutcome;
      if (fetchOutcome.kind !== "exited" || fetchOutcome.exitCode !== 0) {
        const problem =
          fetchOutcome.kind === "exited"
            ? ((repo.kind === "local" && fetchOutcome.exitCode === 1
                ? classifyResticExitCode(1, fetchOutcome.stderr, "local")
                : classifyRestoreFetchExitCode(fetchOutcome.exitCode, fetchOutcome.stderr)) ??
              "restore_prepare_failed")
            : "restore_prepare_failed";
        await this.runPreSwitchUndoDb(
          t,
          {
            jobId: req.jobId,
            siteId: req.siteId,
            serviceInstanceId: req.serviceInstanceId,
            stagingVolumeName,
          },
          dbSecret,
          createdRefs,
        );
        setOutcome("failed", problem);
        return;
      }

      const dumpKiB = this.parseFetchDumpKiB(dumpsOutcome.kind === "exited" ? dumpsOutcome.stdout : "");
      if (dumpKiB === null) {
        await this.runPreSwitchUndoDb(
          t,
          {
            jobId: req.jobId,
            siteId: req.siteId,
            serviceInstanceId: req.serviceInstanceId,
            stagingVolumeName,
          },
          dbSecret,
          createdRefs,
        );
        setOutcome("failed", "restore_prepare_failed");
        return;
      }

      const diskCheck = dbSecret === null ? "ok" : await this.checkDbDiskSpace(dumpKiB);
      if (diskCheck !== "ok") {
        await this.runPreSwitchUndoDb(
          t,
          {
            jobId: req.jobId,
            siteId: req.siteId,
            serviceInstanceId: req.serviceInstanceId,
            stagingVolumeName,
          },
          dbSecret,
          createdRefs,
        );
        setOutcome("failed", diskCheck === "no_space" ? "no_space" : "restore_prepare_failed");
        return;
      }

      if (dbSecret !== null) {
        const prepareSpec = buildRestorePrepareContainerPayload({
          jobId: req.jobId,
          siteId: req.siteId,
          siteType: t,
          stagingVolumeName,
          sharedDbNetworkName: this.deps.sharedDbNetworkName,
          secretBinds: dbSecret.secretBinds,
          secretFileEnv: dbSecret.secretFileEnv,
        });
        const prepareOutcome = await this.tryRunContainer(
          prepareSpec,
          createdRefs,
          BACKUP_RESTORE_PREPARE_TIMEOUT_MS,
          { captureStderr: true },
        );
        if (prepareOutcome.kind !== "exited" || prepareOutcome.exitCode !== 0) {
          this.logInvalidObjectNameIfPresent(req.jobId, req.siteId, "prepare", prepareOutcome);
          const problem =
            prepareOutcome.kind === "exited"
              ? (classifyRestorePrepareExitCode(prepareOutcome.exitCode) ?? "restore_prepare_failed")
              : "restore_prepare_failed";
          await this.runPreSwitchUndoDb(
            t,
            {
              jobId: req.jobId,
              siteId: req.siteId,
              serviceInstanceId: req.serviceInstanceId,
              stagingVolumeName,
            },
            dbSecret,
            createdRefs,
          );
          setOutcome("failed", problem);
          return;
        }
      }

      await writeRestoreNote(this.restoresDir, {
        v: 1,
        jobId: req.jobId,
        siteId: req.siteId,
        serviceInstanceId: req.serviceInstanceId,
        ...noteSiteType(t.def.key),
        stage: "switch",
        ...(createdVolume ? { createdVolume: true as const } : {}),
      });

      if (dbSecret !== null) {
        const gateOutcome = await this.tryRunContainer(
          this.restoreGateSpec(t, req, "on"),
          createdRefs,
          BACKUP_RESTORE_SWITCH_TIMEOUT_MS,
        );
        const switchSpec = buildRestoreSwitchContainerPayload({
          jobId: req.jobId,
          siteId: req.siteId,
          siteType: t,
          stagingVolumeName,
          sharedDbNetworkName: this.deps.sharedDbNetworkName,
          secretBinds: dbSecret.secretBinds,
          secretFileEnv: dbSecret.secretFileEnv,
        });
        const switchOutcome =
          gateOutcome.kind === "exited" && gateOutcome.exitCode === 0
            ? await this.tryRunContainer(switchSpec, createdRefs, BACKUP_RESTORE_SWITCH_TIMEOUT_MS, { captureStderr: true })
            : gateOutcome;
        if (switchOutcome.kind !== "exited" || switchOutcome.exitCode !== 0) {
          this.logInvalidObjectNameIfPresent(req.jobId, req.siteId, "switch", switchOutcome);
          const undoOutcome = await this.runSwitchUndoSequence(
            t,
            {
              jobId: req.jobId,
              siteId: req.siteId,
              serviceInstanceId: req.serviceInstanceId,
              stagingVolumeName,
            },
            dbSecret,
            createdRefs,
          );
          keepOnUndoIncomplete = undoOutcome === "undo_incomplete";
          setOutcome("failed", undoOutcome);
          return;
        }
      }

      const filesSpec = buildRestoreFilesContainerPayload({
        jobId: req.jobId,
        siteId: req.siteId,
        siteType: t,
        serviceInstanceId: req.serviceInstanceId,
      });
      const filesOutcome = await this.tryRunContainer(
        filesSpec,
        createdRefs,
        BACKUP_RESTORE_FILES_TIMEOUT_MS,
      );
      if (filesOutcome.kind !== "exited" || filesOutcome.exitCode !== 0) {
        const undoOutcome = await this.runSwitchUndoSequence(
          t,
          {
            jobId: req.jobId,
            siteId: req.siteId,
            serviceInstanceId: req.serviceInstanceId,
            stagingVolumeName,
          },
          dbSecret,
          createdRefs,
        );
        keepOnUndoIncomplete = undoOutcome === "undo_incomplete";
        setOutcome("failed", undoOutcome);
        return;
      }
      filesSwitched = true;

      const switchedNote: RestoreNote = {
        v: 1,
        jobId: req.jobId,
        siteId: req.siteId,
        serviceInstanceId: req.serviceInstanceId,
        ...noteSiteType(t.def.key),
        stage: "switched",
        ...(createdVolume ? { createdVolume: true as const } : {}),
      };
      await writeRestoreNote(this.restoresDir, switchedNote);

      const finishOutcome = await this.tryRunContainer(
        this.restoreFinishSpec(t, req, dbSecret),
        createdRefs,
        BACKUP_RESTORE_FINISH_TIMEOUT_MS,
      );
      if (finishOutcome.kind !== "exited") {
        keepOnUndoIncomplete = true;
        setOutcome("failed", "undo_incomplete");
        return;
      }
      const finishProblem = classifyRestoreFinishExitCode(finishOutcome.exitCode);
      if (finishProblem !== null) {
        keepOnUndoIncomplete = true;
        setOutcome("failed", finishProblem);
        return;
      }

      if (finishOutcome.exitCode !== 0) {
        // R79: post-gate cleanup failure keeps note at `switched` while reporting succeeded.
        leaveNoteSwitched = true;
        await this.markRestoreGateOff(switchedNote);
      }
      setOutcome("succeeded", null);
      await this.cleanupSameSiteUndoIncomplete(req.siteId, req.jobId, dbSecret, entry);
    } catch {
      // H10: once the files are switched the site runs the restored content: keep everything, never "nothing changed".
      // Cast: the outcome is set through a closure TypeScript does not follow.
      if (!filesSwitched) {
        setOutcome("failed", "restore_prepare_failed");
      } else if ((finalState as string) !== "succeeded") {
        keepOnUndoIncomplete = true;
        setOutcome("failed", "undo_incomplete");
      }
    } finally {
      const removeCreated =
        createdVolume &&
        finalState === "failed" &&
        // Cast: TypeScript narrows the variable to its initial value inside `finally`.
        (finalFailure as BackupJobStatus["failure"]) !== "undo_incomplete" &&
        !keepOnUndoIncomplete;
      const ended = this.endedRestoreNote({ ...req, siteType: t.def.key }, finalState, finalFailure);
      const noteSettled = noteCreated && !leaveNoteSwitched ? await this.writeEndedRestoreNote(ended) : true;
      await this.cleanupContainersAndSecrets(
        createdRefs,
        keepOnUndoIncomplete ? null : stagingVolumeName,
        secretInstanceIds,
      );
      // Only after the job's containers are gone, so the volume is no longer in use.
      if (removeCreated && noteSettled) await this.removeCreatedVolume(ended, t);
      this.activeSiteIds.delete(req.siteId);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, finalState, finalFailure, null);
    }
  }

  private async runSettleWorker(note: RestoreNote, entry: JobRecord): Promise<void> {
    const createdRefs: string[] = [];
    const secretInstanceIds: string[] = [];
    const stagingVolumeName = `hp_bk_${note.jobId}`;
    let keepVolume = false;
    let leaveNoteSwitched = false;
    // The note was removed by this worker, so no ended note is written over it (#261).
    let noteGone = false;
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] =
      note.stage === "prepare" ? "interrupted" : "undo_incomplete";
    let t: ExecutorSiteType | null = null;
    // R79 (issue #243): `state: "succeeded"` on a `switched` note says the gate came off and only the clean-up is left.
    const gateOff = isGateOffNote(note);
    // A retry that does not succeed: with the gate off the restore stays succeeded, whatever the retry ended with, and
    // the note stays to be tried again at the next start (exit 96 included: the files and the database are switched,
    // only the site's maintenance file could not be removed); otherwise the gate may still be on and the restore is
    // undo_incomplete.
    const retryCannotRun = (exitCode?: number): void => {
      if (gateOff) {
        leaveNoteSwitched = true;
        finalState = "succeeded";
        finalFailure = null;
        this.logRunnerError("restore_cleanup_retry_failed", {
          jobId: note.jobId,
          ...(exitCode === undefined ? {} : { exitCode }),
        });
        return;
      }
      keepVolume = true;
      finalState = "failed";
      finalFailure = "undo_incomplete";
    };

    try {
      if (note.siteDeleted === true) {
        // The site and its volumes are gone, so nothing but the schemas is left to drop: no gate, no finish, no volume.
        // The restore keeps the outcome its note already says; the note goes only when the drop exits 0 (#261).
        finalState = note.state === "succeeded" ? "succeeded" : "failed";
        finalFailure = note.failure ?? null;
        const dropped = await this.dropRestoreSchemas(note);
        if (dropped.ok) {
          noteGone = await unlink(this.notePathForJob(note.jobId)).then(
            () => true,
            (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
          );
        }
        if (!noteGone) {
          leaveNoteSwitched = true;
          this.logRunnerError("restore_cleanup_retry_failed", {
            jobId: note.jobId,
            ...(dropped.exitCode === undefined ? {} : { exitCode: dropped.exitCode }),
          });
        }
        return;
      }
      t = this.resolveSiteType((note.siteType ?? LEGACY_SITE_TYPE) as SiteTypeKey);
      const noDb = t.def.database === null;
      if (note.stage === "prepare") {
        // A type with a database also needs the files image: its gate step removes the restore dir.
        if (
          (await this.tryEnsureImage(t.restore.filesImage)) === "ok" &&
          (noDb || (await this.tryEnsureImage(SHARED_MARIADB_IMAGE)) === "ok")
        ) {
          const dbSecret = noDb
            ? null
            : await this.writeDbSecrets(`job_bk_db_${note.jobId}`, secretInstanceIds);
          if (noDb || dbSecret) {
            await this.runPreSwitchUndoDb(
              t,
              {
                jobId: note.jobId,
                siteId: note.siteId,
                serviceInstanceId: note.serviceInstanceId,
                stagingVolumeName,
              },
              dbSecret,
              createdRefs,
            );
          }
        }
        finalState = "failed";
        finalFailure = "interrupted";
      } else if (note.stage === "switch") {
        const imagesReady =
          (await this.tryEnsureImage(t.restore.filesImage)) === "ok" &&
          (noDb || (await this.tryEnsureImage(SHARED_MARIADB_IMAGE)) === "ok");
        const dbSecret = imagesReady && !noDb
          ? await this.writeDbSecrets(`job_bk_db_${note.jobId}`, secretInstanceIds)
          : null;
        if (!imagesReady || (!noDb && !dbSecret)) {
          keepVolume = true;
          finalState = "failed";
          finalFailure = "undo_incomplete";
        } else {
          const undoOutcome = await this.runSwitchUndoSequence(
            t,
            {
              jobId: note.jobId,
              siteId: note.siteId,
              serviceInstanceId: note.serviceInstanceId,
              stagingVolumeName,
            },
            dbSecret,
            createdRefs,
          );
          keepVolume = undoOutcome === "undo_incomplete";
          finalState = "failed";
          finalFailure = undoOutcome;
        }
      } else if (note.stage === "switched") {
        const dbReady = (await this.tryEnsureImage(noDb ? t.restore.filesImage : SHARED_MARIADB_IMAGE)) === "ok";
        const dbSecret = dbReady && !noDb
          ? await this.writeDbSecrets(`job_bk_db_${note.jobId}`, secretInstanceIds)
          : null;
        if (!dbReady || (!noDb && !dbSecret)) {
          retryCannotRun();
        } else {
          // With the gate off the site's maintenance file is no longer this job's (a later restore may hold it, #260).
          const finishOutcome = await this.tryRunContainer(
            this.restoreFinishSpec(t, note, dbSecret, gateOff ? "cleanup" : "finish"),
            createdRefs,
            BACKUP_RESTORE_FINISH_TIMEOUT_MS,
          );
          if (finishOutcome.kind !== "exited") {
            retryCannotRun();
          } else {
            const finishProblem = classifyRestoreFinishExitCode(finishOutcome.exitCode);
            if (finishProblem !== null && gateOff) {
              retryCannotRun(finishOutcome.exitCode);
            } else if (finishProblem !== null) {
              keepVolume = true;
              finalState = "failed";
              finalFailure = finishProblem;
            } else {
              if (finishOutcome.exitCode !== 0) {
                leaveNoteSwitched = true;
                await this.markRestoreGateOff(note);
              }
              finalState = "succeeded";
              finalFailure = null;
              // A later restore's leftovers are theirs to clean up, and a retry runs long after the restore ended.
              if (!gateOff) await this.cleanupSameSiteUndoIncomplete(note.siteId, note.jobId, dbSecret, entry);
            }
          }
        }
      }
    } catch {
      if (note.siteDeleted === true) {
        // Whatever threw, the note stays as it is for the next start.
        leaveNoteSwitched = true;
      } else if (note.stage === "prepare") {
        finalState = "failed";
        finalFailure = "interrupted";
      } else if (gateOff) {
        // A retry that threw leaves a restore the finish already settled as it is.
        if (finalState !== "succeeded") retryCannotRun();
      } else {
        keepVolume = true;
        finalState = "failed";
        finalFailure = "undo_incomplete";
      }
    } finally {
      const removeCreated =
        note.createdVolume === true &&
        finalState === "failed" &&
        finalFailure !== "undo_incomplete" &&
        !keepVolume;
      const ended = this.endedRestoreNote(note, finalState, finalFailure);
      const noteSettled = leaveNoteSwitched || noteGone || (await this.writeEndedRestoreNote(ended));
      await this.cleanupContainersAndSecrets(
        createdRefs,
        keepVolume ? null : stagingVolumeName,
        secretInstanceIds,
      );
      // An unknown type names no volume, so a created one stays.
      if (removeCreated && noteSettled && t !== null) await this.removeCreatedVolume(ended, t);
      this.settlingJobIds.delete(note.jobId);
      const pending = (this.siteSettlePendingCount.get(note.siteId) ?? 1) - 1;
      if (pending <= 0) {
        this.siteSettlePendingCount.delete(note.siteId);
        this.activeSiteIds.delete(note.siteId);
      } else {
        this.siteSettlePendingCount.set(note.siteId, pending);
      }
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, finalState, finalFailure, null);
    }
  }

  private createRunningEntry(jobId: string): JobRecord {
    const initial: BackupJobStatus = {
      jobId,
      state: "running",
      failure: null,
      snapshot: null,
    };
    this.nextSeq += 1;
    const entry: JobRecord = { status: initial, settledAtMs: null, seq: this.nextSeq };
    this.jobs.set(jobId, entry);
    return entry;
  }

  private async handleSettleRequest(jobId: string): Promise<BackupJobStatus> {
    this.evictJobs();
    if (this.settlingJobIds.has(jobId)) {
      const active = this.jobs.get(jobId);
      return active
        ? cloneJobStatus(active.status)
        : { jobId, state: "running", failure: null, snapshot: null };
    }
    const existing = this.jobs.get(jobId);
    if (existing?.status.state === "running") {
      return cloneJobStatus(existing.status);
    }

    let note: RestoreNote | null;
    try {
      note = await readRestoreNote(this.restoresDir, jobId);
    } catch (err) {
      this.logRunnerError("restore_note_unreadable", {
        jobId,
        code: (err as { code?: string } | null)?.code ?? "VALIDATION_ERROR",
      });
      return { jobId, state: "unknown", failure: null, snapshot: null };
    }
    if (!note) {
      // R125: a job whose ended note could not be written still tells its result while in memory.
      return existing ? cloneJobStatus(existing.status) : { jobId, state: "unknown", failure: null, snapshot: null };
    }
    if (note.stage === "ended") {
      const status: BackupJobStatus = {
        jobId: note.jobId,
        state: note.state!,
        failure: note.failure ?? null,
        snapshot: null,
      };
      if (!this.jobs.has(note.jobId)) {
        const endedMs = Date.parse(note.endedAt ?? "");
        const isUndoIncomplete = note.state === "failed" && note.failure === "undo_incomplete";
        if (isUndoIncomplete || (Number.isFinite(endedMs) && this.nowMs() - endedMs <= BACKUP_STATUS_TTL_MS)) {
          this.nextSeq += 1;
          this.jobs.set(note.jobId, {
            status,
            settledAtMs: Number.isFinite(endedMs) ? endedMs : this.nowMs(),
            seq: this.nextSeq,
          });
        }
      }
      return cloneJobStatus(status);
    }
    // R79: the restore succeeded and only the clean-up is left. The executor's start repeats it; a settle that
    // started it again would answer running until the API gives up (issue #237). The note says so too once the gate
    // came off, which covers a record that is gone (issue #243).
    if (note.stage === "switched" && (existing?.status.state === "succeeded" || note.state === "succeeded")) {
      return existing?.status.state === "succeeded"
        ? cloneJobStatus(existing.status)
        : { jobId: note.jobId, state: "succeeded", failure: null, snapshot: null };
    }

    if (this.activeSiteIds.has(note.siteId) || this.activeJobCount >= BACKUP_MAX_RUNNING_JOBS) {
      throw new ExecutorCodedError(
        "Another backup job is already in progress",
        "RESOURCE_LOCKED",
      );
    }

    this.settlingJobIds.add(note.jobId);
    this.siteSettlePendingCount.set(
      note.siteId,
      (this.siteSettlePendingCount.get(note.siteId) ?? 0) + 1,
    );
    this.activeSiteIds.add(note.siteId);
    this.activeJobCount += 1;
    const entry = this.createRunningEntry(note.jobId);
    void this.runSettleWorker(note, entry);
    return cloneJobStatus(entry.status);
  }

  private archivePaths(jobId: string): { readonly zipPath: string; readonly tarPath: string; readonly partPath: string } {
    return {
      zipPath: assertContainedPath(this.archivesDir, path.join(this.archivesDir, `${jobId}.zip`)),
      tarPath: assertContainedPath(this.archivesDir, path.join(this.archivesDir, `${jobId}.tar`)),
      partPath: assertContainedPath(this.archivesDir, path.join(this.archivesDir, `${jobId}.part`)),
    };
  }

  /** Takes the archive of an owner out of the registry, when it has one, and returns its job id for the caller to delete. */
  private detachArchiveRecord(owner: string): string | null {
    const oldJobId = this.archiveByOwner.get(owner);
    if (!oldJobId) return null;
    this.archiveByOwner.delete(owner);
    const oldRecord = this.readyArchives.get(oldJobId);
    if (oldRecord) {
      if (oldRecord.timer !== null) clearTimeout(oldRecord.timer);
      this.readyArchives.delete(oldJobId);
    }
    return oldJobId;
  }

  private async removeArchiveFiles(jobId: string): Promise<void> {
    const { zipPath, tarPath, partPath } = this.archivePaths(jobId);
    await unlink(partPath).catch(() => undefined);
    await unlink(zipPath).catch(() => undefined);
    await unlink(tarPath).catch(() => undefined);
  }

  private async expireReadyArchive(jobId: string): Promise<void> {
    const rec = this.readyArchives.get(jobId);
    if (!rec) {
      await this.pendingArchiveDeletes.get(jobId);
      return;
    }
    if (rec.timer !== null) clearTimeout(rec.timer);
    this.readyArchives.delete(jobId);
    if (this.archiveByOwner.get(rec.owner) === jobId) {
      this.archiveByOwner.delete(rec.owner);
    }
    const delPromise = this.removeArchiveFiles(jobId).finally(() => {
      if (this.pendingArchiveDeletes.get(jobId) === delPromise) {
        this.pendingArchiveDeletes.delete(jobId);
      }
    });
    this.pendingArchiveDeletes.set(jobId, delPromise);
    await delPromise;
  }

  private startArchiveJob(
    req: ArchiveBackupRequest,
    backupKeyOverride?: string,
  ): BackupJobStatus {
    this.evictJobs();
    const existing = this.jobs.get(req.jobId);
    if (existing) {
      return cloneJobStatus(existing.status);
    }
    if (this.activeSiteIds.has(req.siteId) || this.activeJobCount >= BACKUP_MAX_RUNNING_JOBS) {
      throw new ExecutorCodedError(
        "Another backup job is already in progress",
        "RESOURCE_LOCKED",
      );
    }

    const evictedJobId = this.detachArchiveRecord(req.siteId);
    this.activeSiteIds.add(req.siteId);
    this.activeArchiveJobIds.add(req.jobId);
    this.activeJobCount += 1;
    const entry = this.createRunningEntry(req.jobId);
    void this.runArchiveJob(req, entry, evictedJobId, backupKeyOverride);
    return cloneJobStatus(entry.status);
  }

  private async runArchiveJob(
    req: ArchiveBackupRequest,
    entry: JobRecord,
    evictedArchiveJobId: string | null,
    backupKeyOverride?: string,
  ): Promise<void> {
    const createdRefs: string[] = [];
    const secretInstanceIds: string[] = [];
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] = "other";
    let finalArchive: BackupJobStatus["archive"] | undefined;

    try {
      await this.ensureBackupWorkDirs();
      if (evictedArchiveJobId !== null) {
        await this.removeArchiveFiles(evictedArchiveJobId);
      }
      await this.removeArchiveFiles(req.jobId);

      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) {
        finalFailure = "key_file_missing";
        return;
      }

      const scope: BackupResticRepoKind = {
        kind: "site",
        siteId: req.siteId,
        ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
      };
      const prepared = await this.prepareRepository(req.target, scope, "archive", 0);
      if (!prepared.ok) {
        finalFailure = prepared.problem;
        return;
      }
      const { repo } = prepared;

      if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") {
        finalFailure = "tool_unavailable";
        return;
      }
      await this.ensureNetworkFor(repo);

      const resticSecret = await this.writeResticSecrets(
        `job_bk_${req.jobId}`,
        req.target,
        backupKey,
        secretInstanceIds,
      );

      const zipSpec = buildArchiveContainerPayload({
        jobId: req.jobId,
        siteId: req.siteId,
        snapshotId: req.snapshotId,
        repo,
        executorUser: this.deps.executorUser,
        archivesHostDir: this.archivesDir,
        secretBinds: resticSecret.secretBinds,
        secretFileEnv: resticSecret.secretFileEnv,
      });
      const outcome = await this.tryRunContainer(
        zipSpec,
        createdRefs,
        BACKUP_ARCHIVE_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (outcome.kind === "not_found") {
        finalFailure = "tool_unavailable";
        return;
      }
      if (outcome.kind === "error") {
        finalFailure = "other";
        return;
      }
      if (outcome.exitCode !== 0) {
        finalFailure =
          (repo.kind === "local" && outcome.exitCode === 1
            ? classifyResticExitCode(1, outcome.stderr, "local")
            : classifyArchiveExitCode(outcome.exitCode, outcome.stderr)) ?? "other";
        return;
      }

      const { zipPath, partPath } = this.archivePaths(req.jobId);
      await unlink(partPath).catch(() => undefined);
      const st = await lstat(zipPath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        finalFailure = "other";
        return;
      }

      const readyAtMs = this.nowMs();
      const expiresAtMs = readyAtMs + BACKUP_ARCHIVE_TTL_MS;
      const timer = setTimeout(() => {
        void this.expireReadyArchive(req.jobId);
      }, BACKUP_ARCHIVE_TTL_MS);
      timer.unref?.();

      const prevForSite = this.detachArchiveRecord(req.siteId);
      if (prevForSite !== null) {
        await this.removeArchiveFiles(prevForSite);
      }

      this.readyArchives.set(req.jobId, {
        jobId: req.jobId,
        owner: req.siteId,
        ext: "zip",
        sizeBytes: st.size,
        readyAtMs,
        expiresAtMs,
        timer,
      });
      this.archiveByOwner.set(req.siteId, req.jobId);
      finalState = "succeeded";
      finalFailure = null;
      finalArchive = {
        sizeBytes: st.size,
        readyAt: new Date(readyAtMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    } catch {
      finalState = "failed";
      finalFailure = "other";
      finalArchive = undefined;
    } finally {
      if (finalState === "failed") {
        await this.removeArchiveFiles(req.jobId).catch(() => undefined);
      }
      await this.cleanupContainersAndSecrets(createdRefs, null, secretInstanceIds);
      this.activeArchiveJobIds.delete(req.jobId);
      this.activeSiteIds.delete(req.siteId);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, finalState, finalFailure, null, finalArchive);
    }
  }

  private async readArchiveChunk(
    jobId: string,
    offset: number,
    length: number,
  ): Promise<BackupsResultByAction["readArchive"]> {
    if (this.activeArchiveJobIds.has(jobId)) {
      throw new ExecutorCodedError("archive_preparing", "RESOURCE_LOCKED");
    }
    const rec = this.readyArchives.get(jobId);
    if (!rec) {
      await this.pendingArchiveDeletes.get(jobId);
      throw new ExecutorCodedError("archive_gone", "NOT_FOUND");
    }
    if (this.nowMs() >= rec.expiresAtMs) {
      await this.expireReadyArchive(jobId);
      throw new ExecutorCodedError("archive_gone", "NOT_FOUND");
    }

    const archivePath = rec.ext === "tar" ? this.archivePaths(jobId).tarPath : this.archivePaths(jobId).zipPath;
    const st = await lstat(archivePath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      await this.expireReadyArchive(jobId);
      throw new ExecutorCodedError("archive_gone", "NOT_FOUND");
    }

    let fh;
    try {
      fh = await open(archivePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch {
      await this.expireReadyArchive(jobId);
      throw new ExecutorCodedError("archive_gone", "NOT_FOUND");
    }

    try {
      const fileStat = await fh.stat();
      const size = fileStat.size;
      if (offset >= size) {
        return { dataBase64: "", size, eof: true };
      }
      const targetLen = Math.min(Math.min(length, SITE_FILE_CHUNK_BYTES), size - offset);
      const buf = Buffer.allocUnsafe(targetLen);
      let totalRead = 0;
      while (totalRead < targetLen) {
        const res = await fh.read(buf, totalRead, targetLen - totalRead, offset + totalRead);
        if (res.bytesRead === 0) break;
        totalRead += res.bytesRead;
      }
      return {
        dataBase64: buf.subarray(0, totalRead).toString("base64"),
        size,
        eof: offset + totalRead >= size,
      };
    } finally {
      await fh.close();
    }
  }

  private async discardReadyArchive(jobId: string): Promise<BackupsResultByAction["discardArchive"]> {
    const rec = this.readyArchives.get(jobId);
    if (!rec) {
      return { discarded: false };
    }
    const expired = this.nowMs() >= rec.expiresAtMs;
    await this.expireReadyArchive(jobId);
    return { discarded: !expired };
  }

  /** Every container carrying the label, stopped ones included. */
  private async listLabelledContainers(label: string, what: string): Promise<unknown[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
    const listed = await this.callDocker("GET", `/containers/json?all=true&filters=${filters}`);
    const containers = listed.statusCode === 200 ? parseDockerJson(listed.body) : null;
    if (!Array.isArray(containers)) {
      throw new ExecutorCodedError(`Docker could not list ${what}`, "DOCKER_ENGINE_UNAVAILABLE");
    }
    return containers;
  }

  /** Check ownership, mounts and the full set of running components against the opted-in plan. */
  private async assertAppStackCopySafe(
    stackId: string,
    organizationId: string,
    volumeKeys: readonly string[],
    livePlan?: ApprovedStackPlan,
  ): Promise<void> {
    const plan = livePlan ? assertExecutableAppStackPlan(livePlan) : null;
    if (plan && (plan.stackId !== stackId || plan.organizationId !== organizationId || !appStackCanCopyLive(plan, volumeKeys))) {
      throw new ExecutorCodedError("Invalid live backup scope", "HOST_POLICY_DENIED");
    }
    const seen = new Set<string>();
    const containers = await this.listLabelledContainers(`${APP_STACK_LABELS.stackId}=${stackId}`, "the containers of the application");
    for (const raw of containers) {
      const view = (raw ?? {}) as { readonly Labels?: Record<string, string> | null; readonly State?: unknown };
      if (!isOwnAppStackResource(view.Labels ?? undefined, stackId, organizationId)) {
        throw new ExecutorCodedError("A container carries the id of this application without being its own", "HOST_POLICY_DENIED");
      }
      if (!plan) {
        if (typeof view.State !== "string" || !APP_STACK_REST_STATES.has(view.State)) {
          throw new ExecutorCodedError("The application is running", "RESOURCE_LOCKED");
        }
        continue;
      }
      const labels = view.Labels ?? {};
      const key = labels[APP_STACK_LABELS.component];
      const component = plan.components.find((c) => c.key === key);
      const actual = raw as { Names?: string[]; Mounts?: { Type?: string; Name?: string; Destination?: string; RW?: boolean }[] };
      if (!key || !component || seen.has(key) || labels[APP_STACK_LABELS.role] !== APP_STACK_COMPONENT_ROLE ||
          view.State !== "running" || !appStackContainerIsCurrent(labels, plan, key) ||
          !actual.Names?.includes(`/${appStackContainerName(stackId, key)}`) ||
          !component.volumes.every((mount) => actual.Mounts?.some((m) =>
            m.Type === "volume" && m.Name === appStackVolumeName(stackId, mount.volumeKey) &&
            m.Destination === mount.containerPath && m.RW === !mount.readOnly))) {
        throw new ExecutorCodedError("The application does not match the live backup plan", "HOST_POLICY_DENIED");
      }
      seen.add(key);
    }
    if (plan && seen.size !== plan.components.length) {
      throw new ExecutorCodedError("A live component is missing", "HOST_POLICY_DENIED");
    }
    // A stopped job container writes nothing and does not block: the clean-up at the next executor start removes it.
    if (await appStackBackupJobAwake((method, endpointPath) => this.callDocker(method, endpointPath), stackId)) {
      throw new ExecutorCodedError("An earlier backup job of the application is still running", "RESOURCE_LOCKED");
    }
    for (const volumeKey of volumeKeys) {
      const name = appStackVolumeName(stackId, volumeKey);
      const found = await this.callDocker("GET", `/volumes/${encodeURIComponent(name)}`);
      if (found.statusCode === 404) {
        throw new ExecutorCodedError("A volume of the application is missing", "NOT_FOUND");
      }
      const view = found.statusCode === 200 ? parseDockerJson(found.body) : null;
      if (view === null || typeof view !== "object" || Array.isArray(view)) {
        throw new ExecutorCodedError("Docker could not read a volume of the application", "DOCKER_ENGINE_UNAVAILABLE");
      }
      const volume = view as {
        readonly Name?: unknown;
        readonly Driver?: unknown;
        readonly Labels?: Record<string, string> | null;
        readonly Options?: Record<string, string> | null;
      };
      const own =
        isOwnAppStackResource(volume.Labels ?? undefined, stackId, organizationId) &&
        volume.Labels?.[APP_STACK_LABELS.volumeKey] === volumeKey &&
        volume.Name === name &&
        volume.Driver === "local" &&
        Object.keys(volume.Options ?? {}).length === 0;
      if (!own) {
        throw new ExecutorCodedError("A volume with the name of this application is not its own", "HOST_POLICY_DENIED");
      }
    }
  }

  /**
   * A write-back (`<op>-apply`) needs a good safety copy of the same application's data, every volume it writes
   * included, taken by this process under the same operation: `<op>` or `<op>-t2`, one is enough (HARNESS.md,
   * ADR-0038 K5). Only the in-memory record of the copy job proves it, so after an executor restart the write-back is
   * refused. A snapshot tag in the repository would outlive a restart, but the safety copy may sit on the other
   * destination, which the request does not name.
   */
  private assertAppStackSafetyCopy(req: AppStackRestoreRequest): void {
    const op = req.jobId.slice(0, -"-apply".length);
    const saved = [op, `${op}-t2`].some((jobId) => {
      const copy = this.jobs.get(jobId);
      return (
        copy?.copyOf?.stackId === req.stackId &&
        req.volumeKeys.every((key) => copy.copyOf?.volumeKeys.includes(key) === true) &&
        copy.status.state === "succeeded" &&
        copy.status.snapshot !== null
      );
    });
    if (!saved) {
      throw new ExecutorCodedError("No good safety copy of this application's data was taken first", "VALIDATION_ERROR");
    }
  }

  /** The repository of an application, ready for a job: key, destination, tool, network and the secret files. */
  private async openAppStackRepository(
    req: { readonly jobId: string; readonly stackId: string; readonly target: BackupRepositoryTarget },
    intent: "backup" | "forget" | "restore" | "archive",
    ctx: AppStackJobContext,
    backupKeyOverride?: string,
    repoKeyScope?: BackupRepoKeyScope,
  ): Promise<
    | { readonly ok: true; readonly repo: ResolvedBackupRepository; readonly secrets: SecretMounts }
    | { readonly ok: false; readonly failure: BackupFailureClass }
  > {
    const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
    if (backupKey === null) return { ok: false, failure: "key_file_missing" };
    const scope: BackupResticRepoKind = {
      kind: "stack",
      stackId: req.stackId,
      ...(repoKeyScope ? { keyScope: repoKeyScope } : {}),
    };
    let prepared: PreparedRepository;
    if ((intent === "restore" || intent === "archive") && isLocalBackupTarget(req.target)) {
      // A restore or an archive only reads the repository: the local directory is mounted read-only.
      const guarded = await guardLocalTarget(this.localGuardDeps(), {
        targetId: req.target.targetId,
        scope,
        intent,
        requiredExtraBytes: 0,
      });
      prepared = guarded.ok
        ? {
            ok: true,
            repo: resolveBackupRepository(req.target, scope, {
              backupNetworkName: this.deps.backupNetworkName,
              local: guarded.repo,
              readOnly: true,
            }),
            local: guarded.repo,
          }
        : { ok: false, problem: guarded.problem };
    } else {
      prepared = await this.prepareRepository(req.target, scope, intent, 0);
    }
    if (!prepared.ok) return { ok: false, failure: prepared.problem };
    if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") return { ok: false, failure: "tool_unavailable" };
    await this.ensureNetworkFor(prepared.repo);
    const secrets = await this.writeResticSecrets(`job_bk_${req.jobId}`, req.target, backupKey, ctx.secretIds);
    return { ok: true, repo: prepared.repo, secrets };
  }

  /** Runs one job of an application: whatever happens, containers and secret files go and the lane is released. */
  private async runAppStackJob(
    stackId: string,
    entry: JobRecord,
    body: (ctx: AppStackJobContext) => Promise<AppStackJobOutcome>,
    onEnd?: (outcome: AppStackJobOutcome) => Promise<void>,
  ): Promise<void> {
    const ctx: AppStackJobContext = { createdRefs: [], secretIds: [], stages: new Map() };
    let outcome = appStackJobFailed("other");
    try {
      outcome = await body(ctx);
    } catch {
      outcome = appStackJobFailed("other");
    } finally {
      await this.cleanupContainersAndSecrets(ctx.createdRefs, null, ctx.secretIds);
      for (const suffix of ctx.stages.values()) {
        await this.deps.request("DELETE", `/volumes/${appDatabaseStageName(suffix)}`).catch(() => undefined);
      }
      // Written before the status settles, so a poll that sees the end of the job finds its note.
      await onEnd?.(outcome).catch((err: unknown) => {
        this.logRunnerError("app_restore_note_write_failed", {
          code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
        });
      });
      this.activeSiteIds.delete(appStackBackupLane(stackId));
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      // Settle only after cleanup and locks are released so status polls never observe pre-release state.
      this.settleEntry(entry, outcome.state, outcome.failure, outcome.snapshot, outcome.archive);
      if (outcome.wroteNothing) entry.status.wroteNothing = true;
    }
  }

  /** Allocate fresh, uniquely labelled staging, then prepare a physical copy offline. */
  private async stageAppDatabase(plan: ApprovedStackPlan, jobId: string, key: string, ctx: AppStackJobContext): Promise<BackupFailureClass | null> {
    const suffix = randomBytes(16).toString("hex");
    const name = appDatabaseStageName(suffix);
    const labels = {
      "io.hostingpanel.managed": "true",
      "io.hostingpanel.role": BACKUP_STAGING_VOLUME_ROLE,
      "io.hostingpanel.job_id": jobId,
      "io.hostingpanel.app_backup_of": plan.stackId,
    };
    const made = await this.callDocker("POST", "/volumes/create", { Name: name, Driver: "local", Labels: labels });
    const volume = parseDockerJson(made.body) as {
      Name?: string;
      Driver?: string;
      Options?: Record<string, unknown> | null;
      Labels?: Record<string, string>;
    } | null;
    if (made.statusCode !== 201 || volume?.Name !== name || volume.Driver !== "local" ||
        Object.keys(volume.Options ?? {}).length || !Object.entries(labels).every(([k, v]) => volume.Labels?.[k] === v)) {
      return "other";
    }
    ctx.stages.set(key, suffix);
    for (const phase of ["backup", "prepare"] as const) {
      const job = buildAppMariaBackupJob(plan, jobId, key, suffix, phase);
      const result = await this.runContainer(job, ctx.createdRefs, BACKUP_DUMP_TIMEOUT_MS);
      if (result.kind === "not_found") return "tool_unavailable";
      const problem = classifyDumpExitCode(result.exitCode);
      if (problem) return problem;
    }
    return null;
  }

  private async openStagedStack(req: AppStackBackupRequest, ctx: AppStackJobContext, override?: string) {
    const key = await this.resolveJobBackupKey(override);
    if (!key) return { ok: false, failure: "key_file_missing" } as const;
    const stage = await this.prepareCloudStage(req);
    if (!stage.ok) return { ok: false, failure: stage.problem } as const;
    if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") return { ok: false, failure: "tool_unavailable" } as const;
    const secrets = await this.writeResticSecrets(`job_bk_${req.jobId}`, req.target, key, ctx.secretIds, true);
    return { ok: true, repo: stage.repo, secrets } as const;
  }

  /** One snapshot holding every asked volume of an application, each under `/data/<volumeKey>`. */
  private runAppStackBackupJob(
    req: AppStackBackupRequest,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    return this.runAppStackJob(req.stackId, entry, async (ctx) => {
      const opened = req.transfer
        ? await this.openStagedStack(req, ctx, backupKeyOverride)
        : await this.openAppStackRepository(req, "backup", ctx, backupKeyOverride, req.repoKeyScope);
      if (!opened.ok) return appStackJobFailed(opened.failure);
      const { repo } = opened;
      const base = { jobId: req.jobId, stackId: req.stackId, repo, ...opened.secrets };

      const repoOutcome = await this.runContainer(
        buildAppStackRepoContainerPayload({ ...base, init: true }),
        ctx.createdRefs,
        BACKUP_REPO_STEP_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (repoOutcome.kind === "not_found") return appStackJobFailed("tool_unavailable");
      const repoProblem = classifyResticExitCode(repoOutcome.exitCode, repoOutcome.stderr, repo.kind);
      if (repoProblem !== null) return appStackJobFailed(repoProblem);

      if (req.livePlan) {
        for (const volume of req.livePlan.volumes) {
          if (volume.backup !== "mariadb") continue;
          const problem = await this.stageAppDatabase(req.livePlan, req.jobId, volume.key, ctx);
          if (problem) return appStackJobFailed(problem);
        }
      }
      const copy = await this.runContainer(
        buildAppStackBackupCopyContainerPayload({ ...base, volumeKeys: req.volumeKeys, stages: ctx.stages }),
        ctx.createdRefs,
        BACKUP_UPLOAD_TIMEOUT_MS,
        { captureStdout: true, captureStderr: true },
      );
      if (copy.kind === "not_found") return appStackJobFailed("tool_unavailable");
      if (copy.exitCode === 0) {
        const summary = parseResticSummary(copy.stdout);
        return summary === null ? appStackJobFailed("other") : { state: "succeeded", failure: null, snapshot: summary };
      }
      if (copy.exitCode === 3) {
        const partial = parseResticSummary(copy.stdout);
        if (partial !== null) {
          try {
            await this.runContainer(
              buildAppStackPartialSnapshotDropContainerPayload({ ...base, snapshotId: partial.snapshotId }),
              ctx.createdRefs,
              BACKUP_REPO_STEP_TIMEOUT_MS,
            );
          } catch {
            // Partial snapshot forget is best-effort before reporting files_unreadable.
          }
        }
        return appStackJobFailed("files_unreadable");
      }
      return appStackJobFailed(classifyResticExitCode(copy.exitCode, copy.stderr, repo.kind) ?? "other");
    });
  }

  /**
   * Writes the asked volumes back from one snapshot, one container per volume, in the order asked. It stops at the
   * first volume that fails: the caller leaves the application stopped, since some volumes are already changed. The
   * failure carries the mark "wrote nothing" only where no volume can have been touched: while the repository is
   * opened, and for the first volume when the container never existed or restic could not open the repository.
   *
   * A request may carry a second source, the same backup on another destination. It runs in this same job, once,
   * only after the first source failed with the mark, and its end is the end of the job: the mark then stays only
   * when the second source carries it too (ADR-0038 K5).
   */
  private runAppStackRestoreJob(
    req: AppStackRestoreRequest,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    const restoreFrom = async (
      ctx: AppStackJobContext,
      source: {
        readonly snapshotId: string;
        readonly target: BackupRepositoryTarget;
        readonly backupKeyOverride?: string;
        readonly repoKeyScope?: BackupRepoKeyScope;
      },
    ): Promise<AppStackJobOutcome> => {
      // No container that mounts a volume exists before the repository is open: a failure there wrote nothing.
      const opened = await this.openAppStackRepository(
        { jobId: req.jobId, stackId: req.sourceStackId ?? req.stackId, target: source.target },
        "restore",
        ctx,
        source.backupKeyOverride,
        source.repoKeyScope,
      ).catch(
        () => null,
      );
      if (opened === null) return appStackRestoreUntouched("other");
      if (!opened.ok) return appStackRestoreUntouched(opened.failure);
      const { repo } = opened;
      for (const [index, volumeKey] of req.volumeKeys.entries()) {
        const outcome = await this.runContainer(
          buildAppStackRestoreContainerPayload({
            jobId: req.jobId,
            ...(req.sourceStackId ? { sourceStackId: req.sourceStackId } : {}),
            stackId: req.stackId,
            repo,
            ...opened.secrets,
            volumeKey,
            snapshotId: source.snapshotId,
          }),
          ctx.createdRefs,
          BACKUP_RESTORE_FETCH_TIMEOUT_MS,
          { captureStderr: true },
        );
        if (outcome.kind === "not_found") {
          // The engine did not create the container: nothing ran on the first volume.
          return index === 0 ? appStackRestoreUntouched("tool_unavailable") : appStackJobFailed("tool_unavailable");
        }
        if (outcome.exitCode !== 0) {
          const failure = classifyResticExitCode(outcome.exitCode, outcome.stderr, repo.kind) ?? "other";
          // Restic exits 12 (wrong password) and 10 (no repository) only while it opens the repository, before it restores.
          const notOpened = index === 0 && (outcome.exitCode === 12 || outcome.exitCode === 10);
          return notOpened ? appStackRestoreUntouched(failure) : appStackJobFailed(failure);
        }
      }
      return APP_STACK_JOB_DONE;
    };
    const body = async (ctx: AppStackJobContext): Promise<AppStackJobOutcome> => {
      const first = await restoreFrom(ctx, {
        snapshotId: req.snapshotId,
        target: req.target,
        ...(backupKeyOverride !== undefined ? { backupKeyOverride } : {}),
        ...(req.repoKeyScope !== undefined ? { repoKeyScope: req.repoKeyScope } : {}),
      });
      if (first.state === "succeeded" || first.wroteNothing !== true || req.fallback === undefined) return first;
      // The containers and secret files of the first source go before the second source reuses their names. What
      // could not be removed stays on the lists: the clean-up at the end of the job removes it again.
      const left = await this.cleanupContainersAndSecrets(ctx.createdRefs, null, ctx.secretIds);
      ctx.createdRefs.splice(0, ctx.createdRefs.length, ...left.containers);
      ctx.secretIds.splice(0, ctx.secretIds.length, ...left.secretIds);
      // A container still there keeps its name: the second source's container of that name would be refused, and the
      // job would end without the mark although nothing was written. The first source's end stands, mark included.
      if (left.containers.length > 0) return first;
      const fallbackKey =
        req.fallback.backupKeyOverride !== undefined
          ? validateBackupKeyOverride(req.fallback.backupKeyOverride)
          : undefined;
      return restoreFrom(ctx, {
        snapshotId: req.fallback.snapshotId,
        target: req.fallback.target,
        ...(fallbackKey !== undefined ? { backupKeyOverride: fallbackKey } : {}),
        ...(req.fallback.repoKeyScope !== undefined ? { repoKeyScope: req.fallback.repoKeyScope } : {}),
      });
    };
    // The end of a write-back is kept on disk: after a restart "unknown" then means the job never ended (ADR-0038 K6).
    return this.runAppStackJob(req.stackId, entry, body, (outcome) =>
      writeAppStackRestoreNote(this.appRestoresDir, {
        v: 1,
        jobId: req.jobId,
        stackId: req.stackId,
        state: outcome.state,
        failure: outcome.failure,
        ...(outcome.wroteNothing ? { wroteNothing: true as const } : {}),
        endedAt: new Date(this.nowMs()).toISOString(),
      }),
    );
  }

  /** Removes the listed snapshots from the repository of an application. */
  private runAppStackForgetJob(
    req: AppStackForgetRequest,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    return this.runAppStackJob(req.stackId, entry, async (ctx) => {
      const opened = await this.openAppStackRepository(req, "forget", ctx, backupKeyOverride, req.repoKeyScope);
      if (!opened.ok) return appStackJobFailed(opened.failure);
      const { repo } = opened;
      const base = { jobId: req.jobId, stackId: req.stackId, repo, ...opened.secrets };

      if (req.ownerObjects) {
        const spec = buildAppStackRepoContainerPayload({ ...base, init: false });
        const removed = await this.runContainer(forgetArchives(spec, req.ownerObjects, "tar"),
          ctx.createdRefs, BACKUP_FORGET_TIMEOUT_MS);
        return removed.kind !== "not_found" && removed.exitCode === 0 ? APP_STACK_JOB_DONE : appStackJobFailed("other");
      }
      const repoOutcome = await this.runContainer(
        buildAppStackRepoContainerPayload({ ...base, init: false }),
        ctx.createdRefs,
        BACKUP_REPO_STEP_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (repoOutcome.kind === "not_found") return appStackJobFailed("tool_unavailable");
      // A repository that does not exist holds no snapshot: nothing is left to remove.
      if (repoOutcome.exitCode === 10) return APP_STACK_JOB_DONE;
      const repoProblem = classifyResticExitCode(repoOutcome.exitCode, repoOutcome.stderr, repo.kind);
      if (repoProblem !== null) return appStackJobFailed(repoProblem);

      // A copy that never recorded its snapshot id is found by the tag of its job; nothing else selects a snapshot.
      const snapshotIds = [...new Set(req.snapshotIds ?? [])];
      for (const [index, copyJobId] of (req.jobIds ?? []).entries()) {
        const listing = await this.runContainer(
          buildAppStackJobSnapshotsContainerPayload({ ...base, copyJobId, index }),
          ctx.createdRefs,
          BACKUP_REPO_STEP_TIMEOUT_MS,
          { captureStderr: true, wholeStdoutUpTo: APP_STACK_SNAPSHOT_LISTING_MAX_BYTES },
        );
        if (listing.kind === "not_found") return appStackJobFailed("tool_unavailable");
        const listingProblem = classifyResticExitCode(listing.exitCode, listing.stderr, repo.kind);
        if (listingProblem !== null) return appStackJobFailed(listingProblem);
        const found = parseTaggedSnapshotIds(listing.stdout, copyJobId);
        if (found === null) return appStackJobFailed("other");
        for (const id of found) if (!snapshotIds.includes(id)) snapshotIds.push(id);
      }
      // No job made a snapshot: the copies were never written, and there is nothing to remove.
      if (snapshotIds.length === 0) return APP_STACK_JOB_DONE;
      // A removal takes a bounded list; a longer one fails whole, so the rows stay and no copy is reported removed.
      if (snapshotIds.length > APP_STACK_FORGET_MAX_SNAPSHOTS) return appStackJobFailed("other");

      const forget = await this.runContainer(
        buildAppStackForgetContainerPayload({ ...base, snapshotIds }),
        ctx.createdRefs,
        BACKUP_FORGET_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (forget.kind === "not_found") return appStackJobFailed("tool_unavailable");
      const forgetProblem = classifyResticExitCode(forget.exitCode, forget.stderr, repo.kind);
      return forgetProblem === null ? APP_STACK_JOB_DONE : appStackJobFailed(forgetProblem);
    });
  }

  /**
   * Streams the data folders of one snapshot into a tar on the archives folder (#61). The job reads the snapshot in the
   * repository and no volume of the application, so the application is neither looked at nor stopped; it holds the
   * lane of the application, and so no copy, restore or removal of it runs, until the tar is whole or the job failed.
   * One archive an application: the one before it goes when this one is accepted.
   */
  private runAppStackArchiveJob(
    req: AppStackArchiveRequest,
    entry: JobRecord,
    evictedArchiveJobId: string | null,
    backupKeyOverride?: string,
  ): Promise<void> {
    const lane = appStackBackupLane(req.stackId);
    return this.runAppStackJob(
      req.stackId,
      entry,
      async (ctx) => {
        await this.ensureBackupWorkDirs();
        if (evictedArchiveJobId !== null) await this.removeArchiveFiles(evictedArchiveJobId);
        await this.removeArchiveFiles(req.jobId);
        const opened = await this.openAppStackRepository(req, "archive", ctx, backupKeyOverride, req.repoKeyScope);
        if (!opened.ok) return appStackJobFailed(opened.failure);
        const { repo } = opened;
        const outcome = await this.runContainer(
          buildAppStackArchiveContainerPayload({
            jobId: req.jobId,
            stackId: req.stackId,
            repo,
            ...opened.secrets,
            snapshotId: req.snapshotId,
            executorUser: this.deps.executorUser,
            archivesHostDir: this.archivesDir,
          }),
          ctx.createdRefs,
          BACKUP_ARCHIVE_TIMEOUT_MS,
          { captureStderr: true },
        );
        if (outcome.kind === "not_found") return appStackJobFailed("tool_unavailable");
        if (outcome.exitCode !== 0) {
          return appStackJobFailed(
            (repo.kind === "local" && outcome.exitCode === 1
              ? classifyResticExitCode(1, outcome.stderr, "local")
              : classifyArchiveExitCode(outcome.exitCode, outcome.stderr)) ?? "other",
          );
        }
        const { tarPath, partPath } = this.archivePaths(req.jobId);
        await unlink(partPath).catch(() => undefined);
        const st = await lstat(tarPath).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) return appStackJobFailed("other");

        const readyAtMs = this.nowMs();
        const expiresAtMs = readyAtMs + BACKUP_ARCHIVE_TTL_MS;
        const timer = setTimeout(() => {
          void this.expireReadyArchive(req.jobId);
        }, BACKUP_ARCHIVE_TTL_MS);
        timer.unref?.();
        this.readyArchives.set(req.jobId, {
          jobId: req.jobId,
          owner: lane,
          ext: "tar",
          sizeBytes: st.size,
          readyAtMs,
          expiresAtMs,
          timer,
        });
        this.archiveByOwner.set(lane, req.jobId);
        return {
          ...APP_STACK_JOB_DONE,
          archive: {
            sizeBytes: st.size,
            readyAt: new Date(readyAtMs).toISOString(),
            expiresAt: new Date(expiresAtMs).toISOString(),
          },
        };
      },
      async (outcome) => {
        // Before the status settles: a poll that sees the end finds the archive, or no file of a failed one.
        this.activeArchiveJobIds.delete(req.jobId);
        if (outcome.state === "failed") await this.removeArchiveFiles(req.jobId).catch(() => undefined);
      },
    );
  }

  /**
   * The lane of an application, taken by the stack engine for a call that can make the application run or change it
   * (ADR-0038 K4): null while a copy, restore or removal job of the application holds the lane, from its acceptance to
   * the end of its clean-up. While the engine holds it, no job of the application is accepted. The release is idempotent.
   */
  public holdAppStackLane(stackId: string): (() => void) | null {
    const lane = appStackBackupLane(stackId);
    if (this.activeSiteIds.has(lane)) return null;
    this.activeSiteIds.add(lane);
    let held = true;
    return () => {
      if (held) this.activeSiteIds.delete(lane);
      held = false;
    };
  }

  /** Import only into an encrypted repository. Ordinary restore checks still apply afterwards. */
  private async importArchive(req: StartBackupRequest | AppStackBackupRequest, lane: string, entry: JobRecord, keyOverride?: string) {
    const refs: string[] = [];
    const ids: string[] = [];
    let failure: BackupJobStatus["failure"] = "other";
    let file: string | undefined;
    let volume: string | null = null;
    let snapshot: BackupJobStatus["snapshot"] = null;
    const jobId = req.jobId;
    try {
      if (!req.ownerImport) return;
      file = await this.uploads.claim(req.ownerImport, jobId);
      const key = await this.resolveJobBackupKey(keyOverride);
      if (!key || await this.tryEnsureImage(RESTIC_IMAGE) !== "ok") return;
      const stack = req.action === "stackStart";
      const labels = stack ? buildAppStackJobLabels(req.stackId, jobId) : buildJobLabels(req.siteId, jobId);
      const stage = buildBackupStagingVolumePayload({ jobId, siteId: stack ? req.stackId : req.siteId });
      if ((await this.callDocker("GET", "/volumes/" + stage.Name)).statusCode !== 404) return;
      if ((await this.callDocker("POST", "/volumes/create", stage)).statusCode !== 201) return;
      volume = stage.Name;
      const unpacked = await this.runContainer(unpackJob(jobId, file, volume, stack, labels), refs, BACKUP_DUMP_TIMEOUT_MS,
        { wholeStdoutUpTo: 64 });
      if (unpacked.kind !== "exited") return;
      if (unpacked.exitCode === 75) failure = "no_space";
      if (unpacked.exitCode !== 0) return;
      const bytes = Number(unpacked.stdout.trim()) * 1024;
      if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
      const prepared = req.transfer ? await this.prepareCloudStage(req, bytes)
        : await this.prepareRepository(req.target, cloudCaptureScope(req), "backup", bytes);
      if (!prepared.ok) { failure = prepared.problem; return; }
      const { repo } = prepared;
      await this.ensureNetworkFor(repo);
      const secrets = await this.writeResticSecrets("job_bk_" + jobId, req.target, key, ids, !!req.transfer);
      const base = { jobId, repo, ...secrets, init: true };
      const init = stack ? buildAppStackRepoContainerPayload({ ...base, stackId: req.stackId })
        : buildBackupRepoContainerPayload({ ...base, mode: "job", siteId: req.siteId });
      const opened = await this.runContainer(init, refs, BACKUP_REPO_STEP_TIMEOUT_MS);
      if (opened.kind !== "exited" || opened.exitCode !== 0) return;
      const root = stack ? "/data" : "/backup";
      const payload = buildResticBasePayload({
        repo, ...secrets, labels, user: "0:0", binds: [volume + ":" + root + ":ro"],
        cmd: [...repo.resticOptions, "backup", "-q", "--json", "--host", BACKUP_HOSTNAME, "--tag", jobId,
          ...(stack ? req.volumeKeys.map((key) => "/data/" + key) : [root])],
      });
      const host = { ...payload.HostConfig, CapAdd: ["DAC_READ_SEARCH"] };
      const result = await this.runContainer({ containerName: "hp_bk_" + jobId + "_import",
        payload: { ...payload, HostConfig: host } }, refs, BACKUP_UPLOAD_TIMEOUT_MS, { captureStdout: true });
      if (result.kind === "exited" && result.exitCode === 0) snapshot = parseResticSummary(result.stdout);
    } catch {
      snapshot = null;
    } finally {
      await this.cleanupContainersAndSecrets(refs, volume, ids);
      if (file) await unlink(file).catch(() => this.logRunnerError("archive_cleanup_failed", { jobId }));
      this.activeSiteIds.delete(lane);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, snapshot ? "succeeded" : "failed", snapshot ? null : failure, snapshot);
    }
  }

  /** Executes a validated backup, restore, settle, or archive IPC request. */
  public async run<R extends BackupsIpcRequest>(
    req: R,
    options?: BackupRunOptions,
  ): Promise<BackupsResultByAction[R["action"]]> {
    const parsed = BackupsIpcRequestSchema.safeParse(req);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "request"}: ${issue.code}`)
        .join("; ");
      throw new ExecutorCodedError(`Invalid backup request (${detail})`, "VALIDATION_ERROR");
    }

    const request = parsed.data;
    const rawOverride =
      options?.backupKeyOverride ??
      ("backupKeyOverride" in request ? request.backupKeyOverride : undefined);
    const backupKeyOverride =
      rawOverride !== undefined ? validateBackupKeyOverride(rawOverride) : undefined;
    if (request.action === "stackRestore" && request.fallback?.backupKeyOverride !== undefined) {
      validateBackupKeyOverride(request.fallback.backupKeyOverride);
    }
    if ("ownerImport" in request && request.ownerImport) {
      const lane = request.action === "stackStart" ? appStackBackupLane(request.stackId) : request.siteId;
      return this.startBackgroundJob(lane, request.jobId, (entry) =>
        this.importArchive(request, lane, entry, backupKeyOverride)) as BackupsResultByAction[R["action"]];
    }
    if ("transfer" in request && request.transfer?.action === "send") {
      const lane = "send:" + this.cloudStagePath(request);
      return this.startBackgroundJob(lane, request.jobId, (entry) =>
        this.sendCloudStage(request, lane, entry, backupKeyOverride),
      ) as BackupsResultByAction[R["action"]];
    }
    switch (request.action) {
      case "recoveryKit": {
        const backupKey = await this.readBackupKey();
        if (!this.deps.execTarget || !backupKey || await this.tryEnsureImage(RESTIC_IMAGE) !== "ok") {
          throw new ExecutorCodedError("Recovery kit unavailable", "HOST_POLICY_DENIED");
        }
        const id = "recovery_" + randomBytes(16).toString("hex");
        try {
          const { secretBinds } = await writeServiceSecrets(this.deps.secretsRootDir, id, {
            RECOVERY: JSON.stringify({ version: 1, backupKey, destinations: request.destinations }),
          });
          return await encryptRecoveryKey(this.deps.execTarget, secretBinds, request.password) as BackupsResultByAction[R["action"]];
        } finally {
          await purgeServiceSecrets(this.deps.secretsRootDir, id);
        }
      }
      case "archiveUpload":
        await this.ensureDir0700(path.join(this.backupWorkDir, "imports"));
        return await this.uploads.append(request) as BackupsResultByAction[R["action"]];
      case "ageChallenge": {
        const refs: string[] = [];
        try {
          if (await this.tryEnsureImage(RESTIC_IMAGE) === "ok") {
            const result = await this.runContainer(challengeJob(randomBytes(12).toString("hex"), request.recipient),
              refs, BACKUP_TEST_BUDGET_MS, { wholeStdoutUpTo: 4096 });
            if (result.kind !== "not_found" && result.exitCode === 0) {
              const digest = result.stdout.slice(0, 64);
              const challenge = result.stdout.slice(65);
              if (/^[0-9a-f]{64}$/.test(digest) && challenge.startsWith("-----BEGIN AGE ENCRYPTED FILE-----")) {
                return { digest, challenge } as BackupsResultByAction[R["action"]];
              }
            }
          }
          throw new ExecutorCodedError("Age challenge failed", "VALIDATION_ERROR");
        } finally {
          await this.cleanupContainersAndSecrets(refs, null, null);
        }
      }
      case "test":
      case "localInit":
        return (await this.executeTest(request, backupKeyOverride)) as BackupsResultByAction[R["action"]];
      case "start": {
        const t = this.resolveSiteType(request.siteType ?? LEGACY_SITE_TYPE);
        return this.startBackgroundJob(request.siteId, request.jobId, (entry) =>
          this.runBackupJob(request, t, entry, backupKeyOverride),
        ) as BackupsResultByAction[R["action"]];
      }
      case "forget":
        return this.startBackgroundJob(request.siteId, request.jobId, (entry) =>
          this.runForgetJob(request, entry, backupKeyOverride),
        ) as BackupsResultByAction[R["action"]];
      case "stackStart":
      case "stackRestore": {
        this.evictJobs();
        // A request sent twice answers with the job it already started, without checking the application again.
        const known = this.jobs.get(request.jobId);
        if (known) return cloneJobStatus(known.status) as BackupsResultByAction[R["action"]];
        // The lane is taken before the check: no start of the stack engine can come between the check and the job.
        const lane = appStackBackupLane(request.stackId);
        this.takeJobLane(lane);
        const checksStartedAtMs = this.nowMs();
        try {
          // Read before the first await: a file operation that began earlier is seen here, one that comes later finds
          // the lane taken (ADR-0045).
          if ((this.deps.appFiles?.active(request.stackId) ?? 0) > 0) {
            throw new ExecutorCodedError("A file operation of the application is running", "RESOURCE_LOCKED");
          }
          await this.deps.appFiles?.removeIdleHelpers(request.stackId);
          await this.assertAppStackCopySafe(request.stackId, request.organizationId, request.volumeKeys,
            request.action === "stackStart" ? request.livePlan : undefined);
          if (request.action === "stackRestore") this.assertAppStackSafetyCopy(request);
          // No job is recorded yet, so an API that stopped waiting reads `unknown` and closes the operation as
          // interrupted: the job must not start after that. The refusal gives the lane and the slot back (below), and
          // DOCKER_ENGINE_UNAVAILABLE is what the API reads as "nothing started": the operation fails, it is not parked.
          if (this.nowMs() - checksStartedAtMs > APP_STACK_START_CHECKS_BUDGET_MS) {
            throw new ExecutorCodedError("The checks before the job took too long, so it was not started", "DOCKER_ENGINE_UNAVAILABLE");
          }
        } catch (err) {
          this.activeSiteIds.delete(lane);
          this.activeJobCount = Math.max(0, this.activeJobCount - 1);
          throw err;
        }
        return this.launchJob(
          request.jobId,
          (entry) =>
            request.action === "stackStart"
              ? this.runAppStackBackupJob(request, entry, backupKeyOverride)
              : this.runAppStackRestoreJob(request, entry, backupKeyOverride),
          // A live copy can never stand in for the mandatory stopped safety copy.
          request.action === "stackStart" && !request.livePlan && !request.transfer && !request.ownerArchive ? { stackId: request.stackId, volumeKeys: [...request.volumeKeys] } : undefined,
        ) as BackupsResultByAction[R["action"]];
      }
      case "stackForget":
        return this.startBackgroundJob(appStackBackupLane(request.stackId), request.jobId, (entry) =>
          this.runAppStackForgetJob(request, entry, backupKeyOverride),
        ) as BackupsResultByAction[R["action"]];
      case "stackArchive": {
        this.evictJobs();
        const known = this.jobs.get(request.jobId);
        if (known) return cloneJobStatus(known.status) as BackupsResultByAction[R["action"]];
        const lane = appStackBackupLane(request.stackId);
        this.takeJobLane(lane);
        // One archive an application: the one before it is taken out of the registry now, and its files go with the job.
        const evictedJobId = this.detachArchiveRecord(lane);
        this.activeArchiveJobIds.add(request.jobId);
        return this.launchJob(request.jobId, (entry) =>
          this.runAppStackArchiveJob(request, entry, evictedJobId, backupKeyOverride),
        ) as BackupsResultByAction[R["action"]];
      }
      case "panelStart":
        return this.startBackgroundJob(PANEL_LANE, request.jobId, (entry) =>
          this.runPanelJob(request, entry, backupKeyOverride),
        ) as BackupsResultByAction[R["action"]];
      case "siteState":
        return (await this.readSiteState(
          request,
          this.resolveSiteType(request.siteType ?? LEGACY_SITE_TYPE),
        )) as BackupsResultByAction[R["action"]];
      case "siteIdle": {
        const { busy } = await this.readSiteHold(request.siteId);
        return { busy } as BackupsResultByAction[R["action"]];
      }
      case "restore": {
        const t = this.resolveSiteType(request.siteType ?? LEGACY_SITE_TYPE);
        this.evictJobs();
        if (!this.jobs.has(request.jobId)) {
          const recovered = await this.readStatusFromNote(request.jobId);
          if (recovered) {
            return recovered as BackupsResultByAction[R["action"]];
          }
        }
        return (await this.startRestoreJob(request, t, backupKeyOverride)) as BackupsResultByAction[R["action"]];
      }
      case "archive":
        return this.startArchiveJob(request, backupKeyOverride) as BackupsResultByAction[R["action"]];
      case "readArchive":
        return (await this.readArchiveChunk(
          request.jobId,
          request.offset,
          request.length,
        )) as BackupsResultByAction[R["action"]];
      case "discardArchive":
        return (await this.discardReadyArchive(
          request.jobId,
        )) as BackupsResultByAction[R["action"]];
      case "settle":
        return (await this.handleSettleRequest(
          request.jobId,
        )) as BackupsResultByAction[R["action"]];
      case "status": {
        this.evictJobs();
        const found = this.jobs.get(request.jobId);
        if (found) {
          return cloneJobStatus(found.status) as BackupsResultByAction[R["action"]];
        }
        const fromNote =
          (await this.readStatusFromNote(request.jobId)) ??
          (await appStackRestoreNoteStatus(this.appRestoresDir, request.jobId, this.nowMs(), BACKUP_STATUS_TTL_MS));
        return (fromNote ?? {
          jobId: request.jobId,
          state: "unknown",
          failure: null,
          snapshot: null,
        }) as BackupsResultByAction[R["action"]];
      }
    }
  }

  /** Read-only: does the site's files volume exist, and is there a site container (not a job)? */
  private async readSiteState(req: SiteStateRequest, t: ExecutorSiteType): Promise<BackupSiteState> {
    const volume = getManagedVolumeName(req.serviceInstanceId, t.def.files.volumeSuffix);
    const volRes = await this.callDocker("GET", `/volumes/${encodeURIComponent(volume)}`);
    if (volRes.statusCode !== 200 && volRes.statusCode !== 404) {
      throw new ExecutorCodedError("Docker volume inspect failed", "DOCKER_ENGINE_UNAVAILABLE");
    }
    const filters = JSON.stringify({
      label: [
        "io.hostingpanel.managed=true",
        `io.hostingpanel.site_id=${req.siteId}`,
        `io.hostingpanel.service_instance_id=${req.serviceInstanceId}`,
      ],
    });
    const listRes = await this.callDocker(
      "GET",
      `/containers/json?all=true&filters=${encodeURIComponent(filters)}`,
    );
    let list: unknown;
    try {
      list = listRes.statusCode === 200 ? JSON.parse(listRes.body.toString("utf8")) : null;
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) {
      throw new ExecutorCodedError("Docker container list failed", "DOCKER_ENGINE_UNAVAILABLE");
    }
    const container = list.some((item: unknown) => {
      if (typeof item !== "object" || item === null) return false;
      const labels = (item as { Labels?: unknown }).Labels;
      return (
        typeof labels !== "object" ||
        labels === null ||
        (labels as Record<string, unknown>)["io.hostingpanel.role"] === undefined
      );
    });
    return { filesVolume: volRes.statusCode === 200, container };
  }

  /** Checks the panel dump without following links: a regular file starting with PGDMP. */
  private async inspectPanelDump(
    jobId: string,
  ): Promise<{ dumpPath: string; dirGid: number; identity: PanelDumpIdentity } | null> {
    const dumpPath = path.join(this.panelDumpDir, `${jobId}.dump`);
    try {
      const dir = await lstat(this.panelDumpDir);
      if (!dir.isDirectory() || dir.gid === 0) return null;
      // O_NONBLOCK so a FIFO planted at the path cannot hang the job.
      const fh = await open(
        dumpPath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile() || st.size < BigInt(PANEL_DUMP_MAGIC.length)) return null;
        const head = Buffer.alloc(PANEL_DUMP_MAGIC.length);
        await fh.read(head, 0, head.length, 0);
        if (head.toString("latin1") !== PANEL_DUMP_MAGIC) return null;
        return {
          dumpPath,
          dirGid: dir.gid,
          identity: { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs },
        };
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }

  /** True when the dump file is still the one inspected before the upload. */
  private async panelDumpUnchanged(dumpPath: string, before: PanelDumpIdentity): Promise<boolean> {
    try {
      const st = await lstat(dumpPath, { bigint: true });
      return (
        st.isFile() &&
        st.dev === before.dev &&
        st.ino === before.ino &&
        st.size === before.size &&
        st.mtimeNs === before.mtimeNs
      );
    } catch {
      return false;
    }
  }

  /** Uploads the panel dump and the master key to `<prefix>/panel`, then applies retention. */
  private async runPanelJob(
    req: PanelStartRequest,
    entry: JobRecord,
    backupKeyOverride?: string,
  ): Promise<void> {
    const createdRefs: string[] = [];
    const secretIds: string[] = [];
    let finalState: "succeeded" | "failed" = "failed";
    let finalFailure: BackupJobStatus["failure"] = "other";
    let finalSnapshot: BackupJobStatus["snapshot"] = null;
    const fail = (failure: BackupJobStatus["failure"]): void => {
      finalState = "failed";
      finalFailure = failure;
    };

    try {
      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) return fail("key_file_missing");
      const dump = await this.inspectPanelDump(req.dumpId ?? req.jobId);
      if (dump === null) return fail("panel_dump_missing");
      const prepared = req.transfer ? await this.prepareCloudStage(req, Number(dump.identity.size)) : await this.prepareRepository(
        req.target,
        { kind: "panel" },
        "panelBackup",
        Number(dump.identity.size),
      );
      if (!prepared.ok) return fail(prepared.problem);
      const { repo: panelRepo } = prepared;
      if ((await this.tryEnsureImage(RESTIC_IMAGE)) !== "ok") return fail("tool_unavailable");
      await this.ensureNetworkFor(panelRepo);

      const restic = {
        repo: panelRepo,
        // Local panel steps all run as the executor (primary gid = the repository group).
        executorUser: this.deps.executorUser,
        ...(await this.writeResticSecrets(`job_bk_pn_${req.jobId}`, req.target, backupKey, secretIds, !!req.transfer)),
      };
      const masterKeyId = `job_bk_mk_${req.jobId}`;
      secretIds.push(masterKeyId);
      await writeServiceSecrets(this.deps.secretsRootDir, masterKeyId, {
        [PANEL_MASTER_KEY_SECRET]: req.masterKey,
      });
      const masterKeyPath = path.resolve(
        this.deps.secretsRootDir,
        masterKeyId,
        PANEL_MASTER_KEY_SECRET,
      );

      const repo = await this.runContainer(
        buildPanelRepoContainerPayload({ ...restic, jobId: req.jobId }),
        createdRefs,
        BACKUP_REPO_STEP_TIMEOUT_MS,
        { captureStderr: true },
      );
      if (repo.kind === "not_found") return fail("tool_unavailable");
      const repoProblem = classifyResticExitCode(repo.exitCode, repo.stderr, panelRepo.kind);
      if (repoProblem !== null) return fail(repoProblem);

      const upload = await this.runContainer(
        buildPanelUploadContainerPayload({
          ...restic,
          jobId: req.jobId,
          dumpPath: dump.dumpPath,
          masterKeyPath,
          dirGid: dump.dirGid,
        }),
        createdRefs,
        BACKUP_UPLOAD_TIMEOUT_MS,
        { captureStdout: true, captureStderr: true },
      );
      if (upload.kind === "not_found") return fail("tool_unavailable");
      if (upload.exitCode !== 0 && upload.exitCode !== 3) {
        return fail(classifyResticExitCode(upload.exitCode, upload.stderr, panelRepo.kind) ?? "other");
      }

      const summary = parseResticSummary(upload.stdout);
      const complete =
        upload.exitCode === 0 &&
        summary !== null &&
        summary.fileCount === 2 &&
        BigInt(summary.totalBytes) === dump.identity.size + PANEL_KEY_BYTES &&
        (await this.panelDumpUnchanged(dump.dumpPath, dump.identity));
      if (!complete) {
        if (summary !== null) {
          // Best effort: a snapshot that does not hold this exact dump must not stay as the newest copy.
          await this.tryRunContainer(
            buildPanelDropContainerPayload({ ...restic, jobId: req.jobId, snapshotId: summary.snapshotId }),
            createdRefs,
            BACKUP_REPO_STEP_TIMEOUT_MS,
          );
        }
        return fail(upload.exitCode === 0 && summary === null ? "other" : "panel_dump_missing");
      }

      finalState = "succeeded";
      finalFailure = null;
      finalSnapshot = summary;
      const keep = await this.tryRunContainer(
        buildPanelKeepContainerPayload({ ...restic, jobId: req.jobId, retentionDays: req.retentionDays }),
        createdRefs,
        BACKUP_FORGET_TIMEOUT_MS,
      );
      if (keep.kind !== "exited" || keep.exitCode !== 0) {
        this.logRunnerError("panel_keep_failed", { jobId: req.jobId });
      }
    } catch {
      if (finalState !== "succeeded") fail("other");
    } finally {
      await this.cleanupContainersAndSecrets(createdRefs, null, secretIds);
      this.activeSiteIds.delete(PANEL_LANE);
      this.activeJobCount = Math.max(0, this.activeJobCount - 1);
      this.settleEntry(entry, finalState, finalFailure, finalSnapshot);
    }
  }

  /** Reads the start of a hand-over file without following links; null when unreadable. */
  private async readPanelCopyHead(filePath: string, bytes: number): Promise<Buffer | null> {
    try {
      const fh = await open(
        filePath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        if (!(await fh.stat()).isFile()) return null;
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }

  /**
   * Re-validates a `--local-repo` directory (the CLI is not trusted to have done it): canonical absolute path, outside
   * the executor's own directories and the system denylist, no symlink in it or above it, a directory owned by a
   * non-root user and not writable by others. Returns the owner ids the fetch container runs as.
   */
  private async validateLocalPanelRepoDir(
    repoDir: string,
  ): Promise<
    | { readonly ok: true; readonly uid: number; readonly gid: number }
    | { readonly ok: false; readonly problem: "local_target_unmounted" | "local_target_unsafe" }
  > {
    const unsafe = { ok: false, problem: "local_target_unsafe" } as const;
    const own = [this.backupWorkDir, this.panelDumpDir, path.resolve(this.deps.secretsRootDir)];
    const within = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}/`);
    if (
      !LOCAL_REPO_DIR_CHARS.test(repoDir) ||
      path.normalize(repoDir) !== repoDir ||
      repoDir === "/" ||
      repoDir.endsWith("/") ||
      LOCAL_REPO_DENYLIST.some((d) => within(repoDir, d)) ||
      own.some((d) => within(repoDir, d) || within(d, repoDir))
    ) {
      return unsafe;
    }
    try {
      const st = await lstat(repoDir);
      if (st.isSymbolicLink() || !st.isDirectory() || st.uid === 0 || (st.mode & 0o002) !== 0) return unsafe;
      if ((await realpath(repoDir)) !== repoDir) return unsafe;
      return { ok: true, uid: st.uid, gid: st.gid };
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? { ok: false, problem: "local_target_unmounted" } : unsafe;
    }
  }

  /** Writes the newest panel copy (dump and master key) into `panelDumpDir` for a panel restore. */
  public async fetchPanelCopy(
    source: BackupRepositoryTarget | LocalPanelRepoSource,
    panelDumpDir: string,
    signal?: AbortSignal,
    options?: BackupRunOptions,
  ): Promise<PanelFetchResult> {
    const backupKeyOverride =
      options?.backupKeyOverride !== undefined
        ? validateBackupKeyOverride(options.backupKeyOverride)
        : undefined;
    const outDir = path.resolve(panelDumpDir);
    const createdRefs: string[] = [];
    const secretIds: string[] = [];
    let touched = false;
    let result: PanelFetchResult = { ok: false, problem: "other" };
    try {
      const dir = await lstat(outDir).catch(() => null);
      if (dir === null || !dir.isDirectory() || dir.gid === 0) {
        return (result = { ok: false, problem: "refused" });
      }
      const backupKey = await this.resolveJobBackupKey(backupKeyOverride);
      if (backupKey === null) return (result = { ok: false, problem: "key_file_missing" });
      // R124: these steps write nothing, so a stop ends them at once (the catch below) with nothing to clean.
      const stopped = new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
      stopped.catch(() => undefined);
      const untilStopped = <T>(step: Promise<T>): Promise<T> => Promise.race([step, stopped]);
      signal?.throwIfAborted();
      // A repository directory from the CLI is validated here; a target goes through the probe or the local guard.
      let repoDir: { readonly uid: number; readonly gid: number } | null = null;
      let repo: ResolvedBackupRepository | null = null;
      if (isLocalPanelRepoSource(source)) {
        const checked = await this.validateLocalPanelRepoDir(source.repoDir);
        if (!checked.ok) return (result = { ok: false, problem: checked.problem });
        repoDir = checked;
      } else {
        const prepared = await untilStopped(this.prepareRepository(source, { kind: "panel" }, "restore", 0));
        if (!prepared.ok) return (result = { ok: false, problem: prepared.problem });
        repo = prepared.repo;
      }
      if ((await untilStopped(this.tryEnsureImage(RESTIC_IMAGE))) !== "ok") {
        return (result = { ok: false, problem: "tool_unavailable" });
      }
      if (repo !== null) await untilStopped(this.ensureNetworkFor(repo));
      signal?.throwIfAborted();

      const fetchId = randomBytes(16).toString("hex");
      const secrets = await this.writeResticSecrets(
        `job_bk_pf_${fetchId}`,
        source,
        backupKey,
        secretIds,
      );
      touched = true;
      const outcome = await this.runContainer(
        isLocalPanelRepoSource(source) && repoDir !== null
          ? buildPanelFetchLocalContainerPayload({
              fetchId,
              repoDir: source.repoDir,
              user: `${repoDir.uid}:${repoDir.gid}`,
              outDir,
              groupAdd: [dir.gid],
              ...secrets,
            })
          : buildPanelFetchContainerPayload({
              repo: repo!,
              ...secrets,
              fetchId,
              executorUser: this.deps.executorUser,
              outDir,
              dirGid: dir.gid,
            }),
        createdRefs,
        BACKUP_RESTORE_FETCH_TIMEOUT_MS,
        { captureStdout: true, captureStderr: true, signal },
      );
      if (outcome.kind === "not_found") return (result = { ok: false, problem: "tool_unavailable" });
      if (outcome.exitCode === PANEL_FETCH_EXIT_NO_COPY || outcome.exitCode === 10) {
        return (result = { ok: false, problem: "no_copy" });
      }
      if (outcome.exitCode === PANEL_FETCH_EXIT_NO_SPACE) {
        return (result = { ok: false, problem: "no_space" });
      }
      if (outcome.exitCode !== 0) {
        return (result = {
          ok: false,
          problem:
            classifyResticExitCode(outcome.exitCode, outcome.stderr, repo?.kind ?? (repoDir === null ? "s3" : "local")) ??
            "other",
        });
      }

      const snap = PANEL_FETCH_SNAP_LINE.exec(outcome.stdout);
      const ms = snap ? Date.parse(snap[2]!) : Number.NaN;
      const dumpHead = await this.readPanelCopyHead(path.join(outDir, PANEL_RESTORE_DUMP_NAME), 5);
      const keyHead = await this.readPanelCopyHead(path.join(outDir, PANEL_RESTORE_KEY_NAME), 65);
      if (
        snap === null ||
        !Number.isFinite(ms) ||
        dumpHead?.toString("latin1") !== PANEL_DUMP_MAGIC ||
        keyHead === null ||
        !PANEL_KEY_FILE_PATTERN.test(keyHead.toString("latin1"))
      ) {
        return (result = { ok: false, problem: "other" });
      }
      return (result = { ok: true, snapshotId: snap[1]!, time: new Date(ms).toISOString() });
    } catch {
      return (result = { ok: false, problem: "other" });
    } finally {
      // Container first: one whose kill failed could still write a file deleted before it (R124).
      await this.cleanupContainersAndSecrets(createdRefs, null, secretIds);
      if (touched && (!result.ok || signal?.aborted)) {
        for (const name of [
          PANEL_RESTORE_DUMP_NAME,
          PANEL_RESTORE_KEY_NAME,
          `.${PANEL_RESTORE_DUMP_NAME}.part`,
          `.${PANEL_RESTORE_KEY_NAME}.part`,
        ]) {
          await unlink(path.join(outDir, name)).catch(() => undefined);
        }
      }
    }
  }

  /** Settles leftover restore crash notes at startup within the bounded startup wait window. */
  public async settleRestores(): Promise<void> {
    await this.ensureBackupWorkDirs();
    const pruneFailed = (err: unknown): void =>
      this.logRunnerError("app_restore_note_prune_failed", {
        code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
      });
    await this.sweepCloudStages().catch(pruneFailed);
    await sweepAppStackRestoreNotes(this.appRestoresDir, this.nowMs(), BACKUP_STATUS_TTL_MS, pruneFailed).catch(pruneFailed);
    const notes = await this.listRestoreNotesSafe({ logErrors: true });
    const now = this.nowMs();
    const unsettled: RestoreNote[] = [];

    for (const note of notes) {
      // An ended note of a deleted site still waits for its schemas to be dropped: it is settled like an open one (#261).
      if (note.stage === "ended" && note.siteDeleted !== true) {
        const isUndoIncomplete = note.state === "failed" && note.failure === "undo_incomplete";
        const endedMs = Date.parse(note.endedAt ?? "");
        if (!isUndoIncomplete && (!Number.isFinite(endedMs) || now - endedMs > BACKUP_STATUS_TTL_MS)) {
          await unlink(this.notePathForJob(note.jobId)).catch((err: unknown) => {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              this.logRunnerError("restore_note_prune_failed", {
                jobId: note.jobId,
                code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
              });
            }
          });
          continue;
        }
        if (!this.jobs.has(note.jobId)) {
          this.nextSeq += 1;
          this.jobs.set(note.jobId, {
            status: {
              jobId: note.jobId,
              state: note.state!,
              failure: note.failure ?? null,
              snapshot: null,
            },
            settledAtMs: Number.isFinite(endedMs) ? endedMs : now,
            seq: this.nextSeq,
          });
        }
        continue;
      }

      if (this.settlingJobIds.has(note.jobId) || this.jobs.get(note.jobId)?.status.state === "running") {
        continue;
      }
      unsettled.push(note);
    }

    if (unsettled.length === 0) return;

    const queue: Array<{ readonly note: RestoreNote; readonly entry: JobRecord }> = [];
    for (const note of unsettled) {
      this.settlingJobIds.add(note.jobId);
      this.siteSettlePendingCount.set(
        note.siteId,
        (this.siteSettlePendingCount.get(note.siteId) ?? 0) + 1,
      );
      this.activeSiteIds.add(note.siteId);
      queue.push({ note, entry: this.createRunningEntry(note.jobId) });
    }

    const runningSites = new Set<string>();
    const workerPromises: Array<Promise<void>> = [];
    let resolveAll!: () => void;
    const allDone = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });

    const pumpQueue = (): void => {
      while (this.activeJobCount < BACKUP_MAX_RUNNING_JOBS) {
        const nextIdx = queue.findIndex((item) => !runningSites.has(item.note.siteId));
        if (nextIdx === -1) break;
        const item = queue.splice(nextIdx, 1)[0]!;
        runningSites.add(item.note.siteId);
        this.activeJobCount += 1;
        const p = this.runSettleWorker(item.note, item.entry).finally(() => {
          runningSites.delete(item.note.siteId);
          pumpQueue();
          if (queue.length === 0 && runningSites.size === 0) {
            resolveAll();
          }
        });
        workerPromises.push(p);
      }
      if (queue.length === 0 && runningSites.size === 0) {
        resolveAll();
      }
    };

    pumpQueue();
    void workerPromises;

    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      allDone,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, BACKUP_RESTORE_SETTLE_START_MS);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  /** Deletes all files left in the archives staging directory at executor startup. */
  public async emptyArchives(): Promise<void> {
    for (const [jobId, rec] of this.readyArchives) {
      if (rec.timer !== null) clearTimeout(rec.timer);
      this.readyArchives.delete(jobId);
    }
    this.archiveByOwner.clear();
    const imports = path.join(this.backupWorkDir, "imports");
    await this.ensureDir0700(imports);
    for (const name of await readdir(imports)) {
      if (/^(?:[0-9a-f]{64}(?:\.[0-9a-f]{64})?|op_[0-9a-f]{32}(?:-t2)?)$/.test(name)) await unlink(path.join(imports, name));
    }

    let entries;
    try {
      entries = await readdir(this.archivesDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      const targetPath = assertContainedPath(
        this.archivesDir,
        path.join(this.archivesDir, entry.name),
      );
      await rm(targetPath, { recursive: true, force: true });
    }
  }

  /**
   * What holds a site, read from the two places `forgetSite` refuses by: a job on the site's lane first, then a restore
   * note of the site that has not ended. Both `forgetSite` and the `siteIdle` question read it here, so the question the
   * API asks before it queues a delete (#221) cannot disagree with the refusal that delete would meet. It takes no lock,
   * writes nothing and starts nothing. `notes` are the site's own, read only when no job holds the lane.
   */
  private async readSiteHold(
    siteId: string,
  ): Promise<{ readonly busy: BackupSiteIdle["busy"]; readonly notes: readonly RestoreNote[] }> {
    assertSafeIdentifier(siteId, "siteId");
    if (this.activeSiteIds.has(siteId)) return { busy: "job", notes: [] };
    const notes = (await this.listRestoreNotesSafe({ logErrors: false })).filter((note) => note.siteId === siteId);
    // A note whose gate is off holds nothing: it only waits to have its schemas dropped (#261).
    return { busy: notes.some((note) => note.stage !== "ended" && !isGateOffNote(note)) ? "restore" : null, notes };
  }

  /** Clears a purged site's archive and ended restore notes/staging volumes, refusing unsettled restores. */
  public async forgetSite(siteId: string): Promise<void> {
    const { busy, notes: siteNotes } = await this.readSiteHold(siteId);
    if (busy === "job") {
      throw new ExecutorCodedError(
        "A backup or restore job is already running for this site",
        "RESOURCE_LOCKED",
      );
    }
    if (busy === "restore") {
      throw new ExecutorCodedError(
        "Site has an unsettled restore operation",
        "RESOURCE_LOCKED",
      );
    }

    const archiveJobId = this.detachArchiveRecord(siteId);
    if (archiveJobId !== null) {
      await this.removeArchiveFiles(archiveJobId);
    }

    // The purge call is given up on after 120 s, so the drops share one budget; once it is spent the notes left are marked
    // without a drop (#261).
    const dropsEndAtMs = this.nowMs() + SITE_DELETE_SCHEMA_DROP_BUDGET_MS;
    for (const note of siteNotes) {
      await this.deleteStagingVolume(`hp_bk_${note.jobId}`);
      if (isGateOffNote(note) || isUndoIncompleteNote(note)) {
        // Its schemas are the only record of the site's data left in the shared database. When the drop fails, the delete
        // goes on and the note stays, marked, for the next start to retry (#261, #264).
        const budgetSpent = dropsEndAtMs - this.nowMs() <= 0;
        const dropped = budgetSpent ? { ok: false } : await this.dropRestoreSchemas(note, dropsEndAtMs);
        if (!dropped.ok) {
          this.logRunnerError("restore_schema_drop_failed", {
            jobId: note.jobId,
            ...(dropped.exitCode === undefined ? {} : { exitCode: dropped.exitCode }),
            ...(budgetSpent ? { skipped: "budget" } : {}),
          });
          await writeRestoreNote(this.restoresDir, { ...note, siteDeleted: true }).catch((err: unknown) =>
            this.logRunnerError("restore_note_write_failed", {
              jobId: note.jobId,
              code: (err as { code?: string } | null)?.code ?? "INTERNAL_ERROR",
            }),
          );
          continue;
        }
      }
      await unlink(this.notePathForJob(note.jobId)).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      });
      this.jobs.delete(note.jobId);
    }
  }

  /** Deletes dangling `hp_bk_*` backup staging volumes that do not correspond to a restore note. */
  public async removeOrphans(): Promise<void> {
    const notedJobIds = new Set(
      (await this.listRestoreNotesSafe({ logErrors: false })).map((note) => note.jobId),
    );
    const filters = JSON.stringify({
      label: [`io.hostingpanel.role=${BACKUP_STAGING_VOLUME_ROLE}`],
    });
    const listRes = await this.callDocker("GET", `/volumes?filters=${encodeURIComponent(filters)}`);
    if (listRes.statusCode !== 200) {
      throw new ExecutorCodedError("Failed to list backup staging volumes", "DOCKER_ENGINE_UNAVAILABLE");
    }

    let volumes: unknown;
    try {
      volumes = (JSON.parse(listRes.body.toString("utf8")) as { Volumes?: unknown }).Volumes;
    } catch {
      throw new ExecutorCodedError("Invalid Docker volume list response", "DOCKER_ENGINE_UNAVAILABLE");
    }
    if (!Array.isArray(volumes)) return;

    for (const item of volumes) {
      const name = (item as { Name?: unknown } | null)?.Name;
      if (typeof name !== "string" || !name.startsWith("hp_bk_")) continue;
      const suffixJobId = name.slice("hp_bk_".length);
      if (notedJobIds.has(suffixJobId)) continue;
      await this.deleteStagingVolume(name);
    }
  }
}
