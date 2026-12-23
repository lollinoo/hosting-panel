import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_IMAGE_ALLOWLIST,
  APP_STACK_HEALTH_STALE_AFTER_MS,
  APP_STACK_REVISION_KINDS,
  APP_STACK_SECRET_ENV_LIMITS,
  StoredAppTemplateSpecSchema,
  StoredStackPlanSchema,
  PLATFORM_OPS_ORG_ID,
  ApprovedStackPlanSchema,
  appFirstRunInBrowser,
  isBackupAvailable,
  appStackAllowedActions,
  appStackComponentProfile,
  appStackDisplayText,
  appStackLockKey,
  appStackPlanImageProblems,
  appStackTaskQueueKey,
  appTemplateHiddenSecretKeys,
  appTemplateInstallParameters,
  redactSensitiveString,
  resolveAppTemplateParameters,
  type AppStackComponentHealthDto,
  type AppStackComponentLogsDto,
  type AppStackDeploymentDto,
  type AppStackDetailDto,
  type AppStackOperationKind,
  type AppStackPlanDiffDto,
  type AppStackRunProfile,
  type AppStackSecretStateDto,
  type AppStackSummaryDto,
  type AppTemplateParameterEntry,
  type AppTemplateSpec,
  type ApprovedStackPlan,
  type CreateAppStackInput,
  type CursorPage,
  type DeleteAppStackInput,
  type DeployAppStackInput,
  type PermissionKey,
  type PlanAppStackInput,
  type RollbackAppStackInput,
  type SetAppStackSecretInput,
  type UpgradeAppStackInput,
} from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  APP_STACK_SECRET_VALUE_MAX_UTF8_BYTES,
  addAppStackDomainsTransactional,
  and,
  asc,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackRevisions,
  appStacks,
  appStackRecoverySources,
  deletedAppStackBackups,
  lockAppStackRecoverySource,
  readAppStackSecretFiles,
  appTemplates,
  appTemplateVersions,
  countListedAppStacks,
  createAppStackTransactional,
  enqueueAppStackOperationTransactional,
  ensureSiteHostAllocationTransactional,
  eq,
  findAppStackAllocation,
  findNodePoolById,
  findPoolAllocation,
  getAppStack,
  getAppStackDeployment,
  getAppStackLockHolder,
  getAppStackPrimaryDomain,
  getAppStackRevision,
  getAppTemplateVersion,
  getPublishedAppTemplateVersion,
  getInstallableAppTemplateVersion,
  hostAllocations,
  hosts,
  inArray,
  insertGeneratedAppStackSecrets,
  isNull,
  listAppStackComponents,
  listAppStackDeployments,
  listAppStackDomains,
  listAppStackParameters,
  listAppStackRevisions,
  listAppStacks,
  listAppStackSecretMetadata,
  listAppStackVolumes,
  listOccupiedDedicatedHostIds,
  listPoolCandidateNodes,
  newAppEntityId,
  operations,
  operationSteps,
  or,
  setAppStackSecretTransactional,
  SiteHostAllocationError,
  sql,
  type AppStackRevisionRow,
  type AppStackSecretMetadata,
  type AppStackRow,
  type AppStackWriteResult,
  type AppTemplateRow,
  type AppTemplateVersionRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { verifyAppStackPlanHash } from "@hosting-panel/hosting-domain";
import {
  appTemplateEnvironmentSecretKeys,
  appTemplateUsesPlatformValues,
  scheduleWorkloadReplicas,
  validateAppTemplateSource,
  type AppTemplateValidationOptions,
} from "@hosting-panel/policy-engine";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { ControlPlaneError, type PaginationParams } from "../common/control-plane.error.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { LogReadGate } from "../sites/log-read-gate.js";
import { appSecretsToGenerate, generateAppSecretValues, type AppSecretToGenerate } from "./app-secret-generate.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import {
  carryOverParameters,
  compileRevision,
  domainTargetsMissing,
  entriesOf,
  keptCustomerSecrets,
  parameterValuesOf,
  pathTargetsMissing,
  revisionFromPlan,
  onlyPrivateValuesDiffer,
  sameEntries,
  secretVersionsOf,
  validatedSpec,
} from "./app-stack-compile.js";
import { addressWayBack } from "./app-stack-address-values.js";
import { diffAppStackPlans } from "./app-stack-diff.js";
import { appStackDeploymentDto, appStackDetailDto, appStackSummaryDto, assignedAddressDetails } from "./app-stack-dto.js";
import { isDatabaseCategory } from "./app-stack-links-applier.js";
import { addressRemovingInTheWay, customerIssuesError, mapAppStackError, planChanged } from "./app-stack-errors.js";
import { readAppStackComponentLogs } from "./app-stack-logs.js";
import { shownComponentHealth } from "./app-stack-runtime-policy.js";

export interface AppStackRequestContext {
  readonly organizationId: string;
  readonly userId: string;
  /** "" for routes that queue nothing. */
  readonly idempotencyKey: string;
  readonly audit: (
    tx: DatabaseExecutor,
    event: {
      readonly action: string;
      readonly targetType: "app_stack" | "app_stack_link";
      readonly targetId: string;
      readonly details: Record<string, unknown>;
    },
  ) => Promise<void>;
}

type Paged<T> = { data: T[]; total: number; page: CursorPage };
/** What deploy, upgrade or rollback would install, after its preflight. */
type Candidate = {
  readonly version: AppTemplateVersionRow;
  readonly plan: ApprovedStackPlan;
  readonly revision: NewAppStackRevision;
  readonly entries: readonly AppTemplateParameterEntry[];
  readonly newRevision: boolean;
  /** Generated secrets this revision is the first to need (ADR-0036): its plan pins their version 1, stored when it is queued. */
  readonly generate?: readonly AppSecretToGenerate[];
  /** Required private values the customer types that this upgrade is the first to need: the plan pins their version 1,
   *  and the upgrade request must carry them (issue #89). */
  readonly ask?: readonly { readonly key: string; readonly label: string }[];
  /** Upgrade: the keys the stack had a stored value of when the candidate was read. */
  readonly stored?: ReadonlySet<string>;
  /** Deploy: the plan differs from the desired one only in its private values, so the installed version is kept (#299). */
  readonly privateValuesOnly?: boolean;
  /**
   * The primary address the plan was compiled with (null: the application had none), read again when the plan is queued
   * (issue #366). Absent: the plan holds no address, so none is compared (`addressOf`).
   */
  readonly host?: string | null;
};
/** A private value given with an upgrade; it reaches only app_stack_secrets. */
type TypedSecret = { readonly parameterKey: string; readonly value: string };
const EMPTY_PAGE: CursorPage = { nextCursor: null, hasMore: false };
const ACTIONS: Readonly<Record<AppStackOperationKind, string>> = {
  "stack.deploy": APP_AUDIT_ACTIONS.stackDeploy,
  "stack.start": APP_AUDIT_ACTIONS.stackStart,
  "stack.stop": APP_AUDIT_ACTIONS.stackStop,
  "stack.restart": APP_AUDIT_ACTIONS.stackRestart,
  "stack.upgrade": APP_AUDIT_ACTIONS.stackUpgrade,
  "stack.rollback": APP_AUDIT_ACTIONS.stackRollback,
  "stack.delete": APP_AUDIT_ACTIONS.stackDelete,
  "stack.recreate_component": APP_AUDIT_ACTIONS.stackRecreateComponent,
};

const damaged = (message: string) => new ControlPlaneError("INTERNAL_ERROR", message);
function refusal(field: string, reason: string, message: string): ControlPlaneError {
  return appRefusal("VALIDATION_ERROR", message, { field, message, reason });
}
/** The host to compare when the plan is queued: only a plan that holds the address depends on it (issue #366). */
const addressOf = (compiled: { readonly platformEnvironment: readonly unknown[] }, host: string | null): string | null | undefined =>
  compiled.platformEnvironment.length > 0 ? host : undefined;
function assertReviewed(candidate: Candidate, planHash: string): void {
  if (candidate.plan.planHash !== planHash) throw planChanged();
}
/** A draft (no revision yet) is never upgraded: it reaches the current version by being installed again. */
const draftOutdated = () =>
  refusal(
    "templateVersionId",
    "STACK_TEMPLATE_UNPUBLISHED",
    "This version can no longer be installed. Remove this draft and install the application again: a draft has no data, so nothing is lost.",
  );
