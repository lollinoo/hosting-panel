import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import {
  ENV_PREFIX_PATTERN,
  HaTierSchema,
  MANAGED_SERVICE_NAME_PATTERN,
  ManagedServiceExternalConfigSchema,
  ManagedServiceKindSchema,
  ManagedServiceModeSchema,
  ManagedServiceStatusSchema,
  ObserverHostStatusSchema,
  SITE_BINDING_ENV_PREFIX_PATTERN,
  WorkloadReplicaRoleSchema,
  WorkloadReplicaStatusSchema,
  type ErrorCode,
  type HaTier,
  type ManagedServiceDto,
  type ManagedServiceKind,
  type ManagedServiceMode,
  type ManagedServiceStatus,
  type ObserverHostStatus,
  type SiteManagedServiceBindingDto,
  type SiteReplicaDto,
  type TenantBackupKeyMetadataDto,
  type WorkloadManagedServiceBindingDto,
  type WorkloadReplicaDto,
  type WorkloadReplicaRole,
  type WorkloadReplicaStatus,
} from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "./client.js";
import {
  appStacks,
  backupTargets,
  faultDomains,
  hosts,
  managedServices,
  nodeObserverReports,
  organizations,
  siteManagedServiceBindings,
  siteReplicas,
  sites,
  tenantBackupKeys,
  workloadManagedServiceBindings,
  workloadReplicas,
} from "./schema.js";
import {
  decryptSecretAesGcm,
  encryptSecretAesGcm,
  type SecretAesGcmAadContext,
} from "./secrets-crypto.js";

type MasterKey = string | Buffer | Uint8Array;

const ACTIVE_REPLICA_STATUSES: readonly WorkloadReplicaStatus[] = [
  "provisioning",
  "running",
  "degraded",
];

const DEFAULT_PORT_BY_MANAGED_SERVICE_KIND: Readonly<Record<ManagedServiceKind, number>> = {
  "postgres-ha": 5432,
  "mariadb-ha": 3306,
  "s3-ha": 9000,
  "valkey-ha": 6379,
};

function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function createRepoError(message: string, code: ErrorCode): Error {
  const err = new Error(message);
  (err as unknown as { code: ErrorCode }).code = code;
  return err;
}

function extractPgSqlState(err: unknown): { code: string; constraint: string; message: string } | null {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === "string" && e.code.length > 0) {
      return {
        code: e.code,
        constraint: typeof e.constraint === "string" ? e.constraint : "",
        message: typeof e.message === "string" ? e.message : "",
      };
    }
    current = e.cause;
  }
  return null;
}

export const managedServiceSecretAad = (
  organizationId: string,
  managedServiceId: string,
): SecretAesGcmAadContext => ({
  organizationId,
  siteId: null,
  secretKey: `managed-service:${organizationId}:${managedServiceId}`,
});

export const tenantBackupKeyAad = (organizationId: string): SecretAesGcmAadContext => ({
  organizationId,
  siteId: null,
  secretKey: `tenant-backup-key:${organizationId}`,
});

export interface ManagedServiceRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly clusterId: string;
  readonly nodePoolId: string | null;
  readonly kind: ManagedServiceKind;
  readonly mode: ManagedServiceMode;
  readonly name: string;
  readonly haTier: HaTier;
  readonly status: ManagedServiceStatus;
  readonly endpointHost: string;
  readonly endpointPort: number;
  readonly fencingEpoch: number;
  readonly credentialVersion: number;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DecryptedManagedServiceCredentials {
  readonly id: string;
  readonly organizationId: string;
  readonly kind: ManagedServiceKind;
  readonly endpointHost: string;
  readonly endpointPort: number;
  readonly credentialVersion: number;
  readonly fencingEpoch: number;
  readonly credentials: string | Record<string, unknown>;
  readonly plaintext: string;
}

export interface CreateManagedServiceInput {
  readonly id?: string;
  readonly organizationId: string;
  readonly clusterId: string;
  readonly nodePoolId?: string | null;
  readonly kind: ManagedServiceKind;
  readonly mode?: ManagedServiceMode;
  readonly name: string;
  readonly haTier?: HaTier;
  readonly status?: ManagedServiceStatus;
  readonly endpointHost?: string;
  readonly endpointPort?: number;
  readonly credentials?: string | Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly masterKey: MasterKey;
  readonly credentialsKeyVersion?: number;
}

export interface ListManagedServicesFilter {
  readonly organizationId?: string;
  readonly clusterId?: string;
}

