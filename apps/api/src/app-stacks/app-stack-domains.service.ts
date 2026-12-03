import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_STACK_RESOURCE_TYPE,
  APP_STACK_TASK_KIND,
  ApprovedStackPlanSchema,
  appFirstRunInBrowser,
  isTerminalOperationStatus,
  type AddAppStackDomainInput,
  type AppStackDomainDto,
  type AppStackDomainPathRoute,
  type UpdateAppStackDomainInput,
} from "@hosting-panel/contracts";
import {
  addAppStackDomainsTransactional,
  and,
  desc,
  eq,
  getAppStack,
  getAppStackRevision,
  getAppStackPrimaryDomain,
  getAppTemplateVersion,
  listAppStackDomains,
  lockAppStackLimitUsage,
  not,
  operations,
  removeAppStackDomainTransactional,
  taskRunHoldsStack,
  updateAppStackDomainRoutingTransactional,
  updateAppStackDomainState,
  type AppStackDomainRow,
  type AppStackRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { recentlyChecked } from "../sites/domain-policy.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { addressRevision, queueAddressRevision } from "./app-stack-address-values.js";
import { validatedSpec } from "./app-stack-compile.js";
import { appStackDomainDtos, assignedAddressDetails } from "./app-stack-dto.js";
import { mapAppStackError } from "./app-stack-errors.js";
import { AppStackObserverService } from "./app-stack-observer.service.js";
import {
  APP_STACK_ANSWER_WAIT_MS,
  appStackAddressRemovable,
  appStackOptionsApply,
  appStackRoutesFollowAddresses,
  appStackTakesAddressDeploy,
} from "./app-stack-runtime-policy.js";
import { apr1Verifier } from "./apr1.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

const damaged = (message: string) => new ControlPlaneError("INTERNAL_ERROR", message);

/** ADR-0042: while a run of a task holds the stack none can be queued, for at most the time limit of the task. */
function taskRunning(): ControlPlaneError {
  const message = "A task of the application is running. Try again in a few minutes.";
  return appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: "task_running" }, true);
}

/** No address is added or changed on an application that is being removed. */
function assertNotLeaving(stack: AppStackRow): void {
  if (stack.status === "deleting" || stack.status === "delete_failed") {
    const message = `This action is not possible while the application is ${stack.status}.`;
    throw appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: stack.status }, false);
  }
}

/**
 * Web addresses of a stack (ADR-0035, ACME only): synchronous writes, no operation. A hostname held by a site, the
 * panel or another stack is DOMAIN_CONFLICT whoever holds it; the observer checks DNS and publishes the routes.
 */
