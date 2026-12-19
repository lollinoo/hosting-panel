import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import {
  appStackDisplayText,
  BackupSiteIdleSchema,
  BUILT_IN_VERSION_BY_MODULE,
  PHP_VERSION_PARAMETER_KEY,
  renderSiteTemplate,
  resolveSiteTemplateParameters,
  siteTypeKeyOf,
  SITE_TYPE_KEYS,
  PLATFORM_OPS_ORG_ID,
  siteDatabasePrefix,
  type AdminSiteDto,
  type AdminSitesListDto,
  type CertificateAlertDto,
  type CreateManagedSiteInput,
  type ErrorCode,
  type ManagedSiteDto,
  type PhpVersion,
  type SiteActionInput,
  type SiteLogLineDto,
  type SiteStatus,
  SiteTemplateRenderError,
  toStoredSiteTemplateParameters,
  wwwPartner,
} from "@hosting-panel/contracts";
import {
  and,
  appendStackRevisionTransactional,
  asc,
  assertNoManualCapture,
  assertSiteLimitAvailable,
  assertSiteMovable,
  countAppStacksByOrganization,
  createServiceWithRevisionTransactional,
  countSitesByOrganization,
  createSiteTransactional,
  desc,
  domains,
  enqueueOperationTransactional,
  ensureSiteHostAllocationTransactional,
  eq,
  findNodePoolById,
  findPoolAllocation,
  findSiteHostInfo,
  getSiteTemplateVersionById,
  hostAgentHeartbeats,
  hostAllocations,
  hosts,
  inArray,
  insertSiteDatabase,
  insertSiteDomains,
  isNotNull,
  isNull,
  isSnapshotSharedReady,
  latestSiteOperation,
  listOccupiedDedicatedHostIds,
  listPoolCandidateNodes,
  listPublishedHostnames,
  listResourceLimitsByOrganization,
  listSiteDomains,
  listSiteHostsBySiteIds,
  listSiteTemplateRefs,
  membershipRoles,
  memberships,
  nodePools,
  not,
  observedStates,
  operations,
  or,
  organizations,
  outboxEvents,
  readSiteTemplateSpec,
  serviceInstances,
  SiteHostAllocationError,
  siteManagedServiceBindings,
  sites,
  SiteLimitReachedError,
  sql,
  stackRevisions,
  updateOperationStepTransactional,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import {
  evaluateHostAllocationAdmission,
  scheduleWorkloadReplicas,
} from "@hosting-panel/policy-engine";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { recordDeployReplaces } from "../runtime/deploy-replaces.js";
import {
  SERVICE_STEPS,
  SITE_DELETE_STEPS,
  SITE_REASSIGN_STEPS,
  siteProvisionSteps,
} from "../runtime/site-provisioner.js";
import { findApiSiteType, getApiSiteType, type ApiSiteType } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { CERTIFICATE_ALERT_WINDOW_MS, certificateAlertKind } from "./certificate-alert-rule.js";
import { assertNoDeleteAsked, deleteRequested } from "./delete-requested.js";
import { LogReadGate } from "./log-read-gate.js";
import { coverageError, heldNameError, restoreCertificateThrottle } from "./site-domains.service.js";
import { siteLimitError } from "./site-limit.js";
import { readServiceObservation } from "./service-observation.js";
import { siteRetryChecks } from "./site-retry.js";
import {
  assertTemplateUsable,
  loadTemplateForCreate,
  resolveCreateParameters,
  sitePhpVersions,
  storedEntries,
  withoutOldAdminDefaults,
  type TemplateAudience,
} from "./site-template-runtime.js";

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
};

function mapSiteHostAllocationError(
  err: unknown,
  field: "hostId" | "nodePoolId" = "hostId",
): unknown {
  if (err instanceof SiteHostAllocationError) {
    return new ControlPlaneError(err.code, err.message, {
      details: [{ field, message: err.message, reason: err.reason }],
    });
  }
  return err;
}

function nodeTunnelOfflineError(): ControlPlaneError {
  return new ControlPlaneError(
    "NODE_TUNNEL_OFFLINE",
    "The server hosting this resource is temporarily unavailable. Try again in a moment.",
    {
      retryable: true,
      details: [
        {
          field: "hostId",
          message: "The selected remote server is currently unreachable.",
          reason: "node_tunnel_offline",
        },
      ],
    },
  );
}

type ResolvedSitePlacement =
  | { readonly kind: "existing_allocation"; readonly allocation: typeof hostAllocations.$inferSelect }
  | { readonly kind: "target_host"; readonly hostId: string; readonly field: "hostId" | "nodePoolId" };

export interface ManagedSiteAccepted {
  readonly siteId: string;
  readonly operationId: string;
}

/**
 * Written in the transaction that queues a site operation, only when the request is new (never for a repeat of its
 * key): the audit row of the action, so a row that cannot be written queues nothing (ADR 0027 2.1).
 */
export type SiteOperationWrite = (tx: HostingPanelDatabase, operationId: string) => Promise<unknown>;

/** What a template version change moved: the audit row of the admin route carries it. */
export interface TemplateVersionChange {
  readonly templateId: string;
  readonly fromVersionId: string;
  readonly toVersionId: string;
  readonly fromVersionNumber: number;
  readonly toVersionNumber: number;
}

const refusal = (message: string, reason: string, field?: string): ControlPlaneError =>
  new ControlPlaneError("VALIDATION_ERROR", message, { details: [{ ...(field ? { field } : {}), message, reason }] });

/**
 * The site row first, then the operation lock `site:<id>`: the order a certificate change, an address added with a
 * certificate and an owner change use. A request that enqueues first and then updates the site row waits on them in the
 * other order, and PostgreSQL aborts one side of the deadlock (500). In this order the second request waits on the row,
 * then the enqueue sees the first one's operation and answers RESOURCE_LOCKED (409) (#444).
 */
const lockSiteRow = async (db: HostingPanelDatabase, siteId: string): Promise<void> => {
  await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId)).for("update");
};

/** A delete refused because something still holds the site: 409 with the reason the screens put into words. */
const lockedDelete = (message: string, reason: "restore_settling" | "backup_running"): ControlPlaneError =>
  new ControlPlaneError("RESOURCE_LOCKED", message, { details: [{ field: "siteId", message, reason }] });

/** The transaction has rolled back cleanly: a template that cannot render for these values is a refusal, not a crash. */
const renderRefusal = (err: unknown): unknown =>
  err instanceof SiteTemplateRenderError
    ? new ControlPlaneError("VALIDATION_ERROR", "These settings cannot be used.", {
        details: [{ field: "parameters", message: err.message, reason: err.code }],
      })
    : err;

/** A stored ready site whose services are all wanted stopped shows as stopped. */
export function shownSiteStatus(status: SiteStatus, allStopped: boolean): SiteStatus {
  return status === "ready" && allStopped ? "stopped" : status;
}

/**
 * The one status a site shows in the customer's list, the managed-site list and page, the administrator's list and the
 * site page (issue #341), from one read of the services and their observations for all the sites given. In order: a stored
 * status other than ready is shown as it is; every service wanted stopped is stopped; a service wanted running that a
 * fresh observation finds not running, missing, degraded or restarting makes the site degraded (the health page's
 * reading); otherwise the stored status. A stale or missing observation changes nothing: the health page counts it
 * unseen, not down. Keyed by site id.
 */
export async function siteDisplayStatuses(
  db: HostingPanelDatabase,
  shownSites: readonly { readonly id: string; readonly status: SiteStatus }[],
  now: Date,
): Promise<ReadonlyMap<string, SiteStatus>> {
  const shown = new Map<string, SiteStatus>(shownSites.map((s) => [s.id, s.status]));
  const readySiteIds = shownSites.filter((s) => s.status === "ready").map((s) => s.id);
  if (readySiteIds.length === 0) return shown;
  const rows = await db
    .select({ siteId: serviceInstances.siteId, desired: serviceInstances.desiredStatus, obs: observedStates })
    .from(serviceInstances)
    .leftJoin(observedStates, eq(observedStates.serviceInstanceId, serviceInstances.id))
    .where(inArray(serviceInstances.siteId, readySiteIds));
  const servicesBySite = new Map<string, typeof rows>();
  for (const row of rows) servicesBySite.set(row.siteId, [...(servicesBySite.get(row.siteId) ?? []), row]);
  for (const [siteId, services] of servicesBySite) {
    const stored = shown.get(siteId)!;
    const wantedStopped = services.every((s) => s.desired === "stopped");
    const down = services.some((s) => {
      if (s.desired !== "running") return false;
      const reading = readServiceObservation(s.obs, now);
      return !reading.stale && reading.observed !== "running";
    });
    shown.set(siteId, wantedStopped ? shownSiteStatus(stored, true) : down ? "degraded" : stored);
  }
  return shown;
}

const ADDRESS_TAKEN =
  "This web address is already used by another site or by the panel. Remove it from the other site first, or ask your administrator.";
const SLUG_TAKEN = "A site with this slug already exists.";

