import { randomBytes } from "node:crypto";
import { ERROR_CODES, type ErrorCode, type ManagedServiceKind } from "@hosting-panel/contracts";
import { appendAuditEvent, type DatabaseExecutor } from "@hosting-panel/database";
import { ControlPlaneError, sanitizePublicErrorMessage } from "../common/control-plane.error.js";

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

export const MANAGED_SERVICE_ENDPOINT_PORTS: Readonly<Record<ManagedServiceKind, number>> = Object.freeze({
  "postgres-ha": 5432,
  "mariadb-ha": 3306,
  "s3-ha": 9000,
  "valkey-ha": 6379,
});

export interface AuditRequestContext {
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly requestId?: string | null;
}

export function rethrowAsControlPlaneError(err: unknown): never {
  if (err instanceof ControlPlaneError) {
    throw err;
  }
  if (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    ERROR_CODE_SET.has((err as { code: string }).code)
  ) {
    const coded = err as { code: ErrorCode; message?: string };
    throw new ControlPlaneError(
      coded.code,
      sanitizePublicErrorMessage(coded.message ?? `Error code: ${coded.code}`),
    );
  }
  throw err;
}

/**
 * Generates strong random credentials for a Managed Service without ever exposing them to DTOs or logs.
 */
export function generateManagedServiceCredentials(
  kind: ManagedServiceKind,
  name: string,
): Record<string, string> {
  const sanitized = name.replace(/[^a-z0-9]+/gi, "_");
  const username = `svc_${sanitized}`;
  if (kind === "s3-ha") {
    return {
      username,
      accessKeyId: `hpak_${randomBytes(12).toString("hex")}`,
      secretKey: randomBytes(32).toString("base64url"),
    };
  }
  return {
    username,
    password: randomBytes(32).toString("base64url"),
  };
}

export function assertNodePoolTenantAccess(
  pool: {
    readonly isolationPolicy: "dedicated" | "shared";
    readonly dedicatedOrganizationId: string | null;
  },
  organizationId: string,
): void {
  if (
    pool.isolationPolicy === "dedicated" &&
    pool.dedicatedOrganizationId !== null &&
    pool.dedicatedOrganizationId !== organizationId
  ) {
    throw new ControlPlaneError("NOT_FOUND", "Node pool was not found.");
  }
}

export const DEFAULT_FENCING_LEASE_TTL_MS = 45_000;

export function siteFencingWorkloadId(siteId: string): string {
  return `site:${siteId}`;
}

export function siteFencingReplicaId(siteId: string, hostId: string): string {
  return `site:${siteId}:${hostId}`;
}

export function stackFencingWorkloadId(stackId: string): string {
  return `stack:${stackId}`;
}

export async function recordHaAuditEvent(
  db: DatabaseExecutor,
  input: {
    readonly actorUserId?: string | null;
    readonly organizationId?: string | null;
    readonly action: string;
    readonly targetType: string;
    readonly targetId?: string | null;
    readonly requestContext?: AuditRequestContext;
    readonly details?: Record<string, unknown>;
  },
): Promise<void> {
  await appendAuditEvent(db, {
    actorId: input.actorUserId ?? null,
    actorType: input.actorUserId ? "user" : "system",
    organizationId: input.organizationId ?? null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    ipAddress: input.requestContext?.ipAddress ?? null,
    userAgent: input.requestContext?.userAgent ?? null,
    details: {
      outcome: "succeeded",
      ...(input.requestContext?.requestId ? { requestId: input.requestContext.requestId } : {}),
      ...(input.details ?? {}),
    },
  });
}