export interface UpdateManagedServiceStatusInput {
  readonly id: string;
  readonly organizationId: string;
  readonly status: ManagedServiceStatus;
  readonly endpointHost?: string;
  readonly endpointPort?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RotateManagedServiceCredentialsInput {
  readonly id: string;
  readonly organizationId?: string;
  readonly masterKey: MasterKey;
  readonly newCredentials?: string | Readonly<Record<string, unknown>>;
  readonly credentialsKeyVersion?: number;
}

const MANAGED_SERVICE_SAFE_COLUMNS = {
  id: managedServices.id,
  organizationId: managedServices.organizationId,
  clusterId: managedServices.clusterId,
  nodePoolId: managedServices.nodePoolId,
  kind: managedServices.kind,
  mode: managedServices.mode,
  name: managedServices.name,
  haTier: managedServices.haTier,
  status: managedServices.status,
  endpointHost: managedServices.endpointHost,
  endpointPort: managedServices.endpointPort,
  fencingEpoch: managedServices.fencingEpoch,
  credentialVersion: managedServices.credentialVersion,
  metadata: managedServices.metadata,
  createdAt: managedServices.createdAt,
  updatedAt: managedServices.updatedAt,
} as const;

function mapManagedService(row: {
  id: string;
  organizationId: string;
  clusterId: string;
  nodePoolId: string | null;
  kind: ManagedServiceKind;
  mode: ManagedServiceMode;
  name: string;
  haTier: HaTier;
  status: ManagedServiceStatus;
  endpointHost: string;
  endpointPort: number;
  fencingEpoch: number;
  credentialVersion: number;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}): ManagedServiceRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    clusterId: row.clusterId,
    nodePoolId: row.nodePoolId,
    kind: row.kind,
    mode: row.mode,
    name: row.name,
    haTier: row.haTier,
    status: row.status,
    endpointHost: row.endpointHost,
    endpointPort: Number(row.endpointPort),
    fencingEpoch: Number(row.fencingEpoch),
    credentialVersion: Number(row.credentialVersion),
    metadata: row.metadata && typeof row.metadata === "object" ? { ...row.metadata } : {},
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toManagedServiceDto(record: ManagedServiceRecord): ManagedServiceDto {
  const parsedExternalConfig = ManagedServiceExternalConfigSchema.safeParse(
    record.metadata.externalConfig,
  );
  return {
    id: record.id,
    organizationId: record.organizationId,
    clusterId: record.clusterId,
    nodePoolId: record.nodePoolId,
    kind: record.kind,
    mode: record.mode,
    externalConfig: parsedExternalConfig.success ? parsedExternalConfig.data : null,
    name: record.name,
    haTier: record.haTier,
    status: record.status,
    endpointHost: record.endpointHost,
    endpointPort: record.endpointPort,
    fencingEpoch: record.fencingEpoch,
    credentialVersion: record.credentialVersion,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function serializeCredentials(
  name: string,
  credentials?: string | Readonly<Record<string, unknown>>,
): string {
  if (credentials === undefined) {
    return JSON.stringify({
      username: `svc_${name.replace(/-/g, "_")}`,
      password: randomBytes(24).toString("base64url"),
    });
  }
  if (typeof credentials === "string") {
    if (credentials.length === 0) {
      throw createRepoError("Managed service credentials must not be empty", "VALIDATION_ERROR");
    }
    return credentials;
  }
  return JSON.stringify(credentials);
}

function parseDecryptedCredentials(plaintext: string): string | Record<string, unknown> {
  const trimmed = plaintext.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(plaintext);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Preserve raw plaintext when not JSON
    }
  }
  return plaintext;
}

export async function createManagedService(
  db: DatabaseExecutor,
  input: CreateManagedServiceInput,
): Promise<ManagedServiceRecord> {
  if (!input.organizationId.trim() || !input.clusterId.trim()) {
    throw createRepoError("organizationId and clusterId must be non-empty", "VALIDATION_ERROR");
  }
  if (!MANAGED_SERVICE_NAME_PATTERN.test(input.name)) {
    throw createRepoError(
      "Managed service name must be 2..63 lowercase alphanumeric or hyphen characters",
      "VALIDATION_ERROR",
    );
  }
  const kindParsed = ManagedServiceKindSchema.safeParse(input.kind);
  if (!kindParsed.success) {
    throw createRepoError(`Unsupported managed service kind '${String(input.kind)}'`, "VALIDATION_ERROR");
  }
  const mode = input.mode ?? "managed";
  if (!ManagedServiceModeSchema.safeParse(mode).success) {
    throw createRepoError(`Invalid managed service mode '${String(mode)}'`, "VALIDATION_ERROR");
  }
  const haTier = input.haTier ?? "warm-failover";
  if (!HaTierSchema.safeParse(haTier).success) {
    throw createRepoError(`Invalid HA tier '${String(haTier)}'`, "VALIDATION_ERROR");
  }
  const status = input.status ?? "ready";
  if (!ManagedServiceStatusSchema.safeParse(status).success) {
    throw createRepoError(`Invalid managed service status '${String(status)}'`, "VALIDATION_ERROR");
  }

  const endpointPort = input.endpointPort ?? DEFAULT_PORT_BY_MANAGED_SERVICE_KIND[kindParsed.data];
  if (!Number.isInteger(endpointPort) || endpointPort < 1 || endpointPort > 65535) {
    throw createRepoError("endpointPort must be an integer between 1 and 65535", "VALIDATION_ERROR");
  }

  const endpointHost = (input.endpointHost ?? `${input.name}.${input.clusterId}.svc.internal`).trim();
  if (!endpointHost) {
    throw createRepoError("endpointHost must be non-empty", "VALIDATION_ERROR");
  }

  const credentialsKeyVersion = input.credentialsKeyVersion ?? 1;
  if (!Number.isInteger(credentialsKeyVersion) || credentialsKeyVersion < 1) {
    throw createRepoError("credentialsKeyVersion must be a positive integer", "VALIDATION_ERROR");
  }

  const [org] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
    .limit(1);
  if (!org) {
    throw createRepoError(`Organization '${input.organizationId}' not found`, "NOT_FOUND");
  }

  const id = input.id ?? generatePrefixedId("msv");
  const plaintext = serializeCredentials(input.name, input.credentials);
  const envelope = encryptSecretAesGcm({
    ...managedServiceSecretAad(input.organizationId, id),
    plaintext,
    masterKey: input.masterKey,
    keyVersion: String(credentialsKeyVersion),
  });

  const now = new Date();
  try {
    const [row] = await db
      .insert(managedServices)
      .values({
        id,
        organizationId: input.organizationId,
        clusterId: input.clusterId,
        nodePoolId: input.nodePoolId ?? null,
        kind: kindParsed.data,
        mode,
        name: input.name,
        haTier,
        status,
        endpointHost,
        endpointPort,
        fencingEpoch: 1,
        credentialVersion: 1,
        credentialsCiphertextBase64: envelope.ciphertextBase64,
        credentialsIvBase64: envelope.ivBase64,
        credentialsAuthTagBase64: envelope.authTagBase64,
        credentialsKeyVersion,
        metadata: input.metadata ? { ...input.metadata } : {},
        createdAt: now,
        updatedAt: now,
      })
      .returning(MANAGED_SERVICE_SAFE_COLUMNS);

    return mapManagedService(row!);
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23505") {
      throw createRepoError(
        `Managed service '${input.name}' already exists for organization '${input.organizationId}'`,
        "ALREADY_EXISTS",
      );
    }
    if (pgErr?.code === "23503") {
      throw createRepoError("Referenced cluster, organization, or node pool was not found", "NOT_FOUND");
    }
    throw err;
  }
}

export async function findManagedServiceById(
  db: DatabaseExecutor,
  id: string,
  organizationId?: string,
): Promise<ManagedServiceRecord | null> {
  const conditions: SQL[] = [eq(managedServices.id, id)];
  if (organizationId !== undefined) {
    conditions.push(eq(managedServices.organizationId, organizationId));
  }

  const [row] = await db
    .select(MANAGED_SERVICE_SAFE_COLUMNS)
    .from(managedServices)
    .where(and(...conditions))
    .limit(1);

  return row ? mapManagedService(row) : null;
}

export async function listManagedServices(
  db: DatabaseExecutor,
  filter: ListManagedServicesFilter = {},
): Promise<ManagedServiceRecord[]> {
  const conditions: SQL[] = [];
  if (filter.organizationId !== undefined) {
    conditions.push(eq(managedServices.organizationId, filter.organizationId));
  }
  if (filter.clusterId !== undefined) {
    conditions.push(eq(managedServices.clusterId, filter.clusterId));
  }

  const rows = await db
    .select(MANAGED_SERVICE_SAFE_COLUMNS)
    .from(managedServices)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(managedServices.createdAt), asc(managedServices.id));

  return rows.map(mapManagedService);
}

export async function updateManagedServiceStatus(
  db: DatabaseExecutor,
  input: UpdateManagedServiceStatusInput,
): Promise<ManagedServiceRecord> {
  if (!ManagedServiceStatusSchema.safeParse(input.status).success) {
    throw createRepoError(`Invalid managed service status '${String(input.status)}'`, "VALIDATION_ERROR");
  }
  if (input.endpointPort !== undefined && (!Number.isInteger(input.endpointPort) || input.endpointPort < 1 || input.endpointPort > 65535)) {
    throw createRepoError("endpointPort must be an integer between 1 and 65535", "VALIDATION_ERROR");
  }

  const updates: Partial<typeof managedServices.$inferInsert> = {
    status: input.status,
    updatedAt: new Date(),
  };
  if (input.endpointHost !== undefined) {
    const trimmed = input.endpointHost.trim();
    if (!trimmed) {
      throw createRepoError("endpointHost must be non-empty", "VALIDATION_ERROR");
    }
    updates.endpointHost = trimmed;
  }
  if (input.endpointPort !== undefined) {
    updates.endpointPort = input.endpointPort;
  }
  if (input.metadata !== undefined) {
    updates.metadata = { ...input.metadata };
  }

  const [row] = await db
    .update(managedServices)
    .set(updates)
    .where(and(eq(managedServices.id, input.id), eq(managedServices.organizationId, input.organizationId)))
    .returning(MANAGED_SERVICE_SAFE_COLUMNS);

  if (!row) {
    throw createRepoError(`Managed service '${input.id}' not found`, "NOT_FOUND");
  }

  return mapManagedService(row);
}

export async function deleteManagedService(
  db: DatabaseExecutor,
  input: { readonly id: string; readonly organizationId: string },
): Promise<boolean> {
  try {
    const deleted = await db
      .delete(managedServices)
      .where(and(eq(managedServices.id, input.id), eq(managedServices.organizationId, input.organizationId)))
      .returning({ id: managedServices.id });
    return deleted.length > 0;
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503" || pgErr?.code === "23001") {
      throw createRepoError(
        `Managed service '${input.id}' is still bound to one or more workloads`,
        "RESOURCE_LOCKED",
      );
    }
    throw err;
  }
}

export async function decryptManagedServiceCredentials(
  db: DatabaseExecutor,
  input: {
    readonly id: string;
    readonly organizationId: string;
    readonly masterKey: MasterKey;
  },
): Promise<DecryptedManagedServiceCredentials> {
  const [row] = await db
    .select()
    .from(managedServices)
    .where(and(eq(managedServices.id, input.id), eq(managedServices.organizationId, input.organizationId)))
    .limit(1);

  if (!row) {
    throw createRepoError(`Managed service '${input.id}' not found`, "NOT_FOUND");
  }

  const plaintext = decryptSecretAesGcm({
    ...managedServiceSecretAad(row.organizationId, row.id),
    ciphertextBase64: row.credentialsCiphertextBase64,
    ivBase64: row.credentialsIvBase64,
    authTagBase64: row.credentialsAuthTagBase64,
    masterKey: input.masterKey,
  });

  return {
    id: row.id,
    organizationId: row.organizationId,
    kind: row.kind,
    endpointHost: row.endpointHost,
    endpointPort: Number(row.endpointPort),
    credentialVersion: Number(row.credentialVersion),
    fencingEpoch: Number(row.fencingEpoch),
    credentials: parseDecryptedCredentials(plaintext),
    plaintext,
  };
}

