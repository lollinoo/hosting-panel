// Application stacks (ADR-0035): create, enqueue a lifecycle operation, deployments, revisions and boot repair.
// Lock order of every stack writer: organizations row FOR NO KEY UPDATE → app_templates row FOR SHARE → app_stacks row
// FOR UPDATE → resource_quotas row FOR UPDATE → tls_publish_state → hostname advisory lock (0025 triggers).

import { createHash, randomUUID } from "node:crypto";
import {
  APP_STACK_BUSY_STATUSES,
  APP_STACK_KEY_PATTERN,
  APP_STACK_RESOURCE_TYPE,
  APP_STACK_REVISION_KINDS,
  APP_STACK_TERMINAL_DEPLOYMENT_STATUSES,
  APP_TEMPLATE_LIMITS,
  SITE_RESTART_QUIET_MS,
  appStackEnqueueRefusal,
  appStackEnqueueTarget,
  appStackLockKey,
  appStackOperationSteps,
  canTransitionAppStack,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
  type AppIdPrefix,
  type AppStackComponentHealth,
  type AppStackDeploymentStatus,
  type AppStackOperationKind,
  type AppStackStatus,
  type AppStackVolumeStatus,
  type ErrorCode,
} from "@hosting-panel/contracts";
import { and, asc, count, desc, eq, exists, gt, inArray, isNull, lt, lte, max, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { deleteRemovedAppStackDomains, getAppStackPrimaryDomain } from "./app-stack-domains-repository.js";
import { AppStackQuotaError, chargeAppStackQuota, lockAppStackLimitUsage } from "./app-stack-limit.js";
import { getAppTemplateVersion, getPublishedAppTemplateVersion } from "./app-templates-repository.js";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  enqueueOperationTransactional,
  findAppStackHostInfo,
} from "./operations-repository.js";
import {
  appStackBackupTargets,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackLinks,
  appStackParameters,
  appStackRevisions,
  appStacks,
  appStackSecrets,
  appStackVolumes,
  operations,
} from "./schema.js";

export type AppStackRow = typeof appStacks.$inferSelect;
export type AppStackRevisionRow = typeof appStackRevisions.$inferSelect;
export type AppStackParameterRow = typeof appStackParameters.$inferSelect;
export type AppStackComponentRow = typeof appStackComponents.$inferSelect;
export type AppStackVolumeRow = typeof appStackVolumes.$inferSelect;
export type AppStackDeploymentRow = typeof appStackDeployments.$inferSelect;

export type AppStackRepositoryErrorCode =
  | "NOT_FOUND"
  | "NAME_TAKEN"
  | "TEMPLATE_UNPUBLISHED"
  | "TEMPLATE_MISMATCH"
  | "INVALID_TRANSITION"
  | "NO_REVISION"
  | "COMPONENT_IN_USE"
  | "PATH_IN_USE"
  | "ADDRESS_REMOVING"
  | "DATABASE_IN_USE"
  /** The plan was compiled with a primary address the application no longer has (issue #366): review it again. */
  | "PLAN_CHANGED";

export class AppStackRepositoryError extends Error {
  constructor(
    readonly code: AppStackRepositoryErrorCode,
    message: string,
    readonly status?: AppStackStatus,
  ) {
    super(message);
    this.name = "AppStackRepositoryError";
  }
}

export interface AppStackParameterValue {
  readonly parameterKey: string;
  readonly value: string | number | boolean;
}
export interface NewAppStackRevision {
  readonly revisionId: string;
  readonly templateVersionId: string;
  readonly plan: Readonly<Record<string, unknown>>;
  readonly planHash: string;
  readonly componentKeys: readonly string[];
  readonly volumeKeys: readonly string[];
  readonly cpuMilli: number;
  readonly memoryBytes: number;
  /** The public parameters the plan was compiled from (stored sorted as `[{ key, value }]`). */
  readonly parameters: readonly AppStackParameterValue[];
}

/** Ids are minted by the caller because the plan carries them. */
export function newAppEntityId(prefix: AppIdPrefix): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

type OperationRow = typeof operations.$inferSelect;
export interface AppStackWriteResult {
  readonly stack: AppStackRow;
  readonly revision: AppStackRevisionRow | null;
  readonly deployment: AppStackDeploymentRow | null;
  readonly operation: OperationRow | null;
  readonly idempotentReplay: boolean;
}

interface CreateAppStackCommon {
  readonly stackId: string;
  readonly organizationId: string;
  readonly hostAllocationId: string;
  readonly nodePoolId?: string | null;
  readonly poolAllocationId?: string | null;
  readonly templateVersionId: string;
  readonly name: string;
  readonly createdBy: string | null;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}
export type CreateAppStackInput = CreateAppStackCommon &
  (
    | {
        /** Revision 1, deployed at once; its parameters are the stored set. */
        readonly deploy: NewAppStackRevision;
      }
    | {
        /** Stays `draft` (secrets must be set before the first deploy). */
        readonly deploy: null;
        readonly parameters: readonly AppStackParameterValue[];
        /** The template's service keys (1..8, distinct, APP_STACK_KEY_PATTERN): one component row each, so domains can attach. */
        readonly componentKeys: readonly string[];
      }
  );

export interface EnqueueAppStackOperationInput {
  readonly organizationId: string;
  readonly stackId: string;
  readonly kind: AppStackOperationKind;
  readonly requestedByUserId: string | null;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  /** upgrade/rollback: required; deploy: optional (null = redeploy the desired revision); start/stop/restart/delete: null. */
  readonly revision: NewAppStackRevision | null;
  /**
   * stack.deploy without a revision: the observer's route refresh, which installs nothing. Its deployment names the
   * applied revision, the one whose routes it publishes, also when a newer one is desired.
   */
  readonly routesOnly?: boolean;
  /**
   * stack.deploy with a revision: its plan differs from the desired one only in its private values and in the values that
   * hold the application's own address (the caller checked the two plans), so it keeps the installed version of the
   * template, published or not, as a rollback does (ADR-0035 AP5, ADR-0036 section 8.13). Refused for any other version.
   * Ignored for the other kinds.
   */
  readonly privateValuesOnly?: boolean;
  /**
   * The primary address `revision` was compiled with (null: the application had none). It is read again under the lock of
   * the stack row and a difference is refused as PLAN_CHANGED, because the address of an application never installed is
   * changed with no lock held and no deploy queued, so the lock is where the two meet (issue #366). Left out: the plan
   * holds no address read by the caller, and nothing is compared.
   */
  readonly applicationHost?: string | null;
  /** stack.delete: sets retention_policy of every volume of the stack (true → 'destroy', false → 'retain'); ignored otherwise. */
  readonly destroyData: boolean;
  /** stack.recreate_component: the one component to replace; carried in the outbox payload, ignored for the other kinds. */
  readonly componentKey?: string;
}

interface StackScope {
  readonly organizationId: string;
  readonly stackId: string;
}

function codedError(message: string, code: ErrorCode): Error {
  return Object.assign(new Error(message), { code });
}

function hasPgError(err: unknown, code: string, name: string): boolean {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
    if (e.code === code && (e.constraint === name || (typeof e.message === "string" && e.message.includes(name)))) return true;
    current = e.cause;
  }
  return false;
}

function assertNoSecretMaterial(value: unknown, field: string): void {
  if (findPlaintextSecretKeys(value).length > 0 || findForbiddenPublicDtoKeys(value).length > 0 || findPemValues(value).length > 0) {
    throw codedError(`${field} carries secret material`, "VALIDATION_ERROR");
  }
}

const planList = (plan: Readonly<Record<string, unknown>>, field: string): readonly Record<string, unknown>[] =>
  Array.isArray(plan[field]) ? (plan[field] as Record<string, unknown>[]) : [];
