import { Inject, Injectable } from "@nestjs/common";
import {
  APP_STACK_ID_PATTERN,
  AdminAppStackRecreateRequestSchema,
  type AdminAppStackDto,
  type AdminAppStackRecreateAcceptedDto,
  type AppStackComponentLogsDto,
} from "@hosting-panel/contracts";
import { and, appStacks, eq, isNull, organizations, type AppStackRow, type DatabaseClient } from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { appNotFound, appRefusal } from "../app-templates/app-template-errors.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { AppStacksService, type AppStackRequestContext } from "./app-stacks.service.js";

/**
 * The server administrator's view of one customer's application (ADR-0041): its page and the logs of a component.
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

  /** The page of one application: who it belongs to and its components; no parameter, secret, volume or plan. */
  public async detail(stackId: string): Promise<AdminAppStackDto> {
    const { stack, organizationName } = await this.require(stackId);
    // The administrator's page offers none of the customer's actions: no permission, so no action on offer.
    const detail = await this.stacks.detail(stack, () => false);
    const profiles = await this.stacks.runProfiles(stack);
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
    };
  }

  /**
   * Replaces the container of one component of a customer's application (ADR-0041), the only change an administrator
   * makes to it. The administrator types the component's key again; the rest is the customer's own restart rule: the
   * application is locked, its dependants restart, nothing is pulled. Returns the customer's organisation for the audit row.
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
}
