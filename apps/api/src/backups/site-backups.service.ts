import { Inject, Injectable } from "@nestjs/common";
import {
  DEFAULT_BACKUP_RETENTION_DAYS,
  MANUAL_BACKUPS_KEPT,
  isBackupAvailable,
  siteTypeKeyOf,
  type BackupArchiveDto,
  type BackupKind,
  type BackupLastRestoreDto,
  type CreateSiteBackupInput,
  type SiteBackupAcceptedDto,
  type SiteBackupDto,
  type SiteBackupsDto,
} from "@hosting-panel/contracts";
import {
  enqueueOperationTransactional,
  eq,
  findSiteHostInfo,
  getBackupTargetRow,
  getPolicy,
  insertSiteBackup,
  insertSiteBackupCopies,
  listSiteBackupCopies,
  listSiteBackups,
  resolveEffectiveTargets,
  managedBackupTargets,
  withMandatoryTargets,
  siteBackups,
  sites,
  type CopyRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type EffectiveTarget,
  type HostingPanelDatabase,
  type SiteBackupRow,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import type { AuthenticatedRequestContext } from "../auth/authz-context.service.js";
import { ControlPlaneError, resolveRequestId } from "../common/control-plane.error.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { isBackupOwner } from "./backup-owner.js";
import { BackupPoliciesService } from "./backup-policies.service.js";
import { BACKUP_LEASE_MS } from "./site-backups-applier.js";
import { appendUserBackupAudit, assertHeavyActionAllowed } from "./site-restore.service.js";

export const SITE_BACKUP_STEPS = [
  { key: "backup", label: "Back up files and databases" },
  { key: "retention", label: "Remove old backups" },
] as const satisfies readonly { key: string; label: string }[];

export const SITE_BACKUP_PRUNE_STEPS = [
  { key: "retention", label: "Remove old backups" },
] as const satisfies readonly { key: string; label: string }[];

export interface SiteBackupActor {
  readonly auth: AuthenticatedRequestContext;
  readonly req: FastifyRequest;
  readonly actionPrefix?: "site.backups" | "admin.site.backups";
}

export interface BackupSiteRef {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
  readonly siteUrl?: string | null;
}

export interface EnqueueBackupTxInput {
  readonly kind: BackupKind;
  readonly requestedByUserId?: string;
  readonly idempotencyKey?: string;
  /** One chosen destination instead of the site's effective ones (D-create); an administrator may pick any enabled one. */
  readonly targetId?: string;
  /** Explicit enabled, non-archived target IDs to pin instead of resolving effective targets (e.g., warm_sync). */
  readonly scheduledTargets?: readonly EffectiveTarget[];
  readonly explicitTargetIds?: readonly string[];
  readonly adminSelection?: boolean;
  readonly ownerSelection?: boolean;
  readonly targetHostId?: string | null;
}

export interface EnqueueBackupTxResult {
  readonly backupId: string;
  readonly operationId: string;
  readonly submittedAt: Date;
  readonly idempotentReplay: boolean;
}

function mapBackupArchiveDto(row: SiteBackupRow, nowMs: number): BackupArchiveDto | null {
  if (row.archiveStatus === null) {
    return null;
  }
  if (
    row.archiveStatus === "ready" &&
    (!row.archiveReadyUntil || row.archiveReadyUntil.getTime() <= nowMs)
  ) {
    return null;
  }
  return {
    status: row.archiveStatus,
    readyUntil: row.archiveReadyUntil ? row.archiveReadyUntil.toISOString() : null,
    problem: row.archiveProblem,
  };
}

function mapCopyDto(copy: CopyRow): SiteBackupDto["copies"][number] {
  return {
    targetId: copy.targetId,
    kind: copy.targetKind,
    ...(copy.archiveKeyVersion ? { ownerArchive: true as const } : {}),
    status: copy.status,
    sizeBytes: copy.sizeBytes,
    problem: copy.problem,
    startedAt: copy.startedAt.toISOString(),
    finishedAt: copy.finishedAt ? copy.finishedAt.toISOString() : null,
  };
}

function pickLastRestore(rows: readonly SiteBackupRow[]): BackupLastRestoreDto | null {
  const running = rows.find((row) => row.restoreStatus === "running");
  if (running) {
    return {
      backupId: running.id,
      backupStartedAt: running.startedAt.toISOString(),
      status: "running",
      finishedAt: null,
      problem: null,
    };
  }

  let latest: SiteBackupRow | null = null;
  for (const row of rows) {
    if (
      (row.restoreStatus === "succeeded" || row.restoreStatus === "failed") &&
      row.restoredAt !== null &&
      (!latest || row.restoredAt.getTime() > latest.restoredAt!.getTime())
    ) {
      latest = row;
    }
  }
  if (!latest) {
    return null;
  }

  return {
    backupId: latest.id,
    backupStartedAt: latest.startedAt.toISOString(),
    status: latest.restoreStatus as "succeeded" | "failed",
    finishedAt: latest.restoredAt!.toISOString(),
    problem: latest.restoreProblem,
  };
}

const notConfigured = (): ControlPlaneError =>
  new ControlPlaneError("VALIDATION_ERROR", "not_configured", {
    details: [{ message: "not_configured" }],
  });

/** A destination the caller named: one of the site's, or an enabled, live one (customers: only the offered ones). */
async function resolveRequestedTarget(
  tx: DatabaseExecutor,
  siteId: string,
  targetId: string,
  adminSelection: boolean,
  ownerOrgId?: string,
): Promise<EffectiveTarget[]> {
  const own = (await resolveEffectiveTargets(tx, siteId)).find((t) => t.targetId === targetId);
  const row = await getBackupTargetRow(tx, targetId);
  const usable =
    row !== null &&
    row.enabled &&
    row.archivedAt === null &&
    (row.organizationId === null ? (own || adminSelection || row.customerSelectable) : row.organizationId === ownerOrgId) &&
    (!row.legacySettings || Object.keys(row.config).length > 0);
  if (!usable || !row) {
    throw new ControlPlaneError("NOT_FOUND", "Backup destination not found");
  }
  const targets = await withMandatoryTargets(tx, [{ targetId, kind: row.kind, priority: 1, required: true }]);
  if (!targets.some((t) => t.targetId === targetId)) throw new ControlPlaneError("VALIDATION_ERROR", "too_many_targets");
  return targets;
}

/** Resolves an explicit ordered list of enabled, non-archived target IDs (S3-only for warm_sync). */
async function resolveExplicitTargets(
  tx: DatabaseExecutor,
  targetIds: readonly string[],
  requireS3: boolean,
): Promise<EffectiveTarget[]> {
  if (targetIds.length > 2) throw notConfigured();
  const seen = new Set<string>();
  const resolved: EffectiveTarget[] = [];
  for (const targetId of targetIds) {
    if (seen.has(targetId)) {
      continue;
    }
    seen.add(targetId);
    const row = await getBackupTargetRow(tx, targetId);
    const usable =
      row !== null &&
      row.organizationId === null &&
      row.enabled &&
      row.archivedAt === null &&
      (!row.legacySettings || Object.keys(row.config).length > 0) &&
      (!requireS3 || row.kind === "s3");
    if (!row || !usable) {
      throw notConfigured();
    }
    resolved.push({
      targetId: row.id,
      kind: row.kind,
      priority: resolved.length + 1,
      required: true,
    });
  }
  if (resolved.length === 0) {
    throw notConfigured();
  }
  return resolved;
}

/**
 * Inserts the logical backup row and one running copy per destination, pinned now: the executor later dispatches from
 * each copy's own target, never from the current settings (an in-flight job finishes on the repository it started on).
 */
export async function createBackupWithCopies(
  tx: DatabaseExecutor,
  site: { readonly id: string; readonly siteUrl?: string | null },
  input: {
    readonly kind: BackupKind;
    readonly operationId: string;
    readonly siteUrl?: string | null;
    readonly targets?: readonly EffectiveTarget[];
  },
): Promise<{ id: string }> {
  const selected = input.targets ?? (await resolveEffectiveTargets(tx, site.id));
  const targets = input.kind === "pre_update" ? await managedBackupTargets(tx, selected) : selected;
  if (targets.length === 0) {
    throw notConfigured();
  }
  let siteUrl = input.siteUrl ?? site.siteUrl;
  if (siteUrl === undefined) {
    const [siteRow] = await tx
      .select({ siteUrl: sites.siteUrl })
      .from(sites)
      .where(eq(sites.id, site.id))
      .limit(1);
    siteUrl = siteRow?.siteUrl ?? null;
  }
  const { id } = await insertSiteBackup(tx, {
    siteId: site.id,
    kind: input.kind,
    status: "running",
    operationId: input.operationId,
    siteUrl,
  });
  await insertSiteBackupCopies(tx, id, input.operationId, targets);
  return { id };
}

async function enqueueSiteBackupTx(
  tx: DatabaseExecutor,
  site: BackupSiteRef,
  input: EnqueueBackupTxInput,
): Promise<EnqueueBackupTxResult> {
  const resolvedTargetHostId =
    input.targetHostId !== undefined
      ? input.targetHostId
      : (await findSiteHostInfo(tx, site.id))?.hostId ?? null;
  const enqueued = await enqueueOperationTransactional(
    tx as unknown as HostingPanelDatabase,
    {
      organizationId: site.organizationId,
      kind: "site.backups.create",
      resourceType: "site",
      resourceId: site.id,
      ...(input.requestedByUserId !== undefined
        ? { requestedByUserId: input.requestedByUserId }
        : {}),
      ...(resolvedTargetHostId ? { targetHostId: resolvedTargetHostId } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      lockKey: `site:${site.id}`,
      leaseDurationMs: BACKUP_LEASE_MS,
      steps: SITE_BACKUP_STEPS,
      outboxPayload: { siteId: site.id },
    },
  );

  if (enqueued.idempotentReplay) {
    const [existing] = await tx
      .select({ id: siteBackups.id })
      .from(siteBackups)
      .where(eq(siteBackups.operationId, enqueued.operation.id))
      .limit(1);
    if (!existing) {
      throw new ControlPlaneError(
        "INTERNAL_ERROR",
        "Backup record for replayed operation was not found",
      );
    }
    return {
      backupId: existing.id,
      operationId: enqueued.operation.id,
      submittedAt: enqueued.operation.submittedAt,
      idempotentReplay: true,
    };
  }

  const targets = input.scheduledTargets ?? (
    input.explicitTargetIds !== undefined
      ? await resolveExplicitTargets(tx, input.explicitTargetIds, input.kind === "warm_sync")
      : input.targetId === undefined
        ? undefined
        : await resolveRequestedTarget(tx, site.id, input.targetId, input.adminSelection === true, input.ownerSelection ? site.organizationId : undefined));
  const { id: backupId } = await createBackupWithCopies(tx, site, {
    kind: input.kind,
    operationId: enqueued.operation.id,
    ...(targets ? { targets } : {}),
  });

  return {
    backupId,
    operationId: enqueued.operation.id,
    submittedAt: enqueued.operation.submittedAt,
    idempotentReplay: false,
  };
}

/** Manages listing and queuing encrypted backups for a managed site. */
@Injectable()
export class SiteBackupsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
  ) {}

  /** Enqueues a site backup operation and initial running row inside an existing transaction. */
  public static async enqueueBackupTx(
    tx: DatabaseExecutor,
    site: BackupSiteRef,
    input: EnqueueBackupTxInput,
  ): Promise<EnqueueBackupTxResult> {
    return enqueueSiteBackupTx(tx, site, input);
  }

  /** Enqueues a site backup operation and initial running row inside an existing transaction. */
  public async enqueueBackupTx(
    tx: DatabaseExecutor,
    site: BackupSiteRef,
    input: EnqueueBackupTxInput,
  ): Promise<EnqueueBackupTxResult> {
    return enqueueSiteBackupTx(tx, site, input);
  }

  /** Returns backup availability, settings summary, and sanitized backup history for a site. */
  public async list(site: Pick<BackupSiteRef, "id">): Promise<SiteBackupsDto> {
    const db = this.dbClient.db;
    const available = isBackupAvailable(this.config.runtimeBackend);
    const effective = await resolveEffectiveTargets(db, site.id);
    const configured = available && effective.length > 0;
    const retentionDays =
      (await getPolicy(db, "default_site")).retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
    const targets = effective.map((t) => ({ id: t.targetId, kind: t.kind }));

    if (!available) {
      return {
        available: false,
        configured,
        retentionDays,
        manualKept: MANUAL_BACKUPS_KEPT,
        runningOperationId: null,
        lastRestore: null,
        backups: [],
        targets,
      };
    }

    const rows = await listSiteBackups(db, site.id);
    const copies = await listSiteBackupCopies(
      db,
      rows.map((row) => row.id),
    );
    const runningOperationId = rows.find((row) => row.status === "running")?.operationId ?? null;
    const nowMs = Date.now();

    return {
      available: true,
      configured,
      retentionDays,
      manualKept: MANUAL_BACKUPS_KEPT,
      runningOperationId,
      lastRestore: pickLastRestore(rows),
      backups: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
        sizeBytes: row.sizeBytes,
        problem: row.problem,
        archive: mapBackupArchiveDto(row, nowMs),
        copies: (copies.get(row.id) ?? []).map(mapCopyDto),
      })),
      targets,
    };
  }

  /** Validates backup preconditions, checks heavy-action quota, queues a manual backup, and audits new requests. */
  public async create(
    site: BackupSiteRef,
    actor: SiteBackupActor,
    idempotencyKey: string,
    body: CreateSiteBackupInput = {},
  ): Promise<SiteBackupAcceptedDto> {
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Backups are only available on the linux-systemd runtime backend",
      );
    }
    // A site of no known type cannot be backed up: refuse it here, before a row, an operation or a quota charge exists,
    // instead of accepting it and letting the applier fail it later. The routes already answer 404 first; this is the
    // service's own guard.
    const [typed] = await this.dbClient.db
      .select({ siteType: sites.siteType })
      .from(sites)
      .where(eq(sites.id, site.id))
      .limit(1);
    if (!siteTypeKeyOf(typed?.siteType)) {
      throw new ControlPlaneError("NOT_SUPPORTED", "This kind of site cannot be backed up.", {
        details: [{ field: "siteId", reason: "site_type_not_backed_up", message: "site_type_not_backed_up" }],
      });
    }
    // A named destination is checked inside the transaction; otherwise the site must have a usable one.
    if (
      body.targetId === undefined &&
      !(await BackupPoliciesService.isSiteBackupConfigured(
        this.dbClient.db,
        this.config.runtimeBackend,
        site.id,
      ))
    ) {
      throw notConfigured();
    }
    if (site.status === "deploying" || site.status === "maintenance") {
      throw new ControlPlaneError("RESOURCE_LOCKED", "not_ready", {
        details: [{ message: "not_ready", reason: "not_ready" }],
      });
    }

    const result = await this.dbClient.db.transaction(async (tx) => {
      const enqueued = await enqueueSiteBackupTx(tx, site, {
        kind: "manual",
        requestedByUserId: actor.auth.user.id,
        idempotencyKey,
        ...(body.targetId !== undefined ? { targetId: body.targetId } : {}),
        ownerSelection: isBackupOwner(actor.auth, site.organizationId),
        adminSelection: actor.actionPrefix === "admin.site.backups",
      });

      if (!enqueued.idempotentReplay) {
        await assertHeavyActionAllowed(tx, site.id, actor, {
          id: enqueued.operationId,
          submittedAt: enqueued.submittedAt,
        });
        await appendUserBackupAudit(tx, site, actor, "create", {
          requestId: resolveRequestId(actor.req),
          backupId: enqueued.backupId,
          operationId: enqueued.operationId,
          kind: "manual",
        });
      }

      return enqueued;
    });

    return {
      siteId: site.id,
      backupId: result.backupId,
      operationId: result.operationId,
    };
  }
}
