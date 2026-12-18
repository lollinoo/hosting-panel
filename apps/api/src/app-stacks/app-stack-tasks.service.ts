import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  appStackTaskRunRefusal,
  type AppStackTaskRunState,
  type AppStackTaskSchedule,
  type AppStackTaskRunsDto,
  type AppStackTasksDto,
  type AppTemplateTask,
} from "@hosting-panel/contracts";
import {
  and,
  appStackHeldForTaskRun,
  enqueueAppStackTaskRunTransactional,
  eq,
  listAppStackTaskRuns,
  listAppStackTaskSchedules,
  listLatestAppStackTaskRuns,
  newAppEntityId,
  operations,
  setAppStackTaskScheduleTransactional,
  type AppStackRow,
  type AppStackTaskRunRow,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { mapAppStackError } from "./app-stack-errors.js";
import { appStackTaskDto, appStackTaskPort, appStackTaskRunDto, installedAppStackTasks } from "./app-stack-tasks.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

export interface AppStackTaskRunAccepted {
  readonly run: AppStackTaskRunRow;
  readonly operationId: string;
  readonly idempotentReplay: boolean;
}

function notRunning(status: string): ControlPlaneError {
  const message = `This action is not possible while the application is ${status}.`;
  return appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: status }, false);
}
const busy = () =>
  new ControlPlaneError("RESOURCE_LOCKED", "Another action is still running on this application. Try again when it ends.", {
    retryable: true,
  });
/** ADR-0042 A5: without the task calls of the executor nothing is queued that could only fail. */
function tasksUnavailable(): ControlPlaneError {
  const message = "Tasks cannot run on this server.";
  return new ControlPlaneError("NOT_SUPPORTED", message, { details: [{ message, reason: "STACK_UNSUPPORTED_FEATURE" }] });
}

/**
 * Tasks of a customer's application (ADR-0042). A request names a task by its key and nothing else: the command is the
 * one the template version of the installed revision declares, and it never passes through here.
 */