export async function rotateManagedServiceCredentials(
  db: DatabaseExecutor,
  input: RotateManagedServiceCredentialsInput,
): Promise<ManagedServiceRecord> {
  const credentialsKeyVersion = input.credentialsKeyVersion ?? 1;
  if (!Number.isInteger(credentialsKeyVersion) || credentialsKeyVersion < 1) {
    throw createRepoError("credentialsKeyVersion must be a positive integer", "VALIDATION_ERROR");
  }

  return db.transaction(async (tx) => {
    const conditions: SQL[] = [eq(managedServices.id, input.id)];
    if (input.organizationId !== undefined) {
      conditions.push(eq(managedServices.organizationId, input.organizationId));
    }

    const [current] = await tx
      .select()
      .from(managedServices)
      .where(and(...conditions))
      .limit(1)
      .for("update");

    if (!current) {
      throw createRepoError(`Managed service '${input.id}' not found`, "NOT_FOUND");
    }

    const nextCredentialVersion = Number(current.credentialVersion) + 1;
    const nextFencingEpoch = Number(current.fencingEpoch) + 1;
    const plaintext = serializeCredentials(current.name, input.newCredentials);
    const envelope = encryptSecretAesGcm({
      ...managedServiceSecretAad(current.organizationId, current.id),
      plaintext,
      masterKey: input.masterKey,
      keyVersion: String(credentialsKeyVersion),
    });

    const [updated] = await tx
      .update(managedServices)
      .set({
        credentialVersion: nextCredentialVersion,
        fencingEpoch: nextFencingEpoch,
        credentialsCiphertextBase64: envelope.ciphertextBase64,
        credentialsIvBase64: envelope.ivBase64,
        credentialsAuthTagBase64: envelope.authTagBase64,
        credentialsKeyVersion,
        updatedAt: new Date(),
      })
      .where(eq(managedServices.id, current.id))
      .returning(MANAGED_SERVICE_SAFE_COLUMNS);

    await tx
      .update(workloadManagedServiceBindings)
      .set({ credentialVersion: nextCredentialVersion })
      .where(eq(workloadManagedServiceBindings.managedServiceId, current.id));

    await tx
      .update(siteManagedServiceBindings)
      .set({ credentialVersion: nextCredentialVersion })
      .where(eq(siteManagedServiceBindings.managedServiceId, current.id));

    return mapManagedService(updated!);
  });
}

export interface WorkloadManagedServiceBindingRecord {
  readonly id: string;
  readonly stackId: string;
  readonly managedServiceId: string;
  readonly managedServiceName: string;
  readonly managedServiceKind: ManagedServiceKind;
  readonly organizationId: string;
  readonly envPrefix: string;
  readonly credentialVersion: number;
  readonly createdAt: Date;
}

export interface BindManagedServiceToWorkloadInput {
  readonly id?: string;
  readonly stackId: string;
  readonly managedServiceId: string;
  readonly organizationId: string;
  readonly envPrefix: string;
}

export function toWorkloadManagedServiceBindingDto(
  record: WorkloadManagedServiceBindingRecord,
): WorkloadManagedServiceBindingDto {
  return {
    id: record.id,
    stackId: record.stackId,
    managedServiceId: record.managedServiceId,
    managedServiceName: record.managedServiceName,
    managedServiceKind: record.managedServiceKind,
    organizationId: record.organizationId,
    envPrefix: record.envPrefix,
    credentialVersion: record.credentialVersion,
    createdAt: record.createdAt.toISOString(),
  };
}

export async function bindManagedServiceToWorkload(
  db: DatabaseExecutor,
  input: BindManagedServiceToWorkloadInput,
): Promise<WorkloadManagedServiceBindingRecord> {
  if (!ENV_PREFIX_PATTERN.test(input.envPrefix)) {
    throw createRepoError(
      "envPrefix must match /^[A-Z][A-Z0-9_]{1,24}$/",
      "VALIDATION_ERROR",
    );
  }

  return db.transaction(async (tx) => {
    const [stack] = await tx
      .select({ id: appStacks.id, organizationId: appStacks.organizationId })
      .from(appStacks)
      .where(
        and(
          eq(appStacks.id, input.stackId),
          eq(appStacks.organizationId, input.organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .limit(1)
      .for("no key update");

    if (!stack) {
      throw createRepoError(`Workload '${input.stackId}' not found`, "NOT_FOUND");
    }

    const [service] = await tx
      .select({
        id: managedServices.id,
        organizationId: managedServices.organizationId,
        name: managedServices.name,
        kind: managedServices.kind,
        credentialVersion: managedServices.credentialVersion,
      })
      .from(managedServices)
      .where(
        and(
          eq(managedServices.id, input.managedServiceId),
          eq(managedServices.organizationId, input.organizationId),
        ),
      )
      .limit(1)
      .for("share");

    if (!service || service.organizationId !== stack.organizationId) {
      throw createRepoError(
        `Managed service '${input.managedServiceId}' not found for organization '${input.organizationId}'`,
        "NOT_FOUND",
      );
    }

    const id = input.id ?? generatePrefixedId("wmb");
    try {
      const [inserted] = await tx
        .insert(workloadManagedServiceBindings)
        .values({
          id,
          stackId: stack.id,
          managedServiceId: service.id,
          organizationId: stack.organizationId,
          envPrefix: input.envPrefix,
          credentialVersion: Number(service.credentialVersion),
        })
        .returning();

      return {
        id: inserted!.id,
        stackId: inserted!.stackId,
        managedServiceId: inserted!.managedServiceId,
        managedServiceName: service.name,
        managedServiceKind: service.kind,
        organizationId: inserted!.organizationId,
        envPrefix: inserted!.envPrefix,
        credentialVersion: Number(inserted!.credentialVersion),
        createdAt: inserted!.createdAt,
      };
    } catch (err) {
      const pgErr = extractPgSqlState(err);
      if (pgErr?.code === "23505") {
        throw createRepoError(
          `Managed service '${service.id}' is already bound to workload '${stack.id}'`,
          "ALREADY_EXISTS",
        );
      }
      throw err;
    }
  });
}

export async function listWorkloadManagedServiceBindings(
  db: DatabaseExecutor,
  input: { readonly stackId: string; readonly organizationId: string },
): Promise<WorkloadManagedServiceBindingRecord[]> {
  const rows = await db
    .select({
      id: workloadManagedServiceBindings.id,
      stackId: workloadManagedServiceBindings.stackId,
      managedServiceId: workloadManagedServiceBindings.managedServiceId,
      managedServiceName: managedServices.name,
      managedServiceKind: managedServices.kind,
      organizationId: workloadManagedServiceBindings.organizationId,
      envPrefix: workloadManagedServiceBindings.envPrefix,
      credentialVersion: workloadManagedServiceBindings.credentialVersion,
      createdAt: workloadManagedServiceBindings.createdAt,
    })
    .from(workloadManagedServiceBindings)
    .innerJoin(
      managedServices,
      eq(workloadManagedServiceBindings.managedServiceId, managedServices.id),
    )
    .where(
      and(
        eq(workloadManagedServiceBindings.stackId, input.stackId),
        eq(workloadManagedServiceBindings.organizationId, input.organizationId),
        eq(managedServices.organizationId, input.organizationId),
      ),
    )
    .orderBy(asc(workloadManagedServiceBindings.createdAt), asc(workloadManagedServiceBindings.id));

  return rows.map((row) => ({
    id: row.id,
    stackId: row.stackId,
    managedServiceId: row.managedServiceId,
    managedServiceName: row.managedServiceName,
    managedServiceKind: row.managedServiceKind,
    organizationId: row.organizationId,
    envPrefix: row.envPrefix,
    credentialVersion: Number(row.credentialVersion),
    createdAt: row.createdAt,
  }));
}

export async function unbindManagedServiceFromWorkload(
  db: DatabaseExecutor,
  input: { readonly stackId: string; readonly managedServiceId: string; readonly organizationId: string },
): Promise<boolean> {
  const deleted = await db
    .delete(workloadManagedServiceBindings)
    .where(
      and(
        eq(workloadManagedServiceBindings.stackId, input.stackId),
        eq(workloadManagedServiceBindings.managedServiceId, input.managedServiceId),
        eq(workloadManagedServiceBindings.organizationId, input.organizationId),
      ),
    )
    .returning({ id: workloadManagedServiceBindings.id });
  return deleted.length > 0;
}

export interface BindManagedServiceToSiteInput {
  readonly id?: string;
  readonly siteId: string;
  readonly managedServiceId: string;
  readonly organizationId: string;
  readonly envPrefix: string;
}

export async function bindManagedServiceToSite(
  dbOrTx: DatabaseExecutor,
  input: BindManagedServiceToSiteInput,
): Promise<SiteManagedServiceBindingDto> {
  if (!SITE_BINDING_ENV_PREFIX_PATTERN.test(input.envPrefix)) {
    throw createRepoError(
      "envPrefix must match /^[A-Z][A-Z0-9_]{1,47}$/",
      "VALIDATION_ERROR",
    );
  }

  return dbOrTx.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id, organizationId: sites.organizationId })
      .from(sites)
      .where(
        and(
          eq(sites.id, input.siteId),
          eq(sites.organizationId, input.organizationId),
        ),
      )
      .limit(1)
      .for("no key update");

    if (!site) {
      throw createRepoError(`Site '${input.siteId}' not found`, "NOT_FOUND");
    }

    const [service] = await tx
      .select({
        id: managedServices.id,
        organizationId: managedServices.organizationId,
        name: managedServices.name,
        kind: managedServices.kind,
        mode: managedServices.mode,
        credentialVersion: managedServices.credentialVersion,
      })
      .from(managedServices)
      .where(
        and(
          eq(managedServices.id, input.managedServiceId),
          eq(managedServices.organizationId, input.organizationId),
        ),
      )
      .limit(1)
      .for("share");

    if (!service || service.organizationId !== site.organizationId) {
      throw createRepoError(
        `Managed service '${input.managedServiceId}' not found for organization '${input.organizationId}'`,
        "NOT_FOUND",
      );
    }

    const id = input.id ?? generatePrefixedId("smb");
    try {
      const [inserted] = await tx
        .insert(siteManagedServiceBindings)
        .values({
          id,
          siteId: site.id,
          managedServiceId: service.id,
          organizationId: site.organizationId,
          envPrefix: input.envPrefix,
          credentialVersion: Number(service.credentialVersion),
        })
        .returning();

      return {
        id: inserted!.id,
        siteId: inserted!.siteId,
        managedServiceId: inserted!.managedServiceId,
        managedServiceName: service.name,
        managedServiceKind: service.kind,
        managedServiceMode: service.mode,
        organizationId: inserted!.organizationId,
        envPrefix: inserted!.envPrefix,
        credentialVersion: Number(inserted!.credentialVersion),
        createdAt: inserted!.createdAt.toISOString(),
      };
    } catch (err) {
      const pgErr = extractPgSqlState(err);
      if (pgErr?.code === "23505") {
        throw createRepoError(
          `Managed service '${service.id}' is already bound to site '${site.id}'`,
          "ALREADY_EXISTS",
        );
      }
      throw err;
    }
  });
}