const sameKeys = (items: readonly Record<string, unknown>[], keys: readonly string[]) =>
  items.length === keys.length && items.every((item, i) => item.key === keys[i]);

/** Before every revision insert: the plan names this stack and revision, and the keys are the plan's keys. */
function assertRevision(
  revision: NewAppStackRevision,
  row: { organizationId: string; stackId: string; hostAllocationId: string; templateVersionId: string },
): void {
  const { plan } = revision;
  if (
    revision.templateVersionId !== row.templateVersionId ||
    plan.stackId !== row.stackId ||
    plan.organizationId !== row.organizationId ||
    plan.hostAllocationId !== row.hostAllocationId ||
    plan.templateVersionId !== row.templateVersionId ||
    plan.revisionId !== revision.revisionId ||
    plan.planHash !== revision.planHash ||
    !sameKeys(planList(plan, "components"), revision.componentKeys) ||
    !sameKeys(planList(plan, "volumes"), revision.volumeKeys)
  ) {
    throw codedError("The revision does not match its plan.", "VALIDATION_ERROR");
  }
  assertNoSecretMaterial(plan, "plan");
  assertNoSecretMaterial(revision.parameters, "parameters");
}

const sortedParameters = (values: readonly AppStackParameterValue[]) =>
  [...values].sort((a, b) => (a.parameterKey < b.parameterKey ? -1 : a.parameterKey > b.parameterKey ? 1 : 0));

async function insertParameters(tx: DatabaseExecutor, scope: StackScope, values: readonly AppStackParameterValue[]): Promise<void> {
  assertNoSecretMaterial(values, "parameters");
  if (values.length === 0) return;
  await tx.insert(appStackParameters).values(
    values.map((p) => ({ stackId: scope.stackId, organizationId: scope.organizationId, parameterKey: p.parameterKey, publicValue: p.value })),
  );
}

async function insertRevision(
  tx: DatabaseExecutor,
  scope: StackScope,
  revision: NewAppStackRevision,
  revisionNumber: number,
): Promise<AppStackRevisionRow> {
  const [row] = await tx
    .insert(appStackRevisions)
    .values({
      id: revision.revisionId,
      stackId: scope.stackId,
      organizationId: scope.organizationId,
      revisionNumber,
      templateVersionId: revision.templateVersionId,
      plan: revision.plan,
      planHash: revision.planHash,
      parameters: sortedParameters(revision.parameters).map((p) => ({ key: p.parameterKey, value: p.value })),
      componentCount: revision.componentKeys.length,
      cpuMilli: revision.cpuMilli,
      memoryBytes: revision.memoryBytes,
    })
    .returning();
  return row!;
}

/** What a delete leaves an application in, until it is gone. */
const LEAVING_STATUSES: readonly AppStackStatus[] = ["deleting", "delete_failed", "deleted"];

/**
 * Whether a link of the database is left (ADR-0039). With `ignoreLeaving`, only one of an application that is not deleted
 * and not a `removing` one of an application being deleted: the delete marked it and the links pass detaches it, so the
 * database can go. Without it, every row counts, whatever its application: the row waits for the links pass, and the one
 * of an application whose delete has settled is gone from sight but still holds one of the eight places.
 */
async function usedByAnApplication(tx: DatabaseExecutor, providerStackId: string, options: { ignoreLeaving: boolean }): Promise<boolean> {
  const [used] = await tx
    .select({ id: appStackLinks.id })
    .from(appStackLinks)
    .innerJoin(appStacks, eq(appStacks.id, appStackLinks.consumerStackId))
    .where(
      and(
        eq(appStackLinks.providerStackId, providerStackId),
        options.ignoreLeaving
          ? and(isNull(appStacks.deletedAt), or(ne(appStackLinks.state, "removing"), notInArray(appStacks.status, [...LEAVING_STATUSES])))
          : undefined,
      ),
    )
    .limit(1);
  return used !== undefined;
}

/** Inserts the plan's new components and volumes; drops components the plan no longer has (volumes are never dropped). */
async function syncComponentsAndVolumes(
  tx: DatabaseExecutor,
  scope: StackScope,
  revision: Pick<NewAppStackRevision, "componentKeys" | "volumeKeys">,
): Promise<void> {
  const owner = { stackId: scope.stackId, organizationId: scope.organizationId };
  try {
    await tx
      .delete(appStackComponents)
      .where(and(eq(appStackComponents.stackId, scope.stackId), notInArray(appStackComponents.componentKey, [...revision.componentKeys])));
  } catch (err) {
    if (hasPgError(err, "23503", "fk_app_stack_domains_component")) {
      throw new AppStackRepositoryError("COMPONENT_IN_USE", "A web address still points at a part this version removes.");
    }
    throw err;
  }
  await tx
    .insert(appStackComponents)
    .values(revision.componentKeys.map((componentKey) => ({ ...owner, componentKey })))
    .onConflictDoNothing();
  if (revision.volumeKeys.length > 0) {
    await tx
      .insert(appStackVolumes)
      .values(revision.volumeKeys.map((volumeKey) => ({ ...owner, volumeKey })))
      .onConflictDoNothing();
  }
}

const totals = (revision: AppStackRevisionRow) => ({
  componentCount: revision.componentCount,
  cpuMilli: revision.cpuMilli,
  memoryBytes: revision.memoryBytes,
});

async function revisionOf(db: DatabaseExecutor, stackId: string, revisionId: string | null): Promise<AppStackRevisionRow | null> {
  if (revisionId === null) return null;
  const [row] = await db
    .select()
    .from(appStackRevisions)
    .where(and(eq(appStackRevisions.id, revisionId), eq(appStackRevisions.stackId, stackId)));
  return row ?? null;
}

const planKeys = (plan: Readonly<Record<string, unknown>>) => planList(plan, "components").map((c) => String(c.key));

/**
 * Takes back what enqueueing an upgrade or a rollback wrote, to the desired revision that request replaced: parameters,
 * component rows and quota (the caller writes desired_revision_id and template_version_id). Null, and nothing written,
 * when the deployment replaced no revision, when its revision is no longer the desired one, or when a web address or one
 * of its paths now targets a pair only the desired plan has. An address being removed counts (issue #112): its row still
 * references its component, and none is marked while the request runs, so one marked before targets the replaced plan.
 */
async function restoreReplacedRevision(
  db: DatabaseExecutor,
  stack: AppStackRow,
  deployment: { readonly revisionId: string | null; readonly replacedRevisionId: string | null },
  now: Date,
): Promise<AppStackRevisionRow | null> {
  if (deployment.replacedRevisionId === null || deployment.revisionId !== stack.desiredRevisionId) return null;
  const replaced = await revisionOf(db, stack.id, deployment.replacedRevisionId);
  if (!replaced) return null;
  const ingress = planList(replaced.plan, "ingress");
  const domains = await db
    .select({ componentKey: appStackDomains.componentKey, internalPort: appStackDomains.internalPort, pathRoutes: appStackDomains.pathRoutes })
    .from(appStackDomains)
    .where(eq(appStackDomains.stackId, stack.id));
  const isIngress = (componentKey: string, port: number) => ingress.some((route) => route.componentKey === componentKey && route.port === port);
  // ADR-0037: a path saved while the operation ran was checked against the desired plan only.
  if (domains.some((d) => !isIngress(d.componentKey, d.internalPort) || d.pathRoutes.some((path) => !isIngress(path.componentKey, path.port)))) {
    return null;
  }

  const scope = { organizationId: stack.organizationId, stackId: stack.id };
  await db.delete(appStackParameters).where(eq(appStackParameters.stackId, stack.id));
  await insertParameters(db, scope, replaced.parameters.map((p) => ({ parameterKey: p.key, value: p.value })));
  await syncComponentsAndVolumes(db, scope, { componentKeys: planKeys(replaced.plan), volumeKeys: [] });
  // A row the request dropped comes back as the applied revision left it (none when that revision lacks it); its health
  // is the next observation's.
  const applied = await revisionOf(db, stack.id, stack.appliedRevisionId);
  if (applied) {
    await db
      .update(appStackComponents)
      .set({ appliedRevisionId: applied.id, updatedAt: now })
      .where(and(eq(appStackComponents.stackId, stack.id), inArray(appStackComponents.componentKey, planKeys(applied.plan))));
  }
  const desired = await revisionOf(db, stack.id, stack.desiredRevisionId);
  // The exact reverse of the request's charge; never refused, as another application may have taken a share it freed.
  await chargeAppStackQuota(db, {
    ...scope,
    hostAllocationId: stack.hostAllocationId,
    resourceQuotaId: stack.resourceQuotaId,
    previous: desired && totals(desired),
    next: totals(replaced),
    restore: true,
  });
  return replaced;
}