@Injectable()
export class AppStackDomainsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) private readonly validation: AppTemplateValidationOptions,
    @Optional() @Inject(AppStackObserverService) private readonly observer: AppStackObserverService | null = null,
  ) {}

  public async list(stack: AppStackRow): Promise<AppStackDomainDto[]> {
    return appStackDomainDtos(await this.#rows(stack));
  }

  /**
   * A hostname already on this stack inserts nothing and audits nothing. `protection` puts the address behind a password
   * from its first route file; only the verifier is stored. An application that opens its first-time setup in the
   * browser is refused an address that is not behind one, until an address of it is open to all (#51).
   */
  public async add(ctx: AppStackRequestContext, stack: AppStackRow, input: AddAppStackDomainInput): Promise<AppStackDomainDto[]> {
    assertNotLeaving(stack);
    await this.#assertTarget(this.dbClient.db, stack, input);
    const protection =
      input.protection === undefined
        ? undefined
        : { username: input.protection.username, passwordHash: apr1Verifier(input.protection.password) };
    const { inserted, queued } = await guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        await lockAppStackLimitUsage(t, ctx.organizationId);
        const before = await this.#primaryHost(t, stack);
        const rows = await addAppStackDomainsTransactional(t, {
          organizationId: ctx.organizationId,
          stackId: stack.id,
          entries: [{ hostname: input.hostname, componentKey: input.componentKey, internalPort: input.port, compression: input.compression }],
          protection,
          protectFirstAddress: appFirstRunInBrowser(stack.templateId),
        });
        // The stack row is locked now: an upgrade or rollback committed since the first check is the plan to match.
        const locked = (await getAppStack(t, { organizationId: ctx.organizationId, stackId: stack.id })) ?? stack;
        await this.#assertTarget(t, locked, input);
        for (const row of rows) {
          await ctx.audit(t, {
            action: APP_AUDIT_ACTIONS.domainAssign,
            targetType: "app_stack",
            targetId: stack.id,
            details: assignedAddressDetails(row),
          });
        }
        return { inserted: rows, queued: rows.length > 0 && (await this.#queueFollow(ctx, t, locked, before, "wait")) };
      }),
    );
    if (inserted.length > 0) await this.#reconcile(stack, inserted.map((row) => row.id), false, queued);
    return this.list(stack);
  }

  /**
   * Routing options of one address (ADR-0037); the four are sent together, so an option left out of the form is cleared.
   * The password stops here: only its verifier is stored, and neither is audited. The observer rewrites the route; where
   * a route file may be in place that nothing rewrites now, the change is refused instead of being shown as active.
   */
  public async update(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    domainId: string,
    input: UpdateAppStackDomainInput,
  ): Promise<{ domains: AppStackDomainDto[]; applies: "shortly" | "at_start" }> {
    assertNotLeaving(stack);
    await this.#assertPathTargets(this.dbClient.db, stack, input.pathRoutes);
    const password = input.protection?.password;
    const protection =
      input.protection === null
        ? null
        : { username: input.protection.username, ...(password === undefined ? {} : { passwordHash: apr1Verifier(password) }) };
    const { applies, queued } = await guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        await lockAppStackLimitUsage(t, ctx.organizationId);
        const before = await this.#primaryHost(t, stack);
        const { after } = await updateAppStackDomainRoutingTransactional(t, {
          organizationId: ctx.organizationId,
          stackId: stack.id,
          domainId,
          routing: {
            redirectToDomainId: input.redirectToDomainId,
            compression: input.compression,
            protection,
            pathRoutes: input.pathRoutes,
            primary: input.primary,
          },
        });
        // The stack row is locked now: an upgrade or rollback committed since the first check is the plan to match, and
        // no action can start or settle before this answer is committed.
        const locked = (await getAppStack(t, { organizationId: ctx.organizationId, stackId: stack.id })) ?? stack;
        const last = await lastOperation(t, stack.id);
        const when = appStackOptionsApply(locked, last);
        if (when === null) throw notNow(locked, last, "This change cannot reach the web address");
        await this.#assertPathTargets(t, locked, input.pathRoutes);
        await ctx.audit(t, {
          action: APP_AUDIT_ACTIONS.domainUpdate,
          targetType: "app_stack",
          targetId: stack.id,
          details: {
            domainId,
            hostname: after.hostname,
            redirectToDomainId: after.redirectToDomainId,
            compression: after.compression,
            protectedAs: after.accessUsername,
            passwordSet: password !== undefined,
            pathRoutes: after.pathRoutes,
            ...(input.primary === true ? { primary: true } : {}),
          },
        });
        const followed = await this.#queueFollow(ctx, t, locked, before, "refuse", when === "shortly");
        return { applies: when, queued: followed };
      }),
    );
    await this.#reconcile(stack, [], true, queued);
    return { domains: await this.list(stack), applies };
  }

  /**
   * The route refresh queued in the same transaction withdraws the route. With a route file published the address stays,
   * marked as being removed and holding its host name, until a file without it is (issue #112); with none it goes now.
   * Unless that refresh withdraws it now or nothing is published (ADR-0037) the address is kept and the removal refused.
   */
  public async remove(ctx: AppStackRequestContext, stack: AppStackRow, domainId: string): Promise<AppStackDomainDto[]> {
    const row = await this.#row(stack, domainId);
    const queued = await guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        await lockAppStackLimitUsage(t, ctx.organizationId);
        const before = await this.#primaryHost(t, stack);
        if (!(await removeAppStackDomainTransactional(t, { organizationId: ctx.organizationId, stackId: stack.id, domainId }))) {
          throw appNotFound();
        }
        const locked = (await getAppStack(t, { organizationId: ctx.organizationId, stackId: stack.id })) ?? stack;
        const last = await lastOperation(t, stack.id);
        if (!appStackAddressRemovable(locked, last)) throw notNow(locked, last, "This web address cannot be withdrawn");
        await ctx.audit(t, {
          action: APP_AUDIT_ACTIONS.domainRemove,
          targetType: "app_stack",
          targetId: stack.id,
          details: { domainId, hostname: row.hostname },
        });
        return this.#queueFollow(ctx, t, locked, before, "refuse");
      }),
    );
    await this.#reconcile(stack, [], false, queued);
    return this.list(stack);
  }

  /** Looks this one address up now, at most every 10 seconds; not audited. */
  public async check(stack: AppStackRow, domainId: string, now = new Date()): Promise<AppStackDomainDto[]> {
    const row = await this.#row(stack, domainId);
    if (!recentlyChecked(row.dnsCheckedAt, now)) {
      await updateAppStackDomainState(this.dbClient.db, { domainId, set: { dnsNextCheckAt: now, dnsAttempts: 0 } });
      await this.#reconcile(stack, [domainId]);
    }
    return this.list(stack);
  }

  /** The pair must be an ingress of the desired plan, or of the template for a draft. */
  async #assertTarget(db: DatabaseExecutor, stack: AppStackRow, input: { readonly componentKey: string; readonly port: number }): Promise<void> {
    if (!(await this.#targets(db, stack)).some((t) => t.componentKey === input.componentKey && t.port === input.port)) {
      const message = "This web address cannot point at that part of the application.";
      throw appRefusal("VALIDATION_ERROR", message, { field: "componentKey", message, reason: "unknown_ingress" });
    }
  }

  /**
   * A path sends its requests to an ingress of the revision that runs, whose plan the routes are published with, and of
   * the desired one, which a deploy installs as it is: a target missing from either would stop routing unseen.
   */
  async #assertPathTargets(db: DatabaseExecutor, stack: AppStackRow, paths: readonly AppStackDomainPathRoute[]): Promise<void> {
    if (paths.length === 0) return;
    let targets = await this.#targets(db, stack);
    if (stack.appliedRevisionId !== null && stack.appliedRevisionId !== stack.desiredRevisionId) {
      const applied = await this.#revisionIngress(db, stack, stack.appliedRevisionId);
      targets = targets.filter((t) => applied.some((a) => a.componentKey === t.componentKey && a.port === t.port));
    }
    paths.forEach((path, i) => {
      if (!targets.some((t) => t.componentKey === path.componentKey && t.port === path.port)) {
        const message = "This path cannot point at that part of the application.";
        throw appRefusal("VALIDATION_ERROR", message, { field: `pathRoutes.${String(i)}.componentKey`, message, reason: "unknown_ingress" });
      }
    });
  }

  async #targets(db: DatabaseExecutor, stack: AppStackRow): Promise<readonly { componentKey: string; port: number }[]> {
    if (stack.desiredRevisionId !== null) return this.#revisionIngress(db, stack, stack.desiredRevisionId);
    const version = await getAppTemplateVersion(db, { templateId: stack.templateId, versionId: stack.templateVersionId });
    if (!version) throw damaged("The stored application is damaged.");
    return validatedSpec(version.source, this.validation).ingress.map((route) => ({ componentKey: route.service, port: route.port }));
  }

  async #revisionIngress(db: DatabaseExecutor, stack: AppStackRow, revisionId: string): Promise<readonly { componentKey: string; port: number }[]> {
    const revision = await getAppStackRevision(db, { organizationId: stack.organizationId, stackId: stack.id, revisionId });
    const plan = revision ? ApprovedStackPlanSchema.safeParse(revision.plan) : null;
    if (!plan?.success) throw damaged("The stored revision is damaged.");
    return plan.data.ingress;
  }

  /** With the addresses being removed: the customer sees them go. */
  #rows(stack: AppStackRow): Promise<AppStackDomainRow[]> {
    return listAppStackDomains(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id, includeRemoving: true });
  }

  async #row(stack: AppStackRow, domainId: string): Promise<AppStackDomainRow> {
    const row = (await this.#rows(stack)).find((d) => d.id === domainId);
    if (!row) throw appNotFound();
    return row;
  }

  /** The host of the primary address of the stack now, or null when it has none. */
  async #primaryHost(db: DatabaseExecutor, stack: AppStackRow): Promise<string | null> {
    return (await getAppStackPrimaryDomain(db, { organizationId: stack.organizationId, stackId: stack.id }))?.hostname ?? null;
  }

  /**
   * What follows a change of the addresses, in the caller's transaction, which holds the stack row. An application whose
   * template reads its own address (ADR-0036 section 8.12) is given the new primary address by a deploy queued here, with
   * the change itself: the address and the value never differ for longer than the deploy takes, and no other action can
   * come between them. Every other change is the route refresh of today. `refresh` is false when the options of an address
   * changed and the routes do not need one.
   */
  async #queueFollow(
    ctx: AppStackRequestContext,
    t: HostingPanelDatabase,
    locked: AppStackRow,
    before: string | null,
    whileTaskRuns: "wait" | "refuse",
    refresh = true,
  ): Promise<boolean> {
    const host = await this.#primaryHost(t, locked);
    if (host !== before) {
      const candidate = await addressRevision(t, this.validation, locked, host);
      if (candidate !== null) {
        const last = await lastOperation(t, locked.id);
        if (!appStackTakesAddressDeploy(locked, last)) {
          // An open action holds the application: nothing is waited for here, the customer tries again when it ends.
          if (last !== undefined && !isTerminalOperationStatus(last.status)) {
            const message = "Another action is still running on this application. Try again when it ends.";
            throw appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: "operation_running" }, true);
          }
          // Stopped, or a stop that did not finish: a deploy would start it, and the value cannot wait for a start that reads
          // the plan as it is.
          throw notNow(locked, last, "This application reads its own web address, so this change cannot reach it");
        }
        try {
          await queueAddressRevision(t, ctx, locked, candidate);
        } catch (err) {
          // ADR-0042: while a run of a task holds the stack none can be queued; the change is never left half made.
          if ((err as { code?: unknown } | null)?.code !== "RESOURCE_LOCKED" || !(await taskRunHoldsStack(t, locked.id))) throw err;
          throw taskRunning();
        }
        return true;
      }
    }
    return refresh && (await this.#queueRefresh(t, locked, whileTaskRuns));
  }

  /**
   * ADR-0037: the route refresh, in the caller's transaction, when the routes of the stack follow its addresses now:
   * no action can then be queued before the change reaches the route file. ADR-0042: while a run of a task holds the
   * stack (at most its time limit) none can be queued; a new address waits for the observer's first free pass, and a
   * change or a removal, which must reach the route file now, is refused with a reason of its own.
   */
  async #queueRefresh(t: HostingPanelDatabase, locked: AppStackRow, whileTaskRuns: "wait" | "refuse"): Promise<boolean> {
    if (!appStackRoutesFollowAddresses(locked, await lastOperation(t, locked.id))) return false;
    try {
      return (await this.observer?.queueRoutesRefresh(t, locked, new Date())) ?? false;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "RESOURCE_LOCKED" || !(await taskRunHoldsStack(t, locked.id))) throw err;
      if (whileTaskRuns === "wait") return false;
      throw taskRunning();
    }
  }

  /**
   * Best effort: the change is committed and the observer's loop retries. The answer waits for the pass at most
   * APP_STACK_ANSWER_WAIT_MS, as the links do: a pass can wait behind others and then for the server for much longer than
   * the web tier waits for an answer. The pass goes on after that, its errors stay here, and the timer is cleared as soon
   * as the pass ends and never keeps the process alive.
   */
  #reconcile(stack: AppStackRow, forceDnsIds: readonly string[] = [], optionsChanged = false, routesQueued = false): Promise<void> {
    if (!this.observer) return Promise.resolve();
    const opts = { forceDnsIds, ...(optionsChanged ? { optionsChanged } : {}), ...(routesQueued ? { routesQueued } : {}) };
    const pass = this.observer.reconcileStack(stack.organizationId, stack.id, new Date(), opts);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, APP_STACK_ANSWER_WAIT_MS);
      timer.unref();
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      pass.then(done, done);
    });
  }
}

