import { z } from "zod";
import {
  BackupAccessKeyIdSchema,
  BackupBucketSchema,
  BackupEndpointSchema,
  BackupPrefixSchema,
  BackupProblemSchema,
  BackupRegionSchema,
  BackupSecretAccessKeySchema,
} from "./backups.js";
import { BACKUP_TARGET_ID_PATTERN, BackupTargetSchema } from "./ipc-schemas.js";

export const BACKUP_TARGET_KINDS = ["s3", "local", "cloud"] as const;
export type BackupTargetKind = (typeof BACKUP_TARGET_KINDS)[number];

export const BACKUP_POLICY_SCOPES = ["default_site", "site", "panel"] as const;
export type BackupPolicyScope = (typeof BACKUP_POLICY_SCOPES)[number];

export const BACKUP_COPY_STATUSES = ["running", "succeeded", "failed", "missing", "unknown"] as const;
export type BackupCopyStatus = (typeof BACKUP_COPY_STATUSES)[number];

/** A policy chooses at most two targets (priority 1 and 2). */
export const MAX_BACKUP_POLICY_TARGETS = 2;

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);
const BytesSchema = z.number().int().nonnegative();
const RetentionDaysSchema = z.number().int().min(1).max(365);
const KindSchema = z.enum(BACKUP_TARGET_KINDS);
export const CloudProviderSchema = z.enum(["drive", "onedrive", "dropbox", "webdav", "sftp"]);

export const BackupTargetIdSchema = z.string().regex(BACKUP_TARGET_ID_PATTERN);
export type BackupTargetId = z.infer<typeof BackupTargetIdSchema>;

const TargetNameSchema = z.string().trim().min(1).max(128);
const FaultDomainIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v));

const areDistinct = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;
const NOT_DISTINCT = { error: "target_ids_not_distinct" } as const;
const PolicyTargetIdsSchema = z
  .array(BackupTargetIdSchema)
  .max(MAX_BACKUP_POLICY_TARGETS)
  .refine(areDistinct, NOT_DISTINCT);

/** Location and access key of an S3 target; the secret is write-only and never part of a config. */
export const S3BackupTargetConfigSchema = BackupTargetSchema.omit({ secretAccessKey: true }).strict();
export type S3BackupTargetConfig = z.infer<typeof S3BackupTargetConfigSchema>;

// A local target has no path field at all: the root comes from the server configuration.
export const CreateBackupTargetInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("s3"),
      name: TargetNameSchema,
      enabled: z.boolean().default(true),
      customerSelectable: z.boolean().default(false),
      endpoint: BackupEndpointSchema,
      region: BackupRegionSchema,
      bucket: BackupBucketSchema,
      prefix: BackupPrefixSchema.default(""),
      accessKeyId: BackupAccessKeyIdSchema,
      secretAccessKey: BackupSecretAccessKeySchema,
      faultDomainId: FaultDomainIdSchema.nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("local"),
      name: TargetNameSchema,
      enabled: z.boolean().default(true),
      customerSelectable: z.boolean().default(false),
      faultDomainId: FaultDomainIdSchema.nullable().optional(),
    })
    .strict(),
]);
export type CreateBackupTargetInput = z.infer<typeof CreateBackupTargetInputSchema>;

// Changing endpoint, bucket or prefix makes the API create a new target and archive the old one.
export const UpdateBackupTargetInputSchema = z
  .object({
    name: TargetNameSchema,
    enabled: z.boolean(),
    customerSelectable: z.boolean(),
    mandatory: z.boolean().optional(),
    /** null = inherit the policy retention. */
    retentionDays: RetentionDaysSchema.nullable(),
    archived: z.literal(true),
    endpoint: BackupEndpointSchema,
    region: BackupRegionSchema,
    bucket: BackupBucketSchema,
    prefix: BackupPrefixSchema,
    accessKeyId: BackupAccessKeyIdSchema,
    secretAccessKey: BackupSecretAccessKeySchema,
    faultDomainId: FaultDomainIdSchema.nullable(),
  })
  .partial()
  .strict()
  .refine((input) => Object.keys(input).length > 0, { error: "update_empty" });
export type UpdateBackupTargetInput = z.infer<typeof UpdateBackupTargetInputSchema>;