async function enqueueDeployment(
  tx: DatabaseExecutor,
  input: StackScope & {
    kind: AppStackOperationKind;
    revisionId: string | null;
    /** The desired revision this request replaced with `revisionId`; null when it wrote none. */
    replacedRevisionId: string | null;
    /** The stack status the request replaced; null for the first deploy of a create and for the start after a backup. */
    replacedStatus: AppStackStatus | null;
    requestedByUserId: string | null;
    idempotencyKey: string;
    requestHash: string;
    componentKey?: string;
    targetHostId?: string | null;
  },
): Promise<{ deployment: AppStackDeploymentRow; operation: OperationRow }> {
  const deploymentId = newAppEntityId("sdep");
  const resolvedTargetHostId =
    input.targetHostId ?? (await findAppStackHostInfo(tx, input.stackId))?.hostId ?? null;
  const { operation } = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
    organizationId: input.organizationId,
    kind: input.kind,
    resourceType: APP_STACK_RESOURCE_TYPE,
    resourceId: input.stackId,
    requestedByUserId: input.requestedByUserId ?? undefined,
    ...(resolvedTargetHostId ? { targetHostId: resolvedTargetHostId } : {}),
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    lockKey: appStackLockKey(input.stackId),
    outboxPayload: {
      stackId: input.stackId,
      deploymentId,
      revisionId: input.revisionId,
      ...(input.componentKey === undefined ? {} : { componentKey: input.componentKey }),
    },
    steps: appStackOperationSteps(input.kind),
  });
  const [deployment] = await tx
    .insert(appStackDeployments)
    .values({
      id: deploymentId,
      stackId: input.stackId,
      organizationId: input.organizationId,
      operationId: operation.id,
      revisionId: input.revisionId,
      replacedRevisionId: input.replacedRevisionId,
      replacedStatus: input.replacedStatus,
      status: "queued",
      startedAt: new Date(),
    })
    .returning();
  return { deployment: deployment!, operation };
}

/** One transaction: organisation lock, replay, limit, published version, stack, parameters and (deploy) revision 1 + operation. */
export async function createAppStackTransactional(db: HostingPanelDatabase, input: CreateAppStackInput): Promise<AppStackWriteResult> {
  return db.transaction(async (tx) => {
    const usage = await lockAppStackLimitUsage(tx, input.organizationId);
    const [existing] = await tx
      .select()
      .from(appStacks)
      .where(and(eq(appStacks.organizationId, input.organizationId), eq(appStacks.idempotencyKey, input.idempotencyKey)));
    if (existing) {
      if (existing.requestHash !== input.requestHash) {
        throw codedError(`Idempotency key '${input.idempotencyKey}' was already used for a different request`, "IDEMPOTENCY_CONFLICT");
      }
      const [own] = await tx
        .select({ operation: operations, deployment: appStackDeployments })
        .from(operations)
        .innerJoin(appStackDeployments, eq(appStackDeployments.operationId, operations.id))
        .where(
          and(
            eq(operations.organizationId, input.organizationId),
            eq(operations.idempotencyKey, input.idempotencyKey),
            eq(appStackDeployments.stackId, existing.id),
          ),
        );
      return {
        stack: existing,
        revision: await revisionOf(tx, existing.id, own?.deployment.revisionId ?? null),
        deployment: own?.deployment ?? null,
        operation: own?.operation ?? null,
        idempotentReplay: true,
      };
    }
    if (usage.maxAppStacks !== null && usage.usedAppStacks >= usage.maxAppStacks) {
      throw new AppStackQuotaError("appStacks", usage.usedAppStacks, usage.maxAppStacks);
    }
    const published = await getPublishedAppTemplateVersion(tx, { templateVersionId: input.templateVersionId, lock: true });
    if (!published) {
      throw new AppStackRepositoryError("TEMPLATE_UNPUBLISHED", "This application is not available for installation.");
    }
    const scope = { organizationId: input.organizationId, stackId: input.stackId };
    if (input.deploy) {
      assertRevision(input.deploy, { ...scope, hostAllocationId: input.hostAllocationId, templateVersionId: input.templateVersionId });
    } else {
      const keys = input.componentKeys;
      if (
        keys.length < 1 ||
        keys.length > APP_TEMPLATE_LIMITS.services ||
        new Set(keys).size !== keys.length ||
        !keys.every((k) => APP_STACK_KEY_PATTERN.test(k))
      ) {
        throw codedError("The component keys are invalid.", "VALIDATION_ERROR");
      }
    }

    const now = new Date();
    let stack: AppStackRow;
    try {
      [stack] = (await tx
        .insert(appStacks)
        .values({
          id: input.stackId,
          organizationId: input.organizationId,
          hostAllocationId: input.hostAllocationId,
          ...(input.nodePoolId !== undefined ? { nodePoolId: input.nodePoolId } : {}),
          ...(input.poolAllocationId !== undefined ? { poolAllocationId: input.poolAllocationId } : {}),
          templateId: published.template.id,
          templateVersionId: input.templateVersionId,
          name: input.name,
          status: input.deploy ? "queued" : "draft",
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
        })
        .returning()) as [AppStackRow];
    } catch (err) {
      if (hasPgError(err, "23505", "uq_app_stacks_name_live")) {
        throw new AppStackRepositoryError("NAME_TAKEN", "An application with this name already exists.");
      }
      throw err;
    }
    if (!input.deploy) {
      await insertParameters(tx, scope, input.parameters);
      await tx.insert(appStackComponents).values(input.componentKeys.map((componentKey) => ({ ...scope, componentKey })));
      return { stack, revision: null, deployment: null, operation: null, idempotentReplay: false };
    }
    await insertParameters(tx, scope, input.deploy.parameters);

    const revision = await insertRevision(tx, scope, input.deploy, 1);
    await syncComponentsAndVolumes(tx, scope, input.deploy);
    await chargeAppStackQuota(tx, {
      ...scope,
      hostAllocationId: input.hostAllocationId,
      resourceQuotaId: null,
      previous: null,
      next: totals(revision),
    });
    const { deployment, operation } = await enqueueDeployment(tx, {
      ...scope,
      kind: "stack.deploy",
      revisionId: revision.id,
      replacedRevisionId: null,
      replacedStatus: null,
      requestedByUserId: input.createdBy,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
    });
    [stack] = (await tx
      .update(appStacks)
      .set({ desiredRevisionId: revision.id, updatedAt: now })
      .where(eq(appStacks.id, input.stackId))
      .returning()) as [AppStackRow];
    return { stack, revision, deployment, operation, idempotentReplay: false };
  });
}