/**
 * ADR-0037: a route file may be in place that nothing rewrites now. After a stop that did not finish the status reads
 * running or degraded, as on applications that take the change, so the reason says that instead.
 */
function notNow(stack: AppStackRow, last: Awaited<ReturnType<typeof lastOperation>>, what: string): ControlPlaneError {
  const unfinished = last?.kind === "stack.stop" && (stack.status === "running" || stack.status === "degraded");
  const message = unfinished
    ? `${what} until the application is stopped again or restarted: its stop did not finish.`
    : `${what} while the application is ${stack.status}.`;
  return appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: unfinished ? "stop_unfinished" : stack.status }, false);
}

/**
 * The latest action on the stack; the caller holds the stack row. A run of a task is none (ADR-0042): it changes neither
 * the containers nor the routes, and one that waits for its lane does not hold the application.
 */
async function lastOperation(db: DatabaseExecutor, stackId: string) {
  const [last] = await db
    .select({
      kind: operations.kind,
      status: operations.status,
      requestedByUserId: operations.requestedByUserId,
      idempotencyKey: operations.idempotencyKey,
    })
    .from(operations)
    .where(
      and(eq(operations.resourceType, APP_STACK_RESOURCE_TYPE), eq(operations.resourceId, stackId), not(eq(operations.kind, APP_STACK_TASK_KIND))),
    )
    .orderBy(desc(operations.submittedAt))
    .limit(1);
  return last;
}