/** Optional body of POST /v1/admin/backup-targets/:targetId/test; `{}` stays valid. */
export const TestBackupTargetInputSchema = z
  .object({
    hostId: EntityIdSchema.optional(),
  })
  .strict();
export type TestBackupTargetInput = z.infer<typeof TestBackupTargetInputSchema>;

/** Administrator view: location and access key id are visible, the secret only as a flag. */
export const AdminBackupTargetDtoSchema = z
  .object({
    id: BackupTargetIdSchema,
    kind: KindSchema,
    provider: CloudProviderSchema.optional(),
    name: z.string(),
    enabled: z.boolean(),
    customerSelectable: z.boolean(),
    mandatory: z.boolean().optional(),
    legacy: z.boolean(),
    archivedAt: IsoDateTimeSchema.nullable(),
    retentionDays: RetentionDaysSchema.nullable(),
    faultDomainId: z.string().min(1).max(128).nullable().optional(),
    s3: S3BackupTargetConfigSchema.extend({ secretAccessKeySet: z.literal(true) }).strict().nullable(),
    local: z
      .object({ root: z.string().nullable(), initializedAt: IsoDateTimeSchema.nullable() })
      .strict()
      .nullable(),
    lastTest: z
      .object({
        at: IsoDateTimeSchema,
        outcome: z.enum(["ok", "failed"]),
        problem: BackupProblemSchema.nullable(),
        availableBytes: BytesSchema.nullable(),
        totalBytes: BytesSchema.nullable(),
      })
      .strict()
      .nullable(),
    usage: z
      .object({
        policies: z.array(z.enum(BACKUP_POLICY_SCOPES)),
        copies: BytesSchema,
        /** Applications that are not deleted and chose this destination (ADR-0038 K14): while it is not 0 the destination cannot be deleted. */
        applications: BytesSchema,
      })
      .strict(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type AdminBackupTargetDto = z.infer<typeof AdminBackupTargetDtoSchema>;

export const BackupTargetsDtoSchema = z
  .object({
    targets: z.array(AdminBackupTargetDtoSchema),
    /** False when this install cannot offer a local target (no managed root). */
    localRootConfigured: z.boolean(),
  })
  .strict();
export type BackupTargetsDto = z.infer<typeof BackupTargetsDtoSchema>;

/** Customer view of a destination: an id and a kind, no name, endpoint, bucket or path. */
export const BackupTargetChoiceDtoSchema = z.object({ id: BackupTargetIdSchema, kind: KindSchema }).strict();
export type BackupTargetChoiceDto = z.infer<typeof BackupTargetChoiceDtoSchema>;

export const BackupPolicyTargetDtoSchema = z
  .object({
    targetId: BackupTargetIdSchema,
    kind: KindSchema,
    priority: z.union([z.literal(1), z.literal(2)]),
    required: z.boolean(),
  })
  .strict();
export type BackupPolicyTargetDto = z.infer<typeof BackupPolicyTargetDtoSchema>;

export const BackupPolicyDtoSchema = z
  .object({
    scope: z.enum(["default_site", "panel"]),
    siteId: z.null(),
    /** null for the panel policy: it has no schedule of its own. */
    scheduleHourUtc: z.number().int().min(0).max(23).nullable(),
    retentionDays: RetentionDaysSchema,
    targets: z.array(BackupPolicyTargetDtoSchema).max(MAX_BACKUP_POLICY_TARGETS),
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type BackupPolicyDto = z.infer<typeof BackupPolicyDtoSchema>;

export const UpdateDefaultSiteBackupPolicyInputSchema = z
  .object({
    scheduleHourUtc: z.number().int().min(0).max(23),
    retentionDays: RetentionDaysSchema,
    /** Order is the priority. */
    targetIds: PolicyTargetIdsSchema,
  })
  .partial()
  .strict();
export type UpdateDefaultSiteBackupPolicyInput = z.infer<typeof UpdateDefaultSiteBackupPolicyInputSchema>;

export const UpdatePanelBackupPolicyInputSchema = z
  .object({ retentionDays: RetentionDaysSchema, targetIds: PolicyTargetIdsSchema })
  .partial()
  .strict();
export type UpdatePanelBackupPolicyInput = z.infer<typeof UpdatePanelBackupPolicyInputSchema>;

/** A site chooses destinations only; null means inherit the default policy. */
export const SetSiteBackupPolicyInputSchema = z
  .object({
    targetIds: z
      .array(BackupTargetIdSchema)
      .min(1)
      .max(MAX_BACKUP_POLICY_TARGETS)
      .refine(areDistinct, NOT_DISTINCT)
      .nullable(),
  })
  .strict();
export type SetSiteBackupPolicyInput = z.infer<typeof SetSiteBackupPolicyInputSchema>;

export const SiteBackupPolicyDtoSchema = z
  .object({
    targetIds: z.array(BackupTargetIdSchema).max(MAX_BACKUP_POLICY_TARGETS),
    inherited: z.boolean(),
    choices: z.array(BackupTargetChoiceDtoSchema),
  })
  .strict();
export type SiteBackupPolicyDto = z.infer<typeof SiteBackupPolicyDtoSchema>;

/**
 * The destinations a server administrator chose for one application (ADR-0038 K14). One or two distinct ids, the first
 * one is priority 1; `null` means no choice of its own: the application uses the destinations of the default policy.
 * Ids only, so a name, a path or a bucket never travels with it.
 */
export const SetAppStackBackupTargetsInputSchema = z
  .object({
    targetIds: z
      .array(BackupTargetIdSchema)
      .min(1)
      .max(MAX_BACKUP_POLICY_TARGETS)
      .refine(areDistinct, NOT_DISTINCT)
      .nullable(),
  })
  .strict();
export type SetAppStackBackupTargetsInput = z.infer<typeof SetAppStackBackupTargetsInputSchema>;

/** What the administrator's page reads back: the choice as it is stored, a destination archived since included. */
export const AppStackBackupTargetsDtoSchema = SetAppStackBackupTargetsInputSchema;
export type AppStackBackupTargetsDto = z.infer<typeof AppStackBackupTargetsDtoSchema>;

/** One copy of a site backup on one destination; no snapshot id for customers. */
export const SiteBackupCopyDtoSchema = z
  .object({
    ownerArchive: z.literal(true).optional(),
    targetId: BackupTargetIdSchema,
    kind: KindSchema,
    status: z.enum(BACKUP_COPY_STATUSES),
    sizeBytes: BytesSchema.nullable(),
    problem: BackupProblemSchema.nullable(),
    startedAt: IsoDateTimeSchema,
    finishedAt: IsoDateTimeSchema.nullable(),
  })
  .strict();
export type SiteBackupCopyDto = z.infer<typeof SiteBackupCopyDtoSchema>;

const wallClock = {
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().min(1).max(64).refine((timeZone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone });
      return true;
    } catch {
      return false;
    }
  }),
};

export const BackupCalendarSchema = z.discriminatedUnion("frequency", [
  z.object({ frequency: z.literal("daily"), ...wallClock }).strict(),
  z.object({ frequency: z.literal("weekly"), ...wallClock, day: z.number().int().min(1).max(7) }).strict(),
  z.object({ frequency: z.literal("monthly"), ...wallClock, day: z.number().int().min(1).max(31) }).strict(),
]);
export type BackupCalendar = z.infer<typeof BackupCalendarSchema>;
export const BackupScheduleInputSchema = z.object({
  calendar: BackupCalendarSchema.nullable(),
  retentionDays: RetentionDaysSchema.nullable(),
}).strict();

/** Returns the local slot once its time passes. Repeated DST hours share one slot. */
export function dueBackupDay(calendar: BackupCalendar, now: Date): string | null {
  const local = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: calendar.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  if (`${local.hour}:${local.minute}` < calendar.time) return null;
  const date = `${local.year}-${local.month}-${local.day}`;
  if (calendar.frequency === "weekly" && (new Date(date).getUTCDay() || 7) !== calendar.day) return null;
  if (calendar.frequency === "monthly") {
    const lastDay = new Date(Date.UTC(Number(local.year), Number(local.month), 0)).getUTCDate();
    if (Number(local.day) !== Math.min(calendar.day, lastDay)) return null;
  }
  return date;
}

/** Integer threshold comparisons avoid alerting early due to rounding. */
export function backupQuotaLevel(free: number | null, total: number | null): 80 | 95 | null {
  if (free === null || total === null || total <= 0 || free < 0) return null;
  return free <= total * 0.05 ? 95 : free <= total * 0.2 ? 80 : null;
}
