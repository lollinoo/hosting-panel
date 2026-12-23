import { z } from "zod";
import { BACKUP_TARGET_ID_PATTERN } from "../ipc-schemas.js";
import type { OperationKind } from "../operations.js";
import { APP_TEMPLATE_LIMITS, AppStackKeySchema } from "./limits.js";
import { AppEntityIdSchema } from "./stack-ids.js";
import type { AppStackStatus } from "./stack-status.js";

/**
 * Backup and restore of an application (ADR-0038). A family of its own beside the seven stack kinds: these
 * operations have no deployment row, never pass through `updating`, and bring the application back with a chained
 * `stack.start` / `stack.restart` operation.
 */
export const APP_STACK_BACKUP_OPERATION_KINDS = [
  "stack.backup",
  "stack.restore",
  "stack.prune",
  // A server administrator downloads one backup (#61): the file is prepared from a copy, the application is not touched.
  "stack.download",
] as const satisfies readonly OperationKind[];
export type AppStackBackupOperationKind = (typeof APP_STACK_BACKUP_OPERATION_KINDS)[number];

export const APP_STACK_BACKUP_STEP_KEYS = ["validate", "unpublish", "stop", "copy", "restore", "expire", "prepare", "settle"] as const;
export type AppStackBackupStepKey = (typeof APP_STACK_BACKUP_STEP_KEYS)[number];

/** Shown to the customer: no technical object is named. */
export const APP_STACK_BACKUP_STEP_LABELS: Readonly<Record<AppStackBackupStepKey, string>> = Object.freeze({
  validate: "Check the request",
  unpublish: "Withdraw the web addresses",
  stop: "Stop the application",
  copy: "Save a copy of the data",
  restore: "Put the saved data back",
  expire: "Remove old backups",
  prepare: "Prepare the download",
  settle: "Finish",
});

export const APP_STACK_BACKUP_STEPS_BY_KIND: Readonly<Record<AppStackBackupOperationKind, readonly AppStackBackupStepKey[]>> =
  Object.freeze({
    "stack.backup": ["validate", "unpublish", "stop", "copy", "settle"],
    // `copy` is the safety backup of the data as they are now.
    "stack.restore": ["validate", "unpublish", "stop", "copy", "restore", "settle"],
    "stack.prune": ["validate", "expire", "settle"],
    // Nothing is stopped and nothing is copied: the archive is read from a good copy, in its own job.
    "stack.download": ["validate", "prepare", "settle"],
  });

export function appStackBackupOperationSteps(kind: AppStackBackupOperationKind): { key: AppStackBackupStepKey; label: string }[] {
  return APP_STACK_BACKUP_STEPS_BY_KIND[kind].map((key) => ({ key, label: APP_STACK_BACKUP_STEP_LABELS[key] }));
}

/**
 * Outbox payload. `backupId` is the row the operation writes (the `pre_restore` safety backup for a restore, null
 * for a prune); `sourceBackupId` is the backup a restore reads.
 */
export const AppStackBackupOperationPayloadSchema = z.object({
  stackId: AppEntityIdSchema,
  backupId: AppEntityIdSchema.nullable(),
  sourceBackupId: AppEntityIdSchema.nullable(),
});
export type AppStackBackupOperationPayload = z.infer<typeof AppStackBackupOperationPayloadSchema>;

/**
 * Status the application takes when a backup or a restore is accepted: a live application is stopped first, a
 * stopped one stays stopped. `null` = refused (busy, draft, unknown, deleted).
 */
export function appStackBackupEnqueueTarget(current: AppStackStatus): AppStackStatus | null {
  if (current === "running" || current === "degraded" || current === "failed") return "stopping";
  return current === "stopped" ? "stopped" : null;
}

/**
 * Why the request transaction refuses a backup or a restore now, or null when its lock and status checks pass, like
 * appStackEnqueueRefusal: an active operation holding the stack's lock first (`locked`), then the stored status
 * (`status`). What only the request knows (data, destination, the backup to restore, the hourly limit) comes after.
 */
export function appStackBackupEnqueueRefusal(stored: AppStackStatus, locked: boolean): "locked" | "status" | null {
  if (locked) return "locked";
  return appStackBackupEnqueueTarget(stored) === null ? "status" : null;
}

