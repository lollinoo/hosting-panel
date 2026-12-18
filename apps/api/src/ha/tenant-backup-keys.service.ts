import { Inject, Injectable } from "@nestjs/common";
import {
  TenantBackupKeyMetadataDtoSchema,
  type TenantBackupKeyMetadataDto,
} from "@hosting-panel/contracts";
import {
  and,
  ensureTenantBackupKey as ensureTenantBackupKeyRepo,
  eq,
  getLatestTenantBackupKey,
  getTenantBackupKeyByVersion,
  isNull,
  organizations,
  toTenantBackupKeyMetadataDto,
  type DatabaseClient,
  type TenantBackupKeyWithSecretRecord,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { recordHaAuditEvent, rethrowAsControlPlaneError, type AuditRequestContext } from "./ha-helpers.js";

@Injectable()
export class TenantBackupKeysService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
  ) {}

  public async ensureTenantBackupKey(
    organizationId: string,
    actorUserId?: string | null,
    requestContext?: AuditRequestContext,
  ): Promise<TenantBackupKeyMetadataDto> {
    try {
      const record = await this.dbClient.db.transaction(async (tx) => {
        const metadata = await ensureTenantBackupKeyRepo(tx, {
          organizationId,
          masterKey: this.config.secretsMasterKey,
        });

        await recordHaAuditEvent(tx, {
          actorUserId,
          organizationId,
          action: "tenant_backup_key.ensure",
          targetType: "tenant_backup_key",
          targetId: organizationId,
          requestContext,
          details: {
            keyVersion: metadata.keyVersion,
          },
        });

        return metadata;
      });

      return TenantBackupKeyMetadataDtoSchema.parse(toTenantBackupKeyMetadataDto(record));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  /**
   * Internal-only decrypt helper using the platform master key and tenant-bound AAD (`tenant-backup-key:${organizationId}`).
   * Never expose the returned key material in public DTOs, audit rows, outbox payloads, or logs.
   */
  public async resolveDecryptedTenantBackupKey(
    organizationId: string,
  ): Promise<TenantBackupKeyWithSecretRecord> {
    const [org] = await this.dbClient.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
      .limit(1);

    if (!org) {
      throw new ControlPlaneError("NOT_FOUND", `Organization '${organizationId}' not found.`);
    }

    const record = await getLatestTenantBackupKey(this.dbClient.db, {
      organizationId,
      masterKey: this.config.secretsMasterKey,
    });

    if (!record) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `Tenant backup encryption key for organization '${organizationId}' not found.`,
      );
    }

    return record;
  }

  /**
   * Internal-only helper that ensures an organization has at least v1 of its tenant backup key (auditing only
   * when newly created) and returns the decrypted latest version.
   * Never expose the returned key material in public DTOs, audit rows, outbox payloads, or logs.
   */
  public async ensureAndResolveLatestTenantBackupKey(
    organizationId: string,
  ): Promise<TenantBackupKeyWithSecretRecord> {
    try {
      return await this.dbClient.db.transaction(async (tx) => {
        const [org] = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
          .limit(1)
          .for("no key update");

        if (!org) {
          throw new ControlPlaneError("NOT_FOUND", `Organization '${organizationId}' not found.`);
        }

        const existing = await getLatestTenantBackupKey(tx, {
          organizationId,
          masterKey: this.config.secretsMasterKey,
        });
        if (existing) {
          return existing;
        }

        const ensured = await ensureTenantBackupKeyRepo(tx, {
          organizationId,
          masterKey: this.config.secretsMasterKey,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: null,
          organizationId,
          action: "tenant_backup_key.ensure",
          targetType: "tenant_backup_key",
          targetId: organizationId,
          details: {
            keyVersion: ensured.keyVersion,
          },
        });

        const resolved = await getLatestTenantBackupKey(tx, {
          organizationId,
          masterKey: this.config.secretsMasterKey,
        });
        if (!resolved) {
          throw new ControlPlaneError(
            "NOT_FOUND",
            `Tenant backup encryption key for organization '${organizationId}' not found.`,
          );
        }

        return resolved;
      });
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  /**
   * Internal-only decrypt helper for a specific key version (e.g. restoring/forgetting a copy encrypted under v1
   * after key rotation or after organization deletion).
   * Never expose the returned key material in public DTOs, audit rows, outbox payloads, or logs.
   */
  public async resolveDecryptedTenantBackupKeyByVersion(
    organizationId: string,
    keyVersion: number,
    options?: { readonly allowDeletedOrganization?: boolean },
  ): Promise<TenantBackupKeyWithSecretRecord> {
    if (options?.allowDeletedOrganization !== true) {
      const [org] = await this.dbClient.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
        .limit(1);

      if (!org) {
        throw new ControlPlaneError("NOT_FOUND", `Organization '${organizationId}' not found.`);
      }
    }

    const record = await getTenantBackupKeyByVersion(this.dbClient.db, {
      organizationId,
      keyVersion,
      masterKey: this.config.secretsMasterKey,
    });

    if (!record) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `Tenant backup encryption key version ${String(keyVersion)} for organization '${organizationId}' not found.`,
      );
    }

    return record;
  }
}
