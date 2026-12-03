import type { ApprovedStackPlan, AppStackHealthCommand, AppStackStatusIpcResult } from "@hosting-panel/contracts";
import { getAppStack, getAppStackRevision, getAppTemplateVersion, type DatabaseExecutor } from "@hosting-panel/database";
import type { StackExecutorPort } from "@hosting-panel/executor-contracts";
import { validateAppTemplateSource, type AppTemplateValidationOptions } from "@hosting-panel/policy-engine";

// The one place that reads the status of an application from the executor (issue #45, ADR-0036 section 2.12). A
// component may check its health by a command run in its container. The plan only says so (`kind: exec`, an interval and
// a time limit): the command is read here, as the command of a task is (`installedAppStackTasks`), from the validated
// source of the template version the plan's revision was made from, and goes to the executor in this one read. A caller
// never names a command, and nothing stores one.

export interface AppStackHealthCommandDeps {
  readonly db: DatabaseExecutor;
  /** The checks a template source passes today; production passes none and the code allowlist applies. */
  readonly validation?: AppTemplateValidationOptions | undefined;
}

type PlanOfStatus = Pick<ApprovedStackPlan, "components" | "revisionId">;

/**
 * The commands of the components of `plan` that check by one. A component gets one only when the version says the same
 * as the plan (an exec check with the plan's interval and time limit); a version that no longer passes today's checks,
 * a revision that is not this application's or a component the version does not describe gets none, so the executor
 * reads that component as failed and nothing of it is run. A database that cannot be read is not caught: the read of
 * the status fails as a whole, which every caller already handles as an answer that did not come.
 */
async function healthCommandsOf(
  deps: AppStackHealthCommandDeps,
  ref: { readonly stackId: string; readonly organizationId: string },
  plan: PlanOfStatus,
): Promise<readonly AppStackHealthCommand[]> {
  const exec = plan.components.flatMap((component) => {
    const check = component.healthcheck;
    return check?.kind === "exec" ? [{ key: component.key, check }] : [];
  });
  if (exec.length === 0) return [];
  const stack = await getAppStack(deps.db, ref);
  const revision = stack ? await getAppStackRevision(deps.db, { ...ref, revisionId: plan.revisionId }) : null;
  const version = stack && revision ? await getAppTemplateVersion(deps.db, { templateId: stack.templateId, versionId: revision.templateVersionId }) : null;
  if (!version) return [];
  const result = validateAppTemplateSource(version.source, deps.validation ?? {});
  if (!result.ok) return [];
  return exec.flatMap(({ key, check }): AppStackHealthCommand[] => {
    const declared = result.spec.services.find((service) => service.key === key)?.healthcheck;
    if (declared?.kind !== "exec") return [];
    if (declared.intervalSeconds !== check.intervalSeconds || declared.timeoutSeconds !== check.timeoutSeconds) return [];
    return [{ componentKey: key, command: [...declared.command], intervalSeconds: declared.intervalSeconds }];
  });
}

/**
 * One status read of an application, with the commands of the health checks that need one. `plan` is the one whose
 * health the caller judges; null when the caller judges none (a backup, which reads what runs and what is published).
 * Without an exec component the request is the plain reference, as it always was.
 */
export async function readAppStackStatus(
  deps: AppStackHealthCommandDeps,
  port: Pick<StackExecutorPort, "getAppStackStatus">,
  ref: { readonly stackId: string; readonly organizationId: string },
  plan: PlanOfStatus | null,
): Promise<AppStackStatusIpcResult> {
  const healthCommands = plan === null ? [] : await healthCommandsOf(deps, ref, plan);
  return port.getAppStackStatus(
    healthCommands.length === 0
      ? { stackId: ref.stackId, organizationId: ref.organizationId }
      : { stackId: ref.stackId, organizationId: ref.organizationId, healthCommands: [...healthCommands] },
  );
}