/** The active operation that holds the stack's lock, whoever queued it (the platform's backup clean-up too); else null. */
export async function getAppStackLockHolder(
  db: DatabaseExecutor,
  stackId: string,
): Promise<{ readonly id: string; readonly organizationId: string; readonly kind: string } | null> {
  const [active] = await db
    .select({ id: operations.id, organizationId: operations.organizationId, kind: operations.kind })
    .from(operations)
    .where(and(eq(operations.lockKey, appStackLockKey(stackId)), inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES])))
    .limit(1);
  return active ?? null;
}

/** One transaction: the request side of every stack operation (status, revision, components, volumes, quota, deployment). */
export async function enqueueAppStackOperationTransactional(
  db: HostingPanelDatabase,
  input: EnqueueAppStackOperationInput,
): Promise<AppStackWriteResult> {
  return db.transaction(async (tx) => {
    await lockAppStackLimitUsage(tx, input.organizationId);
    const [prior] = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.organizationId, input.organizationId), eq(operations.idempotencyKey, input.idempotencyKey)));
    if (prior) {
      if (prior.kind !== input.kind || prior.resourceId !== input.stackId || prior.requestHash !== input.requestHash) {
        throw codedError(`Idempotency key '${input.idempotencyKey}' was already used for a different request`, "IDEMPOTENCY_CONFLICT");
      }
      const [stack] = await tx
        .select()
        .from(appStacks)
        .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId)));
      if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
      const [deployment] = await tx.select().from(appStackDeployments).where(eq(appStackDeployments.operationId, prior.id));
      return {
        stack,
        revision: await revisionOf(tx, stack.id, deployment?.revisionId ?? null),
        deployment: deployment ?? null,
        operation: prior,
        idempotentReplay: true,
      };
    }

    const revisionKind = (APP_STACK_REVISION_KINDS as readonly AppStackOperationKind[]).includes(input.kind);
    const next = revisionKind ? input.revision : null;
    // Header lock order: the template row before the stack row.
    const keepsVersion = input.kind === "stack.deploy" && input.privateValuesOnly === true;
    const published =
      next && input.kind !== "stack.rollback" && !keepsVersion
        ? await getPublishedAppTemplateVersion(tx, { templateVersionId: next.templateVersionId, lock: true })
        : null;
    const [stack] = await tx
      .select()
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
    const active = await getAppStackLockHolder(tx, stack.id);
    // The decision the detail's allowedActions reads too (ADR-0035 §2.10), so the page never offers what this refuses.
    const refused = appStackEnqueueRefusal(input.kind, stack.status, active !== null);
    if (refused === "locked") {
      throw codedError(`Resource lock '${appStackLockKey(stack.id)}' is currently held by active operation '${active!.id}'`, "RESOURCE_LOCKED");
    }
    const target = appStackEnqueueTarget(input.kind, stack.status);
    if (refused === "status" || target === null) {
      throw new AppStackRepositoryError("INVALID_TRANSITION", `This action is not available while the application is ${stack.status}.`, stack.status);
    }
    // A route refresh and a recreation act on what runs, not on a version asked for and not applied.
    const onApplied = (input.kind === "stack.deploy" && input.routesOnly === true) || input.kind === "stack.recreate_component";
    const redeployed = onApplied ? stack.appliedRevisionId : stack.desiredRevisionId;
    if (revisionKind && next === null && (input.kind !== "stack.deploy" || redeployed === null)) {
      throw new AppStackRepositoryError("NO_REVISION", "There is no version of this application to install.");
    }

    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const now = new Date();
    let revision: AppStackRevisionRow | null = null;
    if (next) {
      // Under the lock of the stack row, so that an address committed since the plan was compiled is seen here.
      if (input.applicationHost !== undefined) {
        const primary = await getAppStackPrimaryDomain(tx, scope);
        if ((primary?.hostname ?? null) !== input.applicationHost) {
          throw new AppStackRepositoryError("PLAN_CHANGED", "The primary address changed while the changes were being prepared.");
        }
      }
      if (input.kind === "stack.rollback" || keepsVersion) {
        if (!(await getAppTemplateVersion(tx, { templateId: stack.templateId, versionId: next.templateVersionId }))) {
          throw new AppStackRepositoryError("TEMPLATE_MISMATCH", "That version belongs to another application.");
        }
        // A deploy never moves an application to another version: a plan of one is refused here as any unpublished version.
        if (keepsVersion && next.templateVersionId !== stack.templateVersionId) {
          throw new AppStackRepositoryError("TEMPLATE_UNPUBLISHED", "This version is not available.");
        }
      } else if (!published) {
        throw new AppStackRepositoryError("TEMPLATE_UNPUBLISHED", "This version is not available.");
      } else if (published.template.id !== stack.templateId) {
        throw new AppStackRepositoryError("TEMPLATE_MISMATCH", "That version belongs to another application.");
      }
      assertRevision(next, { ...scope, hostAllocationId: stack.hostAllocationId, templateVersionId: next.templateVersionId });
      const ingress = planList(next.plan, "ingress");
      const domains = await tx
        .select({
          componentKey: appStackDomains.componentKey,
          internalPort: appStackDomains.internalPort,
          pathRoutes: appStackDomains.pathRoutes,
          removalRequestedAt: appStackDomains.removalRequestedAt,
        })
        .from(appStackDomains)
        .where(eq(appStackDomains.stackId, stack.id));
      const isIngress = (componentKey: string, port: number) => ingress.some((route) => route.componentKey === componentKey && route.port === port);
      const targetGone = (d: (typeof domains)[number]) => !isIngress(d.componentKey, d.internalPort);
      const pathGone = (d: (typeof domains)[number]) => d.pathRoutes.some((path) => !isIngress(path.componentKey, path.port));
      const live = domains.filter((d) => d.removalRequestedAt === null);
      if (live.some(targetGone)) {
        throw new AppStackRepositoryError("COMPONENT_IN_USE", "A web address still points at a part this version removes.");
      }
      // ADR-0037: a path committed after the API checked the plan would stop routing unseen.
      if (live.some(pathGone)) {
        throw new AppStackRepositoryError("PATH_IN_USE", "A path of a web address still points at a part this version removes.");
      }
      // Issue #112: an address being removed keeps its row until its route is withdrawn; the customer has nothing to remove.
      if (domains.some((d) => targetGone(d) || pathGone(d))) {
        throw new AppStackRepositoryError("ADDRESS_REMOVING", "A web address this version no longer serves is still being removed.");
      }
      // ADR-0039: a database that applications use stays one component listening on one port. With more, the executor
      // could attach nothing and a disconnection could never be confirmed. Every row counts, a `removing` one of an
      // application being deleted or already deleted too: the links pass has not detached it yet, and after this version
      // it could not.
      const parts = planList(next.plan, "components");
      const linkable = parts.length === 1 && Array.isArray(parts[0]!.expose) && parts[0]!.expose.length === 1;
      if (!linkable && (await usedByAnApplication(tx, stack.id, { ignoreLeaving: false }))) {
        throw new AppStackRepositoryError("DATABASE_IN_USE", "Applications still use this database. Disconnect them first.");
      }

      const [last] = await tx
        .select({ n: max(appStackRevisions.revisionNumber) })
        .from(appStackRevisions)
        .where(eq(appStackRevisions.stackId, stack.id));
      revision = await insertRevision(tx, scope, next, (last?.n ?? 0) + 1);
      await tx.delete(appStackParameters).where(eq(appStackParameters.stackId, stack.id));
      await insertParameters(tx, scope, next.parameters);
      await syncComponentsAndVolumes(tx, scope, next);
      const previous = await revisionOf(tx, stack.id, stack.desiredRevisionId);
      await chargeAppStackQuota(tx, {
        ...scope,
        hostAllocationId: stack.hostAllocationId,
        resourceQuotaId: stack.resourceQuotaId,
        previous: previous && totals(previous),
        next: totals(revision),
      });
    }
    if (input.kind === "stack.delete") {
      // ADR-0039, under the stack row lock a link insert takes too: a database goes only once no application uses it.
      // A link whose application is already deleted (a previous release deleted it during a rollback), or is being
      // deleted, holds nothing back. The links of the application being deleted stay as `removing` until the links
      // pass has the database detached: the delete may fail before it detaches them, and they count towards the limit.
      if (await usedByAnApplication(tx, stack.id, { ignoreLeaving: true })) {
        throw new AppStackRepositoryError("DATABASE_IN_USE", "Applications still use this database. Disconnect them first.");
      }
      await tx.delete(appStackLinks).where(eq(appStackLinks.providerStackId, stack.id));
      await tx.update(appStackLinks).set({ state: "removing", updatedAt: now }).where(eq(appStackLinks.consumerStackId, stack.id));
      await tx
        .update(appStackVolumes)
        .set({ retentionPolicy: input.destroyData ? "destroy" : "retain", updatedAt: now })
        .where(eq(appStackVolumes.stackId, stack.id));
    }
    const revisionId = revision?.id ?? redeployed;
    const { deployment, operation } = await enqueueDeployment(tx, {
      ...scope,
      kind: input.kind,
      revisionId,
      replacedRevisionId: revision ? stack.desiredRevisionId : null,
      replacedStatus: stack.status,
      requestedByUserId: input.requestedByUserId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      ...(input.kind === "stack.recreate_component" && input.componentKey !== undefined ? { componentKey: input.componentKey } : {}),
    });
    const [updated] = await tx
      .update(appStacks)
      .set({
        status: target,
        updatedAt: now,
        ...(revision ? { desiredRevisionId: revision.id, templateVersionId: revision.templateVersionId } : {}),
      })
      .where(eq(appStacks.id, stack.id))
      .returning();
    return {
      stack: updated!,
      revision: revision ?? (await revisionOf(tx, stack.id, revisionId)),
      deployment,
      operation,
      idempotentReplay: false,
    };
  });
}

