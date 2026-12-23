import { Inject, Injectable } from "@nestjs/common";
import {
  DEFAULT_BACKUP_RETENTION_DAYS,
  SetSiteBackupPolicyInputSchema,
  UpdateDefaultSiteBackupPolicyInputSchema,
  UpdatePanelBackupPolicyInputSchema,
  isBackupAvailable,
  type BackupPolicyDto,
  type SiteBackupPolicyDto,
} from "@hosting-panel/contracts";
import {
  appendAuditEvent,
  and,
  archiveBackupTarget,
  appStackBackupTargets,
  backupTargets,
  eq,
  getAppStackTargetIds,
  mandatoryBackupTargets,
  setAppStackTargets,
  sites,
  sql,
  getBackupTargetRow,
  getPolicy,
  getSitePolicyTargetIds,
  listBackupTargets,
  resolveEffectiveTargets,
  setPolicyTargets,
  setSitePolicy,
  updatePolicySettings,
  type BackupTargetRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type EffectiveTarget,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { ControlPlaneError, extractClientIp, extractRawHeader } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { readConnection, seal } from "./cloud-connections.js";
import { isBackupOwner } from "./backup-owner.js";
import type { BackupSiteRef, SiteBackupActor } from "./site-backups.service.js";

/** Destinations one backup is written to: at most two (priorities 1 and 2; job ids `<op>` and `<op>-t2`). */
export const MAX_COPIES = 2;

export type AdminBackupPolicyScope = "default_site" | "panel";

/** A target a new backup may use: enabled, not archived, and (legacy) with the settings it reads still present. */
const isUsable = (t: BackupTargetRow): boolean =>
  t.enabled && t.archivedAt === null && (!t.legacySettings || Object.keys(t.config).length > 0);

/** A target the administrator offers to customers. */
const selectable = (t: BackupTargetRow): boolean => isUsable(t) && t.customerSelectable;

const validation = (message: string, field: string): ControlPlaneError =>
  new ControlPlaneError("VALIDATION_ERROR", message, { details: [{ field, message }] });

function assertWithinCopyLimit(targetIds: readonly string[]): void {
  if (targetIds.length > MAX_COPIES) {
    throw validation("too_many_targets", "targetIds");
  }
}

function toPolicyDto(policy: Awaited<ReturnType<typeof getPolicy>>): BackupPolicyDto {
  return {
    scope: policy.scope,
    siteId: null,
    scheduleHourUtc: policy.scope === "panel" ? null : policy.scheduleHourUtc,
    retentionDays: policy.retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS,
    targets: policy.targets.map((t) => ({
      targetId: t.targetId,
      kind: t.kind,
      priority: t.priority === 2 ? 2 : 1,
      required: t.required,
    })),
    updatedAt: policy.updatedAt.toISOString(),
  };
}

/** Default, panel and per-site backup policies: which destinations, how often, how long. */
@Injectable()
export class BackupPoliciesService {
  public constructor(@Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient) {}

  /** The targets a new backup of the site goes to (its own policy, else the default), in priority order. */
  public static effectiveTargets(db: DatabaseExecutor, siteId: string): Promise<EffectiveTarget[]> {
    return resolveEffectiveTargets(db, siteId);
  }

  /** The one "backups are configured for this site" rule: the runtime offers backups and at least one target is usable. */
  public static async isSiteBackupConfigured(
    db: DatabaseExecutor,
    runtimeBackend: ControlPlaneRuntimeConfig["runtimeBackend"],
    siteId: string,
  ): Promise<boolean> {
    return isBackupAvailable(runtimeBackend) && (await resolveEffectiveTargets(db, siteId)).length > 0;
  }

  public async get(scope: AdminBackupPolicyScope): Promise<BackupPolicyDto> {
    return toPolicyDto(await getPolicy(this.dbClient.db, scope));
  }

  /** Changes hour, retention and/or destinations; the hour exists on the default policy only (the panel runs after the sites). */
  public async update(scope: AdminBackupPolicyScope, rawInput: unknown, actorId: string): Promise<BackupPolicyDto> {
    const input = (
      scope === "panel" ? UpdatePanelBackupPolicyInputSchema : UpdateDefaultSiteBackupPolicyInputSchema
    ).parse(rawInput ?? {}) as { scheduleHourUtc?: number; retentionDays?: number; targetIds?: string[] };
    if (input.targetIds !== undefined) {
      assertWithinCopyLimit(input.targetIds);
    }

    await this.dbClient.db.transaction(async (tx) => {
      for (const id of input.targetIds ?? []) {
        const target = await getBackupTargetRow(tx, id);
        if (!target || target.organizationId !== null || !isUsable(target)) {
          throw validation("target_unavailable", "targetIds");
        }
      }
      const policy = await getPolicy(tx, scope);
      if (input.scheduleHourUtc !== undefined || input.retentionDays !== undefined) {
        await updatePolicySettings(
          tx,
          scope,
          {
            ...(input.scheduleHourUtc === undefined ? {} : { scheduleHourUtc: input.scheduleHourUtc }),
            ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
          },
          actorId,
        );
      }
      if (input.targetIds !== undefined) {
        await setPolicyTargets(tx, policy.id, input.targetIds);
      }
      await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
        actorId,
        actorType: "user",
        action: "admin.backup_policy.update",
        targetType: "backup_policy",
        targetId: null,
        details: {
          scope,
          scheduleHourUtc: input.scheduleHourUtc,
          retentionDays: input.retentionDays,
          targetIds: input.targetIds,
        },
      });
    });
    return this.get(scope);
  }

  /** Only the owner receives names of their own connections. */
  public async connections(orgId: string) {
    const targets = await listBackupTargets(this.dbClient.db, orgId);
    const versions = await this.dbClient.db.execute(sql`SELECT target_id, max(version) AS version
      FROM backup_archive_recipients r JOIN backup_targets t ON t.id=r.target_id
      WHERE t.organization_id=${orgId} GROUP BY target_id`);
    return targets.filter((t) => t.organizationId === orgId)
      .map((t) => ({ id: t.id, name: t.name, provider: t.config.provider, enabled: t.enabled, disconnected: !!t.archivedAt,
        archiveVersion: versions.rows.find((row) => row.target_id === t.id)?.version }));
  }

  public async disconnect(orgId: string, id: string, actorId: string, key: Buffer) {
    await this.dbClient.db.transaction(async (tx) => {
      const [target] = await tx.select({ id: backupTargets.id }).from(backupTargets)
        .where(and(eq(backupTargets.id, id), eq(backupTargets.organizationId, orgId))).for("update");
      if (!target) throw new ControlPlaneError("NOT_FOUND", "Backup destination not found");
      const { connection } = await readConnection(tx, key, id, orgId);
      // Retain the identity for reconnection, never a reusable credential.
      if ("password" in connection.remote) connection.remote.password = "";
      else connection.remote.accessToken = "";
      if (connection.grant) connection.grant.refreshToken = "";
      await tx.update(backupTargets).set({
        cloudCredentials: seal(key, "target:" + id, connection, orgId),
      }).where(eq(backupTargets.id, id));
      await tx.delete(appStackBackupTargets).where(eq(appStackBackupTargets.targetId, id));
      await archiveBackupTarget(tx, id);
      await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
        actorId, actorType: "user", organizationId: orgId, action: "backup.connection.archive",
        targetType: "backup_target", targetId: id, details: {},
      });
    });
    return { archived: true };
  }

  public async destinations(orgId: string, stackId: string, update?: { actorId: string; targetIds: string[] | null }) {
    return this.dbClient.db.transaction(async (tx) => {
      const choices = await this.#choices(tx, orgId);
      if (update) {
        await this.#validate(tx, update.targetIds, orgId);
        await setAppStackTargets(tx, stackId, update.targetIds, orgId);
        await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
          actorId: update.actorId, actorType: "user", organizationId: orgId, action: "app_stack.backup_policy.update",
          targetType: "app_stack", targetId: stackId, details: { inherited: update.targetIds === null },
        });
      }
      const selected = await getAppStackTargetIds(tx, stackId);
      return { choices, targetIds: selected?.filter((id) => choices.some((c) => c.id === id)) ?? null,
        mandatory: (await mandatoryBackupTargets(tx)).length };
    });
  }

  async #choices(db: DatabaseExecutor, orgId?: string) {
    return (await listBackupTargets(db, orgId))
      .filter((t) => t.organizationId === null ? selectable(t) : isUsable(t) && t.organizationId === orgId)
      .map(({ id, kind }) => ({ id, kind }));
  }

  async #validate(tx: DatabaseExecutor, ids: string[] | null, orgId?: string) {
    const kinds: string[] = [];
    for (const id of ids ?? []) {
      const target = await getBackupTargetRow(tx, id);
      if (!target || !isUsable(target) || (target.organizationId === null ? !selectable(target) : target.organizationId !== orgId)) {
        throw new ControlPlaneError("NOT_FOUND", "Backup destination not found");
      }
      kinds.push(target.kind);
    }
    const mandatory = await mandatoryBackupTargets(tx);
    assertWithinCopyLimit([...new Set([...(ids ?? []), ...mandatory.map((t) => t.targetId)])]);
    return kinds;
  }

  /** What the owner sees: the effective destinations and the neutral choices (id + kind only). */
  public async getSitePolicy(site: Pick<BackupSiteRef, "id">, orgId?: string): Promise<SiteBackupPolicyDto> {
    const db = this.dbClient.db;
    const own = await getSitePolicyTargetIds(db, site.id);
    const choices = await this.#choices(db, orgId);
    // Inherited: the default may name destinations the customer cannot choose; never show those ids.
    const offered = new Set(choices.map((c) => c.id));
    const targetIds =
      own?.filter((id) => offered.has(id)) ?? (await resolveEffectiveTargets(db, site.id)).map((t) => t.targetId).filter((id) => offered.has(id));
    return { targetIds, inherited: own === null, choices };
  }

  /** `targetIds: null` inherits the default; ids must be targets the administrator offers, else 404 (no oracle). */
  public async updateSitePolicy(
    site: Pick<BackupSiteRef, "id" | "organizationId">,
    rawInput: unknown,
    actor: SiteBackupActor,
  ): Promise<SiteBackupPolicyDto> {
    const orgId = isBackupOwner(actor.auth, site.organizationId) ? site.organizationId : undefined;
    const input = SetSiteBackupPolicyInputSchema.parse(rawInput ?? {});
    if (input.targetIds !== null) {
      assertWithinCopyLimit(input.targetIds);
    }

    await this.dbClient.db.transaction(async (tx) => {
      const [current] = await tx.select({ id: sites.id }).from(sites)
        .where(and(eq(sites.id, site.id), eq(sites.organizationId, site.organizationId))).for("update");
      if (!current) throw new ControlPlaneError("NOT_FOUND", "Site not found");
      if (!orgId) {
        for (const id of (await getSitePolicyTargetIds(tx, site.id)) ?? []) {
          if ((await getBackupTargetRow(tx, id))?.organizationId) {
            throw new ControlPlaneError("PERMISSION_DENIED", "Private backup policy");
          }
        }
      }
      const kinds = await this.#validate(tx, input.targetIds, orgId);
      await setSitePolicy(tx, site.id, input.targetIds, actor.auth.user.id);
      await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
        actorId: actor.auth.user.id,
        actorType: "user",
        organizationId: site.organizationId,
        action: `${actor.actionPrefix ?? "site.backups"}.policy.update`,
        targetType: "site",
        targetId: site.id,
        ipAddress: extractClientIp(actor.req),
        userAgent: extractRawHeader(
          actor.req.headers as Record<string, string | string[] | undefined>,
          "user-agent",
        ),
        details: {
          outcome: "succeeded",
          inherited: input.targetIds === null,
          targets: (input.targetIds ?? []).map((targetId, i) => ({ targetId, targetKind: kinds[i] })),
        },
      });
    });
    return this.getSitePolicy(site, orgId);
  }
}