/** A private value the customer writes (not one the platform generates, `customer: false`). */
const isCustomerSecret = (spec: AppTemplateSpec, key: string): boolean => spec.parameters.some((p) => p.key === key && p.type === "secret" && p.customer);
/** The checks of a private value the customer types: on the private values route and in an upgrade. */
function assertCustomerSecret(spec: AppTemplateSpec, entry: TypedSecret, fields: { readonly key: string; readonly value: string }): void {
  // A secret the customer may not replace (generated, `customer: false`) answers like a key that does not exist.
  if (!isCustomerSecret(spec, entry.parameterKey)) {
    throw refusal(fields.key, "STACK_PARAMETER_INVALID", "This setting is not a secret of this application.");
  }
  // A value the application reads from its environment is bounded, so no expanded variable outgrows the executor's limit;
  // any other value by what the store keeps, checked here so the refusal names the field instead of failing the write.
  // The detail names the bound, so a page states a number of characters only for the first.
  const limit = appTemplateEnvironmentSecretKeys(spec).has(entry.parameterKey) ? "environment" : "store";
  const maxBytes = limit === "environment" ? APP_STACK_SECRET_ENV_LIMITS.secretBytes : APP_STACK_SECRET_VALUE_MAX_UTF8_BYTES;
  if (Buffer.byteLength(entry.value, "utf8") > maxBytes) {
    const message = `This value is too long for this application: at most ${String(maxBytes)} bytes.`;
    throw appRefusal("VALIDATION_ERROR", message, { field: fields.value, message, reason: "value_too_long", limit });
  }
}
/** The private values a review of an upgrade asks for when the application has none: required, typed by the customer. */
function requiredCustomerSecrets(spec: AppTemplateSpec): { readonly key: string; readonly label: string }[] {
  return appTemplateInstallParameters(spec.parameters).flatMap((p) => (p.type === "secret" && p.required ? [{ key: p.key, label: p.label }] : []));
}
function statusLocked(status: string): ControlPlaneError {
  const message = `This action is not possible while the application is ${status}.`;
  return appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: status }, false);
}

