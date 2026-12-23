import { Inject, Injectable } from "@nestjs/common";
import {
  APP_STACK_ID_PATTERN,
  PLATFORM_OPS_ORG_ID,
  SetAppStackBackupTargetsInputSchema,
  AdminAppStackRecreateRequestSchema,
  type AdminAppStackDto,
  type AdminAppStackRecreateAcceptedDto,
  type AdminCreateAppStackInput,
  type AppStackBackupTargetsDto,
  type AppStackComponentLogsDto,
  type AppStackSecretStateDto,
  type DeployAppStackInput,
  type SetAppStackSecretInput,
} from "@hosting-panel/contracts";
import {
  BackupTargetsRepositoryError,
  and,
  appStacks,
  eq,
  findAppStackHostInfo,
  getAppStackTargetIds,
  hostAllocations,
  isNull,
  organizations,
  setAppStackTargets,
  type AppStackRow,
  type AppStackWriteResult,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { appNotFound, appRefusal } from "../app-templates/app-template-errors.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { AppStacksService, type AppStackRequestContext } from "./app-stacks.service.js";

/**
 * The server administrator's view of one customer's application (ADR-0041): its page and the logs of a component, and
 * the backup destinations the administrator chose for it (ADR-0038 K14).
 * Both are read by the customer's own code, so the administrator sees what the customer sees: the same components
 * in the same order, the same effective health, the same log lines with the same secrets masked.
 */
@Injectable()
export class AdminAppStacksService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(AppStacksService) private readonly stacks: AppStacksService,
  ) {}

  /** Any customer's live application by its id; an unknown or deleted one is 404. */
  public async require(stackId: string): Promise<{ readonly stack: AppStackRow; readonly organizationName: string }> {
    if (!APP_STACK_ID_PATTERN.test(stackId)) throw appNotFound();
    const [row] = await this.dbClient.db
      .select({ stack: appStacks, organizationName: organizations.name })
      .from(appStacks)
      .innerJoin(organizations, eq(organizations.id, appStacks.organizationId))
      .where(and(eq(appStacks.id, stackId), isNull(appStacks.deletedAt)))
      .limit(1);
    if (!row) throw appNotFound();
    return row;
  }

  /**
   * Resolves an active customer organisation for an admin-created application stack; when no explicit host/pool is
   * given, requires an existing active allocation (preserving legacy unassigned-customer refusal).
   */
  public async resolveCustomerOrganization(
    ownerOrganizationId: string,
    options?: { readonly requireExistingAllocation?: boolean },
  ): Promise<string> {
    if (ownerOrganizationId === PLATFORM_OPS_ORG_ID) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Choose a customer.", {
        details: [{ field: "ownerOrganizationId", message: "Choose a customer." }],
      });
    }
    const requireExistingAllocation = options?.requireExistingAllocation ?? true;
    const [row] = requireExistingAllocation
      ? await this.dbClient.db
          .select({ id: organizations.id })
          .from(organizations)
          .innerJoin(hostAllocations, and(eq(hostAllocations.organizationId, organizations.id), eq(hostAllocations.status, "active")))
          .where(and(eq(organizations.id, ownerOrganizationId), isNull(organizations.deletedAt)))
          .limit(1)
      : await this.dbClient.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, ownerOrganizationId), isNull(organizations.deletedAt)))
          .limit(1);
    if (!row) throw new ControlPlaneError("NOT_FOUND", "This customer was not found. Pick one from the list.");
    return row.id;
  }

  /** Creates an application stack for a chosen customer organisation using the customer's own validation, limits and compile rules. */
  public async create(
    rawInput: AdminCreateAppStackInput,
    who: {
      readonly userId: string;
      readonly idempotencyKey: string;
      readonly audit: (organizationId: string) => AppStackRequestContext["audit"];
    },
  ): Promise<{ readonly organizationId: string; readonly result: AppStackWriteResult }> {
    const { ownerOrganizationId, ...input } = rawInput;
    const explicitPlacement = input.hostId !== undefined || input.nodePoolId !== undefined;
    const organizationId = await this.resolveCustomerOrganization(ownerOrganizationId, {
      requireExistingAllocation: !explicitPlacement,
    });
    const ctx: AppStackRequestContext = {
      organizationId,
      userId: who.userId,
      idempotencyKey: who.idempotencyKey,
      audit: who.audit(organizationId),
    };
    const result = await this.stacks.create(ctx, input, { placementAccess: "admin" });
    return { organizationId, result };
  }

  /** Sets a customer-supplied secret on a draft application before its initial deploy; refuses already-deployed stacks. */
  public async setDraftSecret(
    stackId: string,
    input: SetAppStackSecretInput,
    who: {
      readonly userId: string;
      readonly audit: (organizationId: string) => AppStackRequestContext["audit"];
    },
  ): Promise<AppStackSecretStateDto> {
    const { stack } = await this.require(stackId);
    if (stack.status !== "draft") {
      const message = `This action is not possible while the application is ${stack.status}.`;
      throw appRefusal("RESOURCE_LOCKED", message, { field: "status", message, reason: stack.status }, false);
    }
    const ctx: AppStackRequestContext = {
      organizationId: stack.organizationId,
      userId: who.userId,
      idempotencyKey: "",
      audit: who.audit(stack.organizationId),
    };
    return this.stacks.setSecret(ctx, stack, input);
  }

  /** Queues the initial deploy of a draft application after its secrets are stored; idempotent retries still replay. */
  public async deployDraft(
    stackId: string,
    input: DeployAppStackInput,
    who: {
      readonly userId: string;
      readonly idempotencyKey: string;
      readonly audit: (organizationId: string) => AppStackRequestContext["audit"];
    },
  ): Promise<{ readonly organizationId: string; readonly result: AppStackWriteResult }> {
    const { stack } = await this.require(stackId);
    const ctx: AppStackRequestContext = {
      organizationId: stack.organizationId,
      userId: who.userId,
      idempotencyKey: who.idempotencyKey,
      audit: who.audit(stack.organizationId),
    };
    const result = await this.stacks.deploy(ctx, stack, input, { draftOnly: true });
    return { organizationId: stack.organizationId, result };
  }

  /** The page of one application: who it belongs to, its components and the keys of its volumes; no parameter, secret, volume name or plan. */
  public async detail(stackId: string): Promise<AdminAppStackDto> {
    const { stack, organizationName } = await this.require(stackId);
    // The administrator's page offers none of the customer's actions: no permission, so no action on offer.
    const detail = await this.stacks.detail(stack, () => false);
    const [profiles, hostInfo] = await Promise.all([
      this.stacks.runProfiles(stack),
      findAppStackHostInfo(this.dbClient.db, stack.id),
    ]);
    return {
      id: detail.id,
      name: detail.name,
      organizationId: stack.organizationId,
      organizationName,
      templateId: detail.templateId,
      templateName: detail.templateName,
      versionNumber: detail.templateVersionNumber,
      status: detail.status,
      primaryHostname: detail.primaryHostname,
      olderSettings: detail.olderSettings,
      // Only a standard component is offered the recreation; one with no plan to read is shown as the strict default.
      components: detail.components.map((c) => ({ key: c.key, health: c.health, profile: profiles.get(c.key) ?? "strict" })),
      // The volumes the administrator may open (ADR-0045): the ones that exist, by key.
      volumes: detail.volumes.filter((v) => v.status === "present").map((v) => ({ key: v.key })),
      ...(hostInfo
        ? {
            hostId: hostInfo.hostId,
            hostHostname: hostInfo.hostHostname,
            nodePoolId: hostInfo.nodePoolId,
            faultDomainName: hostInfo.faultDomainName,
          }
        : {}),
    };
  }

  /**
   * Replaces the container of one component of a customer's application (ADR-0041), the only change an administrator
   * makes to the application itself (its files are another route, ADR-0045). The administrator types the component's
   * key again; the rest is the customer's own restart rule: the application is locked, its dependants restart,
   * nothing is pulled. Returns the customer's organisation for the audit row.
   */
  public async recreate(
    stackId: string,
    componentKey: string,
    rawBody: unknown,
    who: {
      readonly userId: string;
      readonly idempotencyKey: string;
      readonly audit: (organizationId: string) => AppStackRequestContext["audit"];
    },
  ): Promise<{ readonly organizationId: string; readonly replay: boolean; readonly data: AdminAppStackRecreateAcceptedDto }> {
    const input = AdminAppStackRecreateRequestSchema.parse(rawBody ?? {});
    if (input.confirmComponentKey !== componentKey) {
      const message = "Type the key of the part of the application to confirm.";
      throw appRefusal("VALIDATION_ERROR", message, { field: "confirmComponentKey", message, reason: "confirmation_mismatch" });
    }
    const { stack } = await this.require(stackId);
    const ctx: AppStackRequestContext = {
      organizationId: stack.organizationId,
      userId: who.userId,
      idempotencyKey: who.idempotencyKey,
      audit: who.audit(stack.organizationId),
    };
    const result = await this.stacks.recreateComponent(ctx, stack, componentKey);
    if (result.operation === null) throw new ControlPlaneError("INTERNAL_ERROR", "The recreation was not queued.");
    return {
      organizationId: stack.organizationId,
      replay: result.idempotentReplay,
      data: { stackId, componentKey, operationId: result.operation.id },
    };
  }

  /** The last lines of one component, masked; also returns the customer the application belongs to, for the audit row. */
  public async logs(
    stackId: string,
    componentKey: string,
    tail: number,
  ): Promise<{ readonly organizationId: string; readonly logs: AppStackComponentLogsDto }> {
    const { stack } = await this.require(stackId);
    return { organizationId: stack.organizationId, logs: await this.stacks.logs(stack, componentKey, tail) };
  }

  /** The choice as it is stored, one that was archived since included; null = the destinations of the default policy. */
  public async backupTargets(stackId: string): Promise<AppStackBackupTargetsDto> {
    const { stack } = await this.require(stackId);
    return { targetIds: await getAppStackTargetIds(this.dbClient.db, stack.id, true) };
  }

  /**
   * Replaces the choice of one application. A destination that does not exist or is archived is 404 (nothing is written);
   * `null` goes back to the default destinations. `audit` writes the row in the same transaction as the choice, so a choice
   * and its record stand or fall together.
   */
  public async setBackupTargets(
    stackId: string,
    rawInput: unknown,
    audit: (tx: DatabaseExecutor, organizationId: string, targetIds: string[] | null) => Promise<void>,
  ): Promise<AppStackBackupTargetsDto> {
    const { stack } = await this.require(stackId);
    const input = SetAppStackBackupTargetsInputSchema.parse(rawInput ?? {});
    await this.dbClient.db.transaction(async (tx) => {
      try {
        await setAppStackTargets(tx, stack.id, input.targetIds);
      } catch (err) {
        if (!(err instanceof BackupTargetsRepositoryError)) throw err;
        // The application deleted since `require` read it: the same answer as a request that comes a moment later.
        if (err.reason === "stack_not_found") throw appNotFound();
        if (err.code === "NOT_FOUND") throw new ControlPlaneError("NOT_FOUND", "Backup destination not found");
        throw new ControlPlaneError(err.code, err.reason, { details: [{ message: err.reason, reason: err.reason }] });
      }
      await audit(tx, stack.organizationId, input.targetIds);
    });
    return { targetIds: await getAppStackTargetIds(this.dbClient.db, stack.id, true) };
  }
}
