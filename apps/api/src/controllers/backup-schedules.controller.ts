import { Body, Controller, Get, Inject, Param, Put, Req } from "@nestjs/common";
import { BackupScheduleInputSchema, BackupTargetIdSchema } from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, backupTargets, eq, getPolicy, isNull, lockNightlyRunState, type DatabaseClient,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { isBackupOwner } from "../backups/backup-owner.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

@Controller(["v1/admin/backup-targets", "v1/organizations/:orgId/backup-targets"])
export class BackupSchedulesController {
  constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
  ) {}

  @Get(":targetId/schedule")
  read(@Req() req: FastifyRequest, @Param("orgId") orgId: string | undefined, @Param("targetId") id: string) {
    return this.#schedule(req, orgId, id, null);
  }

  @Put(":targetId/schedule")
  write(@Req() req: FastifyRequest, @Param("orgId") orgId: string | undefined, @Param("targetId") id: string, @Body() raw: unknown) {
    return this.#schedule(req, orgId, id, { raw });
  }

  async #schedule(req: FastifyRequest, orgId: string | undefined, id: string, change: { raw: unknown } | null) {
    const auth = orgId === undefined
      ? await requireServerAdmin(this.authz, req, id, "backup_target")
      : await this.authz.authenticateRequest(req);
    if (orgId !== undefined && !isBackupOwner(auth, orgId)) {
      throw new ControlPlaneError("NOT_FOUND", "Backup target not found.");
    }
    const where = and(eq(backupTargets.id, BackupTargetIdSchema.parse(id)), isNull(backupTargets.archivedAt),
      orgId === undefined ? isNull(backupTargets.organizationId) : eq(backupTargets.organizationId, orgId));
    return this.client.db.transaction(async (tx) => {
      if (change) await lockNightlyRunState(tx);
      const [target] = await tx.select({
        calendar: backupTargets.calendar, retentionDays: backupTargets.retentionDays,
        free: backupTargets.lastTestAvailableBytes, total: backupTargets.lastTestTotalBytes,
      }).from(backupTargets).where(where).for("update");
      if (!target) throw new ControlPlaneError("NOT_FOUND", "Backup target not found.");
      if (change) {
        const input = BackupScheduleInputSchema.parse(change.raw);
        await tx.update(backupTargets).set({ ...input, updatedAt: new Date(), updatedByUserId: auth.user.id }).where(where);
        await appendAuditEvent(tx, {
          actorType: "user", actorId: auth.user.id, organizationId: orgId ?? null,
          action: "backup_target.schedule", targetType: "backup_target", targetId: id,
          details: { frequency: input.calendar?.frequency ?? "inherit", retentionDays: input.retentionDays },
        });
        Object.assign(target, input);
      }
      const defaults = await getPolicy(tx, "default_site");
      return { data: { ...target, defaultHour: defaults.scheduleHourUtc, defaultDays: defaults.retentionDays } };
    });
  }
}