/** The unique violation is the organisation's slug (only the generic route lets the caller choose one). */
const isSlugViolation = (err: unknown): boolean =>
  [err, (err as { cause?: unknown } | null)?.cause].some((current) => {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown } | null;
    return (
      e?.code === "23505" &&
      (e.constraint === "uq_sites_org_slug" || (typeof e.message === "string" && e.message.includes("uq_sites_org_slug")))
    );
  });

/**
 * A refused site create, as both create routes answer it: the site limit; a slug the organisation already has; an
 * address another site, an application or the panel holds (SQLSTATE 23505, raised by the unique index or the
 * hostname trigger); a manual certificate that captures the address; a template that cannot render. Anything else
 * passes through.
 */
export function newSiteError(err: unknown): unknown {
  if (err instanceof SiteLimitReachedError) return siteLimitError(err);
  if (isSlugViolation(err)) {
    return new ControlPlaneError("ALREADY_EXISTS", SLUG_TAKEN, {
      details: [{ field: "slug", message: SLUG_TAKEN, reason: "slug_taken" }],
    });
  }
  if (isUniqueViolation(err)) return new ControlPlaneError("DOMAIN_CONFLICT", ADDRESS_TAKEN);
  return coverageError(renderRefusal(err));
}

/**
 * A new site's addresses, already normalised, are no other site's and no server's name or address (the panel's
 * included). `field` is the request field that holds the first address.
 */
export async function assertNewSiteAddressesFree(db: HostingPanelDatabase, names: string[], field = "domain"): Promise<void> {
  const [usedDomain] = await db
    .select({ id: domains.id })
    .from(domains)
    .where(inArray(domains.hostname, names))
    .limit(1);
  const [panelHost] = await db
    .select({ id: hosts.id })
    .from(hosts)
    .where(
      or(inArray(hosts.hostname, names), inArray(hosts.ipv4Address, names)),
    )
    .limit(1);
  if (usedDomain || panelHost) throw new ControlPlaneError("DOMAIN_CONFLICT", ADDRESS_TAKEN);
  // An address removed from a site while its route file is published still has its name served there: held like an
  // address, with a refusal of its own. Asked after the rows above, so a removal landing in between is seen by one of
  // the two.
  if ((await listPublishedHostnames(db, names)).length > 0) throw heldNameError(field);
}

function slugify(name: string): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "site";
  return `${base}-${randomBytes(3).toString("hex")}`;
}

