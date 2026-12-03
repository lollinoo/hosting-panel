import { Inject, Injectable } from "@nestjs/common";
import {
  APP_STACK_ID_PATTERN,
  SetAppStackBackupTargetsInputSchema,
  type AdminAppStackDto,
  type AppStackBackupTargetsDto,
  type AppStackComponentLogsDto,
} from "@hosting-panel/contracts";
import {
  BackupTargetsRepositoryError,
  and,
  appStacks,
  eq,
  getAppStackTargetIds,
  isNull,
  organizations,
  setAppStackTargets,
  type AppStackRow,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { appNotFound } from "../app-templates/app-template-errors.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { AppStacksService } from "./app-stacks.service.js";

/**
 * The server administrator's view of one customer's application (ADR-0041): its page and the logs of a component, and
 * the backup destinations the administrator chose for it (ADR-0038 K13).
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
      components: detail.components.map((c) => ({ key: c.key, health: c.health })),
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
    return { targetIds: await getAppStackTargetIds(this.dbClient.db, stack.id) };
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
    return { targetIds: await getAppStackTargetIds(this.dbClient.db, stack.id) };
  }
}
