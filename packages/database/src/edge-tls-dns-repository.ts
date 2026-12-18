import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import type {
  DnsFailoverHealthStatus,
  DnsFailoverMode,
  ErrorCode,
  HostStatus,
  NodeNetworkExposure,
  NodeRole,
  NodeTransportMode,
} from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "./client.js";
import {
  acmeAccounts,
  acmeChallenges,
  dnsFailoverRecords,
  edgeTlsPublishState,
  hosts,
} from "./schema.js";
import {
  decryptSecretAesGcm,
  encryptSecretAesGcm,
  type SecretAesGcmAadContext,
} from "./secrets-crypto.js";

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

function isNonNegativeInt(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

export interface EdgeNodeRecord {
  readonly id: string;
  readonly name: string;
  readonly hostname: string;
  readonly ipv4Address: string;
  readonly ipv6Address: string | null;
  readonly networkExposure: NodeNetworkExposure;
  readonly privateIpv4: string | null;
  readonly publicIpv4: string | null;
  readonly status: HostStatus;
  readonly clusterId: string | null;
  readonly faultDomainId: string | null;
  readonly nodeRoles: NodeRole[];
  readonly transportMode: NodeTransportMode;
  readonly wireguardIp: string | null;
  readonly enrollmentStatus: "pending" | "enrolled" | "revoked";
  readonly fencingEpoch: number;
  readonly lastHeartbeatAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface EdgeTlsPublishStateRecord {
  readonly hostId: string;
  readonly desiredGeneration: number;
  readonly confirmedGeneration: number;
  readonly lastError: string | null;
  readonly updatedAt: Date;
}

export interface EdgeTlsPublishStateWithHostRecord extends EdgeTlsPublishStateRecord {
  readonly hostname: string;
  readonly clusterId: string | null;
  readonly faultDomainId: string | null;
}

export interface UpsertEdgeTlsPublishStateInput {
  readonly hostId: string;
  readonly desiredGeneration: number;
  readonly confirmedGeneration: number;
  readonly lastError?: string | null;
}

export interface AcmeChallengeRecord {
  readonly token: string;
  readonly domain: string;
  readonly keyAuthorization: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface PutAcmeChallengeInput {
  readonly token: string;
  readonly domain: string;
  readonly keyAuthorization: string;
  readonly expiresAt: Date;
}

export interface AcmeAccountRecord {
  readonly id: string;
  readonly directoryUrl: string;
  readonly accountUrl: string;
  readonly contactEmail: string | null;
  readonly keyCiphertextBase64: string;
  readonly keyIvBase64: string;
  readonly keyAuthTagBase64: string;
  readonly keyVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type UpsertAcmeAccountInput =
  | {
      readonly id?: string;
      readonly directoryUrl: string;
      readonly accountUrl: string;
      readonly contactEmail?: string | null;
      readonly keyCiphertextBase64: string;
      readonly keyIvBase64: string;
      readonly keyAuthTagBase64: string;
      readonly keyVersion?: number;
    }
  | {
      readonly id?: string;
      readonly directoryUrl: string;
      readonly accountUrl: string;
      readonly contactEmail?: string | null;
      readonly privateKeyPem: string;
      readonly masterKey: string | Buffer | Uint8Array;
      readonly keyVersion?: number;
    };

export interface DnsFailoverRecord {
  readonly id: string;
  readonly clusterId: string;
  readonly organizationId: string;
  readonly hostname: string;
  readonly mode: DnsFailoverMode;
  readonly ttlSeconds: number;
  readonly targetEdgeHostIds: string[];
  readonly activeIps: string[];
  readonly providerRecordIds: Record<string, string>;
  readonly healthStatus: DnsFailoverHealthStatus;
  readonly lastSyncedAt: Date | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ListDnsFailoverRecordsFilter {
  readonly clusterId?: string;
  readonly organizationId?: string;
}

export interface UpsertDnsFailoverRecordInput {
  readonly id?: string;
  readonly clusterId: string;
  readonly organizationId: string;
  readonly hostname: string;
  readonly mode: DnsFailoverMode;
  readonly ttlSeconds?: number;
  readonly targetEdgeHostIds?: readonly string[];
}

export interface UpdateDnsFailoverSyncResultInput {
  readonly id: string;
  readonly activeIps: readonly string[];
  readonly providerRecordIds: Readonly<Record<string, string>>;
  readonly healthStatus: DnsFailoverHealthStatus;
  readonly lastSyncedAt?: Date | null;
  readonly lastError?: string | null;
}

export const acmeAccountSecretAad = (directoryUrl: string): SecretAesGcmAadContext => ({
  organizationId: "platform",
  siteId: null,
  secretKey: `acme_account:${directoryUrl.trim()}`,
});

export function decryptAcmeAccountKey(
  account: Pick<
    AcmeAccountRecord,
    "directoryUrl" | "keyCiphertextBase64" | "keyIvBase64" | "keyAuthTagBase64"
  >,
  masterKey: string | Buffer | Uint8Array,
): string {
  return decryptSecretAesGcm({
    ...acmeAccountSecretAad(account.directoryUrl),
    ciphertextBase64: account.keyCiphertextBase64,
    ivBase64: account.keyIvBase64,
    authTagBase64: account.keyAuthTagBase64,
    masterKey,
  });
}

function mapEdgeTlsPublishState(
  row: typeof edgeTlsPublishState.$inferSelect,
): EdgeTlsPublishStateRecord {
  return {
    hostId: row.hostId,
    desiredGeneration: Number(row.desiredGeneration),
    confirmedGeneration: Number(row.confirmedGeneration),
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  };
}

function mapAcmeChallenge(row: typeof acmeChallenges.$inferSelect): AcmeChallengeRecord {
  return {
    token: row.token,
    domain: row.domain,
    keyAuthorization: row.keyAuthorization,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function mapAcmeAccount(row: typeof acmeAccounts.$inferSelect): AcmeAccountRecord {
  return {
    id: row.id,
    directoryUrl: row.directoryUrl,
    accountUrl: row.accountUrl,
    contactEmail: row.contactEmail,
    keyCiphertextBase64: row.keyCiphertextBase64,
    keyIvBase64: row.keyIvBase64,
    keyAuthTagBase64: row.keyAuthTagBase64,
    keyVersion: Number(row.keyVersion),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDnsFailoverRecord(row: typeof dnsFailoverRecords.$inferSelect): DnsFailoverRecord {
  return {
    id: row.id,
    clusterId: row.clusterId,
    organizationId: row.organizationId,
    hostname: row.hostname,
    mode: row.mode,
    ttlSeconds: Number(row.ttlSeconds),
    targetEdgeHostIds: Array.isArray(row.targetEdgeHostIds) ? [...row.targetEdgeHostIds] : [],
    activeIps: Array.isArray(row.activeIps) ? [...row.activeIps] : [],
    providerRecordIds:
      row.providerRecordIds && typeof row.providerRecordIds === "object"
        ? { ...row.providerRecordIds }
        : {},
    healthStatus: row.healthStatus,
    lastSyncedAt: row.lastSyncedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listEdgeNodes(
  db: DatabaseExecutor,
  clusterId?: string,
): Promise<EdgeNodeRecord[]> {
  const conditions: SQL[] = [
    eq(hosts.enrollmentStatus, "enrolled"),
    sql`${hosts.nodeRoles} @> '["edge"]'::jsonb`,
  ];
  if (clusterId !== undefined && clusterId.trim().length > 0) {
    conditions.push(eq(hosts.clusterId, clusterId));
  }

  return db
    .select({
      id: hosts.id,
      name: hosts.name,
      hostname: hosts.hostname,
      ipv4Address: hosts.ipv4Address,
      ipv6Address: hosts.ipv6Address,
      networkExposure: hosts.networkExposure,
      privateIpv4: hosts.privateIpv4,
      publicIpv4: hosts.publicIpv4,
      status: hosts.status,
      clusterId: hosts.clusterId,
      faultDomainId: hosts.faultDomainId,
      nodeRoles: hosts.nodeRoles,
      transportMode: hosts.transportMode,
      wireguardIp: hosts.wireguardIp,
      enrollmentStatus: hosts.enrollmentStatus,
      fencingEpoch: hosts.fencingEpoch,
      lastHeartbeatAt: hosts.lastHeartbeatAt,
      createdAt: hosts.createdAt,
      updatedAt: hosts.updatedAt,
    })
    .from(hosts)
    .where(and(...conditions))
    .orderBy(asc(hosts.hostname), asc(hosts.id));
}

export async function listEdgeTlsPublishStates(
  db: DatabaseExecutor,
  clusterId?: string,
): Promise<EdgeTlsPublishStateWithHostRecord[]> {
  const rows = await db
    .select({
      hostId: edgeTlsPublishState.hostId,
      hostname: hosts.hostname,
      clusterId: hosts.clusterId,
      faultDomainId: hosts.faultDomainId,
      desiredGeneration: edgeTlsPublishState.desiredGeneration,
      confirmedGeneration: edgeTlsPublishState.confirmedGeneration,
      lastError: edgeTlsPublishState.lastError,
      updatedAt: edgeTlsPublishState.updatedAt,
    })
    .from(edgeTlsPublishState)
    .innerJoin(hosts, eq(edgeTlsPublishState.hostId, hosts.id))
    .where(clusterId !== undefined && clusterId.trim().length > 0 ? eq(hosts.clusterId, clusterId) : undefined)
    .orderBy(asc(hosts.hostname), asc(edgeTlsPublishState.hostId));

  return rows.map((row) => ({
    hostId: row.hostId,
    hostname: row.hostname,
    clusterId: row.clusterId,
    faultDomainId: row.faultDomainId,
    desiredGeneration: Number(row.desiredGeneration),
    confirmedGeneration: Number(row.confirmedGeneration),
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  }));
}

export async function upsertEdgeTlsPublishState(
  db: DatabaseExecutor,
  input: UpsertEdgeTlsPublishStateInput,
): Promise<EdgeTlsPublishStateRecord> {
  if (!input.hostId.trim()) {
    throw createRepoError("hostId must be non-empty", "VALIDATION_ERROR");
  }
  if (!isNonNegativeInt(input.desiredGeneration) || !isNonNegativeInt(input.confirmedGeneration)) {
    throw createRepoError(
      "desiredGeneration and confirmedGeneration must be non-negative integers",
      "VALIDATION_ERROR",
    );
  }

  const now = new Date();
  const lastError = input.lastError ?? null;

  try {
    const [row] = await db
      .insert(edgeTlsPublishState)
      .values({
        hostId: input.hostId,
        desiredGeneration: input.desiredGeneration,
        confirmedGeneration: input.confirmedGeneration,
        lastError,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: edgeTlsPublishState.hostId,
        set: {
          desiredGeneration: input.desiredGeneration,
          confirmedGeneration: input.confirmedGeneration,
          lastError,
          updatedAt: now,
        },
      })
      .returning();

    return mapEdgeTlsPublishState(row!);
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503") {
      throw createRepoError(`Host '${input.hostId}' not found`, "NOT_FOUND");
    }
    throw err;
  }
}

export async function putAcmeChallenge(
  db: DatabaseExecutor,
  input: PutAcmeChallengeInput,
): Promise<AcmeChallengeRecord> {
  if (!input.token.trim() || !input.domain.trim() || !input.keyAuthorization.trim()) {
    throw createRepoError(
      "ACME challenge token, domain, and keyAuthorization must be non-empty",
      "VALIDATION_ERROR",
    );
  }
  if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime())) {
    throw createRepoError("ACME challenge expiresAt must be a valid Date", "VALIDATION_ERROR");
  }

  const [row] = await db
    .insert(acmeChallenges)
    .values({
      token: input.token,
      domain: input.domain,
      keyAuthorization: input.keyAuthorization,
      expiresAt: input.expiresAt,
    })
    .onConflictDoUpdate({
      target: acmeChallenges.token,
      set: {
        domain: input.domain,
        keyAuthorization: input.keyAuthorization,
        expiresAt: input.expiresAt,
      },
    })
    .returning();

  return mapAcmeChallenge(row!);
}

export async function getAcmeChallenge(
  db: DatabaseExecutor,
  token: string,
  now: Date = new Date(),
): Promise<AcmeChallengeRecord | null> {
  const [row] = await db
    .select()
    .from(acmeChallenges)
    .where(and(eq(acmeChallenges.token, token), gt(acmeChallenges.expiresAt, now)))
    .limit(1);

  return row ? mapAcmeChallenge(row) : null;
}

export async function deleteAcmeChallenge(
  db: DatabaseExecutor,
  token: string,
): Promise<boolean> {
  const deleted = await db
    .delete(acmeChallenges)
    .where(eq(acmeChallenges.token, token))
    .returning({ token: acmeChallenges.token });

  return deleted.length > 0;
}

export async function pruneExpiredAcmeChallenges(
  db: DatabaseExecutor,
  now: Date = new Date(),
): Promise<number> {
  const deleted = await db
    .delete(acmeChallenges)
    .where(lte(acmeChallenges.expiresAt, now))
    .returning({ token: acmeChallenges.token });

  return deleted.length;
}

export async function findAcmeAccountByDirectory(
  db: DatabaseExecutor,
  directoryUrl: string,
): Promise<AcmeAccountRecord | null> {
  const normalized = directoryUrl.trim();
  const [row] = await db
    .select()
    .from(acmeAccounts)
    .where(eq(acmeAccounts.directoryUrl, normalized))
    .limit(1);

  return row ? mapAcmeAccount(row) : null;
}

export async function upsertAcmeAccount(
  db: DatabaseExecutor,
  input: UpsertAcmeAccountInput,
): Promise<AcmeAccountRecord> {
  const directoryUrl = input.directoryUrl.trim();
  const accountUrl = input.accountUrl.trim();
  if (!directoryUrl || !accountUrl) {
    throw createRepoError("directoryUrl and accountUrl must be non-empty", "VALIDATION_ERROR");
  }

  const keyVersion = input.keyVersion ?? 1;
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw createRepoError("keyVersion must be a positive integer", "VALIDATION_ERROR");
  }

  let keyCiphertextBase64: string;
  let keyIvBase64: string;
  let keyAuthTagBase64: string;

  if ("privateKeyPem" in input) {
    if (!input.privateKeyPem.trim()) {
      throw createRepoError("privateKeyPem must be non-empty", "VALIDATION_ERROR");
    }
    const envelope = encryptSecretAesGcm({
      ...acmeAccountSecretAad(directoryUrl),
      plaintext: input.privateKeyPem,
      masterKey: input.masterKey,
      keyVersion: String(keyVersion),
    });
    keyCiphertextBase64 = envelope.ciphertextBase64;
    keyIvBase64 = envelope.ivBase64;
    keyAuthTagBase64 = envelope.authTagBase64;
  } else {
    if (!input.keyCiphertextBase64 || !input.keyIvBase64 || !input.keyAuthTagBase64) {
      throw createRepoError(
        "Encrypted ACME account key fields must be non-empty",
        "VALIDATION_ERROR",
      );
    }
    keyCiphertextBase64 = input.keyCiphertextBase64;
    keyIvBase64 = input.keyIvBase64;
    keyAuthTagBase64 = input.keyAuthTagBase64;
  }

  const id = input.id ?? generatePrefixedId("acmeacc");
  const now = new Date();
  const contactEmail = input.contactEmail ?? null;

  const [row] = await db
    .insert(acmeAccounts)
    .values({
      id,
      directoryUrl,
      accountUrl,
      contactEmail,
      keyCiphertextBase64,
      keyIvBase64,
      keyAuthTagBase64,
      keyVersion,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: acmeAccounts.directoryUrl,
      set: {
        accountUrl,
        contactEmail,
        keyCiphertextBase64,
        keyIvBase64,
        keyAuthTagBase64,
        keyVersion,
        updatedAt: now,
      },
    })
    .returning();

  return mapAcmeAccount(row!);
}

export async function listDnsFailoverRecords(
  db: DatabaseExecutor,
  filter: ListDnsFailoverRecordsFilter = {},
): Promise<DnsFailoverRecord[]> {
  const conditions: SQL[] = [];
  if (filter.clusterId !== undefined && filter.clusterId.trim().length > 0) {
    conditions.push(eq(dnsFailoverRecords.clusterId, filter.clusterId));
  }
  if (filter.organizationId !== undefined && filter.organizationId.trim().length > 0) {
    conditions.push(eq(dnsFailoverRecords.organizationId, filter.organizationId));
  }

  const rows = await db
    .select()
    .from(dnsFailoverRecords)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(dnsFailoverRecords.hostname), asc(dnsFailoverRecords.id));

  return rows.map(mapDnsFailoverRecord);
}

export async function findDnsFailoverRecordById(
  db: DatabaseExecutor,
  id: string,
): Promise<DnsFailoverRecord | null> {
  const [row] = await db
    .select()
    .from(dnsFailoverRecords)
    .where(eq(dnsFailoverRecords.id, id))
    .limit(1);

  return row ? mapDnsFailoverRecord(row) : null;
}

export async function upsertDnsFailoverRecord(
  db: DatabaseExecutor,
  input: UpsertDnsFailoverRecordInput,
): Promise<DnsFailoverRecord> {
  const clusterId = input.clusterId.trim();
  const organizationId = input.organizationId.trim();
  const hostname = input.hostname.trim().toLowerCase();
  if (!clusterId || !organizationId || !hostname) {
    throw createRepoError(
      "clusterId, organizationId, and hostname must be non-empty",
      "VALIDATION_ERROR",
    );
  }

  const ttlSeconds = input.ttlSeconds ?? 30;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > 3600) {
    throw createRepoError("ttlSeconds must be an integer between 10 and 3600", "VALIDATION_ERROR");
  }

  const targetEdgeHostIds = input.targetEdgeHostIds ? [...input.targetEdgeHostIds] : [];
  if (targetEdgeHostIds.length > 16) {
    throw createRepoError("targetEdgeHostIds cannot exceed 16 entries", "VALIDATION_ERROR");
  }

  const id = input.id ?? generatePrefixedId("dfr");
  const now = new Date();

  try {
    const rows = await db
      .insert(dnsFailoverRecords)
      .values({
        id,
        clusterId,
        organizationId,
        hostname,
        mode: input.mode,
        ttlSeconds,
        targetEdgeHostIds,
        activeIps: [],
        providerRecordIds: {},
        healthStatus: "unknown",
        lastSyncedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [dnsFailoverRecords.clusterId, dnsFailoverRecords.hostname],
        set: {
          mode: input.mode,
          ttlSeconds,
          targetEdgeHostIds,
          updatedAt: now,
        },
        setWhere: eq(dnsFailoverRecords.organizationId, organizationId),
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw createRepoError(
        `DNS failover hostname '${hostname}' is already registered by another organization in cluster '${clusterId}'`,
        "DOMAIN_CONFLICT",
      );
    }
    return mapDnsFailoverRecord(row);
  } catch (err) {
    const pgErr = extractPgSqlState(err);
    if (pgErr?.code === "23503") {
      throw createRepoError(
        `Cluster '${clusterId}' or organization '${organizationId}' not found`,
        "NOT_FOUND",
      );
    }
    if (pgErr?.code === "23505") {
      throw createRepoError("DNS failover record already exists", "ALREADY_EXISTS");
    }
    throw err;
  }
}

export async function updateDnsFailoverSyncResult(
  db: DatabaseExecutor,
  input: UpdateDnsFailoverSyncResultInput,
): Promise<DnsFailoverRecord> {
  if (!input.id.trim()) {
    throw createRepoError("DNS failover record id must be non-empty", "VALIDATION_ERROR");
  }

  const [row] = await db
    .update(dnsFailoverRecords)
    .set({
      activeIps: [...input.activeIps],
      providerRecordIds: { ...input.providerRecordIds },
      healthStatus: input.healthStatus,
      lastSyncedAt: input.lastSyncedAt ?? null,
      lastError: input.lastError ?? null,
      updatedAt: new Date(),
    })
    .where(eq(dnsFailoverRecords.id, input.id))
    .returning();

  if (!row) {
    throw createRepoError(`DNS failover record '${input.id}' not found`, "NOT_FOUND");
  }

  return mapDnsFailoverRecord(row);
}

export async function deleteDnsFailoverRecord(
  db: DatabaseExecutor,
  id: string,
): Promise<boolean> {
  const deleted = await db
    .delete(dnsFailoverRecords)
    .where(eq(dnsFailoverRecords.id, id))
    .returning({ id: dnsFailoverRecords.id });

  return deleted.length > 0;
}