/** `scheduled`: made by the nightly phase when the application's switch is on (ADR-0038 K12). */
export const APP_STACK_BACKUP_KINDS = ["manual", "pre_restore", "scheduled"] as const;
export type AppStackBackupKind = (typeof APP_STACK_BACKUP_KINDS)[number];
export const APP_STACK_BACKUP_STATUSES = ["running", "succeeded", "partial", "failed"] as const;
export type AppStackBackupStatus = (typeof APP_STACK_BACKUP_STATUSES)[number];
export const APP_STACK_BACKUP_COPY_STATUSES = ["running", "succeeded", "failed"] as const;
export type AppStackBackupCopyStatus = (typeof APP_STACK_BACKUP_COPY_STATUSES)[number];
export const APP_STACK_RESTORE_STATUSES = ["running", "succeeded", "failed"] as const;
export type AppStackRestoreStatus = (typeof APP_STACK_RESTORE_STATUSES)[number];

/** Safety backups (`pre_restore`) kept per application, in their own slots like the sites' `pre_update` copies. */
export const APP_STACK_PRE_RESTORE_BACKUPS_KEPT = 3;
/** Backups and restores a customer may start per application per hour; administrators are not limited. */
export const APP_STACK_BACKUP_ACTIONS_PER_HOUR = 6;
export const APP_STACK_BACKUP_ACTION_WINDOW_MS = 3_600_000;

/**
 * The idempotency keys of an organisation are one list, whoever asks. The nightly phase names its backup by this prefix
 * (`app-backup:<application>:<run day>`), so a key a customer sends never starts with it: the night's key is never taken
 * first by a request that is not the night's (ADR-0038 K12).
 */
export const APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX = "app-backup:";
export const FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX = "failover-restore:";
export const HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX = "host-drain:";
export const WARM_SYNC_IDEMPOTENCY_KEY_PREFIX = "warm-sync:";

/**
 * Every prefix of an idempotency key the server builds for its own work from a value anyone can guess (an application's
 * id, a day, an operation's id), and that a request therefore never takes (#354, ADR-0038 K12). A key is taken by the
 * first operation that carries it, so a request that took one first would stop the server's own work of that day or
 * that operation. `requireIdempotencyKey` refuses a new request whose key starts with one of them (the comparison is on
 * the trimmed key and case-sensitive, like the keys themselves); a key already stored is never touched.
 *
 * - `app-backup:<application>:<day>`: the night's backup of an application.
 * - `app-prune:<application>:<day>`: the night's clean-up of an application's old backups.
 * - `failover-restore:`: an automatic failover restore of a site after quorum confirms a node offline.
 * - `host-drain:<operation>:<site>`: a site move started while draining a host.
 * - `panel-backup:<day>`: the night's copy of the panel itself.
 * - `resume:<operation>`: the start of an application after the backup or restore that stopped it.
 * - `warm-sync:<site>:<bucket>`: a scheduled warm-failover sync of a site.
 *
 * A key with a random part the server alone knows (the routes the observer writes, the deploy a change of the primary
 * address queues) is not guessable and is not listed.
 * A test lists every key the server builds in the api and the database package and asserts its prefix is here.
 */
export const RESERVED_IDEMPOTENCY_KEY_PREFIXES: readonly string[] = [
  APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX,
  "app-prune:",
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX,
  "panel-backup:",
  "resume:",
  WARM_SYNC_IDEMPOTENCY_KEY_PREFIX,
];

/**
 * Why the nightly phase did not save an application on its night (ADR-0038 K12). A closed list: the tab words each one,
 * and none names an object. `no_space`: the destination would refuse the copy, so the application was not stopped.
 * `queue_failed`: queuing its backup failed for a reason the phase does not know; the phase goes on with the next one.
 * `no_destination`: the administrator chose destinations for this application and none of them can be used now (switched
 * off, archived, its settings gone): it is not saved anywhere else (ADR-0038 K14), and the administrator is told.
 */