/**
 * Brings an application back after a backup or a restore (ADR-0038): a normal `stack.start` when it is stopped, a
 * `stack.restart` when the stop left it degraded. Call it from the `after` hook of `settleOperation`, once the source
 * operation is terminal: one active operation per `stack:<id>` lock. Null when there is nothing to start (deleted,
 * never installed, or in a status neither action accepts).
 */
export async function enqueueAppStackResumeTransactional(
  tx: DatabaseExecutor,
  input: StackScope & { readonly requestedByUserId: string | null; readonly sourceOperationId: string },
): Promise<{ deployment: AppStackDeploymentRow; operation: OperationRow; kind: AppStackOperationKind } | null> {
  const [stack] = await tx
    .select()
    .from(appStacks)
    .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
    .for("update");
  if (!stack || stack.desiredRevisionId === null) return null;
  const kind = stack.status === "stopped" ? "stack.start" : stack.status === "degraded" ? "stack.restart" : null;
  const target = kind === null ? null : appStackEnqueueTarget(kind, stack.status);
  if (kind === null || target === null) return null;
  const key = `resume:${input.sourceOperationId}`;
  const queued = await enqueueDeployment(tx, {
    organizationId: stack.organizationId,
    stackId: stack.id,
    kind,
    revisionId: stack.desiredRevisionId,
    replacedRevisionId: null,
    // The platform stopped it, not the customer: a resume refused before create shows failed, never a quiet stopped.
    replacedStatus: null,
    requestedByUserId: input.requestedByUserId,
    idempotencyKey: key,
    requestHash: createHash("sha256").update(key).digest("hex"),
  });
  await tx.update(appStacks).set({ status: target, updatedAt: new Date() }).where(eq(appStacks.id, stack.id));
  return { ...queued, kind };
}

async function lockStack(db: DatabaseExecutor, scope: StackScope, liveOnly: boolean): Promise<AppStackRow> {
  const [stack] = await db
    .select()
    .from(appStacks)
    .where(
      and(
        eq(appStacks.id, scope.stackId),
        eq(appStacks.organizationId, scope.organizationId),
        liveOnly ? isNull(appStacks.deletedAt) : undefined,
      ),
    )
    .for("update");
  if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
  return stack;
}

function assertTransition(from: AppStackStatus, to: AppStackStatus): void {
  if (from !== to && !canTransitionAppStack(from, to)) {
    throw new AppStackRepositoryError("INVALID_TRANSITION", `The application cannot move from ${from} to ${to}.`, from);
  }
}

/** queued → deploying, or any allowed move; same status → no-op. `deleted` is reached only through a deployment settle. */
export async function transitionAppStackTransactional(
  db: DatabaseExecutor,
  input: StackScope & { readonly to: Exclude<AppStackStatus, "deleted"> },
): Promise<AppStackRow> {
  const stack = await lockStack(db, input, true);
  if (stack.status === input.to) return stack;
  assertTransition(stack.status, input.to);
  const [updated] = await db
    .update(appStacks)
    .set({ status: input.to, updatedAt: new Date() })
    .where(eq(appStacks.id, stack.id))
    .returning();
  return updated!;
}

/**
 * Deployment progress/outcome plus the stack status in one call. `ended_at` is set on a terminal deployment status.
 * appliedRevisionId: sets app_stacks.applied_revision_id and applied_revision_id of every component row.
 * restoreReplaced: an upgrade or a rollback that changed nothing on the executor; the desired revision, template version,
 * parameters, component rows and quota become those of the revision its request replaced (see restoreReplacedRevision).
 * stackStatus "deleted" finalises: quota released, domain rows deleted, volumes retain→retained / destroy, pending or missing→removed,
 * component rows deleted, status + deleted_at set, then secret versions purged when no volume is `retained`.
 */