export async function unbindManagedServiceFromSite(
  dbOrTx: DatabaseExecutor,
  input: { readonly siteId: string; readonly managedServiceId: string; readonly organizationId: string },
): Promise<boolean> {
  const deleted = await dbOrTx
    .delete(siteManagedServiceBindings)
    .where(
      and(
        eq(siteManagedServiceBindings.siteId, input.siteId),
        eq(siteManagedServiceBindings.managedServiceId, input.managedServiceId),
        eq(siteManagedServiceBindings.organizationId, input.organizationId),
      ),
    )
    .returning({ id: siteManagedServiceBindings.id });
  return deleted.length > 0;
}

export async function listSiteManagedServiceBindings(
  dbOrTx: DatabaseExecutor,
  siteId: string,
): Promise<SiteManagedServiceBindingDto[]> {
  const rows = await dbOrTx
    .select({
      id: siteManagedServiceBindings.id,
      siteId: siteManagedServiceBindings.siteId,
      managedServiceId: siteManagedServiceBindings.managedServiceId,
      managedServiceName: managedServices.name,
      managedServiceKind: managedServices.kind,
      managedServiceMode: managedServices.mode,
      organizationId: siteManagedServiceBindings.organizationId,
      envPrefix: siteManagedServiceBindings.envPrefix,
      credentialVersion: siteManagedServiceBindings.credentialVersion,
      createdAt: siteManagedServiceBindings.createdAt,
    })
    .from(siteManagedServiceBindings)
    .innerJoin(
      managedServices,
      eq(siteManagedServiceBindings.managedServiceId, managedServices.id),
    )
    .where(
      and(
        eq(siteManagedServiceBindings.siteId, siteId),
        eq(managedServices.organizationId, siteManagedServiceBindings.organizationId),
      ),
    )
    .orderBy(asc(siteManagedServiceBindings.createdAt), asc(siteManagedServiceBindings.id));

  return rows.map((row) => ({
    id: row.id,
    siteId: row.siteId,
    managedServiceId: row.managedServiceId,
    managedServiceName: row.managedServiceName,
    managedServiceKind: row.managedServiceKind,
    managedServiceMode: row.managedServiceMode,
    organizationId: row.organizationId,
    envPrefix: row.envPrefix,
    credentialVersion: Number(row.credentialVersion),
    createdAt: row.createdAt.toISOString(),
  }));
}