export const APP_STACK_BACKUP_SKIP_REASONS = [
  "operation_in_progress",
  "degraded",
  "failed",
  "unknown",
  "no_data",
  "no_space",
  "not_ready",
  "queue_failed",
  "no_destination",
] as const;
export type AppStackBackupSkipReason = (typeof APP_STACK_BACKUP_SKIP_REASONS)[number];

/**
 * What the nightly phase does with an application by its stored status: null = it is saved (a running one is stopped
 * for its copy and started again, a stopped one stays stopped), a reason = it is skipped and the night is recorded.
 * One entry per status, so a status added later fails the typecheck here instead of being saved or skipped by chance.
 */
const SCHEDULED_BACKUP_SKIP_BY_STATUS: Readonly<Record<AppStackStatus, AppStackBackupSkipReason | null>> = Object.freeze({
  draft: "not_ready",
  queued: "operation_in_progress",
  deploying: "operation_in_progress",
  running: null,
  degraded: "degraded",
  failed: "failed",
  unknown: "unknown",
  stopping: "operation_in_progress",
  stopped: null,
  starting: "operation_in_progress",
  updating: "operation_in_progress",
  deleting: "not_ready",
  deleted: "not_ready",
  delete_failed: "not_ready",
});
export function appStackScheduledBackupSkip(status: AppStackStatus): AppStackBackupSkipReason | null {
  return SCHEDULED_BACKUP_SKIP_BY_STATUS[status];
}

/** Why «Create backup» is not offered; null when it is. */
export const APP_STACK_BACKUP_UNAVAILABLE_REASONS = ["not_available", "no_destination", "no_data"] as const;
export type AppStackBackupUnavailableReason = (typeof APP_STACK_BACKUP_UNAVAILABLE_REASONS)[number];

const IsoDateTimeSchema = z.string().datetime({ offset: true });
/** A backup problem class or an ErrorCode, never free text. */
const ProblemSchema = z.string().max(64).nullable();

export const CreateAppStackBackupInputSchema = z.object({}).strict();
export const RestoreAppStackBackupInputSchema = z.object({ confirmName: z.string().max(64) }).strict();
export type RestoreAppStackBackupInput = z.infer<typeof RestoreAppStackBackupInputSchema>;

