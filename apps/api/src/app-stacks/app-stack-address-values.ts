import { randomUUID } from "node:crypto";
import { APP_AUDIT_ACTIONS, StoredStackPlanSchema } from "@hosting-panel/contracts";
import {
  enqueueAppStackOperationTransactional,
  getAppStackRevision,
  getAppTemplateVersion,
  listAppStackParameters,
  listAppStackSecretMetadata,
  newAppEntityId,
  type AppStackRow,
  type DatabaseExecutor,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { compileRevision, entriesOf, onlyPrivateValuesDiffer, secretVersionsOf } from "./app-stack-compile.js";
import { APP_STACK_ADDRESS_KEY_PREFIX } from "./app-stack-runtime-policy.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

/** The revision a change of the primary address asks for, and whether it may keep a version that is no longer published. */
export interface AddressRevision {
  readonly revision: NewAppStackRevision;
  readonly privateValuesOnly: boolean;
}

/**
 * The revision the installed version of the application gets with `host` as its address (ADR-0036 section 8.12), or null
 * when nothing needs to change: the application was never installed (its first deploy reads the address), no component
 * of the template reads it, or the plan that results is the one that is desired. The same inputs a deploy compiles
 * (the stored parameters, the latest private values), and nothing else is read from the request.
 *
 * A version that no longer compiles under today's rules (an image the panel stopped allowing) is none: it gives no value
 * to follow, and the address changes as it always did; a deploy of it is refused as it always was.
 */
export async function addressRevision(
  db: DatabaseExecutor,
  validation: AppTemplateValidationOptions,
  stack: AppStackRow,
  host: string | null,
): Promise<AddressRevision | null> {
  if (stack.desiredRevisionId === null) return null;
  const scope = { organizationId: stack.organizationId, stackId: stack.id };
  const version = await getAppTemplateVersion(db, { templateId: stack.templateId, versionId: stack.templateVersionId });
  const desired = await getAppStackRevision(db, { ...scope, revisionId: stack.desiredRevisionId });
  const desiredPlan = desired ? StoredStackPlanSchema.safeParse(desired.plan) : null;
  if (!version) throw new ControlPlaneError("INTERNAL_ERROR", "The stored application is damaged.");
  if (!desired || !desiredPlan?.success) throw new ControlPlaneError("INTERNAL_ERROR", "The stored revision is damaged.");
  let compiled: ReturnType<typeof compileRevision>;
  try {
    compiled = compileRevision(
      {
        source: version.source,
        parameters: entriesOf(await listAppStackParameters(db, scope)),
        secretVersions: secretVersionsOf(await listAppStackSecretMetadata(db, scope)),
        ids: {
          stackId: stack.id,
          organizationId: stack.organizationId,
          hostAllocationId: stack.hostAllocationId,
          templateVersionId: stack.templateVersionId,
          revisionId: newAppEntityId("srev"),
        },
        platform: { applicationHost: host },
      },
      validation,
    );
  } catch (err) {
    if (err instanceof ControlPlaneError && err.code === "VALIDATION_ERROR") return null;
    throw err;
  }
  if (compiled.platformEnvironment.length === 0 || compiled.plan.planHash === desired.planHash) return null;
  return {
    revision: compiled.revision,
    privateValuesOnly: onlyPrivateValuesDiffer(desiredPlan.data, compiled.plan, compiled.platformEnvironment),
  };
}

/**
 * Queues the deploy of that revision in the caller's transaction, which holds the stack row: the address and the value
 * the application reads change together, and no other action can be queued between the two. The key is drawn at random,
 * as the observer's route refresh draws its own. The deploy is the customer's own, with the audit row of one.
 */
export async function queueAddressRevision(
  tx: HostingPanelDatabase,
  ctx: AppStackRequestContext,
  stack: AppStackRow,
  candidate: AddressRevision,
): Promise<void> {
  const { organizationId, id: stackId } = stack;
  const queued = await enqueueAppStackOperationTransactional(tx, {
    organizationId,
    stackId,
    kind: "stack.deploy",
    requestedByUserId: ctx.userId,
    idempotencyKey: `${APP_STACK_ADDRESS_KEY_PREFIX}${randomUUID().replace(/-/g, "")}`,
    requestHash: canonicalRequestHash({
      route: "app.stack.deploy",
      organizationId,
      stackId,
      body: { revisionId: candidate.revision.revisionId, trigger: "address" },
    }),
    revision: candidate.revision,
    destroyData: false,
    privateValuesOnly: candidate.privateValuesOnly,
  });
  await ctx.audit(tx, {
    action: APP_AUDIT_ACTIONS.stackDeploy,
    targetType: "app_stack",
    targetId: stackId,
    details: {
      operationId: queued.operation?.id ?? null,
      deploymentId: queued.deployment?.id ?? null,
      revisionId: queued.revision?.id ?? null,
      templateVersionId: queued.stack.templateVersionId,
      status: queued.stack.status,
      trigger: "address",
    },
  });
}