export interface WorkloadReplicaRecord {
  readonly id: string;
  readonly stackId: string;
  readonly organizationId: string;
  readonly hostId: string;
  readonly hostname?: string;
  readonly faultDomainId: string | null;
  readonly replicaIndex: number;
  readonly role: WorkloadReplicaRole;
  readonly status: WorkloadReplicaStatus;
  readonly fencingEpoch: number;
  readonly wireguardIp: string | null;
  readonly publishedPort: number | null;
  readonly leaseExpiresAt: Date | null;
  readonly lastSeenAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ReplaceWorkloadReplicaInput {
  readonly id?: string;
  readonly hostId: string;
  readonly replicaIndex: number;
  readonly role?: WorkloadReplicaRole;
  readonly status?: WorkloadReplicaStatus;
  readonly fencingEpoch?: number;
  readonly wireguardIp?: string | null;
  readonly publishedPort?: number | null;
  readonly leaseExpiresAt?: Date | null;
  readonly lastSeenAt?: Date | null;
}

export interface ReplaceWorkloadReplicasInput {
  readonly stackId: string;
  readonly organizationId: string;
  readonly replicas: readonly ReplaceWorkloadReplicaInput[];
}

export interface ConfigureWorkloadHaSettingsInput {
  readonly stackId: string;
  readonly organizationId: string;
  readonly haTier: HaTier;
  readonly desiredReplicas: number;
  readonly nodePoolId?: string | null;
  readonly poolAllocationId?: string | null;
}

export interface FenceHostReplicasResult {
  readonly hostId: string;
  readonly fencedReplicaCount: number;
  readonly affectedStackIds: readonly string[];
  readonly updatedStacks: ReadonlyArray<{ readonly stackId: string; readonly fencingEpoch: number }>;
  readonly fencedReplicas: readonly WorkloadReplicaRecord[];
}

export function toWorkloadReplicaDto(record: WorkloadReplicaRecord): WorkloadReplicaDto {
  return {
    id: record.id,
    stackId: record.stackId,
    organizationId: record.organizationId,
    hostId: record.hostId,
    ...(record.hostname !== undefined ? { hostname: record.hostname } : {}),
    faultDomainId: record.faultDomainId,
    replicaIndex: record.replicaIndex,
    role: record.role,
    status: record.status,
    fencingEpoch: record.fencingEpoch,
    wireguardIp: record.wireguardIp,
    publishedPort: record.publishedPort,
    leaseExpiresAt: record.leaseExpiresAt ? record.leaseExpiresAt.toISOString() : null,
    lastSeenAt: record.lastSeenAt ? record.lastSeenAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapWorkloadReplicaRow(row: {
  id: string;
  stackId: string;
  organizationId: string;
  hostId: string;
  hostname: string | null;
  faultDomainId: string | null;
  replicaIndex: number;
  role: WorkloadReplicaRole;
  status: WorkloadReplicaStatus;
  fencingEpoch: number;
  wireguardIp: string | null;
  publishedPort: number | null;
  leaseExpiresAt: Date | null;
  lastSeenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): WorkloadReplicaRecord {
  return {
    id: row.id,
    stackId: row.stackId,
    organizationId: row.organizationId,
    hostId: row.hostId,
    ...(row.hostname !== null ? { hostname: row.hostname } : {}),
    faultDomainId: row.faultDomainId,
    replicaIndex: Number(row.replicaIndex),
    role: row.role,
    status: row.status,
    fencingEpoch: Number(row.fencingEpoch),
    wireguardIp: row.wireguardIp,
    publishedPort: row.publishedPort === null ? null : Number(row.publishedPort),
    leaseExpiresAt: row.leaseExpiresAt,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function configureWorkloadHaSettings(
  db: DatabaseExecutor,
  input: ConfigureWorkloadHaSettingsInput,
): Promise<typeof appStacks.$inferSelect> {
  if (!HaTierSchema.safeParse(input.haTier).success) {
    throw createRepoError(`Invalid HA tier '${String(input.haTier)}'`, "VALIDATION_ERROR");
  }
  if (!Number.isInteger(input.desiredReplicas) || input.desiredReplicas < 1 || input.desiredReplicas > 32) {
    throw createRepoError("desiredReplicas must be an integer between 1 and 32", "VALIDATION_ERROR");
  }

  try {
    const [updated] = await db
      .update(appStacks)
      .set({
        haTier: input.haTier,
        desiredReplicas: input.desiredReplicas,
        ...(input.nodePoolId !== undefined ? { nodePoolId: input.nodePoolId } : {}),
        ...(input.poolAllocationId !== undefined ? { poolAllocationId: input.poolAllocationId } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(appStacks.id, input.stackId),
          eq(appStacks.organizationId, input.organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .returning();

    if (!updated) {
      throw createRepoError(`Workload '${input.stackId}' not found`, "NOT_FOUND");
    }
    return updated;
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503") {
      throw createRepoError("Referenced node pool or pool allocation was not found", "NOT_FOUND");
    }
    throw err;
  }
}

export async function listWorkloadReplicas(
  db: DatabaseExecutor,
  input: { readonly stackId: string; readonly organizationId?: string },
): Promise<WorkloadReplicaRecord[]> {
  const conditions: SQL[] = [eq(workloadReplicas.stackId, input.stackId)];
  if (input.organizationId !== undefined) {
    conditions.push(eq(workloadReplicas.organizationId, input.organizationId));
  }

  const rows = await db
    .select({
      id: workloadReplicas.id,
      stackId: workloadReplicas.stackId,
      organizationId: workloadReplicas.organizationId,
      hostId: workloadReplicas.hostId,
      hostname: hosts.hostname,
      faultDomainId: hosts.faultDomainId,
      replicaIndex: workloadReplicas.replicaIndex,
      role: workloadReplicas.role,
      status: workloadReplicas.status,
      fencingEpoch: workloadReplicas.fencingEpoch,
      wireguardIp: workloadReplicas.wireguardIp,
      publishedPort: workloadReplicas.publishedPort,
      leaseExpiresAt: workloadReplicas.leaseExpiresAt,
      lastSeenAt: workloadReplicas.lastSeenAt,
      createdAt: workloadReplicas.createdAt,
      updatedAt: workloadReplicas.updatedAt,
    })
    .from(workloadReplicas)
    .leftJoin(hosts, eq(workloadReplicas.hostId, hosts.id))
    .where(and(...conditions))
    .orderBy(asc(workloadReplicas.replicaIndex), asc(workloadReplicas.id));

  return rows.map(mapWorkloadReplicaRow);
}

export async function listActiveReplicasOnHost(
  db: DatabaseExecutor,
  hostId: string,
): Promise<WorkloadReplicaRecord[]> {
  const rows = await db
    .select({
      id: workloadReplicas.id,
      stackId: workloadReplicas.stackId,
      organizationId: workloadReplicas.organizationId,
      hostId: workloadReplicas.hostId,
      hostname: hosts.hostname,
      faultDomainId: hosts.faultDomainId,
      replicaIndex: workloadReplicas.replicaIndex,
      role: workloadReplicas.role,
      status: workloadReplicas.status,
      fencingEpoch: workloadReplicas.fencingEpoch,
      wireguardIp: workloadReplicas.wireguardIp,
      publishedPort: workloadReplicas.publishedPort,
      leaseExpiresAt: workloadReplicas.leaseExpiresAt,
      lastSeenAt: workloadReplicas.lastSeenAt,
      createdAt: workloadReplicas.createdAt,
      updatedAt: workloadReplicas.updatedAt,
    })
    .from(workloadReplicas)
    .leftJoin(hosts, eq(workloadReplicas.hostId, hosts.id))
    .where(
      and(
        eq(workloadReplicas.hostId, hostId),
        inArray(workloadReplicas.status, [...ACTIVE_REPLICA_STATUSES]),
      ),
    )
    .orderBy(asc(workloadReplicas.stackId), asc(workloadReplicas.replicaIndex));

  return rows.map(mapWorkloadReplicaRow);
}

export async function replaceWorkloadReplicas(
  db: DatabaseExecutor,
  input: ReplaceWorkloadReplicasInput,
): Promise<WorkloadReplicaRecord[]> {
  const seenIndices = new Set<number>();
  for (const replica of input.replicas) {
    if (!Number.isInteger(replica.replicaIndex) || replica.replicaIndex < 0) {
      throw createRepoError("replicaIndex must be a non-negative integer", "VALIDATION_ERROR");
    }
    if (seenIndices.has(replica.replicaIndex)) {
      throw createRepoError(
        `Duplicate replicaIndex '${replica.replicaIndex}' for stack '${input.stackId}'`,
        "VALIDATION_ERROR",
      );
    }
    seenIndices.add(replica.replicaIndex);

    if (replica.role !== undefined && !WorkloadReplicaRoleSchema.safeParse(replica.role).success) {
      throw createRepoError(`Invalid replica role '${String(replica.role)}'`, "VALIDATION_ERROR");
    }
    if (replica.status !== undefined && !WorkloadReplicaStatusSchema.safeParse(replica.status).success) {
      throw createRepoError(`Invalid replica status '${String(replica.status)}'`, "VALIDATION_ERROR");
    }
    if (replica.fencingEpoch !== undefined && (!Number.isInteger(replica.fencingEpoch) || replica.fencingEpoch < 1)) {
      throw createRepoError("fencingEpoch must be a positive integer", "VALIDATION_ERROR");
    }
    if (
      replica.publishedPort !== undefined &&
      replica.publishedPort !== null &&
      (!Number.isInteger(replica.publishedPort) || replica.publishedPort < 1 || replica.publishedPort > 65535)
    ) {
      throw createRepoError("publishedPort must be an integer between 1 and 65535", "VALIDATION_ERROR");
    }
  }

  return db.transaction(async (tx) => {
    const [stack] = await tx
      .select({
        id: appStacks.id,
        organizationId: appStacks.organizationId,
        fencingEpoch: appStacks.fencingEpoch,
      })
      .from(appStacks)
      .where(
        and(
          eq(appStacks.id, input.stackId),
          eq(appStacks.organizationId, input.organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .limit(1)
      .for("update");

    if (!stack) {
      throw createRepoError(`Workload '${input.stackId}' not found`, "NOT_FOUND");
    }

    await tx.delete(workloadReplicas).where(eq(workloadReplicas.stackId, stack.id));

    if (input.replicas.length > 0) {
      const now = new Date();
      try {
        await tx.insert(workloadReplicas).values(
          input.replicas.map((replica) => ({
            id: replica.id ?? generatePrefixedId("wrep"),
            stackId: stack.id,
            organizationId: stack.organizationId,
            hostId: replica.hostId,
            replicaIndex: replica.replicaIndex,
            role: replica.role ?? "active",
            status: replica.status ?? "provisioning",
            fencingEpoch: replica.fencingEpoch ?? Number(stack.fencingEpoch),
            wireguardIp: replica.wireguardIp ?? null,
            publishedPort: replica.publishedPort ?? null,
            leaseExpiresAt: replica.leaseExpiresAt ?? null,
            lastSeenAt: replica.lastSeenAt ?? null,
            createdAt: now,
            updatedAt: now,
          })),
        );
      } catch (err) {
        const pgErr = extractPgSqlState(err);
        if (pgErr?.code === "23503") {
          throw createRepoError("Referenced host for workload replica was not found", "NOT_FOUND");
        }
        throw err;
      }
    }

    return listWorkloadReplicas(tx, { stackId: stack.id, organizationId: stack.organizationId });
  });
}

export async function fenceHostReplicasAndBumpEpoch(
  db: DatabaseExecutor,
  hostIdOrInput: string | { readonly hostId: string; readonly now?: Date },
): Promise<FenceHostReplicasResult> {
  const hostId = typeof hostIdOrInput === "string" ? hostIdOrInput : hostIdOrInput.hostId;
  const now = typeof hostIdOrInput === "string" ? new Date() : (hostIdOrInput.now ?? new Date());

  if (!hostId.trim()) {
    throw createRepoError("hostId must be non-empty", "VALIDATION_ERROR");
  }

  return db.transaction(async (tx) => {
    const [host] = await tx
      .select({ id: hosts.id, hostname: hosts.hostname, faultDomainId: hosts.faultDomainId })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1)
      .for("update");

    if (!host) {
      throw createRepoError(`Host '${hostId}' not found`, "NOT_FOUND");
    }

    const activeReplicas = await tx
      .select()
      .from(workloadReplicas)
      .where(
        and(
          eq(workloadReplicas.hostId, hostId),
          inArray(workloadReplicas.status, [...ACTIVE_REPLICA_STATUSES]),
        ),
      )
      .orderBy(asc(workloadReplicas.stackId), asc(workloadReplicas.replicaIndex))
      .for("update");

    if (activeReplicas.length === 0) {
      return {
        hostId,
        fencedReplicaCount: 0,
        affectedStackIds: [],
        updatedStacks: [],
        fencedReplicas: [],
      };
    }

    const affectedStackIds = [...new Set(activeReplicas.map((r) => r.stackId))].sort();
    const updatedStacks: Array<{ stackId: string; fencingEpoch: number }> = [];

    for (const stackId of affectedStackIds) {
      const [stack] = await tx
        .select({ id: appStacks.id, fencingEpoch: appStacks.fencingEpoch })
        .from(appStacks)
        .where(eq(appStacks.id, stackId))
        .limit(1)
        .for("update");

      if (!stack) {
        continue;
      }

      const nextEpoch = Number(stack.fencingEpoch) + 1;
      await tx
        .update(appStacks)
        .set({ fencingEpoch: nextEpoch, updatedAt: now })
        .where(eq(appStacks.id, stack.id));

      updatedStacks.push({ stackId: stack.id, fencingEpoch: nextEpoch });
    }

    const activeReplicaIds = activeReplicas.map((r) => r.id);
    const fencedRows = await tx
      .update(workloadReplicas)
      .set({ status: "fenced", updatedAt: now })
      .where(inArray(workloadReplicas.id, activeReplicaIds))
      .returning();

    const fencedReplicas = fencedRows
      .sort((a, b) => a.stackId.localeCompare(b.stackId) || a.replicaIndex - b.replicaIndex)
      .map((row) =>
        mapWorkloadReplicaRow({
          ...row,
          hostname: host.hostname,
          faultDomainId: host.faultDomainId,
        }),
      );

    return {
      hostId,
      fencedReplicaCount: fencedReplicas.length,
      affectedStackIds,
      updatedStacks,
      fencedReplicas,
    };
  });
}

export interface ReplaceSiteReplicaInput {
  readonly id?: string;
  readonly hostId: string;
  readonly replicaIndex: number;
  readonly role: WorkloadReplicaRole;
  readonly status: WorkloadReplicaStatus;
  readonly fencingEpoch: number;
  readonly wireguardIp: string | null;
  readonly publishedPort: number | null;
}

export interface ReplaceSiteReplicasInput {
  readonly siteId: string;
  readonly organizationId: string;
  readonly replicas: readonly ReplaceSiteReplicaInput[];
}

export async function listSiteReplicas(
  dbOrTx: DatabaseExecutor,
  siteId: string,
): Promise<SiteReplicaDto[]> {
  const rows = await dbOrTx
    .select({
      id: siteReplicas.id,
      siteId: siteReplicas.siteId,
      organizationId: siteReplicas.organizationId,
      hostId: siteReplicas.hostId,
      hostname: hosts.hostname,
      faultDomainId: hosts.faultDomainId,
      faultDomainName: faultDomains.name,
      replicaIndex: siteReplicas.replicaIndex,
      role: siteReplicas.role,
      status: siteReplicas.status,
      fencingEpoch: siteReplicas.fencingEpoch,
      wireguardIp: siteReplicas.wireguardIp,
      publishedPort: siteReplicas.publishedPort,
      createdAt: siteReplicas.createdAt,
      updatedAt: siteReplicas.updatedAt,
    })
    .from(siteReplicas)
    .leftJoin(hosts, eq(siteReplicas.hostId, hosts.id))
    .leftJoin(faultDomains, eq(hosts.faultDomainId, faultDomains.id))
    .where(eq(siteReplicas.siteId, siteId))
    .orderBy(asc(siteReplicas.replicaIndex), asc(siteReplicas.id));

  return rows.map((row) => ({
    id: row.id,
    siteId: row.siteId,
    organizationId: row.organizationId,
    hostId: row.hostId,
    ...(row.hostname !== null ? { hostname: row.hostname } : {}),
    faultDomainId: row.faultDomainId ?? null,
    faultDomainName: row.faultDomainName ?? null,
    replicaIndex: Number(row.replicaIndex),
    role: row.role,
    status: row.status,
    fencingEpoch: Number(row.fencingEpoch),
    wireguardIp: row.wireguardIp,
    publishedPort: row.publishedPort === null ? null : Number(row.publishedPort),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function replaceSiteReplicas(
  dbOrTx: DatabaseExecutor,
  input: ReplaceSiteReplicasInput,
): Promise<SiteReplicaDto[]> {
  const seenIndices = new Set<number>();
  const seenHosts = new Set<string>();
  for (const replica of input.replicas) {
    if (!replica.hostId.trim()) {
      throw createRepoError("hostId must be non-empty", "VALIDATION_ERROR");
    }
    if (seenHosts.has(replica.hostId)) {
      throw createRepoError(
        `Duplicate hostId '${replica.hostId}' for site '${input.siteId}'`,
        "VALIDATION_ERROR",
      );
    }
    seenHosts.add(replica.hostId);

    if (!Number.isInteger(replica.replicaIndex) || replica.replicaIndex < 0) {
      throw createRepoError("replicaIndex must be a non-negative integer", "VALIDATION_ERROR");
    }
    if (seenIndices.has(replica.replicaIndex)) {
      throw createRepoError(
        `Duplicate replicaIndex '${replica.replicaIndex}' for site '${input.siteId}'`,
        "VALIDATION_ERROR",
      );
    }
    seenIndices.add(replica.replicaIndex);

    if (!WorkloadReplicaRoleSchema.safeParse(replica.role).success) {
      throw createRepoError(`Invalid replica role '${String(replica.role)}'`, "VALIDATION_ERROR");
    }
    if (!WorkloadReplicaStatusSchema.safeParse(replica.status).success) {
      throw createRepoError(`Invalid replica status '${String(replica.status)}'`, "VALIDATION_ERROR");
    }
    if (!Number.isInteger(replica.fencingEpoch) || replica.fencingEpoch < 1) {
      throw createRepoError("fencingEpoch must be a positive integer", "VALIDATION_ERROR");
    }
    if (
      replica.publishedPort !== null &&
      (!Number.isInteger(replica.publishedPort) || replica.publishedPort < 1 || replica.publishedPort > 65535)
    ) {
      throw createRepoError("publishedPort must be an integer between 1 and 65535", "VALIDATION_ERROR");
    }
  }

  return dbOrTx.transaction(async (tx) => {
    const [site] = await tx
      .select({
        id: sites.id,
        organizationId: sites.organizationId,
      })
      .from(sites)
      .where(
        and(
          eq(sites.id, input.siteId),
          eq(sites.organizationId, input.organizationId),
        ),
      )
      .limit(1)
      .for("update");

    if (!site) {
      throw createRepoError(`Site '${input.siteId}' not found`, "NOT_FOUND");
    }

    await tx.delete(siteReplicas).where(eq(siteReplicas.siteId, site.id));

    if (input.replicas.length > 0) {
      const now = new Date();
      try {
        await tx.insert(siteReplicas).values(
          input.replicas.map((replica) => ({
            id: replica.id ?? generatePrefixedId("srep"),
            siteId: site.id,
            organizationId: site.organizationId,
            hostId: replica.hostId,
            replicaIndex: replica.replicaIndex,
            role: replica.role,
            status: replica.status,
            fencingEpoch: replica.fencingEpoch,
            wireguardIp: replica.wireguardIp,
            publishedPort: replica.publishedPort,
            createdAt: now,
            updatedAt: now,
          })),
        );
      } catch (err) {
        const pgErr = extractPgSqlState(err);
        if (pgErr?.code === "23503") {
          throw createRepoError("Referenced host for site replica was not found", "NOT_FOUND");
        }
        if (pgErr?.code === "23505") {
          throw createRepoError("Duplicate replica index or host for site", "ALREADY_EXISTS");
        }
        throw err;
      }
    }

    return listSiteReplicas(tx, site.id);
  });
}

export async function fenceHostSiteReplicasAndBumpEpoch(
  dbOrTx: DatabaseExecutor,
  input: { readonly hostId: string; readonly now?: Date },
): Promise<{ fencedSiteIds: string[]; fencedReplicaCount: number }> {
  const now = input.now ?? new Date();
  if (!input.hostId.trim()) {
    throw createRepoError("hostId must be non-empty", "VALIDATION_ERROR");
  }

  return dbOrTx.transaction(async (tx) => {
    const [host] = await tx
      .select({ id: hosts.id })
      .from(hosts)
      .where(eq(hosts.id, input.hostId))
      .limit(1)
      .for("update");

    if (!host) {
      throw createRepoError(`Host '${input.hostId}' not found`, "NOT_FOUND");
    }

    const activeReplicas = await tx
      .select({
        id: siteReplicas.id,
        siteId: siteReplicas.siteId,
      })
      .from(siteReplicas)
      .where(
        and(
          eq(siteReplicas.hostId, input.hostId),
          inArray(siteReplicas.status, [...ACTIVE_REPLICA_STATUSES]),
        ),
      )
      .orderBy(asc(siteReplicas.siteId), asc(siteReplicas.replicaIndex))
      .for("update");

    if (activeReplicas.length === 0) {
      return { fencedSiteIds: [], fencedReplicaCount: 0 };
    }

    const fencedSiteIds = [...new Set(activeReplicas.map((r) => r.siteId))].sort();

    for (const siteId of fencedSiteIds) {
      const [site] = await tx
        .select({ id: sites.id, fencingEpoch: sites.fencingEpoch })
        .from(sites)
        .where(eq(sites.id, siteId))
        .limit(1)
        .for("update");

      if (!site) {
        continue;
      }

      await tx
        .update(sites)
        .set({ fencingEpoch: Number(site.fencingEpoch) + 1, updatedAt: now })
        .where(eq(sites.id, site.id));
    }

    const activeReplicaIds = activeReplicas.map((r) => r.id);
    await tx
      .update(siteReplicas)
      .set({
        status: "fenced",
        updatedAt: now,
      })
      .where(inArray(siteReplicas.id, activeReplicaIds));

    return {
      fencedSiteIds,
      fencedReplicaCount: activeReplicas.length,
    };
  });
}

export interface NodeObserverReportRecord {
  readonly targetHostId: string;
  readonly observerHostId: string;
  readonly observerFaultDomainId: string;
  readonly observedStatus: ObserverHostStatus;
  readonly firstObservedAt: Date;
  readonly lastObservedAt: Date;
}

export interface UpsertNodeObserverReportInput {
  readonly targetHostId: string;
  readonly observerHostId: string;
  readonly observerFaultDomainId: string;
  readonly observedStatus: ObserverHostStatus;
  readonly observedAt?: Date;
}

function mapNodeObserverReport(row: typeof nodeObserverReports.$inferSelect): NodeObserverReportRecord {
  return {
    targetHostId: row.targetHostId,
    observerHostId: row.observerHostId,
    observerFaultDomainId: row.observerFaultDomainId,
    observedStatus: row.observedStatus,
    firstObservedAt: row.firstObservedAt,
    lastObservedAt: row.lastObservedAt,
  };
}

export async function upsertNodeObserverReport(
  db: DatabaseExecutor,
  input: UpsertNodeObserverReportInput,
): Promise<NodeObserverReportRecord> {
  if (!input.targetHostId.trim() || !input.observerHostId.trim() || !input.observerFaultDomainId.trim()) {
    throw createRepoError(
      "targetHostId, observerHostId, and observerFaultDomainId must be non-empty",
      "VALIDATION_ERROR",
    );
  }
  if (!ObserverHostStatusSchema.safeParse(input.observedStatus).success) {
    throw createRepoError(
      `Invalid observedStatus '${String(input.observedStatus)}'`,
      "VALIDATION_ERROR",
    );
  }

  const observedAt = input.observedAt ?? new Date();
  if (Number.isNaN(observedAt.getTime())) {
    throw createRepoError("observedAt must be a valid Date", "VALIDATION_ERROR");
  }

  try {
    const [row] = await db
      .insert(nodeObserverReports)
      .values({
        targetHostId: input.targetHostId,
        observerHostId: input.observerHostId,
        observerFaultDomainId: input.observerFaultDomainId,
        observedStatus: input.observedStatus,
        firstObservedAt: observedAt,
        lastObservedAt: observedAt,
      })
      .onConflictDoUpdate({
        target: [nodeObserverReports.targetHostId, nodeObserverReports.observerHostId],
        set: {
          observerFaultDomainId: input.observerFaultDomainId,
          observedStatus: input.observedStatus,
          firstObservedAt: sql`CASE WHEN ${nodeObserverReports.observedStatus} = EXCLUDED.observed_status THEN ${nodeObserverReports.firstObservedAt} ELSE EXCLUDED.first_observed_at END`,
          lastObservedAt: observedAt,
        },
      })
      .returning();

    return mapNodeObserverReport(row!);
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503") {
      throw createRepoError(
        "Referenced target host, observer host, or fault domain was not found",
        "NOT_FOUND",
      );
    }
    throw err;
  }
}

export async function listNodeObserverReportsForTarget(
  db: DatabaseExecutor,
  targetHostId: string,
): Promise<NodeObserverReportRecord[]> {
  const rows = await db
    .select()
    .from(nodeObserverReports)
    .where(eq(nodeObserverReports.targetHostId, targetHostId))
    .orderBy(
      asc(nodeObserverReports.observerFaultDomainId),
      asc(nodeObserverReports.observerHostId),
    );

  return rows.map(mapNodeObserverReport);
}

export interface TenantBackupKeyMetadataRecord {
  readonly organizationId: string;
  readonly keyVersion: number;
  readonly masterKeyVersion: number;
  readonly createdAt: Date;
}

export interface TenantBackupKeyWithSecretRecord extends TenantBackupKeyMetadataRecord {
  readonly backupKey: string;
}

export function toTenantBackupKeyMetadataDto(
  record: TenantBackupKeyMetadataRecord,
): TenantBackupKeyMetadataDto {
  return {
    organizationId: record.organizationId,
    keyVersion: record.keyVersion,
    createdAt: record.createdAt.toISOString(),
  };
}

export async function ensureTenantBackupKey(
  db: DatabaseExecutor,
  input: {
    readonly organizationId: string;
    readonly masterKey: MasterKey;
    readonly masterKeyVersion?: number;
  },
): Promise<TenantBackupKeyMetadataRecord> {
  const masterKeyVersion = input.masterKeyVersion ?? 1;
  if (!Number.isInteger(masterKeyVersion) || masterKeyVersion < 1) {
    throw createRepoError("masterKeyVersion must be a positive integer", "VALIDATION_ERROR");
  }

  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .limit(1)
      .for("no key update");

    if (!org) {
      throw createRepoError(`Organization '${input.organizationId}' not found`, "NOT_FOUND");
    }

    const [existing] = await tx
      .select({
        organizationId: tenantBackupKeys.organizationId,
        keyVersion: tenantBackupKeys.keyVersion,
        masterKeyVersion: tenantBackupKeys.masterKeyVersion,
        createdAt: tenantBackupKeys.createdAt,
      })
      .from(tenantBackupKeys)
      .where(eq(tenantBackupKeys.organizationId, org.id))
      .orderBy(desc(tenantBackupKeys.keyVersion))
      .limit(1);

    if (existing) {
      return {
        organizationId: existing.organizationId,
        keyVersion: Number(existing.keyVersion),
        masterKeyVersion: Number(existing.masterKeyVersion),
        createdAt: existing.createdAt,
      };
    }

    const rawBackupKey = randomBytes(32).toString("hex");
    const envelope = encryptSecretAesGcm({
      ...tenantBackupKeyAad(org.id),
      plaintext: rawBackupKey,
      masterKey: input.masterKey,
      keyVersion: String(masterKeyVersion),
    });

    const [inserted] = await tx
      .insert(tenantBackupKeys)
      .values({
        organizationId: org.id,
        keyVersion: 1,
        ciphertextBase64: envelope.ciphertextBase64,
        ivBase64: envelope.ivBase64,
        authTagBase64: envelope.authTagBase64,
        masterKeyVersion,
      })
      .returning({
        organizationId: tenantBackupKeys.organizationId,
        keyVersion: tenantBackupKeys.keyVersion,
        masterKeyVersion: tenantBackupKeys.masterKeyVersion,
        createdAt: tenantBackupKeys.createdAt,
      });

    await tx.execute(sql`UPDATE backup_policies SET key_revision = key_revision + 1 WHERE scope = 'panel'`);
    return {
      organizationId: inserted!.organizationId,
      keyVersion: Number(inserted!.keyVersion),
      masterKeyVersion: Number(inserted!.masterKeyVersion),
      createdAt: inserted!.createdAt,
    };
  });
}

export async function rotateTenantBackupKey(
  db: DatabaseExecutor,
  input: {
    readonly organizationId: string;
    readonly masterKey: MasterKey;
    readonly masterKeyVersion?: number;
  },
): Promise<TenantBackupKeyMetadataRecord> {
  const masterKeyVersion = input.masterKeyVersion ?? 1;
  if (!Number.isInteger(masterKeyVersion) || masterKeyVersion < 1) {
    throw createRepoError("masterKeyVersion must be a positive integer", "VALIDATION_ERROR");
  }

  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deletedAt)))
      .limit(1)
      .for("no key update");

    if (!org) {
      throw createRepoError(`Organization '${input.organizationId}' not found`, "NOT_FOUND");
    }

    const [latest] = await tx
      .select({ maxVersion: sql<number>`coalesce(max(${tenantBackupKeys.keyVersion}), 0)` })
      .from(tenantBackupKeys)
      .where(eq(tenantBackupKeys.organizationId, org.id));

    const nextKeyVersion = Number(latest?.maxVersion ?? 0) + 1;
    const rawBackupKey = randomBytes(32).toString("hex");
    const envelope = encryptSecretAesGcm({
      ...tenantBackupKeyAad(org.id),
      plaintext: rawBackupKey,
      masterKey: input.masterKey,
      keyVersion: String(masterKeyVersion),
    });

    const [inserted] = await tx
      .insert(tenantBackupKeys)
      .values({
        organizationId: org.id,
        keyVersion: nextKeyVersion,
        ciphertextBase64: envelope.ciphertextBase64,
        ivBase64: envelope.ivBase64,
        authTagBase64: envelope.authTagBase64,
        masterKeyVersion,
      })
      .returning({
        organizationId: tenantBackupKeys.organizationId,
        keyVersion: tenantBackupKeys.keyVersion,
        masterKeyVersion: tenantBackupKeys.masterKeyVersion,
        createdAt: tenantBackupKeys.createdAt,
      });

    await tx.execute(sql`UPDATE backup_policies SET key_revision = key_revision + 1 WHERE scope = 'panel'`);
    return {
      organizationId: inserted!.organizationId,
      keyVersion: Number(inserted!.keyVersion),
      masterKeyVersion: Number(inserted!.masterKeyVersion),
      createdAt: inserted!.createdAt,
    };
  });
}

export async function getLatestTenantBackupKeyMetadata(
  db: DatabaseExecutor,
  organizationId: string,
): Promise<TenantBackupKeyMetadataRecord | null> {
  const [row] = await db
    .select({
      organizationId: tenantBackupKeys.organizationId,
      keyVersion: tenantBackupKeys.keyVersion,
      masterKeyVersion: tenantBackupKeys.masterKeyVersion,
      createdAt: tenantBackupKeys.createdAt,
    })
    .from(tenantBackupKeys)
    .where(eq(tenantBackupKeys.organizationId, organizationId))
    .orderBy(desc(tenantBackupKeys.keyVersion))
    .limit(1);

  if (!row) {
    return null;
  }

  return {
    organizationId: row.organizationId,
    keyVersion: Number(row.keyVersion),
    masterKeyVersion: Number(row.masterKeyVersion),
    createdAt: row.createdAt,
  };
}

export async function getLatestTenantBackupKey(
  db: DatabaseExecutor,
  input: { readonly organizationId: string; readonly masterKey: MasterKey },
): Promise<TenantBackupKeyWithSecretRecord | null> {
  const [row] = await db
    .select()
    .from(tenantBackupKeys)
    .where(eq(tenantBackupKeys.organizationId, input.organizationId))
    .orderBy(desc(tenantBackupKeys.keyVersion))
    .limit(1);

  if (!row) {
    return null;
  }

  const backupKey = decryptSecretAesGcm({
    ...tenantBackupKeyAad(row.organizationId),
    ciphertextBase64: row.ciphertextBase64,
    ivBase64: row.ivBase64,
    authTagBase64: row.authTagBase64,
    masterKey: input.masterKey,
  });

  return {
    organizationId: row.organizationId,
    keyVersion: Number(row.keyVersion),
    masterKeyVersion: Number(row.masterKeyVersion),
    createdAt: row.createdAt,
    backupKey,
  };
}

/**
 * Fetches and decrypts a specific version of a tenant's backup encryption key using tenant-bound AES-256-GCM AAD.
 * Returns `null` when the requested version does not exist or `keyVersion` is not a positive integer.
 */
export async function getTenantBackupKeyByVersion(
  db: DatabaseExecutor,
  input: {
    readonly organizationId: string;
    readonly keyVersion: number;
    readonly masterKey: MasterKey;
  },
): Promise<TenantBackupKeyWithSecretRecord | null> {
  if (!Number.isInteger(input.keyVersion) || input.keyVersion < 1) {
    return null;
  }

  const [row] = await db
    .select()
    .from(tenantBackupKeys)
    .where(
      and(
        eq(tenantBackupKeys.organizationId, input.organizationId),
        eq(tenantBackupKeys.keyVersion, input.keyVersion),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  const backupKey = decryptSecretAesGcm({
    ...tenantBackupKeyAad(row.organizationId),
    ciphertextBase64: row.ciphertextBase64,
    ivBase64: row.ivBase64,
    authTagBase64: row.authTagBase64,
    masterKey: input.masterKey,
  });

  return {
    organizationId: row.organizationId,
    keyVersion: Number(row.keyVersion),
    masterKeyVersion: Number(row.masterKeyVersion),
    createdAt: row.createdAt,
    backupKey,
  };
}

export async function setBackupTargetFaultDomain(
  db: DatabaseExecutor,
  targetId: string,
  faultDomainId: string | null,
): Promise<typeof backupTargets.$inferSelect> {
  try {
    const [updated] = await db
      .update(backupTargets)
      .set({ faultDomainId, updatedAt: new Date() })
      .where(eq(backupTargets.id, targetId))
      .returning();

    if (!updated) {
      throw createRepoError(`Backup target '${targetId}' not found`, "NOT_FOUND");
    }
    return updated;
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503") {
      throw createRepoError(`Fault domain '${faultDomainId}' not found`, "NOT_FOUND");
    }
    throw err;
  }
}
