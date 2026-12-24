import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  BackupsIpcRequestSchema,
  appStackCanCopyLive,
  type ApprovedStackPlan,
  isLocalBackupTarget,
  type BackupFailureClass,
  type BackupJobStatus,
  type BackupRepoKeyScope,
  type BackupSiteState,
  type BackupsIpcRequest,
  type BackupsResultByAction,
} from "@hosting-panel/contracts";
import { backupRepoSegments, type BackupResticRepoKind } from "./backup-jobs.js";
import { validateBackupKeyOverride, type BackupRunOptions } from "./backup-runner.js";
import { ExecutorCodedError } from "./traefik-config.js";

const MAX_RUNNING_JOBS = 2;
// Site ids never contain ":", so the panel lane never collides with a site.
const PANEL_LANE = "panel:db";
/** The lane of an application, the same string the real runner uses. */
const stackLane = (stackId: string): string => `stack:${stackId}`;
const SIM_ARCHIVE_SIZE_BYTES = 1_048_577;
const SIM_ARCHIVE_TTL_MS = 60 * 60 * 1000;
const GIB = 1024 ** 3;
const SIM_LOCAL_AVAILABLE_BYTES = 50 * GIB;
const SIM_LOCAL_TOTAL_BYTES = 100 * GIB;
const SIM_LOCAL_ROOT = "/var/lib/hosting-panel/local-repos";
// Target ids ending in this suffix model a volume that is not mounted (no Docker needed).
const SIM_UNMOUNTED_TARGET_SUFFIX = "dead";
const EMPTY_ZIP_EOCD = Buffer.from([
  0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);

type SimJobSnapshot = NonNullable<BackupJobStatus["snapshot"]>;
type SimJobArchive = NonNullable<BackupJobStatus["archive"]>;

/** Metadata for one snapshot stored inside a simulated repository. */
export interface SimulatedSnapshotMeta {
  readonly snapshotId: string;
  readonly jobId: string;
}

/** One simulated restic repository bound to an encryption key hash and holding its snapshots. */
export interface SimulatedRepoState {
  readonly keyHash: string;
  readonly snapshots: Map<string, SimulatedSnapshotMeta>;
}

/**
 * Shared in-memory S3 backup repository backing store across multiple simulated hosts.
 * Local (`local:*`) repositories stay strictly private to each `SimulatedBackups` instance.
 */
export class SimulatedSharedS3Store {
  public readonly repositories = new Map<string, SimulatedRepoState>();
}

function hashBackupKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

interface SimBackupJob {
  readonly action: "start" | "forget" | "restore" | "archive" | "panelStart" | "stackRestore" | "stackArchive";
  readonly jobId: string;
  readonly siteId: string;
  /** Repository store (`localRepositories` or shared S3 store) and repo key `(targetKey, repoPath)`. */
  readonly repoStore: Map<string, SimulatedRepoState>;
  readonly repoKey: string;
  readonly stageSource?: string;
  readonly staged: boolean;
  /** SHA-256 hex digest of the effective backup key for this job (never plaintext). */
  readonly effectiveKeyHash: string;
  // Service instance whose files volume this restore creates, if any.
  readonly createsVolumeFor: string | null;
  readonly snapshotIdsToForget: readonly string[];
  /** Jobs whose snapshots a forget removes: the real repository finds them by the tag each copy was written with. */
  readonly jobIdsToForget: readonly string[];
  readonly plannedFailure: BackupFailureClass | null;
  /** The planned failure of a write-back happens before any volume is touched (the real job's mark). */
  readonly plannedWroteNothing: boolean;
  /** A write-back whose first source failed with the mark ended on its second source (planned at the start). */
  readonly usedFallback: boolean;
  state: "running" | "succeeded" | "failed";
  failure: BackupFailureClass | null;
  snapshot: SimJobSnapshot | null;
  archive: SimJobArchive | null;
}

/** Returns an immutable copy of a simulated job status. */
function cloneJobStatus(job: SimBackupJob): BackupJobStatus {
  const status: BackupJobStatus = {
    jobId: job.jobId,
    state: job.state,
    failure: job.failure,
    snapshot: job.snapshot ? { ...job.snapshot } : null,
  };
  if (job.archive) {
    status.archive = { ...job.archive };
  }
  if (job.state === "failed" && job.plannedWroteNothing) status.wroteNothing = true;
  return status;
}

/** Returns a deterministic byte slice for a job's archive ending in an empty-zip record. */
function buildArchiveSlice(jobId: string, offset: number, length: number): Buffer {
  const start = Math.min(offset, SIM_ARCHIVE_SIZE_BYTES);
  const end = Math.min(start + length, SIM_ARCHIVE_SIZE_BYTES);
  if (end <= start) {
    return Buffer.alloc(0);
  }
  const out = Buffer.allocUnsafe(end - start);
  const prefixEnd = SIM_ARCHIVE_SIZE_BYTES - EMPTY_ZIP_EOCD.length;

  if (start < prefixEnd) {
    const pattern = Buffer.from(createHash("sha256").update(jobId).digest("hex"), "ascii");
    const prefixStop = Math.min(end, prefixEnd);
    let cursor = start;
    let outOffset = 0;
    while (cursor < prefixStop) {
      const patternOffset = cursor % pattern.length;
      const chunkLen = Math.min(pattern.length - patternOffset, prefixStop - cursor);
      pattern.copy(out, outOffset, patternOffset, patternOffset + chunkLen);
      cursor += chunkLen;
      outOffset += chunkLen;
    }
  }

  if (end > prefixEnd) {
    const eocdStart = Math.max(start, prefixEnd) - prefixEnd;
    const eocdEnd = end - prefixEnd;
    EMPTY_ZIP_EOCD.copy(out, Math.max(prefixEnd - start, 0), eocdStart, eocdEnd);
  }

  return out;
}

/** Builds a synthetic snapshot summary with a 64-hex identifier. */
function createSimulatedSnapshot(): SimJobSnapshot {
  return {
    snapshotId: randomBytes(32).toString("hex"),
    bytesAdded: 1024,
    totalBytes: 4096,
    fileCount: 12,
    durationMs: 250,
  };
}

/** Answers a local test/init: fixed bytes and root, or the deterministic unmounted seam. */
function localTestResult(
  targetId: string,
  nextQueuedFailure: () => BackupFailureClass | null,
): BackupsResultByAction["test"] {
  const problem = targetId.endsWith(SIM_UNMOUNTED_TARGET_SUFFIX)
    ? "local_target_unmounted"
    : nextQueuedFailure();
  if (problem !== null) {
    return { outcome: "failed", problem };
  }
  return {
    outcome: "ok",
    problem: null,
    availableBytes: SIM_LOCAL_AVAILABLE_BYTES,
    totalBytes: SIM_LOCAL_TOTAL_BYTES,
    localRoot: SIM_LOCAL_ROOT,
  };
}

type SimTarget = BackupsIpcRequest extends infer R ? (R extends { target: infer T } ? T : never) : never;

/** One key per repository: a local target by id, an S3 target by endpoint/bucket/prefix. */
function targetKeyOf(target: SimTarget): string {
  if ("kind" in target) return `${target.kind}:${target.targetId}`;
  return `s3:${target.endpoint}/${target.bucket}/${target.prefix ?? ""}`;
}

/** Exact mirror of real restic repository URLs: `(targetKey, backupRepoSegments(scope).join("/"))`. */
function repoKeyOf(target: SimTarget, scope: BackupResticRepoKind): string {
  return `${targetKeyOf(target)}|${backupRepoSegments(scope).join("/")}`;
}

/** What the simulated Docker says about an application before a copy or a restore of its volumes. */
export type SimulatedAppStackReadiness = "ready" | "running" | "volume_missing" | "foreign";

export interface SimulatedBackupsOptions {
  /** Absent: every application is at rest with every volume (a test that only cares about the jobs). */
  readonly appStackReadiness?: (
    stackId: string,
    organizationId: string,
    volumeKeys: readonly string[],
    livePlan?: ApprovedStackPlan,
  ) => SimulatedAppStackReadiness;
  /** Shared S3 repository store across simulated hosts; `local:*` repos always remain instance-private. */
  readonly sharedS3Store?: SimulatedSharedS3Store;
  /** Simulated host-local backup encryption key (hashed immediately; defaults to a unique per-instance key). */
  readonly hostBackupKey?: string;
}

/** A copy or a restore of an application the simulator accepted. */
export interface SimulatedAppStackBackupJob {
  readonly action: "stackStart" | "stackRestore";
  readonly live?: true;
  readonly jobId: string;
  readonly stackId: string;
  readonly organizationId: string;
  readonly volumeKeys: readonly string[];
  readonly snapshotId: string | null;
  /** The snapshot of the second source a restore carried; absent when it carried none. */
  readonly fallbackSnapshotId?: string;
  /** Present when the restore went on to its second source, because the first one failed with the mark. */
  readonly usedFallback?: true;
}

/** A tar archive of an application's backup the simulator accepted (#61): the snapshot it was asked to dump. */
export interface SimulatedAppStackArchiveJob {
  readonly jobId: string;
  readonly stackId: string;
  readonly snapshotId: string;
}

/** In-memory simulator for backup jobs and per-site snapshot repositories. */
export class SimulatedBackups {
  private readonly appStackJobLog: SimulatedAppStackBackupJob[] = [];
  private readonly appStackArchiveLog: SimulatedAppStackArchiveJob[] = [];
  private readonly appStackReadiness: SimulatedBackupsOptions["appStackReadiness"];
  private readonly s3Store: SimulatedSharedS3Store;
  private readonly localRepositories = new Map<string, SimulatedRepoState>();
  private readonly hostKeyHash: string;

  public constructor(options: SimulatedBackupsOptions = {}) {
    this.appStackReadiness = options.appStackReadiness;
    this.s3Store = options.sharedS3Store ?? new SimulatedSharedS3Store();
    this.hostKeyHash = hashBackupKey(options.hostBackupKey ?? `sim-host-key-${randomUUID()}`);
  }

  private readonly stages = new Map<string, SimulatedRepoState>();
  private readonly jobs = new Map<string, SimBackupJob>();
  private readonly readyArchives = new Map<string, string>();
  private readonly archiveBySite = new Map<string, string>();
  private readonly pendingFailures: Array<{ readonly problem: BackupFailureClass; readonly wroteNothing: boolean }> = [];
  private readonly siteStates = new Map<string, BackupSiteState>();
  private readonly panelJobs: string[] = [];
  /** Lanes of applications the simulated stack engine holds (see holdAppStackLane). */
  private readonly engineLanes = new Set<string>();
  private held = false;
  private testInFlight = false;

  private repoStoreFor(target: SimTarget): Map<string, SimulatedRepoState> {
    return isLocalBackupTarget(target) ? this.localRepositories : this.s3Store.repositories;
  }

  private effectiveKeyHash(backupKeyOverride?: string): string {
    return backupKeyOverride !== undefined ? hashBackupKey(backupKeyOverride) : this.hostKeyHash;
  }

  /** Verifies or initializes a repository's bound key hash; returns "wrong_key" on mismatch. */
  private checkOrInitRepoKey(
    store: Map<string, SimulatedRepoState>,
    repoKey: string,
    keyHash: string,
  ): BackupFailureClass | null {
    const existing = store.get(repoKey);
    if (existing !== undefined) {
      return existing.keyHash === keyHash ? null : "wrong_key";
    }
    store.set(repoKey, { keyHash, snapshots: new Map() });
    return null;
  }

  /** Handles a validated backup IPC request against in-memory state. */
  public async handle<R extends BackupsIpcRequest>(
    rawReq: R,
    options?: BackupRunOptions,
  ): Promise<BackupsResultByAction[R["action"]]> {
    const parsed = BackupsIpcRequestSchema.safeParse(rawReq);
    if (!parsed.success) {
      throw new ExecutorCodedError("Invalid backups request", "VALIDATION_ERROR");
    }
    const req = parsed.data;
    const rawOverride =
      options?.backupKeyOverride ??
      ("backupKeyOverride" in req ? req.backupKeyOverride : undefined);
    const backupKeyOverride =
      rawOverride !== undefined ? validateBackupKeyOverride(rawOverride) : undefined;
    if (req.action === "stackRestore" && req.fallback?.backupKeyOverride !== undefined) {
      validateBackupKeyOverride(req.fallback.backupKeyOverride);
    }
    const keyHash = this.effectiveKeyHash(backupKeyOverride);

    if ("transfer" in req && req.transfer?.action === "send") {
      const transfer = req.transfer;
      const scope: BackupResticRepoKind = req.action === "panelStart" ? { kind: "panel" } : {
        ...(req.action === "start" ? { kind: "site" as const, siteId: req.siteId } : { kind: "stack" as const, stackId: req.stackId }),
        ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
      };
      const stage = this.stages.get(transfer.sourceJobId);
      const source = this.jobs.get(transfer.sourceJobId);
      const valid = source?.repoKey === repoKeyOf(req.target, scope) && source.effectiveKeyHash === keyHash &&
        stage?.snapshots.has(transfer.snapshotId);
      return this.enqueueJob("start", req.jobId, "send:" + transfer.sourceJobId, {
        target: req.target, scope, effectiveKeyHash: keyHash, stageSource: transfer.sourceJobId,
        ...(valid ? {} : { failure: "other" as const }),
      }) as BackupsResultByAction[R["action"]];
    }
    switch (req.action) {
      case "recoveryKit":
      case "archiveUpload": throw new ExecutorCodedError("Age unavailable", "HOST_POLICY_DENIED");
      case "ageChallenge": throw new ExecutorCodedError("Age unavailable", "HOST_POLICY_DENIED");
      case "test":
      case "localInit": {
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
        try {
          // Yield a turn so concurrent test calls hit the single-test lock like the real runner.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (req.action === "test" && (req.probeOnly === true || ("kind" in req.target && req.target.kind === "cloud"))) {
            const problem = this.pendingFailures.shift()?.problem ?? null;
            return (
              problem !== null ? { outcome: "failed", problem } : { outcome: "ok", problem: null }
            ) as BackupsResultByAction[R["action"]];
          }
          if (isLocalBackupTarget(req.target)) {
            const result = localTestResult(
              req.target.targetId,
              () => this.pendingFailures.shift()?.problem ?? null,
            );
            if (result.outcome === "failed") {
              return result as BackupsResultByAction[R["action"]];
            }
            const keyProblem = this.checkOrInitRepoKey(
              this.localRepositories,
              repoKeyOf(req.target, { kind: "panel" }),
              keyHash,
            );
            if (keyProblem !== null) {
              return { outcome: "failed", problem: keyProblem } as BackupsResultByAction[R["action"]];
            }
            return result as BackupsResultByAction[R["action"]];
          }
          const queuedProblem = this.pendingFailures.shift()?.problem ?? null;
          if (queuedProblem !== null) {
            return { outcome: "failed", problem: queuedProblem } as BackupsResultByAction[R["action"]];
          }
          const keyProblem = this.checkOrInitRepoKey(
            this.s3Store.repositories,
            repoKeyOf(req.target, { kind: "panel" }),
            keyHash,
          );
          return (
            keyProblem !== null
              ? { outcome: "failed", problem: keyProblem }
              : { outcome: "ok", problem: null }
          ) as BackupsResultByAction[R["action"]];
        } finally {
          this.testInFlight = false;
        }
      }

      case "start":
        return this.enqueueJob(
          "start",
          req.jobId,
          req.siteId,
          {
            target: req.target, staged: req.transfer?.action === "stage",
            scope: { kind: "site", siteId: req.siteId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
            effectiveKeyHash: keyHash,
          },
        ) as BackupsResultByAction[R["action"]];

      case "forget":
        return this.enqueueJob("forget", req.jobId, req.siteId, {
          snapshotIdsToForget: req.snapshotIds,
          target: req.target,
          scope: { kind: "site", siteId: req.siteId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
          effectiveKeyHash: keyHash,
        }) as BackupsResultByAction[R["action"]];

      case "stackStart":
      case "stackRestore": {
        const known = this.jobs.has(req.jobId);
        // The real runner takes the lane, then checks the application; never for a request sent twice.
        if (!known) {
          this.assertCanStartJob(stackLane(req.stackId));
          this.assertAppStackAtRest(req.stackId, req.organizationId, req.volumeKeys, req.action === "stackStart" ? req.livePlan : undefined);
          if (req.action === "stackRestore") this.assertAppStackSafetyCopy(req.jobId, req.stackId, req.volumeKeys);
        }
        const scope: BackupResticRepoKind = {
          kind: "stack",
          stackId: req.action === "stackRestore" ? req.sourceStackId ?? req.stackId : req.stackId,
          ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}),
        };
        const status =
          req.action === "stackStart"
            ? this.enqueueJob("start", req.jobId, stackLane(req.stackId), {
                target: req.target, staged: req.transfer?.action === "stage",
                scope,
                effectiveKeyHash: keyHash,
              })
            : this.enqueueJob("stackRestore", req.jobId, stackLane(req.stackId), {
                requiredSnapshotId: req.snapshotId,
                target: req.target,
                scope,
                effectiveKeyHash: keyHash,
                ...(req.fallback === undefined
                  ? {}
                  : {
                      fallback: {
                        snapshotId: req.fallback.snapshotId,
                        target: req.fallback.target,
                        scope: {
                          kind: "stack",
                          stackId: req.sourceStackId ?? req.stackId,
                          ...(req.fallback.repoKeyScope ? { keyScope: req.fallback.repoKeyScope } : {}),
                        },
                        keyHash: this.effectiveKeyHash(
                          req.fallback.backupKeyOverride !== undefined
                            ? validateBackupKeyOverride(req.fallback.backupKeyOverride)
                            : undefined,
                        ),
                      },
                    }),
              });
        if (!known) {
          this.appStackJobLog.push({
            action: req.action,
            jobId: req.jobId,
            stackId: req.stackId,
            organizationId: req.organizationId,
            volumeKeys: [...req.volumeKeys],
            ...(req.action === "stackStart" && req.livePlan ? { live: true as const } : {}),
            snapshotId: req.action === "stackRestore" ? req.snapshotId : null,
            ...(req.action === "stackRestore" && req.fallback !== undefined ? { fallbackSnapshotId: req.fallback.snapshotId } : {}),
            ...(this.jobs.get(req.jobId)?.usedFallback === true ? { usedFallback: true as const } : {}),
          });
        }
        return status as BackupsResultByAction[R["action"]];
      }

      case "stackForget":
        return this.enqueueJob("forget", req.jobId, stackLane(req.stackId), {
          snapshotIdsToForget: req.snapshotIds ?? [],
          jobIdsToForget: req.jobIds ?? [],
          target: req.target,
          scope: { kind: "stack", stackId: req.stackId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
          effectiveKeyHash: keyHash,
        }) as BackupsResultByAction[R["action"]];

      // The tar of one snapshot (#61): like the real job it never looks at the application's volumes, so it asks for no
      // readiness; it holds the lane of the application until it ends and replaces the archive the application had.
      case "stackArchive": {
        const known = this.jobs.has(req.jobId);
        const status = this.enqueueJob("stackArchive", req.jobId, stackLane(req.stackId), {
          requiredSnapshotId: req.snapshotId,
          target: req.target,
          scope: { kind: "stack", stackId: req.stackId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
          effectiveKeyHash: keyHash,
        });
        if (!known) {
          this.appStackArchiveLog.push({ jobId: req.jobId, stackId: req.stackId, snapshotId: req.snapshotId });
        }
        return status as BackupsResultByAction[R["action"]];
      }

      case "panelStart": {
        // The master key is dropped here: only the job id reaches the simulator's state.
        const known = this.jobs.has(req.jobId);
        const status = this.enqueueJob("panelStart", req.jobId, PANEL_LANE, {
          target: req.target, staged: req.transfer?.action === "stage",
          scope: { kind: "panel" },
          effectiveKeyHash: keyHash,
        });
        if (!known) {
          this.panelJobs.push(req.jobId);
        }
        return status as BackupsResultByAction[R["action"]];
      }

      case "siteState":
        return { ...this.siteStateOf(req.serviceInstanceId) } as BackupsResultByAction[R["action"]];

      // Read-only, like the real runner's: a job running on the site holds it. The simulator keeps no restore note (a
      // restore here runs or has ended), so it never answers "restore".
      case "siteIdle":
        return {
          busy: [...this.jobs.values()].some((job) => job.state === "running" && job.siteId === req.siteId) ? "job" : null,
        } as BackupsResultByAction[R["action"]];

      case "restore": {
        const volumeMissing = !this.siteStateOf(req.serviceInstanceId).filesVolume;
        return this.enqueueJob("restore", req.jobId, req.siteId, {
          requiredSnapshotId: req.snapshotId,
          target: req.target,
          scope: { kind: "site", siteId: req.siteId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
          effectiveKeyHash: keyHash,
          failure: volumeMissing && !req.createVolume ? "restore_prepare_failed" : undefined,
          createsVolumeFor: volumeMissing && req.createVolume ? req.serviceInstanceId : null,
        }) as BackupsResultByAction[R["action"]];
      }

      case "archive":
        return this.enqueueJob("archive", req.jobId, req.siteId, {
          requiredSnapshotId: req.snapshotId,
          target: req.target,
          scope: { kind: "site", siteId: req.siteId, ...(req.repoKeyScope ? { keyScope: req.repoKeyScope } : {}) },
          effectiveKeyHash: keyHash,
        }) as BackupsResultByAction[R["action"]];

      case "status":
      case "settle":
        return this.queryJobStatus(req.jobId) as BackupsResultByAction[R["action"]];

      case "readArchive":
        return this.readArchiveChunk(
          req.jobId,
          req.offset,
          req.length,
        ) as BackupsResultByAction[R["action"]];

      case "discardArchive": {
        const siteId = this.readyArchives.get(req.jobId);
        if (siteId === undefined) {
          return { discarded: false } as BackupsResultByAction[R["action"]];
        }
        this.readyArchives.delete(req.jobId);
        if (this.archiveBySite.get(siteId) === req.jobId) {
          this.archiveBySite.delete(siteId);
        }
        return { discarded: true } as BackupsResultByAction[R["action"]];
      }
    }
  }

  /**
   * Queues a failure problem for the next test or newly started job. With `wroteNothing` a write-back of an
   * application fails the way a real one does before its first volume: the status carries the mark.
   */
  public failNext(problem: BackupFailureClass, options: { readonly wroteNothing?: true } = {}): void {
    this.pendingFailures.push({ problem, wroteNothing: options.wroteNothing === true });
  }

  /** Keeps started jobs running across status polls while hold is true. */
  public holdJobs(hold = true): void {
    this.held = hold;
  }

  /** Clears the hold flag and settles every currently running job. */
  public finishHeld(): void {
    this.held = false;
    for (const job of this.jobs.values()) {
      if (job.state === "running") {
        this.settleJob(job);
      }
    }
  }

  /** Simulates executor restart by clearing backups/archives and marking running restores interrupted. */
  public simulateRestart(): void {
    this.readyArchives.clear();
    this.archiveBySite.clear();
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.action === "restore") {
        if (job.state === "running") {
          job.state = "failed";
          job.failure = "interrupted";
          job.snapshot = null;
          job.archive = null;
        }
      } else {
        this.jobs.delete(jobId);
      }
    }
  }

  /** Drops every ready archive immediately as if its 60-minute window had elapsed. */
  public expireArchives(): void {
    this.readyArchives.clear();
    this.archiveBySite.clear();
  }

  /** Sets what siteState answers for a service instance. */
  public setSiteState(serviceInstanceId: string, state: BackupSiteState): void {
    this.siteStates.set(serviceInstanceId, { ...state });
  }

  /** The real runner's holdAppStackLane: null while a job of the application runs, else held until released. */
  public holdAppStackLane(stackId: string): (() => void) | null {
    const lane = stackLane(stackId);
    if (this.engineLanes.has(lane) || [...this.jobs.values()].some((job) => job.state === "running" && job.siteId === lane)) {
      return null;
    }
    this.engineLanes.add(lane);
    let held = true;
    return () => {
      if (held) this.engineLanes.delete(lane);
      held = false;
    };
  }

  /** Lists every accepted copy or restore of an application, in order. */
  public appStackArchives(): readonly SimulatedAppStackArchiveJob[] {
    return this.appStackArchiveLog.map((job) => ({ ...job }));
  }

  /** The copies and restores of applications the simulator accepted, in order. */
  public appStackJobs(): readonly SimulatedAppStackBackupJob[] {
    return this.appStackJobLog.map((job) => ({ ...job, volumeKeys: [...job.volumeKeys] }));
  }

  private collectSnapshots(
    kind: "site" | "stack",
    entityId: string,
    target?: SimTarget,
    keyScope?: BackupRepoKeyScope,
  ): readonly string[] {
    const stores =
      target !== undefined ? [this.repoStoreFor(target)] : [this.localRepositories, this.s3Store.repositories];
    const targetPrefix = target !== undefined ? `${targetKeyOf(target)}|` : null;
    const exactSuffix =
      keyScope !== undefined
        ? backupRepoSegments(
            kind === "site"
              ? { kind: "site", siteId: entityId, keyScope }
              : { kind: "stack", stackId: entityId, keyScope },
          ).join("/")
        : null;
    const legacySuffix = kind === "site" ? `sites/${entityId}` : `stacks/${entityId}`;
    const results: string[] = [];
    for (const store of stores) {
      for (const [repoKey, repo] of store.entries()) {
        if (targetPrefix !== null && !repoKey.startsWith(targetPrefix)) continue;
        const pipeIdx = repoKey.indexOf("|");
        const repoPath = pipeIdx >= 0 ? repoKey.slice(pipeIdx + 1) : repoKey;
        const matched =
          exactSuffix !== null
            ? repoPath === exactSuffix
            : repoPath === legacySuffix || repoPath.endsWith(`/${legacySuffix}`);
        if (!matched) continue;
        for (const snapshotId of repo.snapshots.keys()) {
          results.push(snapshotId);
        }
      }
    }
    return results;
  }

  /** Lists the snapshots of an application: in one target's repository when given, else across all targets. */
  public appStackSnapshots(
    stackId: string,
    target?: SimTarget,
    keyScope?: BackupRepoKeyScope,
  ): readonly string[] {
    return this.collectSnapshots("stack", stackId, target, keyScope);
  }

  /** Lists the job ids of every accepted panelStart, in order. */
  public panelJobIds(): readonly string[] {
    return [...this.panelJobs];
  }

  /** Lists snapshot ids recorded for a site: in one target's repository when given, else across all targets. */
  public snapshots(
    siteId: string,
    target?: SimTarget,
    keyScope?: BackupRepoKeyScope,
  ): readonly string[] {
    return this.collectSnapshots("site", siteId, target, keyScope);
  }

  /** The refusals of the real runner's check: same codes, nothing read or written. */
  private assertAppStackAtRest(stackId: string, organizationId: string, volumeKeys: readonly string[], livePlan?: ApprovedStackPlan): void {
    if (livePlan && (livePlan.stackId !== stackId || livePlan.organizationId !== organizationId || !appStackCanCopyLive(livePlan, volumeKeys))) {
      throw new ExecutorCodedError("Invalid live backup plan", "HOST_POLICY_DENIED");
    }
    const readiness = livePlan
      ? this.appStackReadiness?.(stackId, organizationId, volumeKeys, livePlan)
      : this.appStackReadiness?.(stackId, organizationId, volumeKeys);
    if (readiness === "running") {
      throw new ExecutorCodedError("The application is running", "RESOURCE_LOCKED");
    }
    if (readiness === "volume_missing") {
      throw new ExecutorCodedError("A volume of the application is missing", "NOT_FOUND");
    }
    if (readiness === "foreign") {
      throw new ExecutorCodedError("A volume with the name of this application is not its own", "HOST_POLICY_DENIED");
    }
  }

  /**
   * The real runner's rule: a write-back needs a good copy of the same application, every volume it writes included,
   * as `<op>` or `<op>-t2`.
   */
  private assertAppStackSafetyCopy(jobId: string, stackId: string, volumeKeys: readonly string[]): void {
    const op = jobId.slice(0, -"-apply".length);
    const saved = [op, `${op}-t2`].some((id) => {
      const copy = this.jobs.get(id);
      const asked = this.appStackJobLog.find((job) => job.action === "stackStart" && job.jobId === id);
      return (
        copy?.action === "start" &&
        copy.siteId === stackLane(stackId) &&
        !asked?.live && !copy.staged &&
        volumeKeys.every((key) => asked?.volumeKeys.includes(key) === true) &&
        copy.state === "succeeded" &&
        copy.snapshot !== null
      );
    });
    if (!saved) {
      throw new ExecutorCodedError("No good safety copy of this application's data was taken first", "VALIDATION_ERROR");
    }
  }

  /** Returns the site state of a service instance, {true, true} unless set. */
  private siteStateOf(serviceInstanceId: string): BackupSiteState {
    return this.siteStates.get(serviceInstanceId) ?? { filesVolume: true, container: true };
  }

  /** Evaluates one target/scope/key source against dead-target, forced/queued failures, key match and snapshot presence. */
  private evaluateRepoSource(source: {
    readonly target: SimTarget;
    readonly scope: BackupResticRepoKind;
    readonly keyHash: string;
    readonly requiredSnapshotId?: string;
    readonly forcedFailure?: BackupFailureClass;
    readonly isStackRestore: boolean;
  }): { readonly failure: BackupFailureClass | null; readonly wroteNothing: boolean } {
    // A dead (unmounted) local target fails every job on it before restic would run; failNext stays queued.
    const dead = isLocalBackupTarget(source.target) && source.target.targetId.endsWith(SIM_UNMOUNTED_TARGET_SUFFIX);
    if (dead) {
      return { failure: "local_target_unmounted", wroteNothing: source.isStackRestore };
    }
    // A forced failure leaves failNext queued for the next job.
    if (source.forcedFailure !== undefined) {
      return { failure: source.forcedFailure, wroteNothing: false };
    }
    const pending = this.pendingFailures.shift();
    if (pending !== undefined) {
      return { failure: pending.problem, wroteNothing: source.isStackRestore && pending.wroteNothing };
    }
    const repo = this.repoStoreFor(source.target).get(repoKeyOf(source.target, source.scope));
    if (repo !== undefined && repo.keyHash !== source.keyHash) {
      return { failure: "wrong_key", wroteNothing: source.isStackRestore };
    }
    // A snapshot the repository does not hold fails inside restic: that proves nothing about the volumes.
    if (source.requiredSnapshotId !== undefined && !(repo?.snapshots.has(source.requiredSnapshotId) ?? false)) {
      return { failure: "other", wroteNothing: false };
    }
    return { failure: null, wroteNothing: false };
  }

  /** Removes any ready archive currently associated with a site. */
  private removeSiteArchive(siteId: string): void {
    const previousJobId = this.archiveBySite.get(siteId);
    if (previousJobId !== undefined) {
      this.readyArchives.delete(previousJobId);
      this.archiveBySite.delete(siteId);
    }
  }

  /** Registers a newly completed archive and replaces any earlier one on the same site. */
  private installSiteArchive(jobId: string, siteId: string): void {
    this.removeSiteArchive(siteId);
    this.readyArchives.set(jobId, siteId);
    this.archiveBySite.set(siteId, jobId);
  }

  /** Records a new job or returns the existing status for an idempotent jobId. */
  private enqueueJob(
    action: SimBackupJob["action"],
    jobId: string,
    siteId: string,
    options: {
      staged?: boolean;
      stageSource?: string;
      snapshotIdsToForget?: readonly string[];
      jobIdsToForget?: readonly string[];
      requiredSnapshotId?: string;
      failure?: BackupFailureClass | undefined;
      createsVolumeFor?: string | null;
      target: SimTarget;
      scope: BackupResticRepoKind;
      effectiveKeyHash: string;
      /** A restore's second source: tried, once, only after the first one failed with the mark. */
      fallback?: {
        readonly snapshotId: string;
        readonly target: SimTarget;
        readonly scope: BackupResticRepoKind;
        readonly keyHash: string;
      };
    },
  ): BackupJobStatus {
    const existing = this.jobs.get(jobId);
    if (existing) {
      return cloneJobStatus(existing);
    }
    this.assertCanStartJob(siteId);
    if (action === "archive" || action === "stackArchive") {
      this.removeSiteArchive(siteId);
    }
    const repoStore = options.staged ? new Map<string, SimulatedRepoState>() : this.repoStoreFor(options.target);
    const repoKey = repoKeyOf(options.target, options.scope);
    const first = options.staged ? { failure: null, wroteNothing: false } : this.evaluateRepoSource({
      target: options.target,
      scope: options.scope,
      keyHash: options.effectiveKeyHash,
      ...(options.requiredSnapshotId !== undefined ? { requiredSnapshotId: options.requiredSnapshotId } : {}),
      ...(options.failure !== undefined ? { forcedFailure: options.failure } : {}),
      isStackRestore: action === "stackRestore",
    });
    let plannedFailure = first.failure;
    let plannedWroteNothing = first.wroteNothing;
    let usedFallback = false;
    if (options.fallback !== undefined && plannedFailure !== null && plannedWroteNothing) {
      // The same job goes on with the second source; its end is the end of the job. The next queued failure is its own.
      const second = this.evaluateRepoSource({
        target: options.fallback.target,
        scope: options.fallback.scope,
        keyHash: options.fallback.keyHash,
        requiredSnapshotId: options.fallback.snapshotId,
        isStackRestore: true,
      });
      plannedFailure = second.failure;
      plannedWroteNothing = second.wroteNothing;
      usedFallback = true;
    }
    const job: SimBackupJob = {
      action,
      jobId,
      siteId,
      repoStore,
      repoKey,
      staged: !!options.staged,
      ...(options.stageSource ? { stageSource: options.stageSource } : {}),
      effectiveKeyHash: options.effectiveKeyHash,
      createsVolumeFor: options.createsVolumeFor ?? null,
      snapshotIdsToForget: options.snapshotIdsToForget ? [...options.snapshotIdsToForget] : [],
      jobIdsToForget: options.jobIdsToForget ? [...options.jobIdsToForget] : [],
      plannedFailure,
      plannedWroteNothing,
      usedFallback,
      state: "running",
      failure: null,
      snapshot: null,
      archive: null,
    };
    this.jobs.set(jobId, job);
    return cloneJobStatus(job);
  }

  /** Returns the current status of a job, settling it when not held. */
  private queryJobStatus(jobId: string): BackupJobStatus {
    const job = this.jobs.get(jobId);
    if (!job) {
      return {
        jobId,
        state: "unknown",
        failure: null,
        snapshot: null,
      };
    }
    if (job.state === "running" && !this.held) {
      this.settleJob(job);
    }
    return cloneJobStatus(job);
  }

  /** Reads a deterministic chunk from a ready archive or throws its coded state error. */
  private readArchiveChunk(
    jobId: string,
    offset: number,
    length: number,
  ): BackupsResultByAction["readArchive"] {
    const job = this.jobs.get(jobId);
    if ((job?.action === "archive" || job?.action === "stackArchive") && job.state === "running") {
      throw new ExecutorCodedError("archive_preparing", "RESOURCE_LOCKED");
    }
    if (!this.readyArchives.has(jobId)) {
      throw new ExecutorCodedError("archive_gone", "NOT_FOUND");
    }
    if (offset >= SIM_ARCHIVE_SIZE_BYTES) {
      return {
        dataBase64: "",
        size: SIM_ARCHIVE_SIZE_BYTES,
        eof: true,
      };
    }
    const slice = buildArchiveSlice(jobId, offset, length);
    return {
      dataBase64: slice.toString("base64"),
      size: SIM_ARCHIVE_SIZE_BYTES,
      eof: offset + slice.length >= SIM_ARCHIVE_SIZE_BYTES,
    };
  }

  private assertCanStartJob(siteId: string): void {
    if (this.engineLanes.has(siteId)) {
      throw new ExecutorCodedError("Another backup job is already in progress", "RESOURCE_LOCKED");
    }
    let runningTotal = 0;
    for (const job of this.jobs.values()) {
      if (job.state !== "running") {
        continue;
      }
      if (job.siteId === siteId) {
        throw new ExecutorCodedError(
          "A backup job is already running for this site",
          "RESOURCE_LOCKED",
        );
      }
      runningTotal += 1;
    }
    if (runningTotal >= MAX_RUNNING_JOBS) {
      throw new ExecutorCodedError(
        "Maximum concurrent backup jobs reached",
        "RESOURCE_LOCKED",
      );
    }
  }

  private settleJob(job: SimBackupJob): void {
    // The real runner keeps a volume it created on success and on undo_incomplete only.
    if (
      job.createsVolumeFor !== null &&
      (job.plannedFailure === null || job.plannedFailure === "undo_incomplete")
    ) {
      const state = this.siteStateOf(job.createsVolumeFor);
      this.siteStates.set(job.createsVolumeFor, { ...state, filesVolume: true });
    }
    if (job.plannedFailure !== null) {
      job.state = "failed";
      job.failure = job.plannedFailure;
      job.snapshot = null;
      job.archive = null;
      return;
    }
    if (job.action === "panelStart" || job.action === "start") {
      let repo = job.repoStore.get(job.repoKey);
      if (repo !== undefined && repo.keyHash !== job.effectiveKeyHash) {
        job.state = "failed";
        job.failure = "wrong_key";
        job.snapshot = null;
        job.archive = null;
        return;
      }
      if (repo === undefined) {
        repo = { keyHash: job.effectiveKeyHash, snapshots: new Map() };
        job.repoStore.set(job.repoKey, repo);
      }
      const snapshot = createSimulatedSnapshot();
      repo.snapshots.set(snapshot.snapshotId, { snapshotId: snapshot.snapshotId, jobId: job.stageSource ?? job.jobId });
      if (job.staged) this.stages.set(job.jobId, repo);
      if (job.stageSource) this.stages.delete(job.stageSource);
      job.state = "succeeded";
      job.failure = null;
      job.snapshot = snapshot;
      job.archive = null;
      return;
    }
    if (job.action === "forget") {
      const repo = job.repoStore.get(job.repoKey);
      if (repo !== undefined) {
        if (repo.keyHash !== job.effectiveKeyHash) {
          job.state = "failed";
          job.failure = "wrong_key";
          job.snapshot = null;
          job.archive = null;
          return;
        }
        const toRemove = new Set(job.snapshotIdsToForget);
        const tagged = new Set(job.jobIdsToForget);
        for (const [snapshotId, meta] of repo.snapshots.entries()) {
          if (toRemove.has(snapshotId) || tagged.has(meta.jobId)) {
            repo.snapshots.delete(snapshotId);
          }
        }
      }
      job.state = "succeeded";
      job.failure = null;
      job.snapshot = null;
      job.archive = null;
      return;
    }
    if (job.action === "archive" || job.action === "stackArchive") {
      const readyAtMs = Date.now();
      job.state = "succeeded";
      job.failure = null;
      job.snapshot = null;
      job.archive = {
        sizeBytes: SIM_ARCHIVE_SIZE_BYTES,
        readyAt: new Date(readyAtMs).toISOString(),
        expiresAt: new Date(readyAtMs + SIM_ARCHIVE_TTL_MS).toISOString(),
      };
      this.installSiteArchive(job.jobId, job.siteId);
      return;
    }
    job.state = "succeeded";
    job.failure = null;
    job.snapshot = null;
    job.archive = null;
  }
}