export async function updateAppStackDeploymentTransactional(
  db: DatabaseExecutor,
  input: StackScope & {
    readonly deploymentId: string;
    readonly deploymentStatus: AppStackDeploymentStatus;
    readonly problem: string | null;
    readonly stackStatus: AppStackStatus | null;
    readonly appliedRevisionId?: string;
    readonly appliedRoutesHash?: string | null;
    /** Written with appliedRoutesHash only; a routes hash written without it clears it (not known). */
    readonly appliedAddressesHash?: string;
    readonly restoreReplaced?: boolean;
  },
): Promise<AppStackRow> {
  const stack = await lockStack(db, input, false);
  if (input.stackStatus !== null) assertTransition(stack.status, input.stackStatus);
  const now = new Date();
  const terminal = (APP_STACK_TERMINAL_DEPLOYMENT_STATUSES as readonly AppStackDeploymentStatus[]).includes(input.deploymentStatus);
  const [deployment] = await db
    .update(appStackDeployments)
    .set({ status: input.deploymentStatus, problem: input.problem, ...(terminal ? { endedAt: now } : {}) })
    .where(and(eq(appStackDeployments.id, input.deploymentId), eq(appStackDeployments.stackId, stack.id)))
    .returning({ revisionId: appStackDeployments.revisionId, replacedRevisionId: appStackDeployments.replacedRevisionId });
  if (!deployment) throw new AppStackRepositoryError("NOT_FOUND", "Deployment not found.");
  if (input.appliedRevisionId !== undefined) {
    await db
      .update(appStackComponents)
      .set({ appliedRevisionId: input.appliedRevisionId, updatedAt: now })
      .where(eq(appStackComponents.stackId, stack.id));
  }
  const restored = input.restoreReplaced === true ? await restoreReplacedRevision(db, stack, deployment, now) : null;

  const deleted = input.stackStatus === "deleted" && stack.status !== "deleted";
  if (deleted) {
    const desired = await revisionOf(db, stack.id, stack.desiredRevisionId);
    await chargeAppStackQuota(db, {
      organizationId: stack.organizationId,
      stackId: stack.id,
      hostAllocationId: stack.hostAllocationId,
      resourceQuotaId: stack.resourceQuotaId,
      previous: desired && totals(desired),
      next: null,
    });
    await db.delete(appStackDomains).where(eq(appStackDomains.stackId, stack.id));
    await db
      .update(appStackVolumes)
      .set({
        status: sql`CASE WHEN ${appStackVolumes.retentionPolicy} = 'destroy' OR ${appStackVolumes.status} IN ('pending', 'missing') THEN 'removed' ELSE 'retained' END`,
        updatedAt: now,
      })
      .where(eq(appStackVolumes.stackId, stack.id));
    await db.delete(appStackComponents).where(eq(appStackComponents.stackId, stack.id));
    // The backup destinations an administrator chose for it (ADR-0038 K14) go in this transaction: the row stays (deleted_at),
    // so the cascade of the foreign key never fires, and the choice would keep the destination from ever being deleted.
    await db.delete(appStackBackupTargets).where(eq(appStackBackupTargets.stackId, stack.id));
  }
  // Issue #112: routes published from the addresses of their fingerprint (those being removed are never among them),
  // or no route file at all, hold no name being removed any more.
  if (input.appliedRoutesHash === null || (input.appliedRoutesHash !== undefined && input.appliedAddressesHash !== undefined)) {
    await deleteRemovedAppStackDomains(db, stack.id);
  }
  const [updated] = await db
    .update(appStacks)
    .set({
      updatedAt: now,
      ...(input.stackStatus !== null ? { status: input.stackStatus } : {}),
      ...(deleted ? { deletedAt: now } : {}),
      ...(input.appliedRevisionId !== undefined ? { appliedRevisionId: input.appliedRevisionId } : {}),
      ...(input.appliedRoutesHash !== undefined
        ? { appliedRoutesHash: input.appliedRoutesHash, appliedAddressesHash: input.appliedAddressesHash ?? null }
        : {}),
      ...(restored ? { desiredRevisionId: restored.id, templateVersionId: restored.templateVersionId } : {}),
    })
    .where(eq(appStacks.id, stack.id))
    .returning();
  if (deleted) {
    const [retained] = await db
      .select({ key: appStackVolumes.volumeKey })
      .from(appStackVolumes)
      .where(and(eq(appStackVolumes.stackId, stack.id), eq(appStackVolumes.status, "retained")))
      .limit(1);
    if (!retained) await db.delete(appStackSecrets).where(eq(appStackSecrets.stackId, stack.id));
  }
  return updated!;
}

/**
 * Unknown component keys are ignored. A reading never replaces a newer one: a component whose stored time is later than
 * `observedAt` keeps its row, so a reading taken before a stop settled cannot be written after it. The same time is not
 * older: two writes of one millisecond keep the later one.
 *
 * `updated_at` moves only when the health is another one: it is the time the component has been in its health since. The
 * time of the reading is `health_observed_at`, and it moves every time.
 *
 * `unhealthy_since` is the start of the trouble the alert of an application that is down counts its grace from (issues
 * #356 and #361). A reading of `unhealthy`, `missing` or `stopped` starts it, when the component was healthy for at least
 * the quiet period of a site's container (`SITE_RESTART_QUIET_MS`) or has none, and keeps it otherwise, so a part that
 * flaps keeps the start of its trouble instead of dating it from the last change. A healthy reading clears it once the
 * component has been healthy for the quiet period. `starting` (a deployment waiting for its budget) and `unknown` (a read
 * that could not be made) change nothing. No start stored on a component that is not healthy (a row from before the
 * column, set by an operation): it is dated by `updated_at`.
 *
 * Trouble is what the observer reads between operations. With `byOperation` (the polls and the settlement of a stop, a
 * start, a restart, a deploy, an update or a recreate) the health is written as it is, a stop being no trouble, and the
 * start is cleared for every component written: an operation begins a new period, so a start after a long stop is not
 * counted from the stop.
 */
export async function recordAppStackComponentHealthTransactional(
  db: DatabaseExecutor,
  input: StackScope & {
    readonly observedAt: Date;
    /** Written by an operation, not read by the observer: no trouble starts and the start stored is cleared (issue #361). */
    readonly byOperation?: boolean;
    /**
     * `bodyCurrent` is what the reading said about the settings of the container (#172): false = built by an earlier
     * release of the builder, null = there is no container to say it of. Left out, the stored value stays as it was.
     */
    readonly components: readonly {
      readonly componentKey: string;
      readonly health: AppStackComponentHealth;
      readonly bodyCurrent?: boolean | null;
    }[];
  },
): Promise<void> {
  for (const component of input.components) {
    const now = new Date();
    const stamp = sql`${now.toISOString()}::timestamptz`;
    const column = appStackComponents;
    // Healthy for at least the quiet period as the row stands now (the right-hand side of an UPDATE reads the old row).
    const quiet = sql`(${column.health} = 'healthy' AND ${column.updatedAt} <= ${new Date(now.getTime() - SITE_RESTART_QUIET_MS).toISOString()}::timestamptz)`;
    const trouble =
      input.byOperation === true
        ? null
        : component.health === "unhealthy" || component.health === "missing" || component.health === "stopped"
          ? sql`CASE WHEN ${quiet} THEN ${stamp} WHEN ${column.unhealthySince} IS NOT NULL THEN ${column.unhealthySince} WHEN ${column.health} IN ('unhealthy', 'missing', 'stopped') THEN ${column.updatedAt} ELSE ${stamp} END`
          : component.health === "healthy"
            ? sql`CASE WHEN ${quiet} THEN NULL ELSE ${column.unhealthySince} END`
            : undefined;
    await db
      .update(appStackComponents)
      .set({
        health: component.health,
        healthObservedAt: input.observedAt,
        updatedAt: sql`CASE WHEN ${column.health} IS DISTINCT FROM ${component.health} THEN ${stamp} ELSE ${column.updatedAt} END`,
        ...(trouble !== undefined ? { unhealthySince: trouble } : {}),
        ...(component.bodyCurrent !== undefined ? { bodyCurrent: component.bodyCurrent } : {}),
      })
      .where(
        and(
          eq(appStackComponents.stackId, input.stackId),
          eq(appStackComponents.organizationId, input.organizationId),
          eq(appStackComponents.componentKey, component.componentKey),
          or(isNull(appStackComponents.healthObservedAt), lte(appStackComponents.healthObservedAt, input.observedAt)),
        ),
      );
  }
}

/**
 * The size of the writable layer of the container of each named component (issue #47), as the Engine measured it at
 * `observedAt`; null = the Engine could not say (it is stored, so a size known before is not kept as if it still held).
 * Unknown component keys are ignored. Like a health reading, a measure never replaces a newer one: the same time is not older.
 */
export async function recordAppStackComponentWritableTransactional(
  db: DatabaseExecutor,
  input: StackScope & {
    readonly observedAt: Date;
    readonly components: readonly { readonly componentKey: string; readonly writableBytes: number | null }[];
  },
): Promise<void> {
  for (const component of input.components) {
    await db
      .update(appStackComponents)
      .set({ writableBytes: component.writableBytes, writableObservedAt: input.observedAt })
      .where(
        and(
          eq(appStackComponents.stackId, input.stackId),
          eq(appStackComponents.organizationId, input.organizationId),
          eq(appStackComponents.componentKey, component.componentKey),
          or(isNull(appStackComponents.writableObservedAt), lte(appStackComponents.writableObservedAt, input.observedAt)),
        ),
      );
  }
}