@Injectable()
export class ManagedSitesService {
  readonly #logger = new Logger(ManagedSitesService.name);
  readonly #logReads: LogReadGate;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN)
    private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN)
    private readonly executor: DockerExecutorPort,
    @Optional() @Inject(LogReadGate) logReads?: LogReadGate,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {
    this.#logReads = logReads ?? new LogReadGate();
  }

  public async create(input: {
    organizationId: string;
    body: CreateManagedSiteInput;
    actorId: string;
    idempotencyKey: string;
    /** Who asks: an administrator may also use a disabled template and set the parameters a customer may not. */
    audience?: TemplateAudience;
    /** Who controls placement: administrators may place on any eligible host or pool; customers only on allocated ones. */
    placementAccess?: "admin" | "customer";
    /** Joins the transaction that queues the setup; it is told the new site. */
    onNew?: (tx: HostingPanelDatabase, accepted: ManagedSiteAccepted) => Promise<unknown>;
  }): Promise<ManagedSiteAccepted> {
    const {
      organizationId,
      body,
      actorId,
      idempotencyKey,
      audience = "customer",
      placementAccess = "customer",
      onNew,
    } = input;
    const db = this.dbClient.db;

    // Replay before the domain check, or a network retry would turn into a 409.
    const replay = await this.#replay(organizationId, idempotencyKey);
    if (replay) return replay;

    if (body.hostId !== undefined && body.nodePoolId !== undefined) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Choose either a specific server or a node pool, not both.",
        {
          details: [
            {
              field: "hostId",
              message: "Choose either a specific server or a node pool, not both.",
              reason: "placement_conflict",
            },
          ],
        },
      );
    }

    // Template and parameters before the domain, the server and the site limit (which the transaction checks).
    const loaded = await loadTemplateForCreate(db, body.templateId, audience);
    assertTemplateUsable(loaded);
    const values = resolveCreateParameters(loaded.spec, body.parameters ?? [], audience, body.phpVersion);
    const phpVersion = Object.hasOwn(values, PHP_VERSION_PARAMETER_KEY) ? (values[PHP_VERSION_PARAMETER_KEY] as PhpVersion) : null;

    const partner = body.includeWww ? wwwPartner(body.domain) : null;
    await assertNewSiteAddressesFree(db, partner ? [body.domain, partner] : [body.domain]);

    const rawCpuMilli = loaded.spec.service.limits?.cpuMilli;
    const requestedCpuMilli =
      typeof rawCpuMilli === "number" && Number.isInteger(rawCpuMilli) && rawCpuMilli > 0
        ? rawCpuMilli
        : 1000;
    const rawMemBytes = loaded.spec.service.limits?.memoryBytes
      ? Number(loaded.spec.service.limits.memoryBytes)
      : Number.NaN;
    const requestedMemoryBytes =
      Number.isSafeInteger(rawMemBytes) && rawMemBytes > 0 ? rawMemBytes : 536_870_912;

    const placement = await this.#resolvePlacement({
      organizationId,
      hostId: body.hostId,
      nodePoolId: body.nodePoolId,
      placementAccess,
      requestedCpuMilli,
      requestedMemoryBytes,
    });

    const type = getApiSiteType(loaded.module);
    const { database } = type.definition;
    const adminSecretKey = type.install?.adminSecretKey ?? null;
    const masterKey = this.config.secretsMasterKey;

    try {
      return await db.transaction(async (tx) => {
        // The repository helpers open their own transaction; nested they become savepoints.
        const t = tx as unknown as HostingPanelDatabase;
        const allocation =
          placement.kind === "existing_allocation"
            ? placement.allocation
            : (
                await ensureSiteHostAllocationTransactional(t, {
                  hostId: placement.hostId,
                  organizationId,
                  actorId,
                  requireWorkerRole: true,
                  requireExistingAllocation:
                    placementAccess !== "admin" && body.hostId !== undefined,
                }).catch((err: unknown) => {
                  throw mapSiteHostAllocationError(err, placement.field);
                })
              ).allocation;

        const { site } = await createSiteTransactional(t, {
          organizationId,
          hostAllocationId: allocation.id,
          name: body.name,
          slug: slugify(body.name),
          initialDomain: body.domain,
          initialDomainStatus: "pending",
          status: "deploying",
          phpVersion,
          siteType: loaded.module,
          templateVersionId: loaded.version.id,
          templateParameters: toStoredSiteTemplateParameters(loaded.spec, values),
          actorId,
        });

        if (partner) {
          await assertNoManualCapture(t, organizationId, [partner]);
          await insertSiteDomains(t, { siteId: site.id, organizationId, hostnames: [partner], routed: false });
        }
        await restoreCertificateThrottle(t, await listSiteDomains(t, site.id));

        const rendered = renderSiteTemplate(loaded.spec, values, {
          siteId: site.id,
          siteDomain: body.domain,
          siteUrl: `http://${body.domain}`,
        });
        await createServiceWithRevisionTransactional(t, {
          siteId: site.id,
          organizationId,
          serviceTemplateId: type.definition.templateId,
          name: "web",
          configuration: rendered.configuration,
          resourceLimits: rendered.resourceLimits,
          ...(Object.keys(rendered.secretRefs).length > 0 ? { secretRefs: rendered.secretRefs } : {}),
          actorId,
        });

        const dbPassword = database
          ? await upsertEncryptedSecretTransactional(t, {
              organizationId,
              siteId: site.id,
              secretKey: "SITE_DB_PASSWORD",
              value: randomBytes(32).toString("hex"),
              masterKey,
              actorId,
            })
          : null;
        if (adminSecretKey) {
          await upsertEncryptedSecretTransactional(t, {
            organizationId,
            siteId: site.id,
            secretKey: adminSecretKey,
            value: body.adminPassword,
            masterKey,
            actorId,
          });
        }

        if (database && dbPassword) {
          const identifier = siteDatabasePrefix(site.id, database.namePrefix);
          await insertSiteDatabase(tx, {
            id: `sdb_${randomUUID().replace(/-/g, "")}`,
            organizationId,
            siteId: site.id,
            dbName: identifier,
            dbUser: identifier,
            passwordSecretId: dbPassword.id,
          });
        }

        const { operationId, idempotentReplay } = await this.#enqueueProvision(t, type, {
          organizationId,
          siteId: site.id,
          actorId,
          idempotencyKey,
          targetHostId: allocation.hostId,
          payload: {
            title: body.title,
            adminUser: body.adminUser,
            adminEmail: body.adminEmail,
          },
        });
        const accepted = { siteId: site.id, operationId };
        if (!idempotentReplay) await onNew?.(t, accepted);
        return accepted;
      });
    } catch (err) {
      // A concurrent create with the same key took the last slot first, or passed the address check above and
      // committed first: the key replays that one, it is no refusal.
      if (err instanceof SiteLimitReachedError || isUniqueViolation(err)) {
        const twin = await this.#replay(organizationId, idempotencyKey);
        if (twin) return twin;
      }
      throw newSiteError(err);
    }
  }

  /**
   * One site. `withPhpVersions` adds the versions its PHP change accepts (issue #274), which costs one read of its
   * template version: the answer to the site page asks for it, the callers that only authorize an action do not.
   */
  public async get(
    siteId: string,
    organizationId: string,
    options: { readonly withPhpVersions?: boolean } = {},
  ): Promise<ManagedSiteDto> {
    const site = await this.#loadSite(siteId, organizationId);
    const [primary] = await this.dbClient.db
      .select({ hostname: domains.hostname })
      .from(domains)
      .where(and(eq(domains.siteId, site.id), eq(domains.isPrimary, true)))
      .limit(1);
    const phpVersions = options.withPhpVersions ? await sitePhpVersions(this.dbClient.db, site) : undefined;
    return {
      id: site.id,
      organizationId: site.organizationId,
      hostAllocationId: site.hostAllocationId,
      name: site.name,
      slug: site.slug,
      status: (await siteDisplayStatuses(this.dbClient.db, [site], new Date())).get(site.id) ?? site.status,
      phpVersion: site.phpVersion,
      siteType: siteTypeKeyOf(site.siteType),
      primaryDomain: primary?.hostname ?? null,
      ...(phpVersions ? { phpVersions } : {}),
      createdAt: site.createdAt.toISOString(),
      updatedAt: site.updatedAt.toISOString(),
    };
  }

  /** Every site of the organisation, by name then id: the route applies the caller's rights, then the page. */
  public async list(organizationId: string): Promise<ManagedSiteDto[]> {
    const db = this.dbClient.db;
    const rows = await db
      .select({ site: sites, primaryDomain: domains.hostname })
      .from(sites)
      .leftJoin(domains, and(eq(domains.siteId, sites.id), eq(domains.isPrimary, true)))
      .where(and(eq(sites.organizationId, organizationId), inArray(sites.siteType, [...SITE_TYPE_KEYS])))
      .orderBy(asc(sites.name), asc(sites.id));
    const shown = await siteDisplayStatuses(db, rows.map(({ site }) => site), new Date());
    return rows.map(({ site, primaryDomain }) => ({
      id: site.id,
      organizationId: site.organizationId,
      hostAllocationId: site.hostAllocationId,
      name: site.name,
      slug: site.slug,
      status: shown.get(site.id) ?? site.status,
      phpVersion: site.phpVersion,
      siteType: siteTypeKeyOf(site.siteType),
      primaryDomain: primaryDomain ?? null,
      createdAt: site.createdAt.toISOString(),
      updatedAt: site.updatedAt.toISOString(),
    }));
  }

  public async act(
    siteId: string,
    organizationId: string,
    action: SiteActionInput["action"],
    actorId: string,
    idempotencyKey?: string,
    write?: SiteOperationWrite,
  ): Promise<ManagedSiteAccepted> {
    const site = await this.#loadSite(siteId, organizationId);
    if (action !== "retry") {
      return this.#power(site, action, actorId, idempotencyKey, write);
    }
    const replay = idempotencyKey
      ? await this.#replay(organizationId, idempotencyKey, siteId)
      : null;
    if (replay) return replay;
    const db = this.dbClient.db;
    // A failed delete leaves the site degraded, which Try again accepts: it would build the site again (#322).
    const check = (await siteRetryChecks(db, [site])).get(siteId)!;
    if (check.deleteAsked) throw deleteRequested();
    const type = check.type;
    if (!type) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "There is nothing to retry.",
      );
    }

    const [event] = await db
      .select({ payload: outboxEvents.payload })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.aggregateId, siteId),
          eq(outboxEvents.eventType, "operation.queued.site.provision"),
        ),
      )
      .orderBy(desc(outboxEvents.createdAt))
      .limit(1);
    const previous = (event?.payload ?? {}) as Record<string, unknown>;

    const siteHost = await findSiteHostInfo(db, siteId);

    return db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await lockSiteRow(t, siteId);
      const { operationId, idempotentReplay } = await this.#enqueueProvision(t, type, {
        organizationId,
        siteId,
        actorId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        payload: {
          title: previous["title"],
          adminUser: previous["adminUser"],
          adminEmail: previous["adminEmail"],
        },
      });
      await tx
        .update(sites)
        .set({ status: "deploying", updatedAt: new Date() })
        .where(eq(sites.id, siteId));
      if (!idempotentReplay) await write?.(t, operationId);
      return { siteId, operationId };
    });
  }

  /** start, stop and restart all enqueue the existing service operations under the site lock; `write` joins that transaction. */
  async #power(
    site: typeof sites.$inferSelect,
    action: "start" | "stop" | "restart",
    actorId: string,
    idempotencyKey?: string,
    write?: SiteOperationWrite,
  ): Promise<ManagedSiteAccepted> {
    const svc = await this.#webService(site);
    const siteHost = await findSiteHostInfo(this.dbClient.db, site.id);
    return this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId: site.organizationId,
        kind: action === "stop" ? "service.stop" : "service.restart",
        resourceType: "service",
        resourceId: svc.id,
        requestedByUserId: actorId,
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        lockKey: `site:${site.id}`,
        steps: SERVICE_STEPS,
      });
      if (!enqueued.idempotentReplay) {
        await tx
          .update(serviceInstances)
          .set({
            desiredStatus: action === "stop" ? "stopped" : "running",
            updatedAt: new Date(),
          })
          .where(eq(serviceInstances.id, svc.id));
        await write?.(t, enqueued.operation.id);
      }
      return { siteId: site.id, operationId: enqueued.operation.id };
    });
  }

  /** New revision with the image of the chosen PHP version, then a redeploy; the volume survives. */
  public async changeRuntime(
    siteId: string,
    organizationId: string,
    phpVersion: PhpVersion,
    actorId: string,
    idempotencyKey?: string,
    onNew?: SiteOperationWrite,
  ): Promise<ManagedSiteAccepted> {
    const site = await this.#loadSite(siteId, organizationId);
    const type = findApiSiteType(site.siteType);
    if (!type) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        "Requested organization or resource was not found.",
      );
    }
    const svc = await this.#webService(site);
    // Before the refusals below: a retried request answers the first operation, whatever the site is now (ADR 0009).
    const replay = idempotencyKey ? await this.#deployReplay(svc.id, organizationId, idempotencyKey) : null;
    if (replay) return { siteId, operationId: replay };
    const current = await this.#runningRevision(
      svc,
      new ControlPlaneError("VALIDATION_ERROR", "Start the site first, then change the PHP version."),
    );
    const image = await this.#imageFor(site, type, phpVersion);
    const siteHost = await findSiteHostInfo(this.dbClient.db, siteId);

    return this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      // The site row, then the enqueue, then the revision: a held site lock aborts the whole transaction before any
      // revision is written, and a certificate or owner change that holds the row answers 409, not a deadlock (#444).
      await lockSiteRow(t, siteId);
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId,
        kind: "service.deploy",
        resourceType: "service",
        resourceId: svc.id,
        requestedByUserId: actorId,
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        lockKey: `site:${siteId}`,
        steps: SERVICE_STEPS,
      });
      if (!enqueued.idempotentReplay) {
        const written = await appendStackRevisionTransactional(t, {
          serviceInstanceId: svc.id,
          organizationId,
          declarativeConfig: {
            ...(current.declarativeConfig as Record<string, unknown>),
            image,
          },
          secretRefs: current.secretRefs as Record<string, string>,
          ...(current.resourceLimits
            ? {
                resourceLimits: current.resourceLimits as {
                  cpuMilli: number;
                  memoryBytes: string;
                },
              }
            : {}),
          authorId: actorId,
        });
        await tx
          .update(sites)
          .set({ phpVersion, updatedAt: new Date() })
          .where(eq(sites.id, siteId));
        // What a deploy that fails for sure puts back (#319).
        await recordDeployReplaces(t, enqueued.outbox!, {
          change: "runtime",
          revisionId: current.id,
          wroteRevisionId: written.id,
          phpVersion: site.phpVersion,
        });
        await onNew?.(t, enqueued.operation.id);
      }
      return { siteId, operationId: enqueued.operation.id };
    });
  }

  /**
   * Moves a site to a newer version of its own template: the full render of that version replaces the
   * configuration (extras added by hand through the generic service routes are not carried), then a redeploy.
   * A legacy site without a version counts as built-in version 1.
   */
  public async changeTemplateVersion(input: {
    siteId: string;
    organizationId: string;
    versionId: string;
    actorId: string;
    idempotencyKey?: string;
    onNew?: (tx: HostingPanelDatabase, operationId: string, change: TemplateVersionChange) => Promise<unknown>;
  }): Promise<ManagedSiteAccepted> {
    const { siteId, organizationId, versionId, actorId, idempotencyKey, onNew } = input;
    const db = this.dbClient.db;
    const site = await this.#loadSite(siteId, organizationId);
    const moduleKey = siteTypeKeyOf(site.siteType);
    if (!moduleKey) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    const svc = await this.#webService(site);
    // Before the refusals below: a retried request must answer the first operation, not "already current".
    const replay = idempotencyKey ? await this.#deployReplay(svc.id, organizationId, idempotencyKey) : null;
    if (replay) return { siteId, operationId: replay };
    const current = await this.#runningRevision(svc, refusal("Start the site first, then move it to the new version.", "stopped"));

    const fromId = site.templateVersionId ?? BUILT_IN_VERSION_BY_MODULE[moduleKey];
    const from = await getSiteTemplateVersionById(db, fromId);
    const to = await getSiteTemplateVersionById(db, versionId);
    if (!from) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    if (!to) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.", {
        details: [{ field: "versionId", message: "This version does not exist.", reason: "unknown_version" }],
      });
    }
    if (to.template.id !== from.template.id) throw refusal("This version belongs to another template.", "other_template", "versionId");
    if (to.version.versionNumber === from.version.versionNumber) throw refusal("The site already runs this version.", "already_current", "versionId");
    // Only newer versions: a rollback is deliberately not offered.
    if (to.version.versionNumber < from.version.versionNumber) throw refusal("Only a newer version can be chosen.", "not_newer", "versionId");
    if (to.template.archivedAt !== null) {
      throw new ControlPlaneError("RESOURCE_LOCKED", "This site type is archived.", {
        details: [{ field: "versionId", message: "This site type is archived.", reason: "template_archived" }],
      });
    }
    assertTemplateUsable({ version: to.version, module: to.template.module });

    const spec = readSiteTemplateSpec(to.version);
    const carried = withoutOldAdminDefaults(storedEntries(site, spec), readSiteTemplateSpec(from.version));
    const resolved = resolveSiteTemplateParameters(spec, carried, { audience: "admin", phpVersion: site.phpVersion });
    if (!resolved.ok) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The saved settings do not fit this version.", {
        details: resolved.issues.map(({ field, message, reason }) => ({ field, message, reason })),
      });
    }
    const [primary] = await db
      .select({ hostname: domains.hostname })
      .from(domains)
      .where(and(eq(domains.siteId, site.id), eq(domains.isPrimary, true)))
      .limit(1);
    const hostname = primary?.hostname ?? "";
    let rendered: ReturnType<typeof renderSiteTemplate>;
    try {
      rendered = renderSiteTemplate(spec, resolved.values, { siteId, siteDomain: hostname, siteUrl: site.siteUrl ?? `http://${hostname}` });
    } catch (err) {
      throw renderRefusal(err);
    }
    const change: TemplateVersionChange = {
      templateId: to.template.id,
      fromVersionId: from.version.id,
      toVersionId: to.version.id,
      fromVersionNumber: from.version.versionNumber,
      toVersionNumber: to.version.versionNumber,
    };

    const siteHost = await findSiteHostInfo(db, siteId);

    return db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      // The site row, then the enqueue, then the revision: a held site lock aborts the whole transaction before any
      // revision is written, and a certificate or owner change that holds the row answers 409, not a deadlock (#444).
      await lockSiteRow(t, siteId);
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId,
        kind: "service.deploy",
        resourceType: "service",
        resourceId: svc.id,
        requestedByUserId: actorId,
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        lockKey: `site:${siteId}`,
        steps: SERVICE_STEPS,
      });
      if (!enqueued.idempotentReplay) {
        const written = await appendStackRevisionTransactional(t, {
          serviceInstanceId: svc.id,
          organizationId,
          declarativeConfig: rendered.configuration,
          secretRefs: current.secretRefs as Record<string, string>,
          resourceLimits: rendered.resourceLimits,
          authorId: actorId,
        });
        await tx
          .update(sites)
          .set({
            templateVersionId: to.version.id,
            templateParameters: toStoredSiteTemplateParameters(spec, resolved.values),
            updatedAt: new Date(),
          })
          .where(eq(sites.id, siteId));
        // What a deploy that fails for sure puts back (#319).
        await recordDeployReplaces(t, enqueued.outbox!, {
          change: "template",
          revisionId: current.id,
          wroteRevisionId: written.id,
          templateVersionId: site.templateVersionId,
          templateParameters: site.templateParameters,
        });
        await onNew?.(t, enqueued.operation.id, change);
      }
      return { siteId, operationId: enqueued.operation.id };
    });
  }

  public async remove(
    siteId: string,
    organizationId: string,
    confirmName: string,
    actorId: string,
    idempotencyKey?: string,
    onNew?: SiteOperationWrite,
  ): Promise<ManagedSiteAccepted> {
    const site = await this.#loadSite(siteId, organizationId);
    if (confirmName.trim() !== site.name) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Type the exact name of the site to delete it.",
        {
          details: [
            {
              field: "confirmName",
              message: "Type the exact name of the site to delete it.",
            },
          ],
        },
      );
    }
    await this.#assertSiteIdle(siteId, organizationId, idempotencyKey);
    const siteHost = await findSiteHostInfo(this.dbClient.db, siteId);
    if (
      siteHost?.transportMode === "remote-outbound" &&
      this.nodeRouter &&
      !this.nodeRouter.isTunnelConnected(siteHost.hostId, "docker-executor")
    ) {
      throw nodeTunnelOfflineError();
    }
    return this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await lockSiteRow(t, siteId);
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId,
        kind: "site.delete",
        resourceType: "site",
        resourceId: siteId,
        requestedByUserId: actorId,
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        lockKey: `site:${siteId}`,
        steps: SITE_DELETE_STEPS,
      });
      if (!enqueued.idempotentReplay) {
        await tx
          .update(sites)
          .set({ status: "maintenance", updatedAt: new Date() })
          .where(eq(sites.id, siteId));
        await onNew?.(t, enqueued.operation.id);
      }
      return { siteId, operationId: enqueued.operation.id };
    });
  }

  public async logs(
    siteId: string,
    organizationId: string,
    rawTail: number,
    // An administrator is told the container is gone; a customer only that the logs are not there now.
    containerGoneIsNotFound = false,
  ): Promise<SiteLogLineDto[]> {
    const site = await this.#loadSite(siteId, organizationId);
    const svc = await this.#webService(site);
    const tail = Math.min(
      500,
      Math.max(1, Number.isFinite(rawTail) ? Math.trunc(rawTail) : 200),
    );
    const unavailable = new ControlPlaneError(
      "DOCKER_ENGINE_UNAVAILABLE",
      "The logs are not available right now. Try again in a few minutes.",
    );
    const resolved = this.nodeRouter
      ? await this.nodeRouter.getExecutorForSite(site.id)
      : { hostId: null, isRemote: false, executor: this.executor };
    const { executor } = resolved;
    if (!executor.isRuntimeAvailable) throw unavailable;
    const read = async (): Promise<SiteLogLineDto[]> => {
      try {
        const lines = await executor.getServiceLogs(svc.id, tail);
        // The site's own code writes these lines: no control or direction character reaches either reader (ADR 0026).
        return lines.map((l) => ({ at: l.at, stream: l.stream, text: appStackDisplayText(l.text) }));
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "NODE_TUNNEL_OFFLINE") {
          throw err instanceof ControlPlaneError ? err : nodeTunnelOfflineError();
        }
        // NOT_FOUND here is the site's container gone, not the site: never "does not exist".
        if (code === "NOT_FOUND" && containerGoneIsNotFound) throw err;
        // What the executor said never reaches the caller (ADR 0026 2.3).
        throw unavailable;
      }
    };
    // The administrator's Log page is not counted, so customers cannot crowd it out.
    return containerGoneIsNotFound ? read() : this.#logReads.run(organizationId, read);
  }

  /** The platform-ops allocation that holds unassigned sites; org and allocation are created on first use. */
  public async ensureAdminHoldingAllocation(targetHostId?: string | null): Promise<string> {
    return this.dbClient.db.transaction(async (tx) => {
      // Read target host without FOR UPDATE so ensureSiteHostAllocationTransactional acquires locks
      // strictly in organizations -> hosts order (preventing AB-BA deadlocks with allocateHostTransactional).
      const [host] = targetHostId
        ? await tx
            .select({ id: hosts.id, platformInstallationId: hosts.platformInstallationId })
            .from(hosts)
            .where(eq(hosts.id, targetHostId))
            .limit(1)
        : await tx
            .select({ id: hosts.id, platformInstallationId: hosts.platformInstallationId })
            .from(hosts)
            .orderBy(asc(hosts.createdAt), asc(hosts.id))
            .limit(1);
      if (!host) throw new ControlPlaneError("NOT_FOUND", "Installation has not been set up.");
      await tx
        .insert(organizations)
        .values({
          id: PLATFORM_OPS_ORG_ID,
          platformInstallationId: host.platformInstallationId,
          name: "Platform Infrastructure Operations",
          slug: "platform-ops",
          status: "active",
        })
        .onConflictDoNothing();
      const { allocation } = await ensureSiteHostAllocationTransactional(
        tx as unknown as HostingPanelDatabase,
        {
          hostId: host.id,
          organizationId: PLATFORM_OPS_ORG_ID,
        },
      ).catch((err: unknown) => {
        throw mapSiteHostAllocationError(err, "hostId");
      });
      return allocation.id;
    });
  }

  async #ensurePlatformOpsOrganization(): Promise<void> {
    const [host] = await this.dbClient.db
      .select({ platformInstallationId: hosts.platformInstallationId })
      .from(hosts)
      .orderBy(asc(hosts.createdAt), asc(hosts.id))
      .limit(1);
    if (!host) throw new ControlPlaneError("NOT_FOUND", "Installation has not been set up.");
    await this.dbClient.db
      .insert(organizations)
      .values({
        id: PLATFORM_OPS_ORG_ID,
        platformInstallationId: host.platformInstallationId,
        name: "Platform Infrastructure Operations",
        slug: "platform-ops",
        status: "active",
      })
      .onConflictDoNothing();
  }

  /** Admin owner choice → target org: null is platform-ops ("unassigned"), else a customer with an active allocation. */
  public async resolveOwner(
    ownerOrganizationId: string | null,
    options?: { readonly skipDefaultAllocation?: boolean },
  ): Promise<string> {
    if (ownerOrganizationId === null) {
      if (options?.skipDefaultAllocation) {
        await this.#ensurePlatformOpsOrganization();
      } else {
        await this.ensureAdminHoldingAllocation();
      }
      return PLATFORM_OPS_ORG_ID;
    }
    if (ownerOrganizationId === PLATFORM_OPS_ORG_ID) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Choose a customer, or leave the site unassigned.", {
        details: [{ field: "ownerOrganizationId", message: "Choose a customer, or leave the site unassigned." }],
      });
    }
    const [allocation] = await this.dbClient.db
      .select({ id: hostAllocations.id })
      .from(hostAllocations)
      .where(and(eq(hostAllocations.organizationId, ownerOrganizationId), eq(hostAllocations.status, "active")))
      .limit(1);
    if (!allocation) {
      if (options?.skipDefaultAllocation) {
        const [org] = await this.dbClient.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, ownerOrganizationId), isNull(organizations.deletedAt)))
          .limit(1);
        if (org) return ownerOrganizationId;
      }
      throw new ControlPlaneError("NOT_FOUND", "This customer was not found. Pick one from the list.");
    }
    return ownerOrganizationId;
  }

  /** The organization that currently holds a managed site (admin routes are not org-scoped). */
  public async ownerOf(siteId: string): Promise<string> {
    const [site] = await this.dbClient.db
      .select({ organizationId: sites.organizationId })
      .from(sites)
      .where(and(eq(sites.id, siteId), inArray(sites.siteType, [...SITE_TYPE_KEYS])))
      .limit(1);
    if (!site) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    return site.organizationId;
  }

  /** Single managed site with owner, template, retryability, and admin-only host placement metadata. */
  public async getAdminSite(siteId: string): Promise<AdminSiteDto> {
    const db = this.dbClient.db;
    const [row] = await db
      .select({ site: sites, orgName: organizations.name, primaryDomain: domains.hostname })
      .from(sites)
      .innerJoin(organizations, eq(organizations.id, sites.organizationId))
      .leftJoin(domains, and(eq(domains.siteId, sites.id), eq(domains.isPrimary, true)))
      .where(and(eq(sites.id, siteId), inArray(sites.siteType, [...SITE_TYPE_KEYS])))
      .limit(1);
    if (!row) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    const { site, orgName, primaryDomain } = row;
    const shown = await siteDisplayStatuses(db, [site], new Date());
    const retry = await siteRetryChecks(db, [site]);
    const templates = await listSiteTemplateRefs(db, [site]);
    const hostInfo = await findSiteHostInfo(db, site.id);
    return {
      id: site.id,
      organizationId: site.organizationId,
      hostAllocationId: site.hostAllocationId,
      name: site.name,
      slug: site.slug,
      status: shown.get(site.id) ?? site.status,
      retryable: retry.get(site.id)?.retryable ?? false,
      phpVersion: site.phpVersion,
      siteType: siteTypeKeyOf(site.siteType),
      primaryDomain: primaryDomain ?? null,
      owner:
        site.organizationId === PLATFORM_OPS_ORG_ID
          ? null
          : { organizationId: site.organizationId, name: orgName },
      template: templates.get(site.id) ?? null,
      ...(hostInfo
        ? {
            hostId: hostInfo.hostId,
            hostHostname: hostInfo.hostHostname,
            nodePoolId: hostInfo.nodePoolId,
            faultDomainName: hostInfo.faultDomainName,
          }
        : {}),
      haTier: site.haTier,
      warmFailoverIntervalMinutes: site.warmFailoverIntervalMinutes,
      lastWarmSyncAt: site.lastWarmSyncAt ? site.lastWarmSyncAt.toISOString() : null,
      createdAt: site.createdAt.toISOString(),
      updatedAt: site.updatedAt.toISOString(),
    };
  }

  public async listAll(): Promise<AdminSitesListDto> {
    const db = this.dbClient.db;
    const rows = await db
      .select({ site: sites, orgName: organizations.name, primaryDomain: domains.hostname })
      .from(sites)
      .innerJoin(organizations, eq(organizations.id, sites.organizationId))
      .leftJoin(domains, and(eq(domains.siteId, sites.id), eq(domains.isPrimary, true)))
      .where(inArray(sites.siteType, [...SITE_TYPE_KEYS]))
      .orderBy(asc(sites.name), asc(sites.id));
    const shown = await siteDisplayStatuses(db, rows.map(({ site }) => site), new Date());
    const retry = await siteRetryChecks(db, rows.map(({ site }) => site));
    const templates = await listSiteTemplateRefs(db, rows.map(({ site }) => site));
    const siteHosts = await listSiteHostsBySiteIds(db, rows.map(({ site }) => site.id));
    const customers = await db
      .selectDistinct({
        organizationId: organizations.id,
        name: organizations.name,
        ownerEmail: users.email,
        maxSites: organizations.maxSites,
        maxAppStacks: organizations.maxAppStacks,
      })
      .from(hostAllocations)
      .innerJoin(organizations, eq(organizations.id, hostAllocations.organizationId))
      .innerJoin(memberships, eq(memberships.organizationId, organizations.id))
      .innerJoin(
        membershipRoles,
        and(eq(membershipRoles.membershipId, memberships.id), eq(membershipRoles.roleId, "role_customer_owner")),
      )
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(hostAllocations.status, "active"),
          not(eq(organizations.id, PLATFORM_OPS_ORG_ID)),
          // A removed customer keeps its row, marked: it is not a customer of the server any more.
          isNull(organizations.deletedAt),
        ),
      )
      .orderBy(asc(organizations.name), asc(organizations.id));
    const customerIds = customers.map((c) => c.organizationId);
    const counts = await countSitesByOrganization(db, customerIds);
    const stackCounts = await countAppStacksByOrganization(db, customerIds);
    const resourceLimits = await listResourceLimitsByOrganization(db, customerIds);
    return {
      sites: rows.map(({ site, orgName, primaryDomain }) => {
        const hostInfo = siteHosts.get(site.id);
        return {
          id: site.id,
          organizationId: site.organizationId,
          hostAllocationId: site.hostAllocationId,
          name: site.name,
          slug: site.slug,
          status: shown.get(site.id) ?? site.status,
          retryable: retry.get(site.id)?.retryable ?? false,
          phpVersion: site.phpVersion,
          siteType: siteTypeKeyOf(site.siteType),
          primaryDomain: primaryDomain ?? null,
          owner: site.organizationId === PLATFORM_OPS_ORG_ID ? null : { organizationId: site.organizationId, name: orgName },
          template: templates.get(site.id) ?? null,
          ...(hostInfo
            ? {
                hostId: hostInfo.hostId,
                hostHostname: hostInfo.hostHostname,
                nodePoolId: hostInfo.nodePoolId,
                faultDomainName: hostInfo.faultDomainName,
              }
            : {}),
          haTier: site.haTier,
          warmFailoverIntervalMinutes: site.warmFailoverIntervalMinutes,
          lastWarmSyncAt: site.lastWarmSyncAt ? site.lastWarmSyncAt.toISOString() : null,
          createdAt: site.createdAt.toISOString(),
          updatedAt: site.updatedAt.toISOString(),
        };
      }),
      customers: customers.map((c) => ({
        ...c,
        siteCount: counts.get(c.organizationId) ?? 0,
        appStackCount: stackCounts.get(c.organizationId) ?? 0,
        // null: the customer has no quota row
        ...(resourceLimits.get(c.organizationId) ?? {
          maxCpuMilli: null,
          maxMemoryBytes: null,
          usedCpuMilli: null,
          usedMemoryBytes: null,
        }),
      })),
      certificateAlerts: await this.certificateAlerts(),
    };
  }

  /** The certificate banner: site certificates, and the panel's as the last domain pass stored it. */
  public async certificateAlerts(): Promise<CertificateAlertDto[]> {
    const db = this.dbClient.db;
    const now = Date.now();
    const rows = await db
      .select({ d: domains, siteName: sites.name })
      .from(domains)
      .innerJoin(sites, eq(sites.id, domains.siteId))
      // A manual certificate has its own expiry alerts (tiers, per version); the automatic renewal never touches it.
      .where(
        and(
          eq(domains.certMode, "acme"),
          or(eq(domains.certStatus, "active"), eq(domains.certStatus, "failed"), isNotNull(domains.certProblem)),
        ),
      )
      .orderBy(asc(sites.name), asc(domains.hostname));
    const alerts: CertificateAlertDto[] = [];
    for (const { d, siteName } of rows) {
      const kind = certificateAlertKind(d, now);
      if (kind) {
        alerts.push({
          kind,
          siteId: d.siteId,
          siteName,
          hostname: d.hostname,
          expiresAt: d.certExpiresAt?.toISOString() ?? null,
          problem: d.certProblem,
        });
      }
    }
    const [row] = await db
      .select({ snap: hostAgentHeartbeats.telemetrySnapshot })
      .from(hostAgentHeartbeats)
      .where(eq(hostAgentHeartbeats.component, "panel_certificate"))
      .orderBy(desc(hostAgentHeartbeats.lastSeenAt))
      .limit(1);
    const snap = row?.snap as { hostname?: unknown; notAfter?: unknown } | undefined;
    const notAfter = typeof snap?.notAfter === "string" ? new Date(snap.notAfter) : null;
    if (typeof snap?.hostname === "string" && notAfter && !Number.isNaN(notAfter.getTime()) && notAfter.getTime() < now + CERTIFICATE_ALERT_WINDOW_MS) {
      alerts.push({ kind: "panel_expiring", siteId: null, siteName: null, hostname: snap.hostname, expiresAt: notAfter.toISOString(), problem: null });
    }
    return alerts;
  }

  /**
   * Enqueues site.reassign to an already resolved target org. The same owner is refused unless the
   * latest owner change failed: then only the redeploy runs, to finish a half-done move.
   */
  public async reassign(
    siteId: string,
    toOrganizationId: string,
    actorId: string,
    idempotencyKey?: string,
    onNew?: SiteOperationWrite,
  ): Promise<ManagedSiteAccepted> {
    const accepted = idempotencyKey ? await this.acceptedUnderKey(siteId, idempotencyKey, ["site.reassign"]) : null;
    if (accepted) return accepted;
    const from = await this.ownerOf(siteId);
    let redeployOnly = false;
    if (from === toOrganizationId) {
      const latest = await latestSiteOperation(this.dbClient.db, { siteId, kind: "site.reassign" });
      if (latest?.status !== "failed") {
        throw new ControlPlaneError("VALIDATION_ERROR", "The site already belongs to this customer.");
      }
      redeployOnly = true;
    }
    const siteHost = await findSiteHostInfo(this.dbClient.db, siteId);
    if (
      siteHost?.transportMode === "remote-outbound" &&
      this.nodeRouter &&
      !this.nodeRouter.isTunnelConnected(siteHost.hostId, "docker-executor")
    ) {
      throw nodeTunnelOfflineError();
    }
    return this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      if (!redeployOnly) {
        // Refuse a move the run would refuse anyway (a full target customer, a manual domain, or a published
        // certificate covering the site). The move itself repeats the limit check under the lock.
        await assertSiteLimitAvailable(t, toOrganizationId).catch((err: unknown) => {
          throw siteLimitError(err);
        });
        const [lockedSite] = await tx
          .select({ id: sites.id, haTier: sites.haTier })
          .from(sites)
          .where(eq(sites.id, siteId))
          .for("update");
        if (lockedSite?.haTier === "active-active") {
          const msg = "Active-active sites must be downgraded to single before changing organization.";
          throw new ControlPlaneError("RESOURCE_LOCKED", msg, {
            details: [{ field: "haTier", reason: "active_active_site_cannot_reassign", message: msg }],
          });
        }
        const [bindingCountRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(siteManagedServiceBindings)
          .where(eq(siteManagedServiceBindings.siteId, siteId));
        if (Number(bindingCountRow?.count ?? 0) > 0) {
          const msg = "Site has bound managed services and must be unbound before changing organization.";
          throw new ControlPlaneError("RESOURCE_LOCKED", msg, {
            details: [
              {
                field: "managedServiceBindings",
                reason: "site_has_managed_service_bindings",
                message: msg,
              },
            ],
          });
        }
        await assertSiteMovable(t, { siteId, toOrganizationId }).catch((err: unknown) => {
          throw coverageError(err);
        });
        if (siteHost) {
          await this.#assertTargetOrgAdmittedOnHost(t, siteHost, toOrganizationId);
        }
      }
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId: from,
        kind: "site.reassign",
        resourceType: "site",
        resourceId: siteId,
        requestedByUserId: actorId,
        ...(siteHost ? { targetHostId: siteHost.hostId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        lockKey: `site:${siteId}`,
        steps: SITE_REASSIGN_STEPS,
        outboxPayload: { fromOrganizationId: from, toOrganizationId },
      });
      // After the enqueue, so a repeat of a move accepted before the delete still answers it; a new move aborts the transaction.
      if (!enqueued.idempotentReplay) await assertNoDeleteAsked(t, siteId);
      if (!enqueued.idempotentReplay && redeployOnly) {
        await updateOperationStepTransactional(t, enqueued.operation.id, "move_ownership", "skipped", "Already done");
      }
      if (!enqueued.idempotentReplay) await onNew?.(t, enqueued.operation.id);
      return { siteId, operationId: enqueued.operation.id };
    });
  }

  /** Admin "Try again": a failed owner change newer than the setup is re-issued; otherwise the setup is retried. */
  public async adminRetry(siteId: string, actorId: string, idempotencyKey?: string, write?: SiteOperationWrite): Promise<ManagedSiteAccepted> {
    const db = this.dbClient.db;
    // The state below changes once the first request is accepted: a repeat is answered before it is read.
    const accepted = idempotencyKey ? await this.acceptedUnderKey(siteId, idempotencyKey, ["site.reassign", "site.provision"]) : null;
    if (accepted) return accepted;
    const owner = await this.ownerOf(siteId);
    const reassign = await latestSiteOperation(db, { siteId, kind: "site.reassign" });
    const provision = await latestSiteOperation(db, { siteId, kind: "site.provision" });
    if (reassign?.status === "failed" && (!provision || reassign.submittedAt >= provision.submittedAt)) {
      const [event] = await db
        .select({ payload: outboxEvents.payload })
        .from(outboxEvents)
        .where(sql`${outboxEvents.payload}->>'operationId' = ${reassign.id}`)
        .limit(1);
      // toOrganizationId is the requested owner, not the stamped (pre-move) organizationId.
      const target = (event?.payload as Record<string, unknown> | undefined)?.["toOrganizationId"];
      if (typeof target !== "string") throw new ControlPlaneError("VALIDATION_ERROR", "There is nothing to retry.");
      const to = await this.resolveOwner(target === PLATFORM_OPS_ORG_ID ? null : target, {
        skipDefaultAllocation: target === PLATFORM_OPS_ORG_ID,
      });
      return this.reassign(siteId, to, actorId, idempotencyKey, write);
    }
    return this.act(siteId, owner, "retry", actorId, idempotencyKey, write);
  }

  /** The current revision of a service that is meant to run: what a redeploy builds on. */
  async #runningRevision(svc: typeof serviceInstances.$inferSelect, whenStopped: ControlPlaneError) {
    // A deploy would build again a site whose delete failed halfway: Restart and Start are not allowed to either (R195 1.2).
    await assertNoDeleteAsked(this.dbClient.db, svc.siteId);
    // A deploy would start a site its owner stopped.
    if (svc.desiredStatus === "stopped") throw whenStopped;
    const [current] = svc.currentRevisionId
      ? await this.dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.id, svc.currentRevisionId)).limit(1)
      : [];
    if (!current) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    return current;
  }

  /**
   * Asks the executor whether anything holds the site, before a delete is queued (#221). The delete drops the site's
   * databases and its file access first and only then asks the executor to forget the site, which it refuses while a job
   * of the site runs or a restore of it has not ended: that left a site without databases but still listed. So the
   * refusal is made here, at the request, and nothing is queued or dropped.
   *
   * Only a plain "idle" lets the delete go on. A busy site is a 409 with the reason; no answer, an error or an answer of
   * another shape is the same "not available right now" as the logs, because an unknown is never taken for idle.
   * Without an executor runtime (the disabled executor) nothing can hold a site and the delete cannot run either: the
   * first thing it does, the database drop, fails, so it is queued as it always was and the question is not asked.
   * A retry of a delete already accepted under its key is answered by the enqueue with that operation, so it is not asked
   * again (the answer may have changed, and the accepted request must not turn into a refusal).
   * The question and the enqueue are two steps: a restore that starts between them is still caught by the executor's own
   * refusal when the delete runs, which stays. A restore's own request is refused while a delete of the site is active:
   * both take the lock `site:<id>`.
   */
  async #assertSiteIdle(siteId: string, organizationId: string, idempotencyKey?: string): Promise<void> {
    if (idempotencyKey) {
      const [previous] = await this.dbClient.db
        .select({ id: operations.id })
        .from(operations)
        .where(and(eq(operations.organizationId, organizationId), eq(operations.idempotencyKey, idempotencyKey)))
        .limit(1);
      if (previous) return;
    }
    const resolved = this.nodeRouter
      ? await this.nodeRouter.getExecutorForSite(siteId)
      : { hostId: null, isRemote: false, executor: this.executor };
    const { executor, isRemote } = resolved;
    if (!isRemote && !executor.isRuntimeAvailable) return;
    let answer: unknown;
    let failure = "unusable_answer";
    try {
      answer = await executor.backups({ action: "siteIdle", siteId });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "NODE_TUNNEL_OFFLINE") {
        throw err instanceof ControlPlaneError ? err : nodeTunnelOfflineError();
      }
      // What the executor said never reaches the caller (ADR 0026 2.3), nor the log: only the code or the class of the
      // failure, so an operator can tell why the delete was refused.
      answer = undefined;
      failure = typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : (err?.constructor?.name ?? typeof err);
    }
    const idle = BackupSiteIdleSchema.safeParse(answer);
    if (idle.success) {
      if (idle.data.busy === null) return;
      if (idle.data.busy === "restore") {
        throw lockedDelete("A restore of this site is still finishing. Try again in a few minutes.", "restore_settling");
      }
      throw lockedDelete("A backup task of this site is running. Try again when it has finished.", "backup_running");
    }
    this.#logger.warn(`Delete of site ${siteId} refused: the idle check failed (${failure})`);
    throw new ControlPlaneError(
      "DOCKER_ENGINE_UNAVAILABLE",
      "The site cannot be deleted right now. Try again in a few minutes.",
    );
  }

  /** The id of the service.deploy already accepted under this key for this service, if any. */
  async #deployReplay(serviceId: string, organizationId: string, idempotencyKey: string): Promise<string | null> {
    const [previous] = await this.dbClient.db
      .select({ id: operations.id, kind: operations.kind, resourceId: operations.resourceId })
      .from(operations)
      .where(and(eq(operations.organizationId, organizationId), eq(operations.idempotencyKey, idempotencyKey)))
      .limit(1);
    return previous?.kind === "service.deploy" && previous.resourceId === serviceId ? previous.id : null;
  }

  /** The image a PHP change builds: the site's own template version renders it (a legacy site without one: the module's pin). */
  async #imageFor(site: typeof sites.$inferSelect, type: ApiSiteType, phpVersion: PhpVersion): Promise<string> {
    if (!site.templateVersionId) return type.image(phpVersion);
    const loaded = await getSiteTemplateVersionById(this.dbClient.db, site.templateVersionId);
    if (!loaded) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    const spec = readSiteTemplateSpec(loaded.version);
    const resolved = resolveSiteTemplateParameters(spec, storedEntries(site, spec), { audience: "admin", phpVersion });
    if (!resolved.ok) {
      throw refusal("This PHP version is not available for this site.", resolved.issues[0]!.reason, "phpVersion");
    }
    try {
      return String(renderSiteTemplate(spec, resolved.values, { siteId: site.id, siteDomain: "", siteUrl: "" }).configuration["image"]);
    } catch (err) {
      throw renderRefusal(err);
    }
  }

  async #webService(site: typeof sites.$inferSelect) {
    const [svc] = await this.dbClient.db
      .select()
      .from(serviceInstances)
      .where(
        and(
          eq(serviceInstances.siteId, site.id),
          eq(serviceInstances.organizationId, site.organizationId),
        ),
      )
      .limit(1);
    if (!svc) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        "Requested organization or resource was not found.",
      );
    }
    return svc;
  }

  /**
   * The operation of this site accepted under this key, if any, in whatever organization holds it now: an owner change
   * rewrites the owner of the site's operations. A key of another kind of request is a conflict; a key of another site
   * is not found here, so it reaches the enqueue's own conflict check. Public for the controller, which must answer a
   * repeat before it looks the target customer up again.
   */
  public async acceptedUnderKey(siteId: string, idempotencyKey: string, kinds: readonly string[]): Promise<ManagedSiteAccepted | null> {
    const [previous] = await this.dbClient.db
      .select({ id: operations.id, kind: operations.kind })
      .from(operations)
      .where(and(eq(operations.resourceId, siteId), eq(operations.idempotencyKey, idempotencyKey)))
      .limit(1);
    if (!previous) return null;
    if (!kinds.includes(previous.kind)) {
      throw new ControlPlaneError("IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for another request.");
    }
    return { siteId, operationId: previous.id };
  }

  /** The site.provision already accepted under this key, if any. */
  async #replay(
    organizationId: string,
    idempotencyKey: string,
    siteId?: string,
  ): Promise<ManagedSiteAccepted | null> {
    const [previous] = await this.dbClient.db
      .select()
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, organizationId),
          eq(operations.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (!previous) return null;
    if (
      previous.kind !== "site.provision" ||
      (siteId !== undefined && previous.resourceId !== siteId)
    ) {
      throw new ControlPlaneError(
        "IDEMPOTENCY_CONFLICT",
        "This Idempotency-Key was already used for another request.",
      );
    }
    return { siteId: previous.resourceId, operationId: previous.id };
  }

  async #enqueueProvision(
    db: HostingPanelDatabase,
    type: ApiSiteType,
    input: {
      organizationId: string;
      siteId: string;
      actorId: string;
      idempotencyKey?: string;
      targetHostId?: string | null;
      payload: Record<string, unknown>;
    },
  ): Promise<{ operationId: string; idempotentReplay: boolean }> {
    const enqueued = await enqueueOperationTransactional(db, {
      organizationId: input.organizationId,
      kind: "site.provision",
      resourceType: "site",
      resourceId: input.siteId,
      requestedByUserId: input.actorId,
      ...(input.targetHostId ? { targetHostId: input.targetHostId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      lockKey: `site:${input.siteId}`,
      steps: siteProvisionSteps(type),
      // Not secrets: the enqueue check rejects secret keys anyway.
      outboxPayload: input.payload,
    });
    return { operationId: enqueued.operation.id, idempotentReplay: enqueued.idempotentReplay };
  }

  async #resolvePlacement(input: {
    readonly organizationId: string;
    readonly hostId: string | undefined;
    readonly nodePoolId: string | undefined;
    readonly placementAccess: "admin" | "customer";
    readonly requestedCpuMilli: number;
    readonly requestedMemoryBytes: number;
  }): Promise<ResolvedSitePlacement> {
    const {
      organizationId,
      hostId,
      nodePoolId,
      placementAccess,
      requestedCpuMilli,
      requestedMemoryBytes,
    } = input;
    const db = this.dbClient.db;

    if (hostId !== undefined) {
      if (placementAccess !== "admin") {
        const [existingAlloc] = await db
          .select({ id: hostAllocations.id })
          .from(hostAllocations)
          .where(
            and(
              eq(hostAllocations.organizationId, organizationId),
              eq(hostAllocations.hostId, hostId),
              eq(hostAllocations.status, "active"),
            ),
          )
          .limit(1);
        if (!existingAlloc) {
          throw new ControlPlaneError(
            "HOST_POLICY_DENIED",
            "This organization is not allowed to place sites on the selected server.",
            {
              details: [
                {
                  field: "hostId",
                  message: "This organization is not allowed to place sites on the selected server.",
                  reason: "placement_not_allowed",
                },
              ],
            },
          );
        }
      }

      const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
      if (!host) {
        throw new ControlPlaneError("NOT_FOUND", "The selected server was not found.", {
          details: [
            { field: "hostId", message: "The selected server was not found.", reason: "host_not_found" },
          ],
        });
      }
      if (host.enrollmentStatus !== "enrolled") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server is not enrolled and cannot host sites.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server is not enrolled and cannot host sites.",
                reason: "host_not_enrolled",
              },
            ],
          },
        );
      }
      if (host.status !== "ready") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server is not ready for site placement.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server is not ready for site placement.",
                reason: "host_not_ready",
              },
            ],
          },
        );
      }
      if (!host.nodeRoles.includes("worker")) {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server does not have the worker role and cannot host sites.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server does not have the worker role and cannot host sites.",
                reason: "host_not_worker",
              },
            ],
          },
        );
      }
      if (
        host.transportMode === "remote-outbound" &&
        this.nodeRouter &&
        !this.nodeRouter.isTunnelConnected(host.id, "docker-executor")
      ) {
        throw nodeTunnelOfflineError();
      }

      return { kind: "target_host", hostId: host.id, field: "hostId" };
    }

    if (nodePoolId !== undefined) {
      const pool = await findNodePoolById(db, nodePoolId);
      if (placementAccess !== "admin") {
        const poolAlloc = pool ? await findPoolAllocation(db, organizationId, nodePoolId) : null;
        const allowed =
          pool !== null &&
          pool.status === "active" &&
          (pool.dedicatedOrganizationId === organizationId ||
            (poolAlloc !== null && poolAlloc.status === "active"));
        if (!allowed) {
          throw new ControlPlaneError(
            "HOST_POLICY_DENIED",
            "This organization is not allowed to place sites on the selected pool.",
            {
              details: [
                {
                  field: "nodePoolId",
                  message: "This organization is not allowed to place sites on the selected pool.",
                  reason: "placement_not_allowed",
                },
              ],
            },
          );
        }
      }

      if (!pool) {
        throw new ControlPlaneError("NOT_FOUND", "The selected node pool was not found.", {
          details: [
            {
              field: "nodePoolId",
              message: "The selected node pool was not found.",
              reason: "node_pool_not_found",
            },
          ],
        });
      }
      if (pool.status !== "active") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected node pool is not active for site placement.",
          {
            details: [
              {
                field: "nodePoolId",
                message: "The selected node pool is not active for site placement.",
                reason: "pool_not_active",
              },
            ],
          },
        );
      }
      if (
        pool.isolationPolicy === "dedicated" &&
        organizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== organizationId
      ) {
        throw new ControlPlaneError(
          "DEDICATED_HOST_OCCUPIED",
          "The selected dedicated node pool is already assigned to another organization.",
          {
            details: [
              {
                field: "nodePoolId",
                message: "The selected dedicated node pool is already assigned to another organization.",
                reason: "dedicated_host_occupied",
              },
            ],
          },
        );
      }

      const candidates = await listPoolCandidateNodes(db, pool.id);
      let eligibleCandidates = candidates;
      if (pool.isolationPolicy === "dedicated" && organizationId !== PLATFORM_OPS_ORG_ID) {
        const occupiedHostIds = await listOccupiedDedicatedHostIds(db, organizationId);
        eligibleCandidates = eligibleCandidates.filter((c) => !occupiedHostIds.has(c.hostId));
      }
      if (eligibleCandidates.length > 0 && this.nodeRouter) {
        const hostRows = await db
          .select({ id: hosts.id, transportMode: hosts.transportMode })
          .from(hosts)
          .where(inArray(hosts.id, eligibleCandidates.map((c) => c.hostId)));
        const transportByHost = new Map(hostRows.map((h) => [h.id, h.transportMode]));
        eligibleCandidates = eligibleCandidates.filter(
          (c) =>
            transportByHost.get(c.hostId) !== "remote-outbound" ||
            this.nodeRouter!.isTunnelConnected(c.hostId, "docker-executor"),
        );
      }

      const scheduleResult = scheduleWorkloadReplicas({
        poolIsolationPolicy: pool.isolationPolicy,
        nodes: eligibleCandidates,
        request: {
          replicas: 1,
          perReplicaCpuMilli: requestedCpuMilli,
          perReplicaMemoryBytes: requestedMemoryBytes,
          perReplicaStorageBytes: 0,
          requireDistinctFaultDomains: false,
          requireDistinctNodes: false,
        },
      });
      if (!scheduleResult.scheduled || scheduleResult.placements.length === 0) {
        const reasonMsg =
          scheduleResult.reason ?? "No eligible worker server available in this node pool.";
        throw new ControlPlaneError("HOST_POLICY_DENIED", reasonMsg, {
          details: [
            {
              field: "nodePoolId",
              message: reasonMsg,
              reason: "pool_no_eligible_hosts",
            },
          ],
        });
      }

      return {
        kind: "target_host",
        hostId: scheduleResult.placements[0]!.hostId,
        field: "nodePoolId",
      };
    }

    const [allocation] = await db
      .select()
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.organizationId, organizationId),
          eq(hostAllocations.status, "active"),
        ),
      )
      .orderBy(asc(hostAllocations.createdAt), asc(hostAllocations.id))
      .limit(1);
    if (!allocation) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        "This account has no server to host the site yet.",
      );
    }
    return { kind: "existing_allocation", allocation };
  }

  async #assertTargetOrgAdmittedOnHost(
    tx: HostingPanelDatabase,
    siteHost: { readonly hostId: string; readonly transportMode: "local-uds" | "remote-outbound" },
    toOrganizationId: string,
  ): Promise<void> {
    const { hostId } = siteHost;
    const [existingOnHost] = await tx
      .select({ id: hostAllocations.id })
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.organizationId, toOrganizationId),
          eq(hostAllocations.hostId, hostId),
          eq(hostAllocations.status, "active"),
        ),
      )
      .limit(1);
    if (existingOnHost) return;

    // On the single local Docker daemon (local-uds), reuse an existing local-uds allocation if the target org already holds one.
    // Never cross-rebind remote-outbound hosts or across distinct physical nodes.
    if (siteHost.transportMode === "local-uds") {
      const [localUdsAlloc] = await tx
        .select({ id: hostAllocations.id })
        .from(hostAllocations)
        .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
        .where(
          and(
            eq(hostAllocations.organizationId, toOrganizationId),
            eq(hostAllocations.status, "active"),
            eq(hosts.transportMode, "local-uds"),
          ),
        )
        .orderBy(asc(hostAllocations.createdAt), asc(hostAllocations.id))
        .limit(1);
      if (localUdsAlloc) return;
    }

    const [hostRow] = await tx.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!hostRow) {
      throw new ControlPlaneError("NOT_FOUND", "The selected server was not found.", {
        details: [
          { field: "hostId", message: "The selected server was not found.", reason: "host_not_found" },
        ],
      });
    }
    if (hostRow.enrollmentStatus === "revoked") {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
        {
          details: [
            {
              field: "hostId",
              message: "The selected server's enrollment has been revoked and cannot accept allocations.",
              reason: "host_revoked",
            },
          ],
        },
      );
    }
    if (hostRow.enrollmentStatus !== "enrolled") {
      throw new ControlPlaneError(
        "HOST_POLICY_DENIED",
        "The selected server is not enrolled and cannot accept allocations.",
        {
          details: [
            {
              field: "hostId",
              message: "The selected server is not enrolled and cannot accept allocations.",
              reason: "host_not_enrolled",
            },
          ],
        },
      );
    }

    const existing = await tx
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.hostId, hostId));
    const pool = hostRow.nodePoolId
      ? (await tx.select().from(nodePools).where(eq(nodePools.id, hostRow.nodePoolId)).limit(1))[0] ??
        null
      : null;

    const denyAdmission = (code: ErrorCode, message: string): never => {
      const reason =
        code === "DEDICATED_HOST_OCCUPIED"
          ? "dedicated_host_occupied"
          : code === "SHARED_MODE_GATED"
            ? "shared_mode_gated"
            : hostRow.status !== "ready"
              ? "host_not_ready"
              : "host_policy_denied";
      const safeMessage =
        code === "DEDICATED_HOST_OCCUPIED"
          ? "The selected dedicated server is already occupied by another organization."
          : hostRow.status !== "ready"
            ? "The selected server is not ready for site placement."
            : message;
      throw new ControlPlaneError(code, safeMessage, {
        details: [{ field: "hostId", message: safeMessage, reason }],
      });
    };

    if (pool) {
      if (pool.status !== "active") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected node pool is not active for site placement.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected node pool is not active for site placement.",
                reason: "pool_not_active",
              },
            ],
          },
        );
      }
      if (pool.isolationPolicy === "shared") {
        if (hostRow.status !== "ready") {
          denyAdmission("HOST_POLICY_DENIED", "The selected server is not ready for site placement.");
        }
        if (!isSnapshotSharedReady(hostRow.sharedReadinessSnapshot)) {
          denyAdmission(
            "SHARED_MODE_GATED",
            "The selected server in the shared pool is not shared-ready.",
          );
        }
        return;
      }
      if (
        toOrganizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== toOrganizationId
      ) {
        throw new ControlPlaneError(
          "DEDICATED_HOST_OCCUPIED",
          "The selected dedicated node pool is already assigned to another organization.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected dedicated node pool is already assigned to another organization.",
                reason: "dedicated_host_occupied",
              },
            ],
          },
        );
      }
      const admission = evaluateHostAllocationAdmission(
        hostRow,
        toOrganizationId,
        existing,
        "dedicated",
      );
      if (!admission.admitted) {
        denyAdmission(admission.errorCode ?? "HOST_POLICY_DENIED", admission.reason);
      }
      return;
    }

    const admission = evaluateHostAllocationAdmission(
      hostRow,
      toOrganizationId,
      existing,
      hostRow.hostingMode,
    );
    if (!admission.admitted) {
      denyAdmission(admission.errorCode ?? "HOST_POLICY_DENIED", admission.reason);
    }
  }

  async #loadSite(siteId: string, organizationId: string) {
    const [site] = await this.dbClient.db
      .select()
      .from(sites)
      .where(
        and(eq(sites.id, siteId), eq(sites.organizationId, organizationId)),
      )
      .limit(1);
    if (!site) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        "Requested organization or resource was not found.",
      );
    }
    return site;
  }
}