export const DeletedAppStackBackupDtoSchema = z.object({
  id: AppEntityIdSchema,
  stackName: z.string(),
  templateVersionId: AppEntityIdSchema,
  startedAt: IsoDateTimeSchema,
  volumeKeys: z.array(AppStackKeySchema).max(APP_TEMPLATE_LIMITS.volumes),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type DeletedAppStackBackupDto = z.infer<typeof DeletedAppStackBackupDtoSchema>;

export const AppStackBackupDtoSchema = z.object({
  sourceStackName: z.string().optional(),
  id: AppEntityIdSchema,
  kind: z.enum(APP_STACK_BACKUP_KINDS),
  status: z.enum(APP_STACK_BACKUP_STATUSES),
  problem: ProblemSchema,
  sizeBytes: z.number().int().nonnegative().nullable(),
  volumeKeys: z.array(AppStackKeySchema).max(APP_TEMPLATE_LIMITS.volumes),
  // One per destination, by priority. No destination name, address or path.
  copies: z.array(
    z.object({
      priority: z.number().int().positive(),
      status: z.enum(APP_STACK_BACKUP_COPY_STATUSES),
      problem: ProblemSchema,
    }),
  ),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.nullable(),
  /** The last restore that read this backup. */
  restore: z
    .object({ status: z.enum(APP_STACK_RESTORE_STATUSES), problem: ProblemSchema, at: IsoDateTimeSchema.nullable() })
    .nullable(),
  /** At least one good copy, and data that still belongs to the application. */
  restorable: z.boolean(),
  /** A backup, made by hand or a safety one, taken while the data were half written (see goBackTo). */
  incompleteData: z.boolean(),
  /** The application has data today that this backup does not hold (a volume added after it): a restore leaves that data as it is. */
  lacksCurrentData: z.boolean(),
});
export type AppStackBackupDto = z.infer<typeof AppStackBackupDtoSchema>;

export const AppStackBackupsDtoSchema = z.object({
  liveCopy: z.literal(true).optional(),
  backups: z.array(AppStackBackupDtoSchema), // newest first
  unavailableReason: z.enum(APP_STACK_BACKUP_UNAVAILABLE_REASONS).nullable(),
  /**
   * While the data are half written (the newest action of the application that decides, a restore that was not
   * cancelled or another action that succeeded, backups and clean-ups aside, is a restore that left them so): the safety
   * backup that holds them whole, to restore. A start takes them as they are once it succeeded.
   */
  goBackTo: AppEntityIdSchema.nullable(),
});
export type AppStackBackupsDto = z.infer<typeof AppStackBackupsDtoSchema>;

/**
 * The nightly switch of an application (ADR-0038 K12). `lastSkip`: the night the application was not saved and why,
 * until a later night is handled. `canChange`: the viewer holds `app.control` on this application.
 */
export const AppStackBackupScheduleDtoSchema = z
  .object({
    enabled: z.boolean(),
    lastSkip: z
      .object({ night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.enum(APP_STACK_BACKUP_SKIP_REASONS) })
      .strict()
      .nullable(),
    canChange: z.boolean(),
  })
  .strict();
export type AppStackBackupScheduleDto = z.infer<typeof AppStackBackupScheduleDtoSchema>;
export const UpdateAppStackBackupScheduleInputSchema = z.object({ enabled: z.boolean() }).strict();
export type UpdateAppStackBackupScheduleInput = z.infer<typeof UpdateAppStackBackupScheduleInputSchema>;

// --- the server administrator's download (#61) ------------------------------------------------------------------------

/** What the archive of a backup is doing; absent while none was asked for. */
export const APP_STACK_ARCHIVE_STATUSES = ["preparing", "ready", "failed"] as const;
export type AppStackArchiveStatus = (typeof APP_STACK_ARCHIVE_STATUSES)[number];

const BackupTargetIdSchema = z.string().regex(BACKUP_TARGET_ID_PATTERN);

/** Body of the prepare route. `{}` takes the first good copy; `targetId` names the copy to read (a destination of this backup). */
export const PrepareAppStackDownloadInputSchema = z.object({ targetId: BackupTargetIdSchema.optional() }).strict();
export type PrepareAppStackDownloadInput = z.infer<typeof PrepareAppStackDownloadInputSchema>;

/**
 * One good backup as the server administrator sees it. The destinations are named as the administrator named them
 * (the name of the destination, never its address, bucket or path); no snapshot id or job id ever leaves the server.
 */
export const AdminAppStackBackupDtoSchema = z
  .object({
    id: AppEntityIdSchema,
    kind: z.enum(APP_STACK_BACKUP_KINDS),
    startedAt: IsoDateTimeSchema,
    sizeBytes: z.number().int().nonnegative().nullable(),
    /** The good copies, by priority: the first one is read unless the request names another. */
    destinations: z
      .array(z.object({ targetId: BackupTargetIdSchema, name: z.string().min(1).max(120), kind: z.enum(["s3", "local", "cloud"]) }).strict())
      .min(1)
      .max(2),
    archive: z
      .object({ status: z.enum(APP_STACK_ARCHIVE_STATUSES), readyUntil: IsoDateTimeSchema.nullable(), problem: ProblemSchema })
      .strict()
      .nullable(),
  })
  .strict();
export type AdminAppStackBackupDto = z.infer<typeof AdminAppStackBackupDtoSchema>;

export const AdminAppStackBackupsDtoSchema = z
  .object({
    /** False where this server runs no application backups: nothing can be downloaded. */
    available: z.boolean(),
    backups: z.array(AdminAppStackBackupDtoSchema), // newest first
  })
  .strict();
export type AdminAppStackBackupsDto = z.infer<typeof AdminAppStackBackupsDtoSchema>;

/** What the prepare route answers: the operation that prepares the archive, to follow. */
export const AdminAppStackDownloadAcceptedDtoSchema = z
  .object({ stackId: AppEntityIdSchema, backupId: AppEntityIdSchema, operationId: z.string().min(1).max(128) })
  .strict();
export type AdminAppStackDownloadAcceptedDto = z.infer<typeof AdminAppStackDownloadAcceptedDtoSchema>;