@Injectable()
export class AppStackTasksService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) private readonly validation: AppTemplateValidationOptions,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  async #resolveExecutor(stackId: string): Promise<ResolvedSiteExecutor> {
    if (!this.nodeRouter) {
      return { hostId: null, isRemote: false, executor: this.executor };
    }
    return this.nodeRouter.getExecutorForAppStack(stackId, { requireAvailable: false });
  }

  /**
   * The tasks of the installed version, in the order of the template; none when nothing is installed. `mayControl`: the
   * caller holds `app.control`, which the run route asks for; the list itself needs `app.read` only.
   */
  public async list(stack: AppStackRow, mayControl: boolean, now = new Date()): Promise<AppStackTasksDto> {
    const db = this.dbClient.db;
    const run = await this.#runState(stack, mayControl);
    const installed = await installedAppStackTasks(db, stack, this.validation);
    if (!installed || installed.tasks.length === 0) return { tasks: [], run };
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const schedules = new Map((await listAppStackTaskSchedules(db, scope)).map((row) => [row.taskKey, row]));
    const latest = new Map((await listLatestAppStackTaskRuns(db, scope, now)).map((row) => [row.taskKey, row]));
    return { tasks: installed.tasks.map((task) => appStackTaskDto(task, schedules.get(task.key), latest.get(task.key), now)), run };
  }

  /**
   * What the run route would answer for any task now, in the order it checks: the permission, the executor's task calls,
   * then the lock and status table of the enqueue (the same function, over both locks it reads). Nothing is stored.
   */
  async #runState(stack: AppStackRow, mayControl: boolean): Promise<AppStackTaskRunState> {
    const refused = (reason: NonNullable<AppStackTaskRunState["reason"]>): AppStackTaskRunState => ({ allowed: false, reason });
    if (!mayControl) return refused("forbidden");
    let resolved: ResolvedSiteExecutor;
    try {
      resolved = await this.#resolveExecutor(stack.id);
    } catch {
      return refused("unavailable");
    }
    if (appStackTaskPort({ executor: resolved.executor, config: this.config }) === null) return refused("unavailable");
    const reason = appStackTaskRunRefusal(stack.status, stack.appliedRevisionId, await appStackHeldForTaskRun(this.dbClient.db, stack.id));
    return reason === null ? { allowed: true, reason: null } : refused(reason);
  }

  /** The last runs of one task, newest first, with what they printed. */
  public async runs(stack: AppStackRow, taskKey: string, now = new Date()): Promise<AppStackTaskRunsDto> {
    await this.#task(stack, taskKey);
    const rows = await listAppStackTaskRuns(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id, taskKey }, now);
    return { runs: rows.map(appStackTaskRunDto) };
  }

  /**
   * Queues one run. Refused while the application is being changed, is stopped or was never installed, and (422) when the
   * executor has no task calls.
   */
  public async run(ctx: AppStackRequestContext, stack: AppStackRow, taskKey: string): Promise<AppStackTaskRunAccepted> {
    const db = this.dbClient.db;
    const requestHash = canonicalRequestHash({
      route: APP_AUDIT_ACTIONS.taskRun,
      organizationId: ctx.organizationId,
      stackId: stack.id,
      body: { taskKey },
    });
    // A retry of a request that was accepted is answered as before, whatever the application runs by now.
    const replay = await this.#keyUsed(ctx);
    if (!replay) {
      if (this.config.runtimeBackend === "disabled") throw tasksUnavailable();
      const resolved = await this.#resolveExecutor(stack.id);
      if (appStackTaskPort({ executor: resolved.executor, config: this.config }) === null) {
        if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
          throw new ControlPlaneError(
            "NODE_TUNNEL_OFFLINE",
            "The server hosting this resource is temporarily unavailable. Try again in a moment.",
            { retryable: true },
          );
        }
        throw tasksUnavailable();
      }
    }
    const found = replay ? null : await this.#task(stack, taskKey);
    const result = await guardedApp(mapAppStackError, () =>
      db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        const r = await enqueueAppStackTaskRunTransactional(t, {
          organizationId: ctx.organizationId,
          stackId: stack.id,
          taskKey,
          runId: newAppEntityId("srun"),
          componentKey: found?.task.service ?? "",
          appliedRevisionId: found?.revisionId ?? "",
          request: { trigger: "manual", requestedByUserId: ctx.userId, idempotencyKey: ctx.idempotencyKey, requestHash },
        });
        if (r.outcome === "queued" && !r.idempotentReplay) {
          await ctx.audit(t, {
            action: APP_AUDIT_ACTIONS.taskRun,
            targetType: "app_stack",
            targetId: stack.id,
            details: { taskKey, runId: r.run.id, operationId: r.operationId },
          });
        }
        return r;
      }),
    );
    if (result.outcome === "queued") return result;
    if (result.outcome === "refused" && result.reason === "not_running") throw notRunning(result.status);
    throw busy();
  }

  /** When the task runs by itself; "never" removes the schedule. */
  public async setSchedule(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    taskKey: string,
    schedule: AppStackTaskSchedule,
  ): Promise<AppStackTasksDto> {
    await this.#task(stack, taskKey);
    await guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        const saved = await setAppStackTaskScheduleTransactional(t, {
          organizationId: ctx.organizationId,
          stackId: stack.id,
          taskKey,
          schedule,
          changedBy: ctx.userId,
        });
        // The same schedule saved again is not a change: nothing was written, so nothing is audited.
        if (!saved.changed) return;
        await ctx.audit(t, {
          action: APP_AUDIT_ACTIONS.taskSchedule,
          targetType: "app_stack",
          targetId: stack.id,
          details: {
            taskKey,
            frequency: schedule.frequency,
            ...("hourUtc" in schedule ? { hourUtc: schedule.hourUtc } : {}),
            ...("weekday" in schedule ? { weekday: schedule.weekday } : {}),
          },
        });
      }),
    );
    // The caller was let in by `app.control`, which this route asks for.
    return this.list(stack, true);
  }

  /** The task of the installed version: 409 when nothing is installed, 404 when that version has no such task. */
  async #task(stack: AppStackRow, taskKey: string): Promise<{ task: AppTemplateTask; revisionId: string }> {
    const installed = await installedAppStackTasks(this.dbClient.db, stack, this.validation);
    if (!installed) throw notRunning(stack.status);
    const task = installed.tasks.find((candidate) => candidate.key === taskKey);
    if (!task) throw appNotFound();
    return { task, revisionId: installed.revisionId };
  }

  async #keyUsed(ctx: AppStackRequestContext): Promise<boolean> {
    const [prior] = await this.dbClient.db
      .select({ id: operations.id })
      .from(operations)
      .where(and(eq(operations.organizationId, ctx.organizationId), eq(operations.idempotencyKey, ctx.idempotencyKey)))
      .limit(1);
    return prior !== undefined;
  }
}