/**
 * A measure that could not be read: what was known stays, and only the time of the attempt moves, so the application goes
 * to the back of the queue instead of being asked again at once. Never replaces a newer time.
 */
export async function touchAppStackComponentWritableObservedTransactional(
  db: DatabaseExecutor,
  input: StackScope & { readonly observedAt: Date; readonly componentKeys: readonly string[] },
): Promise<void> {
  if (input.componentKeys.length === 0) return;
  await db
    .update(appStackComponents)
    .set({ writableObservedAt: input.observedAt })
    .where(
      and(
        eq(appStackComponents.stackId, input.stackId),
        eq(appStackComponents.organizationId, input.organizationId),
        inArray(appStackComponents.componentKey, [...input.componentKeys]),
        or(isNull(appStackComponents.writableObservedAt), lte(appStackComponents.writableObservedAt, input.observedAt)),
      ),
    );
}

export interface LargeAppStackWritableLayerRow {
  readonly stackId: string;
  readonly stackName: string;
  readonly componentKey: string;
  readonly writableBytes: number;
  readonly observedAt: Date;
}

/**
 * Every component of a live application whose last measured layer is strictly above `aboveBytes`, for the administrators'
 * alert (issue #47). A deleted application has none; a component that is gone has no row.
 */
export async function listLargeAppStackWritableLayers(
  db: DatabaseExecutor,
  input: { readonly aboveBytes: number },
): Promise<LargeAppStackWritableLayerRow[]> {
  const rows = await db
    .select({
      stackId: appStackComponents.stackId,
      stackName: appStacks.name,
      componentKey: appStackComponents.componentKey,
      writableBytes: appStackComponents.writableBytes,
      observedAt: appStackComponents.writableObservedAt,
    })
    .from(appStackComponents)
    .innerJoin(appStacks, and(eq(appStacks.id, appStackComponents.stackId), eq(appStacks.organizationId, appStackComponents.organizationId)))
    .where(and(isNull(appStacks.deletedAt), gt(appStackComponents.writableBytes, input.aboveBytes)))
    .orderBy(asc(appStackComponents.stackId), asc(appStackComponents.componentKey));
  return rows.flatMap((row) =>
    row.writableBytes === null || row.observedAt === null ? [] : [{ ...row, writableBytes: row.writableBytes, observedAt: row.observedAt }],
  );
}

export async function setAppStackVolumeStatusTransactional(
  db: DatabaseExecutor,
  input: StackScope & { readonly volumeKeys: readonly string[]; readonly status: AppStackVolumeStatus },
): Promise<void> {
  if (input.volumeKeys.length === 0) return;
  await db
    .update(appStackVolumes)
    .set({ status: input.status, updatedAt: new Date() })
    .where(
      and(
        eq(appStackVolumes.stackId, input.stackId),
        eq(appStackVolumes.organizationId, input.organizationId),
        inArray(appStackVolumes.volumeKey, [...input.volumeKeys]),
      ),
    );
}

/**
 * Boot repair: a busy stack with no active operation on its lock key → `failed` (`deleting` → `delete_failed`,
 * `stopping` → `unknown`: only moves the transition table allows); a queued/running deployment whose operation is no
 * longer active → `failed`, problem OPERATION_INTERRUPTED. Returns the number of stacks repaired.
 * `olderThan` (the worker's pass, while the API runs): only stacks last written before it. The NOT EXISTS reads the
 * statement's snapshot, so an operation enqueued meanwhile is not seen by it; the stack row it rewrote is, with a fresh
 * `updated_at`, because every enqueue writes that column in the transaction that inserts the operation. The deployments
 * need no bound: an operation settles in the transaction that settles its deployment.
 */
export async function repairOrphanedAppStackStatusesTransactional(db: HostingPanelDatabase, olderThan?: Date): Promise<number> {
  const active = [...ACTIVE_OPERATION_LOCK_STATUSES];
  return db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(appStackDeployments)
      .set({ status: "failed", problem: "OPERATION_INTERRUPTED", endedAt: now })
      .where(
        and(
          inArray(appStackDeployments.status, ["queued", "running"]),
          sql`NOT EXISTS (SELECT 1 FROM ${operations} WHERE ${operations.id} = ${appStackDeployments.operationId} AND ${inArray(operations.status, active)})`,
        ),
      );
    const repaired = await tx
      .update(appStacks)
      .set({
        status: sql`CASE ${appStacks.status} WHEN 'deleting' THEN 'delete_failed' WHEN 'stopping' THEN 'unknown' ELSE 'failed' END`,
        updatedAt: now,
      })
      .where(
        and(
          inArray(appStacks.status, [...APP_STACK_BUSY_STATUSES]),
          olderThan === undefined ? undefined : lt(appStacks.updatedAt, olderThan),
          sql`NOT EXISTS (SELECT 1 FROM ${operations} WHERE ${operations.lockKey} = 'stack:' || ${appStacks.id} AND ${inArray(operations.status, active)})`,
        ),
      )
      .returning({ id: appStacks.id });
    return repaired.length;
  });
}

export interface AppStackPanelRestoreTakeBack {
  /** Applications whose target went back to the revision the interrupted request replaced. */
  readonly takenBack: number;
  /** Marked deployments that changed nothing: the address guard of restoreReplacedRevision, or the stack moved on since. */
  readonly kept: number;
  /** Applications whose take-back failed: they keep their mark, so the next start tries again. Code only, never a message. */
  readonly failed: readonly { readonly stackId: string; readonly code: string }[];
}

const PANEL_RESTORED_PROBLEM = "PANEL_RESTORED";

/** The code of a failure for a log line: the first well-formed `code` of the error or its causes, else INTERNAL_ERROR. */
function failureCode(error: unknown): string {
  for (let cause = error, depth = 0; cause !== null && typeof cause === "object" && depth < 4; depth += 1) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)) return code;
    cause = (cause as { cause?: unknown }).cause;
  }
  return "INTERNAL_ERROR";
}

/**
 * Start-up take-back of what infra/linux/hp-restore-panel.sql only marked (issue #131): an upgrade or a rollback in flight
 * when the panel copy was made had already written its target (desired revision, template version, parameters, component
 * rows, quota), and the new server runs none of it. Each deployment marked PANEL_RESTORED is taken back through
 * restoreReplacedRevision and its problem becomes OPERATION_INTERRUPTED, the code every other interrupted request has; one
 * transaction per application, so a failure on one leaves it marked (the next start retries) and stops no other.
 * Nothing is taken back unless the stack is still failed and the marked deployment is its newest: a later request owns the
 * target. A deployment whose address guard refuses is kept as it is; only its mark is rewritten. Oldest first per stack.
 */