function mapSiteHostAllocationError(err: unknown, field: "hostId" | "nodePoolId" = "hostId"): unknown {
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

type ResolvedAppStackPlacement =
  | {
      readonly kind: "existing_allocation";
      readonly allocation: { readonly id: string; readonly hostId: string };
    }
  | {
      readonly kind: "target_host";
      readonly hostId: string;
      readonly field: "hostId" | "nodePoolId";
      readonly nodePoolId?: string | null;
      readonly poolAllocationId?: string | null;
    };

/** How many answers of today's template check are kept, one per template version looked at: the oldest goes when it is full. */
const TEMPLATE_CHECKS_KEPT = 500;

/** Customer application stacks (ADR-0035): validation and compile before the request transaction, never Docker in it. */
@Injectable()
export class AppStacksService {
  /**
   * Whether today's template check accepts a template version, by version id. A stored version never changes (the trigger of
   * migration 0025) and the validation options are fixed for the life of the process, so one answer is kept for each.
   */
  readonly #templateChecks = new Map<string, boolean>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) private readonly validation: AppTemplateValidationOptions,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(LogReadGate) private readonly logReads: LogReadGate,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  public async require(organizationId: string, stackId: string): Promise<AppStackRow> {
    const stack = await getAppStack(this.dbClient.db, { organizationId, stackId });
    if (!stack) throw appNotFound();
    return stack;
  }

  /** A recovery install starts privately, with public parameters and pinned secrets from the backed-up revision. */
  public async installDeletedBackup(
    ctx: AppStackRequestContext,
    backupId: string,
    input: { name: string; templateVersionId: string },
    mayRecover: (stackId: string) => boolean,
  ): Promise<AppStackWriteResult> {
    if (!isBackupAvailable(this.config.runtimeBackend)) throw appNotFound();
    const [source] = await deletedAppStackBackups(this.dbClient.db, ctx.organizationId, { backupId });
    if (!source || !mayRecover(source.backup.stackId)) throw appNotFound();
    if (source.revision.templateVersionId !== input.templateVersionId) {
      throw refusal("templateVersionId", "version_mismatch", "Choose the exact version used by this backup.");
    }
    const plan = ApprovedStackPlanSchema.safeParse(source.revision.plan);
    if (!plan.success || !verifyAppStackPlanHash(plan.data)) throw damaged("The stored revision is damaged.");
    return this.create(ctx, { ...input, parameters: source.revision.parameters, deploy: true, domains: [] }, { recovery: source });
  }

  public async create(
    ctx: AppStackRequestContext,
    input: CreateAppStackInput,
    options?: {
      readonly placementAccess?: "admin" | "customer";
      readonly recovery?: Awaited<ReturnType<typeof deletedAppStackBackups>>[number];
    },
  ): Promise<AppStackWriteResult> {
    const { organizationId } = ctx;
    const placementAccess = options?.placementAccess ?? "customer";
    const db = this.dbClient.db;
    const recovery = options?.recovery;
    const body = recovery ? { ...input, sourceBackupId: recovery.backup.id } : input;
    const requestHash = canonicalRequestHash({ route: APP_AUDIT_ACTIONS.stackCreate, organizationId, stackId: null, body });
    // A retry goes straight to the repository's replay or conflict (it reads only the key and the hash): the preflight
    // may now refuse what it accepted then.
    const [prior] = await db
      .select({ stackId: appStacks.id, hostAllocationId: appStacks.hostAllocationId })
      .from(appStacks)
      .where(and(eq(appStacks.organizationId, organizationId), eq(appStacks.idempotencyKey, ctx.idempotencyKey)))
      .limit(1);
    if (prior) {
      return this.#write((tx) =>
        createAppStackTransactional(tx, {
          ...prior,
          organizationId,
          templateVersionId: input.templateVersionId,
          name: input.name,
          createdBy: ctx.userId,
          idempotencyKey: ctx.idempotencyKey,
          requestHash,
          deploy: null,
          parameters: [],
          componentKeys: [],
        }),
      );
    }
    if (input.hostId !== undefined && input.nodePoolId !== undefined) {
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
    const explicitPlacement = input.hostId !== undefined || input.nodePoolId !== undefined;
    let defaultAllocation: { readonly id: string; readonly hostId: string } | null = null;
    if (!explicitPlacement) {
      defaultAllocation = await findAppStackAllocation(db, organizationId, recovery?.hostAllocationId);
      if (!defaultAllocation) {
        const message = "Applications need a dedicated server. Ask your administrator.";
        throw appRefusal("NOT_SUPPORTED", message, { message, reason: "STACK_UNSUPPORTED_FEATURE" });
      }
    }
    const recoveryLink = recovery ? { recoveryBackupId: recovery.backup.id } : {};
    const published = await getInstallableAppTemplateVersion(db, {
      organizationId, templateVersionId: input.templateVersionId, ...recoveryLink, lock: false,
    });
    if (!published) {
      throw refusal("templateVersionId", "STACK_TEMPLATE_UNPUBLISHED", "This version can no longer be installed. Choose the current version.");
    }
    const { source } = published.version;
    const spec = validatedSpec(source, this.validation);
    // The setup of this application is open to whoever arrives first: its address is added after the install, behind a
    // password, and a password is not part of this body (#51).
    if (input.domains.length > 0 && appFirstRunInBrowser(published.template.id)) {
      throw refusal(
        "domains",
        "address_after_install",
        "This application takes its web address after it is installed, behind a password. Install it without an address.",
      );
    }
    input.domains.forEach((d, i) => {
      if (!spec.ingress.some((route) => route.service === d.componentKey && route.port === d.port)) {
        throw refusal(`domains.${String(i)}.componentKey`, "unknown_ingress", "This web address cannot point at that part of the application.");
      }
    });

    const placement: ResolvedAppStackPlacement = explicitPlacement
      ? await this.#resolvePlacement({
          organizationId,
          hostId: input.hostId,
          nodePoolId: input.nodePoolId,
          placementAccess,
          spec,
        })
      : { kind: "existing_allocation", allocation: defaultAllocation! };

    const stackId = newAppEntityId("stk");
    // The secrets the template asks the platform to generate get their version 1 with the stack, draft or not.
    const generate = recovery ? [] : appSecretsToGenerate(spec, new Map());
    const buildRevision = (hostAllocationId: string): NewAppStackRevision =>
      compileRevision(
        {
          source,
          parameters: input.parameters,
          secretVersions: new Map((recovery?.pinned ?? generate).map(({ parameterKey }) => [parameterKey, 1])),
          ids: {
            stackId,
            organizationId,
            hostAllocationId,
            templateVersionId: input.templateVersionId,
            revisionId: newAppEntityId("srev"),
          },
          // The address the application is installed with, when it comes with one: the first of the request is the primary
          // address (ADR-0037 R14). Without one, a template that reads its address gets the empty string until it has one.
          platform: { applicationHost: input.domains[0]?.hostname ?? null },
        },
        this.validation,
      ).revision;

    let precompiledRevision: NewAppStackRevision | null = null;
    if (!input.deploy) {
      const resolved = resolveAppTemplateParameters(spec, input.parameters);
      if (!resolved.ok) throw customerIssuesError(resolved.issues);
    } else if (placement.kind === "existing_allocation") {
      precompiledRevision = buildRevision(placement.allocation.id);
    }

    return this.#write(async (tx) => {
      let allocationId: string;
      let resolvedPoolAllocationId =
        placement.kind === "target_host" ? placement.poolAllocationId : undefined;
      if (placement.kind === "existing_allocation") {
        allocationId = placement.allocation.id;
      } else {
        const ensured = await ensureSiteHostAllocationTransactional(tx, {
          hostId: placement.hostId,
          organizationId,
          actorId: ctx.userId,
          requireWorkerRole: true,
          requireExistingAllocation: placementAccess !== "admin" && input.hostId !== undefined,
        }).catch((err: unknown) => {
          throw mapSiteHostAllocationError(err, placement.field);
        });
        allocationId = ensured.allocation.id;

        if (placement.nodePoolId !== undefined && placement.nodePoolId !== null) {
          if (ensured.host.nodePoolId !== placement.nodePoolId) {
            const reasonMsg = "No eligible worker server available in this node pool.";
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
          const pool = await findNodePoolById(tx, placement.nodePoolId);
          if (!pool || pool.status !== "active") {
            const msg = "The selected node pool is not active for application placement.";
            throw new ControlPlaneError("HOST_POLICY_DENIED", msg, {
              details: [
                {
                  field: "nodePoolId",
                  message: msg,
                  reason: "pool_not_active",
                },
              ],
            });
          }
          const poolAlloc = await findPoolAllocation(tx, organizationId, pool.id);
          const activePoolAlloc = poolAlloc !== null && poolAlloc.status === "active" ? poolAlloc : null;
          if (
            placementAccess !== "admin" &&
            pool.dedicatedOrganizationId !== organizationId &&
            activePoolAlloc === null
          ) {
            const msg = "This organization is not allowed to place applications on the selected pool.";
            throw new ControlPlaneError("HOST_POLICY_DENIED", msg, {
              details: [
                {
                  field: "nodePoolId",
                  message: msg,
                  reason: "placement_not_allowed",
                },
              ],
            });
          }
          resolvedPoolAllocationId = activePoolAlloc?.id ?? null;
        }
      }

      const revision = input.deploy ? (precompiledRevision ?? buildRevision(allocationId)) : null;
      const common = {
        ...recoveryLink,
        stackId,
        organizationId,
        hostAllocationId: allocationId,
        ...(placement.kind === "target_host" && placement.nodePoolId !== undefined ? { nodePoolId: placement.nodePoolId } : {}),
        ...(resolvedPoolAllocationId !== undefined ? { poolAllocationId: resolvedPoolAllocationId } : {}),
        templateVersionId: input.templateVersionId,
        name: input.name,
        createdBy: ctx.userId,
        idempotencyKey: ctx.idempotencyKey,
        requestHash,
      };

      const r = await createAppStackTransactional(
        tx,
        revision
          ? { ...common, deploy: revision }
          : { ...common, deploy: null, parameters: parameterValuesOf(input.parameters), componentKeys: spec.services.map((s) => s.key) },
      );
      if (r.idempotentReplay) return r;
      if (recovery) {
        const sourceId = recovery.backup.stackId;
        if (!(await lockAppStackRecoverySource(tx, sourceId)) || (await getAppStackLockHolder(tx, sourceId))) {
          throw new ControlPlaneError("RESOURCE_LOCKED", "The source application is busy.", { retryable: true });
        }
        const [current] = await deletedAppStackBackups(tx, organizationId, { backupId: recovery.backup.id });
        if (!current || current.revision.id !== recovery.revision.id || current.backup.stackId !== sourceId) throw appNotFound();
        const masterKey = this.config.secretsMasterKey;
        const values = await readAppStackSecretFiles(tx, { stackId: sourceId, organizationId, masterKey, refs: current.pinned });
        for (const generated of [true, false]) {
          const entries = values.flatMap(({ parameterKey, content }, index) =>
            current.pinned[index]?.generated === generated ? [{ parameterKey, value: content }] : [],
          );
          await insertGeneratedAppStackSecrets(tx, { organizationId, stackId, masterKey, generated, values: entries });
        }
        await tx.insert(appStackRecoverySources).values({ stackId, backupId: current.backup.id });
      }
      const generated = await this.#storeGenerated(tx, { organizationId, stackId }, generate);
      if (input.domains.length > 0) {
        const entries = input.domains.map((d) => ({
          hostname: d.hostname,
          componentKey: d.componentKey,
          internalPort: d.port,
          compression: d.compression,
        }));
        for (const row of await addAppStackDomainsTransactional(tx, { organizationId, stackId, entries })) {
          await ctx.audit(tx, {
            action: APP_AUDIT_ACTIONS.domainAssign,
            targetType: "app_stack",
            targetId: stackId,
            details: assignedAddressDetails(row),
          });
        }
      }
      await ctx.audit(tx, {
        action: APP_AUDIT_ACTIONS.stackCreate,
        targetType: "app_stack",
        targetId: stackId,
        details: {
          ...(recovery ? { sourceBackupId: recovery.backup.id, sourceStackId: recovery.backup.stackId } : {}),
          templateVersionId: r.stack.templateVersionId,
          revisionId: r.revision?.id ?? null,
          operationId: r.operation?.id ?? null,
          status: r.stack.status,
          ...(generated.length > 0 ? { generatedParameterKeys: generated } : {}),
        },
      });
      return r;
    });
  }

  /** The ids of the organisation's live applications: what the list asks the permission engine about (issue #215). */
  public async liveIds(organizationId: string): Promise<{ id: string }[]> {
    return this.dbClient.db
      .select({ id: appStacks.id })
      .from(appStacks)
      .where(and(eq(appStacks.organizationId, organizationId), isNull(appStacks.deletedAt)));
  }

  /**
   * `refused`: the applications the caller is denied `app.read` on. They are not in the rows, the total or the paging, and a
   * cursor naming one is an unknown cursor (an empty page). The customer's limit counts them all (`countLiveAppStacks`).
   */
  public async list(organizationId: string, page: PaginationParams, refused: readonly string[]): Promise<Paged<AppStackSummaryDto>> {
    const db = this.dbClient.db;
    const total = await countListedAppStacks(db, { organizationId, excludeIds: refused });
    const after =
      page.cursor === undefined ? undefined : refused.includes(page.cursor) ? null : await getAppStack(db, { organizationId, stackId: page.cursor });
    if (after === null) return { data: [], total, page: EMPTY_PAGE };
    const rows = await listAppStacks(db, { organizationId, limit: page.limit + 1, after, excludeIds: refused });
    const kept = rows.slice(0, page.limit);
    if (kept.length === 0) return { data: [], total, page: EMPTY_PAGE };
    const stackIds = kept.map((s) => s.id);
    // What runs: the status follows its plan, as the detail does, and where it is not the desired revision the list names
    // that version too. One query for the page, at most one revision per application of it.
    const appliedIds = kept.flatMap((s) => (s.appliedRevisionId === null ? [] : [s.appliedRevisionId]));
    const applied =
      appliedIds.length === 0
        ? []
        : await db
            .select({
              id: appStackRevisions.id,
              revisionNumber: appStackRevisions.revisionNumber,
              templateVersionId: appStackRevisions.templateVersionId,
              plan: appStackRevisions.plan,
            })
            .from(appStackRevisions)
            .where(and(eq(appStackRevisions.organizationId, organizationId), inArray(appStackRevisions.id, appliedIds)));
    const installedIds = new Set(kept.flatMap((s) => (s.appliedRevisionId !== null && s.appliedRevisionId !== s.desiredRevisionId ? [s.appliedRevisionId] : [])));
    const [templates, versions, components, domains] = await Promise.all([
      db
        .select({ id: appTemplates.id, name: appTemplates.name })
        .from(appTemplates)
        .where(inArray(appTemplates.id, [...new Set(kept.map((s) => s.templateId))])),
      db
        .select({ id: appTemplateVersions.id, versionNumber: appTemplateVersions.versionNumber })
        .from(appTemplateVersions)
        .where(inArray(appTemplateVersions.id, [...new Set([...kept.map((s) => s.templateVersionId), ...applied.filter((r) => installedIds.has(r.id)).map((r) => r.templateVersionId)])])),
      db
        .select()
        .from(appStackComponents)
        .where(and(eq(appStackComponents.organizationId, organizationId), inArray(appStackComponents.stackId, stackIds))),
      db
        .select()
        .from(appStackDomains)
        // An address being removed is no usable address (issue #112).
        .where(
          and(
            eq(appStackDomains.organizationId, organizationId),
            inArray(appStackDomains.stackId, stackIds),
            isNull(appStackDomains.removalRequestedAt),
          ),
        ),
    ]);
    const names = new Map(templates.map((t) => [t.id, t.name]));
    const numbers = new Map(versions.map((v) => [v.id, v.versionNumber]));
    const appliedById = new Map(applied.map((r) => [r.id, r]));
    const now = new Date();
    const data = kept.map((stack) => {
      const running = stack.appliedRevisionId === null ? undefined : appliedById.get(stack.appliedRevisionId);
      // A plan that cannot be read shows the stored status; the list never fails for one application. It reads the stored
      // plan, as the page does, only to show the status: nothing here reaches the executor (issue #247).
      const plan = running === undefined ? null : StoredStackPlanSchema.safeParse(running.plan);
      return appStackSummaryDto({
        stack,
        templateName: names.get(stack.templateId) ?? "",
        templateVersionNumber: numbers.get(stack.templateVersionId) ?? 1,
        installed:
          running && installedIds.has(running.id)
            ? { revisionNumber: running.revisionNumber, templateVersionNumber: numbers.get(running.templateVersionId) ?? 1 }
            : null,
        appliedPlan: plan?.success ? plan.data : null,
        components: components.filter((c) => c.stackId === stack.id),
        domains: domains.filter((d) => d.stackId === stack.id),
        now,
      });
    });
    const hasMore = rows.length > page.limit;
    return { data, total, page: { nextCursor: hasMore ? kept[kept.length - 1]!.id : null, hasMore } };
  }

  /** `may`: whether the caller holds a permission, as the routes' guard decides; the actions on offer are the caller's. */
  public async detail(stack: AppStackRow, may: (permission: PermissionKey) => boolean): Promise<AppStackDetailDto> {
    const db = this.dbClient.db;
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const version = await this.#version(stack);
    const [template] = await db.select().from(appTemplates).where(eq(appTemplates.id, stack.templateId));
    if (!template) throw damaged("The stored application is damaged.");
    const declared = new Set(this.#displaySpec(version).parameters.map((p) => p.key));
    const [desired, components, volumes, domains, parameters, secrets, revisions, [active], holder, ran] = await Promise.all([
      this.#desired(stack),
      listAppStackComponents(db, scope),
      listAppStackVolumes(db, scope),
      listAppStackDomains(db, scope),
      listAppStackParameters(db, scope),
      listAppStackSecretMetadata(db, scope),
      listAppStackRevisions(db, scope),
      // Whoever holds the lock: the nightly clean-up of its backups runs for the platform (ADR-0038 K7). A run of a task
      // that waits for its lane holds a lock of its own; an operation under the application's lock ("stack:<id>" sorts
      // first) is the one shown.
      db
        .select({ id: operations.id, organizationId: operations.organizationId, kind: operations.kind })
        .from(operations)
        .where(
          and(
            inArray(operations.lockKey, [appStackLockKey(stack.id), appStackTaskQueueKey(stack.id)]),
            inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
          ),
        )
        .orderBy(asc(operations.lockKey))
        .limit(1),
      // What the enqueue reads: only an operation under "stack:<id>" refuses an action; a task run waiting in its lane does not.
      getAppStackLockHolder(db, stack.id),
      // Revisions that ran: a deploy, an upgrade or a rollback of them succeeded, or failed after its health step succeeded
      // (only the routes were refused, and that revision was applied).
      db
        .selectDistinct({ revisionId: appStackDeployments.revisionId })
        .from(appStackDeployments)
        .innerJoin(operations, eq(operations.id, appStackDeployments.operationId))
        .leftJoin(operationSteps, and(eq(operationSteps.operationId, operations.id), eq(operationSteps.key, "health")))
        .where(
          and(
            eq(appStackDeployments.organizationId, stack.organizationId),
            eq(appStackDeployments.stackId, stack.id),
            or(eq(appStackDeployments.status, "succeeded"), eq(operationSteps.status, "succeeded")),
            inArray(operations.kind, [...APP_STACK_REVISION_KINDS]),
          ),
        ),
    ]);
    // The server administrator's download of a backup is queued in the customer's organisation (it holds the application's
    // lock there) but is not the customer's operation: it has no progress to follow and no result to read (issue #61).
    const ofPlatform =
      active !== undefined && (active.organizationId === PLATFORM_OPS_ORG_ID ? active.kind === "stack.prune" : active.kind === "stack.download");
    const own = active?.organizationId === stack.organizationId && active.kind !== "stack.download" ? active : undefined;
    // Of work of the platform the customer learns the kind of work, never the operation.
    const platformWork = ofPlatform ? "backups_cleanup" : null;
    const latest = await this.#offered(stack, template, version);
    // The way back is an earlier revision that ran (never an attempt that failed) and whose plan is not the current one.
    // It must also be one the way back accepts: today's whole rule (a plan stored with the mark of a platform feature is
    // refused as `revision_unusable`) and today's allowlist, read as #rollbackCandidate reads them, so the button is never
    // one that the review refuses (issue #246); and a template version today's checks accept (issue #271). It is the newest
    // that passes all of them.
    const ranIds = new Set(ran.map((d) => d.revisionId));
    const restorable = (plan: unknown): boolean => {
      const parsed = ApprovedStackPlanSchema.safeParse(plan);
      return parsed.success && appStackPlanImageProblems(parsed.data, this.validation.allowlist ?? APP_IMAGE_ALLOWLIST).length === 0;
    };
    let previous: AppStackRevisionRow | undefined;
    let previousVersion: AppTemplateVersionRow | null = null;
    if (desired) {
      for (const r of revisions) {
        if (r.revisionNumber >= desired.revision.revisionNumber || r.planHash === desired.revision.planHash || !ranIds.has(r.id) || !restorable(r.plan)) {
          continue;
        }
        // A version this process already refused is skipped without a read, so the reads stay at most one per version.
        if (this.#templateChecks.get(r.templateVersionId) === false) continue;
        const candidate = await this.#version(stack, r.templateVersionId);
        if (!this.#templateAccepts(candidate)) continue;
        previous = r;
        previousVersion = candidate;
        break;
      }
    }
    // What runs is the applied revision: after a change that failed once create had started, not the desired one.
    const applied = stack.appliedRevisionId !== stack.desiredRevisionId ? revisions.find((r) => r.id === stack.appliedRevisionId) : undefined;
    const installed = applied
      ? { revisionNumber: applied.revisionNumber, templateVersionNumber: (await this.#version(stack, applied.templateVersionId)).versionNumber }
      : null;
    return appStackDetailDto({
      stack,
      templateName: template.name,
      templateVersionNumber: version.versionNumber,
      spec: this.#displaySpec(version),
      desired,
      appliedPlan: await this.#appliedPlan(stack, desired),
      components,
      volumes,
      domains,
      parameters,
      secrets,
      activeOperationId: own?.id ?? null,
      // Read with the lock as it is now: a second later it may be taken, and the request then answers 409.
      allowedActions: appStackAllowedActions(stack.status, holder !== null, may),
      installed,
      platformWork,
      isDatabase: isDatabaseCategory(template.category),
      // The two permissions the page's buttons need beyond the lifecycle ones, asked as the routes' guards ask them.
      can: { update: may("app.update"), control: may("app.control") },
      upgrade: latest ? { templateVersionId: latest.id, versionNumber: latest.versionNumber } : null,
      // The kept values of the offered version are listed only when the route would accept them: its source, checked as today.
      // Only an application that stores a key its installed version lacks pays for the check (the source is at most 64 KiB).
      upgradeSpec: latest && secrets.some((m) => !declared.has(m.parameterKey)) ? this.#offeredSpec(latest) : null,
      rollback:
        previous && previousVersion
          ? { revisionId: previous.id, revisionNumber: previous.revisionNumber, templateVersionNumber: previousVersion.versionNumber }
          : null,
      now: new Date(),
    });
  }

  /** Diff and preflight of a deploy, upgrade (another version) or rollback (a revision), without any write or lock. */
  public async plan(stack: AppStackRow, input: PlanAppStackInput): Promise<AppStackPlanDiffDto> {
    const candidate =
      input.revisionId !== undefined
        ? await this.#rollbackCandidate(stack, input.revisionId)
        : input.templateVersionId !== undefined && input.templateVersionId !== stack.templateVersionId
          ? await this.#upgradeCandidate(stack, input.templateVersionId, input.parameters)
          : await this.#deployCandidate(stack, input.parameters);
    if (candidate.newRevision) await this.#assertDomainTargets(stack, candidate.plan);
    const desired = await this.#desired(stack);
    const fromVersion = desired ? await this.#version(stack, desired.revision.templateVersionId) : null;
    const hidden = new Set(
      [candidate.version, ...(fromVersion ? [fromVersion] : [])].flatMap((version) => [
        ...appTemplateHiddenSecretKeys(this.#displaySpec(version).parameters),
      ]),
    );
    const labels = (version: AppTemplateVersionRow) => new Map(this.#displaySpec(version).parameters.map((p) => [p.key, p.label]));
    return {
      planHash: candidate.plan.planHash,
      fromRevisionId: desired?.revision.id ?? null,
      fromVersionNumber: fromVersion?.versionNumber ?? null,
      toTemplateVersionId: candidate.version.id,
      toVersionNumber: candidate.version.versionNumber,
      newRevision: candidate.newRevision,
      ...diffAppStackPlans({
        from: desired?.plan ?? null,
        to: candidate.plan,
        fromParameters: desired?.revision.parameters ?? [],
        toParameters: candidate.entries,
        hidden,
        fromLabels: fromVersion ? labels(fromVersion) : undefined,
        toLabels: labels(candidate.version),
      }),
      newSecrets: (candidate.ask ?? []).map(({ key, label }) => ({ key, label })),
    };
  }

  /** "Make it match the current inputs": a new revision only when the plan or the given parameters changed. */
  public async deploy(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    input: DeployAppStackInput,
    options: { readonly draftOnly?: boolean } = {},
  ): Promise<AppStackWriteResult> {
    if (await this.#keyUsed(ctx)) return this.#enqueue(ctx, stack, "stack.deploy", input, null);
    if (options.draftOnly && stack.status !== "draft") throw statusLocked(stack.status);
    const candidate = await this.#deployCandidate(stack, input.parameters);
    if (candidate.newRevision) await this.#assertDomainTargets(stack, candidate.plan);
    return this.#enqueue(
      ctx,
      stack,
      "stack.deploy",
      input,
      candidate.newRevision ? candidate.revision : null,
      false,
      [],
      [],
      candidate.privateValuesOnly,
      undefined,
      candidate.host,
    );
  }

  public act(ctx: AppStackRequestContext, stack: AppStackRow, kind: "stack.start" | "stack.stop" | "stack.restart"): Promise<AppStackWriteResult> {
    return this.#enqueue(ctx, stack, kind, {}, null);
  }

  /** To the newer default version of the same template, as reviewed: `planHash` is the one the plan route returned. */
  public async upgrade(ctx: AppStackRequestContext, stack: AppStackRow, input: UpgradeAppStackInput): Promise<AppStackWriteResult> {
    // The request hash covers the keys of the private values, never a value: the same key with other values replays.
    const hashed = { ...input, secrets: input.secrets?.map((s) => s.parameterKey).sort() };
    // The upgrade a retry replays has already moved the stack to that version, so the preflight would refuse it as not newer.
    if (await this.#keyUsed(ctx)) return this.#enqueue(ctx, stack, "stack.upgrade", hashed, null);
    const candidate = await this.#upgradeCandidate(stack, input.templateVersionId, input.parameters);
    assertReviewed(candidate, input.planHash);
    const typed = this.#askedValues(candidate, input.secrets ?? []);
    await this.#assertDomainTargets(stack, candidate.plan);
    return this.#enqueue(ctx, stack, "stack.upgrade", hashed, candidate.revision, false, candidate.generate, typed, false, undefined, candidate.host);
  }

  /** A new revision with the plan and public parameters of an earlier one; volumes and their data are left as they are. */
  public async rollback(ctx: AppStackRequestContext, stack: AppStackRow, input: RollbackAppStackInput): Promise<AppStackWriteResult> {
    const candidate = await this.#rollbackCandidate(stack, input.revisionId);
    assertReviewed(candidate, input.planHash);
    await this.#assertDomainTargets(stack, candidate.plan);
    return this.#enqueue(ctx, stack, "stack.rollback", input, candidate.revision, false, [], [], false, undefined, candidate.host);
  }

  public async remove(ctx: AppStackRequestContext, stack: AppStackRow, input: DeleteAppStackInput): Promise<AppStackWriteResult> {
    if (input.confirmName !== stack.name) throw refusal("confirmName", "confirmation_mismatch", "Type the name of the application to confirm.");
    return this.#enqueue(ctx, stack, "stack.delete", input, null, input.destroyData);
  }

  /**
   * An administrator's, never the customer's (ADR-0041): the container of one standard component of what runs is created
   * again from its own image, and its dependants restart. The stored plan is read as the runtime reads it, so a component
   * the page names is one the operation finds.
   */
  public async recreateComponent(ctx: AppStackRequestContext, stack: AppStackRow, componentKey: string): Promise<AppStackWriteResult> {
    const plan = await this.#appliedPlan(stack, await this.#desired(stack));
    const component = plan?.components.find((c) => c.key === componentKey);
    if (!component) throw appNotFound();
    // A strict component has a read-only root: a new container would free nothing.
    if (appStackComponentProfile(component) !== "standard") {
      const message = "Only a part of the application that can write to its own files can be recreated.";
      throw appRefusal("NOT_SUPPORTED", message, { field: "componentKey", message, reason: "component_strict" });
    }
    return this.#enqueue(ctx, stack, "stack.recreate_component", { componentKey }, null, false, [], [], false, componentKey);
  }

  /** The run profile of each component of what runs; "strict" for a component with no applied plan, which nothing recreates. */
  public async runProfiles(stack: AppStackRow): Promise<ReadonlyMap<string, AppStackRunProfile>> {
    const plan = await this.#appliedPlan(stack, await this.#desired(stack));
    return new Map((plan?.components ?? []).map((c) => [c.key, appStackComponentProfile(c)]));
  }

  public async deployments(stack: AppStackRow, page: PaginationParams): Promise<Paged<AppStackDeploymentDto>> {
    const db = this.dbClient.db;
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const [counted] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(appStackDeployments)
      .where(and(eq(appStackDeployments.organizationId, stack.organizationId), eq(appStackDeployments.stackId, stack.id)));
    const total = counted?.n ?? 0;
    let after: { startedAt: Date; id: string } | undefined;
    if (page.cursor !== undefined) {
      const cursor = await getAppStackDeployment(db, { organizationId: stack.organizationId, deploymentId: page.cursor });
      if (!cursor || cursor.stackId !== stack.id) return { data: [], total, page: EMPTY_PAGE };
      after = { startedAt: cursor.startedAt, id: cursor.id };
    }
    const rows = await listAppStackDeployments(db, { ...scope, limit: page.limit + 1, after });
    const kept = rows.slice(0, page.limit);
    if (kept.length === 0) return { data: [], total, page: EMPTY_PAGE };
    const kinds = new Map(
      (
        await db
          .select({ id: operations.id, kind: operations.kind })
          .from(operations)
          .where(and(eq(operations.organizationId, stack.organizationId), inArray(operations.id, kept.map((d) => d.operationId))))
      ).map((op) => [op.id, op.kind as AppStackOperationKind]),
    );
    const numbers = new Map((await listAppStackRevisions(db, scope)).map((r) => [r.id, r.revisionNumber]));
    const data = kept.flatMap((row) => {
      const kind = kinds.get(row.operationId);
      return kind ? [appStackDeploymentDto(row, kind, row.revisionId === null ? null : (numbers.get(row.revisionId) ?? null))] : [];
    });
    const hasMore = rows.length > page.limit;
    return { data, total, page: { nextCursor: hasMore ? kept[kept.length - 1]!.id : null, hasMore } };
  }

  public async logs(stack: AppStackRow, componentKey: string, tail: number): Promise<AppStackComponentLogsDto> {
    const lines = await readAppStackComponentLogs(
      {
        db: this.dbClient.db,
        executor: this.executor,
        config: this.config,
        gate: this.logReads,
        ...(this.nodeRouter ? { nodeRouter: this.nodeRouter } : {}),
      },
      { organizationId: stack.organizationId, stackId: stack.id, componentKey, tail },
    );
    // Clean first, then mask: a direction or control character inside a token must not split what the masking matches.
    return {
      componentKey,
      lines: lines.map((l) => ({ at: l.at ?? null, stream: l.stream, text: redactSensitiveString(appStackDisplayText(l.text)) })),
    };
  }

  /** The last stored observation; no executor call (the runtime records observations). */
  public async health(stack: AppStackRow, componentKey: string): Promise<AppStackComponentHealthDto> {
    const desired = await this.#desired(stack);
    const probes = desired
      ? desired.plan.components.map((c) => ({ key: c.key, healthcheck: c.healthcheck }))
      : this.#displaySpec(await this.#version(stack)).services;
    const probe = probes.find((c) => c.key === componentKey);
    if (!probe) throw appNotFound();
    const row = (await listAppStackComponents(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id })).find(
      (c) => c.componentKey === componentKey,
    );
    const now = new Date();
    const observedAt = row?.healthObservedAt ?? null;
    return {
      componentKey,
      health: shownComponentHealth(stack.status, row?.health ?? "unknown", observedAt, now),
      observedAt: observedAt?.toISOString() ?? null,
      stale: observedAt === null || now.getTime() - observedAt.getTime() > APP_STACK_HEALTH_STALE_AFTER_MS,
      source: probe.healthcheck?.kind ?? "running_state",
    };
  }

  /** Write-only: a new immutable version, used from the next deploy. The value reaches only app_stack_secrets. */
  public async setSecret(ctx: AppStackRequestContext, stack: AppStackRow, input: SetAppStackSecretInput): Promise<AppStackSecretStateDto> {
    if (stack.status === "deleting" || stack.status === "delete_failed") throw statusLocked(stack.status);
    const installed = await this.#version(stack);
    const spec = validatedSpec(installed.source, this.validation);
    // A value an upgrade taken back left is replaced under the rule of the version that will use it (issue #193).
    const keptFor = isCustomerSecret(spec, input.parameterKey) ? null : await this.#keptSpec(stack, installed, spec, input.parameterKey);
    assertCustomerSecret(keptFor ?? spec, input, { key: "parameterKey", value: "value" });
    const meta = await this.#write(async (tx) => {
      const stored = await setAppStackSecretTransactional(tx, {
        organizationId: stack.organizationId,
        stackId: stack.id,
        parameterKey: input.parameterKey,
        value: input.value,
        masterKey: this.config.secretsMasterKey,
      });
      await ctx.audit(tx, {
        action: APP_AUDIT_ACTIONS.secretRotate,
        targetType: "app_stack",
        targetId: stack.id,
        details: { parameterKey: stored.parameterKey, version: stored.version },
      });
      return stored;
    });
    return { key: meta.parameterKey, isSet: true, version: meta.version, setAt: meta.rotatedAt.toISOString() };
  }

  #enqueue(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    kind: AppStackOperationKind,
    body: unknown,
    revision: NewAppStackRevision | null,
    destroyData = false,
    generate: readonly AppSecretToGenerate[] = [],
    typed: readonly TypedSecret[] = [],
    privateValuesOnly = false,
    componentKey?: string,
    host?: string | null,
  ): Promise<AppStackWriteResult> {
    const action = ACTIONS[kind];
    const requestHash = canonicalRequestHash({ route: action, organizationId: ctx.organizationId, stackId: stack.id, body });
    return this.#write(async (tx) => {
      const r = await enqueueAppStackOperationTransactional(tx, {
        organizationId: ctx.organizationId,
        stackId: stack.id,
        kind,
        requestedByUserId: ctx.userId,
        idempotencyKey: ctx.idempotencyKey,
        requestHash,
        revision,
        destroyData,
        privateValuesOnly,
        ...(componentKey === undefined ? {} : { componentKey }),
        ...(host === undefined ? {} : { applicationHost: host }),
      });
      if (!r.idempotentReplay) {
        // After the queue accepted the request: a locked or replayed one stores nothing.
        const scope = { organizationId: ctx.organizationId, stackId: stack.id };
        for (const set of await this.#storeTyped(tx, scope, typed)) {
          await ctx.audit(tx, {
            action: APP_AUDIT_ACTIONS.secretRotate,
            targetType: "app_stack",
            targetId: stack.id,
            details: { parameterKey: set.parameterKey, version: set.version },
          });
        }
        const generated = await this.#storeGenerated(tx, scope, generate);
        await ctx.audit(tx, {
          action,
          targetType: "app_stack",
          targetId: stack.id,
          details: {
            operationId: r.operation?.id ?? null,
            deploymentId: r.deployment?.id ?? null,
            revisionId: r.revision?.id ?? null,
            templateVersionId: r.stack.templateVersionId,
            status: r.stack.status,
            ...(kind === "stack.delete" ? { destroyData } : {}),
            ...(componentKey === undefined ? {} : { componentKey }),
            ...(generated.length > 0 ? { generatedParameterKeys: generated } : {}),
          },
        });
      }
      return r;
    });
  }

  async #deployCandidate(stack: AppStackRow, parameters: DeployAppStackInput["parameters"]): Promise<Candidate> {
    const db = this.dbClient.db;
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const version = await this.#version(stack);
    const stored = entriesOf(await listAppStackParameters(db, scope));
    const host = await this.#applicationHost(stack);
    const c = compileRevision(
      {
        source: version.source,
        parameters: parameters ?? stored,
        // What the application stores is not given now: a setting with the shape of a key still deploys (issue #456).
        held: stored,
        secretVersions: secretVersionsOf(await listAppStackSecretMetadata(db, scope)),
        ids: this.#ids(stack, stack.templateVersionId),
        platform: { applicationHost: host },
      },
      this.validation,
    );
    const desired = await this.#desired(stack);
    const publicChanged = parameters !== undefined && !sameEntries(c.entries, stored);
    const newRevision = desired === null || desired.revision.planHash !== c.plan.planHash || publicChanged;
    // A replaced private value is the one change that never depends on the catalog (ADR-0035 AP5, issue #299): the plan
    // equals the desired one but for its private values, checked from the two plans, never from the request. The
    // application's own address is no choice of the customer either: it follows the primary address, so a plan that moves
    // only that is as independent of the catalog (a deploy that follows a change of the address of an unpublished version).
    const privateValuesOnly = newRevision && desired !== null && !publicChanged && onlyPrivateValuesDiffer(desired.plan, c.plan, c.platformEnvironment);
    if (
      newRevision &&
      !privateValuesOnly &&
      !(await getPublishedAppTemplateVersion(db, { templateVersionId: stack.templateVersionId, lock: false }))
    ) {
      throw desired === null
        ? draftOutdated()
        : refusal("templateVersionId", "STACK_TEMPLATE_UNPUBLISHED", "Install the current version with an upgrade first.");
    }
    return { version, ...c, newRevision, privateValuesOnly, host: addressOf(c, host) };
  }

  async #upgradeCandidate(
    stack: AppStackRow,
    templateVersionId: string,
    parameters: UpgradeAppStackInput["parameters"],
  ): Promise<Candidate> {
    const db = this.dbClient.db;
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const version = await getAppTemplateVersion(db, { templateId: stack.templateId, versionId: templateVersionId });
    if (!version) throw refusal("templateVersionId", "unknown_version", "Choose a version of this application.");
    if (version.versionNumber <= (await this.#version(stack)).versionNumber) {
      throw refusal("templateVersionId", "not_newer", "Choose a newer version.");
    }
    if (!(await getPublishedAppTemplateVersion(db, { templateVersionId: version.id, lock: false }))) {
      throw refusal("templateVersionId", "STACK_TEMPLATE_UNPUBLISHED", "This version can no longer be installed. Choose the current version.");
    }
    if (stack.desiredRevisionId === null) throw draftOutdated();
    const spec = validatedSpec(version.source, this.validation);
    const secretVersions = secretVersionsOf(await listAppStackSecretMetadata(db, scope));
    // Taken before the map below gains what this upgrade adds.
    const stored = new Set(secretVersions.keys());
    // A generated secret this version brings and the stack never had: version 1, stored when the upgrade is queued.
    const generate = appSecretsToGenerate(spec, secretVersions);
    // A required private value the customer types and the stack never had: version 1, carried by the upgrade request.
    // An optional one is set after the upgrade, among the private values, so that the reviewed plan stays the same.
    const ask = requiredCustomerSecrets(spec).filter((s) => !secretVersions.has(s.key));
    for (const { parameterKey } of generate) secretVersions.set(parameterKey, 1);
    for (const { key } of ask) secretVersions.set(key, 1);
    const host = await this.#applicationHost(stack);
    const storedParameters = entriesOf(await listAppStackParameters(db, scope));
    const c = compileRevision(
      {
        source: version.source,
        parameters: parameters ?? carryOverParameters(spec, storedParameters),
        // What the application stores is not given now: a setting with the shape of a key still upgrades (issue #456).
        held: storedParameters,
        secretVersions,
        ids: this.#ids(stack, version.id),
        platform: { applicationHost: host },
      },
      this.validation,
    );
    return { version, ...c, newRevision: true, generate, ask, stored, host: addressOf(c, host) };
  }

  /** What an upgrade request carries must be exactly the private values its plan asks for, each under the route's rules. */
  #askedValues(candidate: Candidate, given: readonly TypedSecret[]): TypedSecret[] {
    const ask = candidate.ask ?? [];
    if (given.length === 0 && ask.length === 0) return [];
    const spec = validatedSpec(candidate.version.source, this.validation);
    const required = new Set(requiredCustomerSecrets(spec).map((s) => s.key));
    for (const entry of given) {
      const field = `secrets.${entry.parameterKey}`;
      assertCustomerSecret(spec, entry, { key: field, value: field });
      // A required value the application has now was asked for by an older review (an upgrade taken back keeps its
      // value): the plan hash is the same, but the review the caller confirmed is stale and is reviewed again. No
      // review asks for any other value, so a new review would not change the answer below.
      if (required.has(entry.parameterKey) && candidate.stored?.has(entry.parameterKey)) throw planChanged();
      // An optional value is set among the private values of the application instead.
      if (!ask.some((s) => s.key === entry.parameterKey)) {
        throw refusal(field, "secret_not_needed", "This update does not need this value: set it among the private values of the application.");
      }
    }
    const missing = ask.filter((s) => !given.some((entry) => entry.parameterKey === s.key));
    if (missing.length > 0) {
      const message = "Type every private value this version needs.";
      throw new ControlPlaneError("VALIDATION_ERROR", message, {
        details: missing.map((s) => ({ field: `secrets.${s.key}`, message, reason: "STACK_SECRET_MISSING" })),
      });
    }
    return [...given];
  }

  /** Today's checks must still accept the earlier revision (spec §10.3); its plan is reused under a new revision id. */
  async #rollbackCandidate(stack: AppStackRow, revisionId: string): Promise<Candidate> {
    const revision = await getAppStackRevision(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id, revisionId });
    if (!revision) throw refusal("revisionId", "unknown_revision", "Choose an earlier version of this application.");
    if (revision.id === stack.desiredRevisionId) throw refusal("revisionId", "already_current", "This is the current version.");
    const version = await this.#version(stack, revision.templateVersionId);
    const spec = validatedSpec(version.source, this.validation);
    // The stored reading tells a damaged revision from one that today's rule refuses (issue #135, ADR-0041): a way back
    // runs the plan, so a revision that holds the mark of a platform feature is named as unusable, not reported as damaged.
    const old = StoredStackPlanSchema.safeParse(revision.plan);
    if (!old.success || !verifyAppStackPlanHash(old.data)) throw damaged("The stored revision is damaged.");
    if (!ApprovedStackPlanSchema.safeParse(revision.plan).success) {
      throw refusal("revisionId", "revision_unusable", "That version holds a setting that is no longer allowed, so it cannot be restored.");
    }
    if (appStackPlanImageProblems(old.data, this.validation.allowlist ?? APP_IMAGE_ALLOWLIST).length > 0) {
      throw refusal("revisionId", "STACK_IMAGE_NOT_ALLOWED", "A component of that revision uses software that is no longer allowed.");
    }
    // A plan of a template that reads the address of the application holds the address of its own time, which may be gone
    // (removed, and free for another organisation to take): it is built as the address deploy builds it, with today's primary.
    if (appTemplateUsesPlatformValues(spec)) {
      const host = await this.#applicationHost(stack);
      const compiled = addressWayBack(this.validation, { source: version.source, old: old.data, parameters: revision.parameters, host });
      return { version, plan: compiled.plan, revision: compiled.revision, entries: compiled.entries, newRevision: true, host: addressOf(compiled, host) };
    }
    const plan = { ...old.data, revisionId: newAppEntityId("srev") };
    return { version, plan, revision: revisionFromPlan(plan, revision.parameters), entries: revision.parameters, newRevision: true };
  }

  /** The same answer as the enqueue transaction gives for the same rows (app-stacks-repository.ts). */
  async #assertDomainTargets(stack: AppStackRow, plan: ApprovedStackPlan): Promise<void> {
    const every = await listAppStackDomains(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id, includeRemoving: true });
    const live = every.filter((d) => d.removalRequestedAt === null);
    if (domainTargetsMissing(live, plan.ingress).length > 0) {
      throw refusal("domains", "domain_target_removed", "A web address still points at a part this version removes. Remove the address first.");
    }
    // A path rule to a removed part would stop routing unseen, and every later save of its options would be refused.
    if (pathTargetsMissing(live, plan.ingress).length > 0) {
      throw refusal("domains", "path_target_removed", "A path of a web address still points at a part this version removes. Remove the path first.");
    }
    // Issue #112: only addresses being removed are in the way, and their rows go once their route is withdrawn.
    if (domainTargetsMissing(every, plan.ingress).length > 0 || pathTargetsMissing(every, plan.ingress).length > 0) throw addressRemovingInTheWay();
  }

  async #keyUsed(ctx: AppStackRequestContext): Promise<boolean> {
    const [prior] = await this.dbClient.db
      .select({ id: operations.id })
      .from(operations)
      .where(and(eq(operations.organizationId, ctx.organizationId), eq(operations.idempotencyKey, ctx.idempotencyKey)))
      .limit(1);
    return prior !== undefined;
  }

  /** What a template reads as HP_APP_HOST: the primary address of the stack as it is now, whatever its DNS or certificate state. */
  async #applicationHost(stack: AppStackRow): Promise<string | null> {
    return (await getAppStackPrimaryDomain(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id }))?.hostname ?? null;
  }

  #ids(stack: AppStackRow, templateVersionId: string) {
    return {
      stackId: stack.id,
      organizationId: stack.organizationId,
      hostAllocationId: stack.hostAllocationId,
      templateVersionId,
      revisionId: newAppEntityId("srev"),
    };
  }

  /** Fresh values for `wanted`, stored as version 1 in the caller's transaction; the parameter keys it stored, sorted. */
  async #storeGenerated(
    tx: DatabaseExecutor,
    scope: { readonly organizationId: string; readonly stackId: string },
    wanted: readonly AppSecretToGenerate[],
  ): Promise<string[]> {
    if (wanted.length === 0) return [];
    const stored = await insertGeneratedAppStackSecrets(tx, {
      ...scope,
      masterKey: this.config.secretsMasterKey,
      values: generateAppSecretValues(wanted),
      generated: true,
    });
    return stored.map((row) => row.parameterKey).sort();
  }

  /**
   * The private values an upgrade carries, as version 1 in the caller's transaction (issue #89). Like generated values
   * they are exempt from the hourly limit when stored (one such row per key in the stack's life); unlike them they are
   * the customer's own, so they count in the customer's rolling hour afterwards, like every value the customer sets.
   */
  async #storeTyped(
    tx: DatabaseExecutor,
    scope: { readonly organizationId: string; readonly stackId: string },
    typed: readonly TypedSecret[],
  ): Promise<AppStackSecretMetadata[]> {
    if (typed.length === 0) return [];
    const stored = await insertGeneratedAppStackSecrets(tx, {
      ...scope,
      masterKey: this.config.secretsMasterKey,
      values: typed,
      generated: false,
    });
    // A value stored meanwhile (by an upgrade taken back since the review): the review no longer asks for it.
    if (stored.length !== typed.length) throw planChanged();
    return stored;
  }

  #write<T>(work: (tx: HostingPanelDatabase) => Promise<T>): Promise<T> {
    return guardedApp(mapAppStackError, () => this.dbClient.db.transaction((tx) => work(tx as unknown as HostingPanelDatabase)));
  }

  async #version(stack: AppStackRow, versionId = stack.templateVersionId): Promise<AppTemplateVersionRow> {
    const version = await getAppTemplateVersion(this.dbClient.db, { templateId: stack.templateId, versionId });
    if (!version) throw damaged("The stored application is damaged.");
    return version;
  }

  /**
   * Today's template check on the source of a version, run once for each version (`#templateChecks`); never throws. Only the
   * page asks it, to offer a way back the review will accept: a request (`#rollbackCandidate`) always runs the check itself.
   */
  #templateAccepts(version: AppTemplateVersionRow): boolean {
    const kept = this.#templateChecks.get(version.id);
    if (kept !== undefined) return kept;
    const accepted = validateAppTemplateSource(version.source, this.validation).ok;
    if (this.#templateChecks.size >= TEMPLATE_CHECKS_KEPT) this.#templateChecks.delete(this.#templateChecks.keys().next().value!);
    this.#templateChecks.set(version.id, accepted);
    return accepted;
  }

  /** The version the page offers as the upgrade: the default of an enabled template, newer than the installed one; none for a draft. */
  async #offered(stack: AppStackRow, template: AppTemplateRow, installed: AppTemplateVersionRow): Promise<AppTemplateVersionRow | null> {
    const { defaultVersionId } = template;
    if (
      stack.desiredRevisionId === null ||
      !template.enabled ||
      template.archivedAt !== null ||
      defaultVersionId === null ||
      defaultVersionId === stack.templateVersionId
    ) {
      return null;
    }
    const latest = await getAppTemplateVersion(this.dbClient.db, { templateId: template.id, versionId: defaultVersionId });
    return latest && latest.versionNumber > installed.versionNumber ? latest : null;
  }

  /**
   * The spec of the offered version when `key` is a private value the application keeps for it (keptCustomerSecrets), else
   * null: a key with no stored value, a generated one, one the offered version lacks and every other key stay refused.
   */
  async #keptSpec(stack: AppStackRow, installed: AppTemplateVersionRow, spec: AppTemplateSpec, key: string): Promise<AppTemplateSpec | null> {
    const db = this.dbClient.db;
    const [template] = await db.select().from(appTemplates).where(eq(appTemplates.id, stack.templateId));
    if (!template) throw damaged("The stored application is damaged.");
    const offered = await this.#offered(stack, template, installed);
    if (!offered) return null;
    const offeredSpec = this.#offeredSpec(offered);
    if (!offeredSpec) return null;
    const stored = new Set((await listAppStackSecretMetadata(db, { organizationId: stack.organizationId, stackId: stack.id })).map((m) => m.parameterKey));
    return keptCustomerSecrets(spec, offeredSpec, stored).some((p) => p.key === key) ? offeredSpec : null;
  }

  /**
   * The spec of an offered version as the secrets route reads it, for the route and for the page alike: its source checked as
   * today, null when it no longer passes (such a version cannot be upgraded to, so no key is kept for it).
   */
  #offeredSpec(offered: AppTemplateVersionRow): AppTemplateSpec | null {
    const checked = validateAppTemplateSource(offered.source, this.validation);
    return checked.ok ? checked.spec : null;
  }

  /**
   * Display figures and labels only (H10): every use re-validates the source instead. Read with the stored reading of
   * a default and a task command (ADR-0036 §8.4): a version stored before the address rule grew still shows.
   */
  #displaySpec(version: AppTemplateVersionRow): AppTemplateSpec {
    const parsed = StoredAppTemplateSpecSchema.safeParse(version.compiledSchema);
    if (!parsed.success) throw damaged("The stored application is damaged.");
    return parsed.data;
  }

  /**
   * The plan of the current revision, read with the stored reading (issue #135, ADR-0041): it is shown (the page, the
   * health) or compared with a new one (the preview, the check of a deploy for a new revision), never run, so an
   * application whose stored plan holds the mark of a platform feature still opens and can be redeployed with a new
   * value. A start, a restart and a way back read the plan with today's whole rule (the runtime, `#rollbackCandidate`).
   */
  async #desired(stack: AppStackRow): Promise<{ revision: AppStackRevisionRow; plan: ApprovedStackPlan } | null> {
    if (stack.desiredRevisionId === null) return null;
    const revision = await getAppStackRevision(this.dbClient.db, {
      organizationId: stack.organizationId,
      stackId: stack.id,
      revisionId: stack.desiredRevisionId,
    });
    const plan = revision ? StoredStackPlanSchema.safeParse(revision.plan) : null;
    if (!revision || !plan?.success) throw damaged("The stored revision is damaged.");
    return { revision, plan: plan.data };
  }

  async #resolvePlacement(input: {
    readonly organizationId: string;
    readonly hostId: string | undefined;
    readonly nodePoolId: string | undefined;
    readonly placementAccess: "admin" | "customer";
    readonly spec: AppTemplateSpec;
  }): Promise<Extract<ResolvedAppStackPlacement, { readonly kind: "target_host" }>> {
    const { organizationId, hostId, nodePoolId, placementAccess, spec } = input;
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
            "This organization is not allowed to place applications on the selected server.",
            {
              details: [
                {
                  field: "hostId",
                  message: "This organization is not allowed to place applications on the selected server.",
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
      if (host.enrollmentStatus === "revoked") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server's enrollment has been revoked and cannot host applications.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server's enrollment has been revoked and cannot host applications.",
                reason: "host_revoked",
              },
            ],
          },
        );
      }
      if (host.enrollmentStatus !== "enrolled") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server is not enrolled and cannot host applications.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server is not enrolled and cannot host applications.",
                reason: "host_not_enrolled",
              },
            ],
          },
        );
      }
      if (host.status !== "ready") {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server is not ready for application placement.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server is not ready for application placement.",
                reason: "host_not_ready",
              },
            ],
          },
        );
      }
      if (!host.nodeRoles.includes("worker")) {
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "The selected server does not have the worker role and cannot host applications.",
          {
            details: [
              {
                field: "hostId",
                message: "The selected server does not have the worker role and cannot host applications.",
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
      const poolAlloc = pool ? await findPoolAllocation(db, organizationId, nodePoolId) : null;
      if (placementAccess !== "admin") {
        const allowed =
          pool !== null &&
          pool.status === "active" &&
          (pool.dedicatedOrganizationId === organizationId ||
            (poolAlloc !== null && poolAlloc.status === "active"));
        if (!allowed) {
          throw new ControlPlaneError(
            "HOST_POLICY_DENIED",
            "This organization is not allowed to place applications on the selected pool.",
            {
              details: [
                {
                  field: "nodePoolId",
                  message: "This organization is not allowed to place applications on the selected pool.",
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
          "The selected node pool is not active for application placement.",
          {
            details: [
              {
                field: "nodePoolId",
                message: "The selected node pool is not active for application placement.",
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

      const summedCpu = spec.services.reduce((sum, service) => sum + service.limits.cpuMilli, 0);
      const requestedCpuMilli = Math.max(1, summedCpu);
      const summedMemoryBig = spec.services.reduce((sum, service) => sum + BigInt(service.limits.memoryBytes), 0n);
      const requestedMemoryBytes = Math.max(
        1,
        summedMemoryBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(summedMemoryBig) : Number.MAX_SAFE_INTEGER,
      );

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
        nodePoolId: pool.id,
        poolAllocationId: poolAlloc !== null && poolAlloc.status === "active" ? poolAlloc.id : null,
      };
    }

    throw new ControlPlaneError("VALIDATION_ERROR", "Missing explicit placement target.");
  }

  /** The plan of the revision that runs, whose routes are published (ADR-0037); null when none was applied. */
  async #appliedPlan(stack: AppStackRow, desired: { revision: AppStackRevisionRow; plan: ApprovedStackPlan } | null): Promise<ApprovedStackPlan | null> {
    if (stack.appliedRevisionId === null) return null;
    if (desired?.revision.id === stack.appliedRevisionId) return desired.plan;
    const revision = await getAppStackRevision(this.dbClient.db, {
      organizationId: stack.organizationId,
      stackId: stack.id,
      revisionId: stack.appliedRevisionId,
    });
    const plan = revision ? StoredStackPlanSchema.safeParse(revision.plan) : null;
    if (!plan?.success) throw damaged("The stored revision is damaged.");
    return plan.data;
  }
}
