import { Inject, Injectable } from "@nestjs/common";
import {
  BindManagedServiceRequestSchema,
  BindSiteManagedServiceRequestSchema,
  CreateManagedServiceRequestSchema,
  ManagedServiceDtoSchema,
  ManagedServiceExternalConfigSchema,
  RotateManagedServiceCredentialsRequestSchema,
  SECRET_KEY_PATTERN,
  SiteManagedServiceBindingDtoSchema,
  WorkloadManagedServiceBindingDtoSchema,
  type ExternalManagedServiceInput,
  type HaTier,
  type ManagedServiceDto,
  type ManagedServiceExternalConfig,
  type ManagedServiceKind,
  type ManagedServiceMode,
  type SiteManagedServiceBindingDto,
  type WorkloadManagedServiceBindingDto,
} from "@hosting-panel/contracts";
import {
  and,
  appStacks,
  asc,
  bindManagedServiceToSite,
  bindManagedServiceToWorkload,
  createManagedService as createManagedServiceRepo,
  decryptManagedServiceCredentials,
  eq,
  findClusterById,
  findManagedServiceById,
  findNodePoolById,
  isNull,
  listManagedServices as listManagedServicesRepo,
  listSiteManagedServiceBindings,
  listWorkloadManagedServiceBindings,
  managedServices,
  rotateManagedServiceCredentials,
  siteManagedServiceBindings,
  sites,
  toManagedServiceDto,
  toWorkloadManagedServiceBindingDto,
  unbindManagedServiceFromSite,
  type DatabaseClient,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import {
  MANAGED_SERVICE_ENDPOINT_PORTS,
  assertNodePoolTenantAccess,
  generateManagedServiceCredentials,
  recordHaAuditEvent,
  rethrowAsControlPlaneError,
  type AuditRequestContext,
} from "./ha-helpers.js";

const DEFAULT_SITE_BINDING_ENV_PREFIX: Readonly<Record<ManagedServiceKind, string>> = Object.freeze({
  "mariadb-ha": "WP_EXTERNAL_DB",
  "postgres-ha": "WP_EXTERNAL_DB",
  "s3-ha": "WP_EXTERNAL_S3",
  "valkey-ha": "WP_EXTERNAL_VALKEY",
});

const MAX_TRANSIENT_SECRET_LENGTH = 16_384;

function setSafeEnvEntry(target: Record<string, string>, envName: string, value: string | undefined): void {
  if (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TRANSIENT_SECRET_LENGTH &&
    SECRET_KEY_PATTERN.test(envName)
  ) {
    target[envName] = value;
  }
}

function readCredentialStrings(credentials: string | Record<string, unknown>): Record<string, string> {
  if (typeof credentials === "string") {
    return credentials.length > 0 ? { password: credentials } : {};
  }
  const result: Record<string, string> = {};
  for (const field of ["username", "password", "accessKeyId", "secretKey"] as const) {
    const val = credentials[field];
    if (typeof val === "string" && val.length > 0) {
      result[field] = val;
    }
  }
  return result;
}

function readExternalConfig(metadata: Record<string, unknown>): ManagedServiceExternalConfig | null {
  const parsed = ManagedServiceExternalConfigSchema.safeParse(metadata["externalConfig"]);
  return parsed.success ? parsed.data : null;
}

/**
 * Builds generic `<ENV_PREFIX>_*` transient environment entries for a bound managed or external service.
 * Never persist or log the returned record because it carries plaintext credentials.
 */
export function buildManagedServiceEnvEntries(
  kind: ManagedServiceKind,
  envPrefix: string,
  endpointHost: string,
  endpointPort: number,
  externalConfig: ManagedServiceExternalConfig | null,
  credentials: string | Record<string, unknown>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  const creds = readCredentialStrings(credentials);
  setSafeEnvEntry(entries, `${envPrefix}_HOST`, endpointHost);
  setSafeEnvEntry(entries, `${envPrefix}_PORT`, String(endpointPort));

  if (kind === "mariadb-ha" || kind === "postgres-ha") {
    setSafeEnvEntry(entries, `${envPrefix}_DATABASE`, externalConfig?.databaseName);
    setSafeEnvEntry(entries, `${envPrefix}_USERNAME`, creds["username"]);
    setSafeEnvEntry(entries, `${envPrefix}_PASSWORD`, creds["password"]);
  } else if (kind === "s3-ha") {
    setSafeEnvEntry(entries, `${envPrefix}_BUCKET`, externalConfig?.bucket);
    setSafeEnvEntry(entries, `${envPrefix}_REGION`, externalConfig?.region);
    setSafeEnvEntry(entries, `${envPrefix}_ENDPOINT`, externalConfig?.endpointUrl);
    setSafeEnvEntry(entries, `${envPrefix}_ACCESS_KEY_ID`, creds["accessKeyId"]);
    setSafeEnvEntry(entries, `${envPrefix}_SECRET_ACCESS_KEY`, creds["secretKey"]);
    setSafeEnvEntry(
      entries,
      `${envPrefix}_FORCE_PATH_STYLE`,
      externalConfig?.forcePathStyle === true ? "true" : "false",
    );
  } else if (kind === "valkey-ha") {
    setSafeEnvEntry(entries, `${envPrefix}_PASSWORD`, creds["password"]);
  }

  return entries;
}

/**
 * Builds WordPress-standard transient environment entries for an external service bound to a site.
 * Never persist or log the returned record because it carries plaintext credentials.
 */
export function buildWordpressExternalEnvEntries(
  kind: ManagedServiceKind,
  endpointHost: string,
  endpointPort: number,
  externalConfig: ManagedServiceExternalConfig | null,
  credentials: string | Record<string, unknown>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  const creds = readCredentialStrings(credentials);

  if (kind === "mariadb-ha" || kind === "postgres-ha") {
    setSafeEnvEntry(entries, "WORDPRESS_DB_HOST", `${endpointHost}:${String(endpointPort)}`);
    setSafeEnvEntry(entries, "WORDPRESS_DB_NAME", externalConfig?.databaseName);
    setSafeEnvEntry(entries, "WORDPRESS_DB_USER", creds["username"]);
    setSafeEnvEntry(entries, "WORDPRESS_DB_PASSWORD", creds["password"]);
  } else if (kind === "s3-ha") {
    setSafeEnvEntry(entries, "HP_S3_UPLOADS_BUCKET", externalConfig?.bucket);
    setSafeEnvEntry(entries, "HP_S3_UPLOADS_REGION", externalConfig?.region);
    setSafeEnvEntry(entries, "HP_S3_UPLOADS_ENDPOINT", externalConfig?.endpointUrl);
    setSafeEnvEntry(entries, "HP_S3_UPLOADS_KEY", creds["accessKeyId"]);
    setSafeEnvEntry(entries, "HP_S3_UPLOADS_SECRET", creds["secretKey"]);
    setSafeEnvEntry(
      entries,
      "HP_S3_UPLOADS_PATH_STYLE",
      externalConfig?.forcePathStyle === true ? "true" : "false",
    );
  } else if (kind === "valkey-ha") {
    setSafeEnvEntry(entries, "HP_VALKEY_HOST", endpointHost);
    setSafeEnvEntry(entries, "HP_VALKEY_PORT", String(endpointPort));
    setSafeEnvEntry(entries, "HP_VALKEY_PASSWORD", creds["password"]);
    setSafeEnvEntry(entries, "WP_REDIS_HOST", endpointHost);
    setSafeEnvEntry(entries, "WP_REDIS_PORT", String(endpointPort));
    setSafeEnvEntry(entries, "WP_REDIS_PASSWORD", creds["password"]);
  }

  return entries;
}

export interface CreateManagedServiceInput {
  readonly organizationId: string;
  readonly clusterId: string;
  readonly nodePoolId?: string | null;
  readonly kind: ManagedServiceKind;
  readonly mode?: ManagedServiceMode;
  readonly external?: ExternalManagedServiceInput;
  readonly name: string;
  readonly haTier?: HaTier;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export type RotateManagedServiceCredentialsInput = {
  readonly organizationId: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
  readonly rawBody?: unknown;
} & (
  | { readonly serviceId: string; readonly managedServiceId?: never }
  | { readonly managedServiceId: string; readonly serviceId?: never }
);

export interface BindManagedServiceInput {
  readonly organizationId: string;
  readonly stackId: string;
  readonly managedServiceId: string;
  readonly envPrefix: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface BindManagedServiceToSiteInput {
  readonly organizationId: string;
  readonly siteId: string;
  readonly managedServiceId: string;
  readonly envPrefix?: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface UnbindManagedServiceFromSiteInput {
  readonly organizationId: string;
  readonly siteId: string;
  readonly managedServiceId: string;
  readonly actorUserId?: string | null;
  readonly requestContext?: AuditRequestContext;
}

export interface ResolvedSiteBoundServiceEnv {
  readonly envSecrets: Record<string, string>;
  readonly hasExternalDatabase: boolean;
  readonly externalDbHost: string | null;
}

@Injectable()
export class ManagedServicesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
  ) {}

  public async listManagedServices(organizationId: string): Promise<ManagedServiceDto[]> {
    const records = await listManagedServicesRepo(this.dbClient.db, { organizationId });
    return records.map((record) => ManagedServiceDtoSchema.parse(toManagedServiceDto(record)));
  }

  public async getManagedService(organizationId: string, serviceId: string): Promise<ManagedServiceDto> {
    const record = await findManagedServiceById(this.dbClient.db, serviceId, organizationId);
    if (!record) {
      throw new ControlPlaneError("NOT_FOUND", `Managed service '${serviceId}' not found.`);
    }
    return ManagedServiceDtoSchema.parse(toManagedServiceDto(record));
  }

  public async createManagedService(input: CreateManagedServiceInput): Promise<ManagedServiceDto> {
    const parsed = CreateManagedServiceRequestSchema.parse({
      clusterId: input.clusterId,
      nodePoolId: input.nodePoolId ?? undefined,
      kind: input.kind,
      mode: input.mode,
      external: input.external,
      name: input.name,
      haTier: input.haTier,
    });

    const cluster = await findClusterById(this.dbClient.db, parsed.clusterId);
    if (!cluster) {
      throw new ControlPlaneError("NOT_FOUND", `Cluster '${parsed.clusterId}' not found.`);
    }

    if (parsed.nodePoolId !== undefined) {
      const pool = await findNodePoolById(this.dbClient.db, parsed.nodePoolId);
      if (!pool) {
        throw new ControlPlaneError("NOT_FOUND", `Node pool '${parsed.nodePoolId}' not found.`);
      }
      assertNodePoolTenantAccess(pool, input.organizationId);
      if (pool.clusterId !== cluster.id) {
        throw new ControlPlaneError(
          "VALIDATION_ERROR",
          `Node pool '${pool.id}' does not belong to cluster '${cluster.id}'.`,
        );
      }
    }

    let endpointHost: string;
    let endpointPort: number;
    let credentials: Record<string, string>;
    let metadata: Record<string, unknown> = {};

    if (parsed.mode === "external") {
      const ext = parsed.external!;
      endpointHost = ext.endpointHost;
      endpointPort = ext.endpointPort;
      const externalConfig: ManagedServiceExternalConfig = {
        ...(ext.databaseName !== undefined ? { databaseName: ext.databaseName } : {}),
        ...(ext.tlsRequired !== undefined ? { tlsRequired: ext.tlsRequired } : {}),
        ...(ext.bucket !== undefined ? { bucket: ext.bucket } : {}),
        ...(ext.region !== undefined ? { region: ext.region } : {}),
        ...(ext.endpointUrl !== undefined ? { endpointUrl: ext.endpointUrl } : {}),
        ...(ext.forcePathStyle !== undefined ? { forcePathStyle: ext.forcePathStyle } : {}),
      };
      metadata = { externalConfig };

      if (parsed.kind === "mariadb-ha" || parsed.kind === "postgres-ha") {
        credentials = { username: ext.username!, password: ext.password! };
      } else if (parsed.kind === "s3-ha") {
        credentials = { accessKeyId: ext.accessKeyId!, secretKey: ext.secretKey! };
      } else {
        credentials = { password: ext.password! };
      }
    } else {
      endpointHost = `${parsed.name}.${parsed.kind}.internal`;
      endpointPort = MANAGED_SERVICE_ENDPOINT_PORTS[parsed.kind];
      credentials = generateManagedServiceCredentials(parsed.kind, parsed.name);
    }

    try {
      const created = await this.dbClient.db.transaction(async (tx) => {
        const record = await createManagedServiceRepo(tx, {
          organizationId: input.organizationId,
          clusterId: parsed.clusterId,
          nodePoolId: parsed.nodePoolId ?? null,
          kind: parsed.kind,
          mode: parsed.mode,
          name: parsed.name,
          haTier: parsed.haTier,
          endpointHost,
          endpointPort,
          credentials,
          metadata,
          masterKey: this.config.secretsMasterKey,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "ha.managed_service.created",
          targetType: "managed_service",
          targetId: record.id,
          requestContext: input.requestContext,
          details: {
            clusterId: record.clusterId,
            nodePoolId: record.nodePoolId,
            kind: record.kind,
            mode: record.mode,
            name: record.name,
            haTier: record.haTier,
            endpointHost: record.endpointHost,
            endpointPort: record.endpointPort,
            credentialVersion: record.credentialVersion,
            fencingEpoch: record.fencingEpoch,
          },
        });

        return record;
      });

      return ManagedServiceDtoSchema.parse(toManagedServiceDto(created));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async rotateCredentials(input: RotateManagedServiceCredentialsInput): Promise<ManagedServiceDto> {
    const targetServiceId = input.serviceId ?? input.managedServiceId;
    const existing = await findManagedServiceById(
      this.dbClient.db,
      targetServiceId,
      input.organizationId,
    );
    if (!existing) {
      throw new ControlPlaneError("NOT_FOUND", `Managed service '${targetServiceId}' not found.`);
    }

    let newCredentials: Record<string, string>;
    if (existing.mode === "external") {
      const parsedBody = RotateManagedServiceCredentialsRequestSchema.safeParse(input.rawBody ?? {});
      if (!parsedBody.success) {
        throw new ControlPlaneError("VALIDATION_ERROR", "External credential rotation payload is invalid.", {
          details: parsedBody.error.issues.map((issue) => ({
            field: issue.path.join(".") || "body",
            reason: issue.code,
            message: issue.message,
          })),
        });
      }
      const credsInput = parsedBody.data;
      if (existing.kind === "mariadb-ha" || existing.kind === "postgres-ha") {
        if (!credsInput.password) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            "Rotating external database credentials requires a caller-supplied password.",
            { details: [{ field: "password", reason: "required", message: "password is required" }] },
          );
        }
        let username = credsInput.username;
        if (!username) {
          const decrypted = await decryptManagedServiceCredentials(this.dbClient.db, {
            id: existing.id,
            organizationId: input.organizationId,
            masterKey: this.config.secretsMasterKey,
          });
          username = readCredentialStrings(decrypted.credentials)["username"];
        }
        if (!username) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            "Rotating external database credentials requires a username.",
            { details: [{ field: "username", reason: "required", message: "username is required" }] },
          );
        }
        newCredentials = { username, password: credsInput.password };
      } else if (existing.kind === "s3-ha") {
        if (!credsInput.accessKeyId || !credsInput.secretKey) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            "Rotating external S3 credentials requires caller-supplied accessKeyId and secretKey.",
            {
              details: [
                ...(!credsInput.accessKeyId
                  ? [{ field: "accessKeyId", reason: "required", message: "accessKeyId is required" }]
                  : []),
                ...(!credsInput.secretKey
                  ? [{ field: "secretKey", reason: "required", message: "secretKey is required" }]
                  : []),
              ],
            },
          );
        }
        newCredentials = { accessKeyId: credsInput.accessKeyId, secretKey: credsInput.secretKey };
      } else {
        if (!credsInput.password) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            "Rotating external Valkey credentials requires a caller-supplied password.",
            { details: [{ field: "password", reason: "required", message: "password is required" }] },
          );
        }
        newCredentials = { password: credsInput.password };
      }
    } else {
      newCredentials = generateManagedServiceCredentials(existing.kind, existing.name);
    }

    try {
      const rotated = await this.dbClient.db.transaction(async (tx) => {
        const updated = await rotateManagedServiceCredentials(tx, {
          id: existing.id,
          organizationId: input.organizationId,
          masterKey: this.config.secretsMasterKey,
          newCredentials,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "managed_service.credentials.rotate",
          targetType: "managed_service",
          targetId: updated.id,
          requestContext: input.requestContext,
          details: {
            kind: updated.kind,
            mode: updated.mode,
            name: updated.name,
            credentialVersion: updated.credentialVersion,
            fencingEpoch: updated.fencingEpoch,
          },
        });

        return updated;
      });

      return ManagedServiceDtoSchema.parse(toManagedServiceDto(rotated));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async bindToWorkload(input: BindManagedServiceInput): Promise<WorkloadManagedServiceBindingDto> {
    const parsed = BindManagedServiceRequestSchema.parse({
      managedServiceId: input.managedServiceId,
      envPrefix: input.envPrefix,
    });

    try {
      const binding = await this.dbClient.db.transaction(async (tx) => {
        const created = await bindManagedServiceToWorkload(tx, {
          organizationId: input.organizationId,
          stackId: input.stackId,
          managedServiceId: parsed.managedServiceId,
          envPrefix: parsed.envPrefix,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "workload.managed_service.bind",
          targetType: "app_stack",
          targetId: input.stackId,
          requestContext: input.requestContext,
          details: {
            bindingId: created.id,
            managedServiceId: created.managedServiceId,
            managedServiceKind: created.managedServiceKind,
            envPrefix: created.envPrefix,
            credentialVersion: created.credentialVersion,
          },
        });

        return created;
      });

      return WorkloadManagedServiceBindingDtoSchema.parse(toWorkloadManagedServiceBindingDto(binding));
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async listBindings(
    organizationId: string,
    stackId: string,
  ): Promise<WorkloadManagedServiceBindingDto[]> {
    const [stack] = await this.dbClient.db
      .select({ id: appStacks.id })
      .from(appStacks)
      .where(
        and(
          eq(appStacks.id, stackId),
          eq(appStacks.organizationId, organizationId),
          isNull(appStacks.deletedAt),
        ),
      )
      .limit(1);

    if (!stack) {
      throw new ControlPlaneError("NOT_FOUND", `Workload '${stackId}' not found.`);
    }

    const bindings = await listWorkloadManagedServiceBindings(this.dbClient.db, {
      stackId,
      organizationId,
    });

    return bindings.map((binding) =>
      WorkloadManagedServiceBindingDtoSchema.parse(toWorkloadManagedServiceBindingDto(binding)),
    );
  }

  /**
   * Binds a managed or external service in the same organization to a site without exposing credentials.
   */
  public async bindToSite(input: BindManagedServiceToSiteInput): Promise<SiteManagedServiceBindingDto> {
    const parsed = BindSiteManagedServiceRequestSchema.safeParse({
      managedServiceId: input.managedServiceId,
      ...(input.envPrefix !== undefined ? { envPrefix: input.envPrefix } : {}),
    });
    if (!parsed.success) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The site service binding request is invalid.", {
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "body",
          reason: issue.code,
          message: issue.message,
        })),
      });
    }

    const service = await findManagedServiceById(
      this.dbClient.db,
      parsed.data.managedServiceId,
      input.organizationId,
    );
    if (!service) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `Managed service '${parsed.data.managedServiceId}' not found.`,
      );
    }

    const envPrefix = parsed.data.envPrefix ?? DEFAULT_SITE_BINDING_ENV_PREFIX[service.kind];

    try {
      const binding = await this.dbClient.db.transaction(async (tx) => {
        const created = await bindManagedServiceToSite(tx, {
          organizationId: input.organizationId,
          siteId: input.siteId,
          managedServiceId: service.id,
          envPrefix,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "ha.managed_service.site_bound",
          targetType: "site",
          targetId: input.siteId,
          requestContext: input.requestContext,
          details: {
            bindingId: created.id,
            managedServiceId: created.managedServiceId,
            managedServiceKind: created.managedServiceKind,
            managedServiceMode: created.managedServiceMode,
            envPrefix: created.envPrefix,
            credentialVersion: created.credentialVersion,
          },
        });

        return created;
      });

      return SiteManagedServiceBindingDtoSchema.parse(binding);
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  /**
   * Removes a site binding unless the site is active-active and removal would drop required external DB or S3.
   */
  public async unbindFromSite(input: UnbindManagedServiceFromSiteInput): Promise<void> {
    try {
      await this.dbClient.db.transaction(async (tx) => {
        const [site] = await tx
          .select({ id: sites.id, haTier: sites.haTier })
          .from(sites)
          .where(and(eq(sites.id, input.siteId), eq(sites.organizationId, input.organizationId)))
          .limit(1)
          .for("update");

        if (!site) {
          throw new ControlPlaneError("NOT_FOUND", `Site '${input.siteId}' not found.`);
        }

        const bindings = await listSiteManagedServiceBindings(tx, input.siteId);
        const target = bindings.find((binding) => binding.managedServiceId === input.managedServiceId);
        if (!target) {
          throw new ControlPlaneError(
            "NOT_FOUND",
            `Managed service binding '${input.managedServiceId}' not found for site '${input.siteId}'.`,
          );
        }

        if (site.haTier === "active-active" && target.managedServiceMode === "external") {
          const remainingKinds = new Set(
            bindings
              .filter(
                (binding) =>
                  binding.managedServiceId !== input.managedServiceId &&
                  binding.managedServiceMode === "external",
              )
              .map((binding) => binding.managedServiceKind),
          );
          const hasDb = remainingKinds.has("mariadb-ha") || remainingKinds.has("postgres-ha");
          const hasS3 = remainingKinds.has("s3-ha");
          if (!hasDb || !hasS3) {
            throw new ControlPlaneError(
              "VALIDATION_ERROR",
              "Active-active sites require bound external database (MariaDB/PostgreSQL) and external S3 storage services.",
              {
                details: [
                  {
                    field: "managedServiceId",
                    reason: "active_active_requires_external_services",
                    message:
                      "Active-active sites require bound external database (MariaDB/PostgreSQL) and external S3 storage services.",
                  },
                ],
              },
            );
          }
        }

        await unbindManagedServiceFromSite(tx, {
          organizationId: input.organizationId,
          siteId: input.siteId,
          managedServiceId: input.managedServiceId,
        });

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: input.organizationId,
          action: "ha.managed_service.site_unbound",
          targetType: "site",
          targetId: input.siteId,
          requestContext: input.requestContext,
          details: {
            managedServiceId: target.managedServiceId,
            managedServiceKind: target.managedServiceKind,
            managedServiceMode: target.managedServiceMode,
            envPrefix: target.envPrefix,
          },
        });
      });
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async listSiteBindings(siteId: string): Promise<SiteManagedServiceBindingDto[]> {
    const bindings = await listSiteManagedServiceBindings(this.dbClient.db, siteId);
    return bindings.map((binding) => SiteManagedServiceBindingDtoSchema.parse(binding));
  }

  /**
   * Decrypts and resolves transient environment entries for every service bound to a site.
   * Callers must pass the returned secrets directly to container runtime IPC and never persist or log them.
   */
  public async resolveSiteBoundServiceEnv(siteId: string): Promise<ResolvedSiteBoundServiceEnv> {
    const bindings = await this.dbClient.db
      .select({
        managedServiceId: siteManagedServiceBindings.managedServiceId,
        managedServiceKind: managedServices.kind,
        managedServiceMode: managedServices.mode,
        organizationId: sites.organizationId,
        envPrefix: siteManagedServiceBindings.envPrefix,
        metadata: managedServices.metadata,
      })
      .from(siteManagedServiceBindings)
      .innerJoin(sites, eq(siteManagedServiceBindings.siteId, sites.id))
      .innerJoin(
        managedServices,
        eq(siteManagedServiceBindings.managedServiceId, managedServices.id),
      )
      .where(
        and(
          eq(siteManagedServiceBindings.siteId, siteId),
          eq(siteManagedServiceBindings.organizationId, sites.organizationId),
          eq(managedServices.organizationId, sites.organizationId),
        ),
      )
      .orderBy(asc(siteManagedServiceBindings.createdAt), asc(siteManagedServiceBindings.id));
    if (bindings.length === 0) {
      return { envSecrets: {}, hasExternalDatabase: false, externalDbHost: null };
    }

    const envSecrets: Record<string, string> = {};
    let hasExternalDatabase = false;
    let externalDbHost: string | null = null;

    for (const binding of bindings) {
      const decrypted = await decryptManagedServiceCredentials(this.dbClient.db, {
        id: binding.managedServiceId,
        organizationId: binding.organizationId,
        masterKey: this.config.secretsMasterKey,
      });
      const externalConfig = readExternalConfig(binding.metadata);

      Object.assign(
        envSecrets,
        buildManagedServiceEnvEntries(
          binding.managedServiceKind,
          binding.envPrefix,
          decrypted.endpointHost,
          decrypted.endpointPort,
          externalConfig,
          decrypted.credentials,
        ),
      );

      if (binding.managedServiceMode === "external") {
        Object.assign(
          envSecrets,
          buildWordpressExternalEnvEntries(
            binding.managedServiceKind,
            decrypted.endpointHost,
            decrypted.endpointPort,
            externalConfig,
            decrypted.credentials,
          ),
        );
        if (binding.managedServiceKind === "mariadb-ha" || binding.managedServiceKind === "postgres-ha") {
          hasExternalDatabase = true;
          if (externalDbHost === null) {
            externalDbHost = `${decrypted.endpointHost}:${String(decrypted.endpointPort)}`;
          }
        }
      }
    }

    return { envSecrets, hasExternalDatabase, externalDbHost };
  }

  /**
   * Decrypts and resolves transient `<ENV_PREFIX>_*` environment entries for every service bound to an app stack.
   * Callers must never persist or log the returned map.
   */
  public async resolveAppStackBoundServiceEnv(stackId: string): Promise<Record<string, string>> {
    const [stack] = await this.dbClient.db
      .select({ organizationId: appStacks.organizationId })
      .from(appStacks)
      .where(and(eq(appStacks.id, stackId), isNull(appStacks.deletedAt)))
      .limit(1);
    if (!stack) {
      return {};
    }

    const bindings = await listWorkloadManagedServiceBindings(this.dbClient.db, {
      stackId,
      organizationId: stack.organizationId,
    });
    if (bindings.length === 0) {
      return {};
    }

    const envSecrets: Record<string, string> = {};
    for (const binding of bindings) {
      const [service, decrypted] = await Promise.all([
        findManagedServiceById(this.dbClient.db, binding.managedServiceId, binding.organizationId),
        decryptManagedServiceCredentials(this.dbClient.db, {
          id: binding.managedServiceId,
          organizationId: binding.organizationId,
          masterKey: this.config.secretsMasterKey,
        }),
      ]);
      const externalConfig = service ? readExternalConfig(service.metadata) : null;

      Object.assign(
        envSecrets,
        buildManagedServiceEnvEntries(
          binding.managedServiceKind,
          binding.envPrefix,
          decrypted.endpointHost,
          decrypted.endpointPort,
          externalConfig,
          decrypted.credentials,
        ),
      );
    }

    return envSecrets;
  }
}