export async function takeBackAppStacksOfPanelRestoreTransactional(db: HostingPanelDatabase): Promise<AppStackPanelRestoreTakeBack> {
  const marked = await db
    .select({ id: appStackDeployments.id, stackId: appStackDeployments.stackId, organizationId: appStackDeployments.organizationId })
    .from(appStackDeployments)
    .where(eq(appStackDeployments.problem, PANEL_RESTORED_PROBLEM))
    .orderBy(asc(appStackDeployments.stackId), asc(appStackDeployments.startedAt), asc(appStackDeployments.id));
  let takenBack = 0;
  let kept = 0;
  const failed: { stackId: string; code: string }[] = [];
  for (const mark of marked) {
    try {
      const outcome = await db.transaction(async (tx) => {
        const stack = await lockStack(tx, { organizationId: mark.organizationId, stackId: mark.stackId }, false);
        const [deployment] = await tx.select().from(appStackDeployments).where(eq(appStackDeployments.id, mark.id));
        if (!deployment || deployment.problem !== PANEL_RESTORED_PROBLEM) return "gone" as const;
        const [later] = await tx
          .select({ id: appStackDeployments.id })
          .from(appStackDeployments)
          .where(and(eq(appStackDeployments.stackId, stack.id), gt(appStackDeployments.startedAt, deployment.startedAt)))
          .limit(1);
        const now = new Date();
        const restored =
          stack.deletedAt === null && stack.status === "failed" && !later ? await restoreReplacedRevision(tx, stack, deployment, now) : null;
        if (restored) {
          await tx
            .update(appStacks)
            .set({ desiredRevisionId: restored.id, templateVersionId: restored.templateVersionId, updatedAt: now })
            .where(eq(appStacks.id, stack.id));
        }
        await tx.update(appStackDeployments).set({ problem: "OPERATION_INTERRUPTED" }).where(eq(appStackDeployments.id, deployment.id));
        return restored ? ("takenBack" as const) : ("kept" as const);
      });
      if (outcome === "takenBack") takenBack += 1;
      else if (outcome === "kept") kept += 1;
    } catch (error) {
      failed.push({ stackId: mark.stackId, code: failureCode(error) });
    }
  }
  return { takenBack, kept, failed };
}

const liveStackWhere = (input: StackScope) =>
  and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt));
const liveStack = (db: DatabaseExecutor, input: StackScope): SQL =>
  exists(db.select({ id: appStacks.id }).from(appStacks).where(liveStackWhere(input)));

export async function getAppStack(db: DatabaseExecutor, input: StackScope): Promise<AppStackRow | null> {
  const [row] = await db.select().from(appStacks).where(liveStackWhere(input));
  return row ?? null;
}

/** The live applications a list of the organisation shows: all but `excludeIds` (the ones its reader is refused). */
const listedWhere = (organizationId: string, excludeIds: readonly string[] | undefined) =>
  and(
    eq(appStacks.organizationId, organizationId),
    isNull(appStacks.deletedAt),
    excludeIds !== undefined && excludeIds.length > 0 ? notInArray(appStacks.id, [...excludeIds]) : undefined,
  );

/** How many applications that list shows. The customer's limit reads `countLiveAppStacks`, which counts them all. */
export async function countListedAppStacks(
  db: DatabaseExecutor,
  input: { organizationId: string; excludeIds?: readonly string[] },
): Promise<number> {
  const [row] = await db.select({ n: count() }).from(appStacks).where(listedWhere(input.organizationId, input.excludeIds));
  return row?.n ?? 0;
}

/** ORDER BY created_at DESC, id DESC; `after` is the last row of the previous page. */
export function listAppStacks(
  db: DatabaseExecutor,
  input: { organizationId: string; limit: number; after?: { createdAt: Date; id: string }; excludeIds?: readonly string[] },
): Promise<AppStackRow[]> {
  const { after } = input;
  return db
    .select()
    .from(appStacks)
    .where(
      and(
        listedWhere(input.organizationId, input.excludeIds),
        after ? or(lt(appStacks.createdAt, after.createdAt), and(eq(appStacks.createdAt, after.createdAt), lt(appStacks.id, after.id))) : undefined,
      ),
    )
    .orderBy(desc(appStacks.createdAt), desc(appStacks.id))
    .limit(input.limit);
}

/** Cross-organization, for the runtime observer and recovery; ORDER BY updated_at, id. */
export async function listAppStacksByStatus(
  db: DatabaseExecutor,
  input: { statuses: readonly AppStackStatus[]; limit: number },
): Promise<AppStackRow[]> {
  if (input.statuses.length === 0) return [];
  return db
    .select()
    .from(appStacks)
    .where(inArray(appStacks.status, [...input.statuses]))
    .orderBy(asc(appStacks.updatedAt), asc(appStacks.id))
    .limit(input.limit);
}

/** Works on a deleted stack too (history is kept). */
export async function getAppStackRevision(
  db: DatabaseExecutor,
  input: StackScope & { revisionId: string },
): Promise<AppStackRevisionRow | null> {
  const [row] = await db
    .select()
    .from(appStackRevisions)
    .where(
      and(
        eq(appStackRevisions.id, input.revisionId),
        eq(appStackRevisions.stackId, input.stackId),
        eq(appStackRevisions.organizationId, input.organizationId),
      ),
    );
  return row ?? null;
}

/** revision_number DESC. */
export function listAppStackRevisions(db: DatabaseExecutor, input: StackScope): Promise<AppStackRevisionRow[]> {
  return db
    .select()
    .from(appStackRevisions)
    .where(and(eq(appStackRevisions.stackId, input.stackId), eq(appStackRevisions.organizationId, input.organizationId), liveStack(db, input)))
    .orderBy(desc(appStackRevisions.revisionNumber));
}

export function listAppStackParameters(db: DatabaseExecutor, input: StackScope): Promise<AppStackParameterRow[]> {
  return db
    .select()
    .from(appStackParameters)
    .where(and(eq(appStackParameters.stackId, input.stackId), eq(appStackParameters.organizationId, input.organizationId), liveStack(db, input)))
    .orderBy(asc(appStackParameters.parameterKey));
}

export function listAppStackComponents(db: DatabaseExecutor, input: StackScope): Promise<AppStackComponentRow[]> {
  return db
    .select()
    .from(appStackComponents)
    .where(and(eq(appStackComponents.stackId, input.stackId), eq(appStackComponents.organizationId, input.organizationId), liveStack(db, input)))
    .orderBy(asc(appStackComponents.componentKey));
}

/** `includeDeleted`: also the volumes of a deleted stack (retained or removed). */
export function listAppStackVolumes(db: DatabaseExecutor, input: StackScope & { includeDeleted?: boolean }): Promise<AppStackVolumeRow[]> {
  return db
    .select()
    .from(appStackVolumes)
    .where(
      and(
        eq(appStackVolumes.stackId, input.stackId),
        eq(appStackVolumes.organizationId, input.organizationId),
        input.includeDeleted === true ? undefined : liveStack(db, input),
      ),
    )
    .orderBy(asc(appStackVolumes.volumeKey));
}

/** Works on a deleted stack too (history is kept). */
export async function getAppStackDeployment(
  db: DatabaseExecutor,
  input: { organizationId: string; deploymentId: string },
): Promise<AppStackDeploymentRow | null> {
  const [row] = await db
    .select()
    .from(appStackDeployments)
    .where(and(eq(appStackDeployments.id, input.deploymentId), eq(appStackDeployments.organizationId, input.organizationId)));
  return row ?? null;
}

/** ORDER BY started_at DESC, id DESC; `after` is the last row of the previous page. */
export function listAppStackDeployments(
  db: DatabaseExecutor,
  input: StackScope & { limit: number; after?: { startedAt: Date; id: string } },
): Promise<AppStackDeploymentRow[]> {
  const { after } = input;
  return db
    .select()
    .from(appStackDeployments)
    .where(
      and(
        eq(appStackDeployments.stackId, input.stackId),
        eq(appStackDeployments.organizationId, input.organizationId),
        liveStack(db, input),
        after
          ? or(
              lt(appStackDeployments.startedAt, after.startedAt),
              and(eq(appStackDeployments.startedAt, after.startedAt), lt(appStackDeployments.id, after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(appStackDeployments.startedAt), desc(appStackDeployments.id))
    .limit(input.limit);
}
