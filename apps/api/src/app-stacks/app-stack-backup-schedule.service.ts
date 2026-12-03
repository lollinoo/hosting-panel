import { Inject, Injectable } from "@nestjs/common";
import { APP_AUDIT_ACTIONS, type AppStackBackupScheduleDto } from "@hosting-panel/contracts";
import {
  getAppStackBackupSchedule,
  setAppStackBackupSchedule,
  type AppStackBackupScheduleState,
  type AppStackRow,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

/** What the tab shows: the switch, the night that skipped the application and why, and whether the caller may change it. */
function toDto(state: AppStackBackupScheduleState, canChange: boolean): AppStackBackupScheduleDto {
  return {
    enabled: state.enabled,
    lastSkip: state.lastSkip !== null && state.lastRunOn !== null ? { night: state.lastRunOn, reason: state.lastSkip } : null,
    canChange,
  };
}

/**
 * The nightly backup switch of an application (ADR-0038 K12). It is off until someone with `app.control` turns it on, for
 * the applications that exist and for the new ones. A change is audited; a repeat of what is already set is not.
 */
@Injectable()
export class AppStackBackupScheduleService {
  public constructor(@Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient) {}

  public async read(stack: AppStackRow, canChange: boolean): Promise<AppStackBackupScheduleDto> {
    return toDto(await getAppStackBackupSchedule(this.dbClient.db, stack.id), canChange);
  }

  /** The caller's permission to change it is checked by the route; `canChange` is what the answer says of it afterwards. */
  public async set(ctx: AppStackRequestContext, stack: AppStackRow, enabled: boolean, canChange: boolean): Promise<AppStackBackupScheduleDto> {
    const state = await this.dbClient.db.transaction(async (raw) => {
      const tx = raw as unknown as HostingPanelDatabase;
      const written = await setAppStackBackupSchedule(tx, {
        organizationId: ctx.organizationId,
        stackId: stack.id,
        enabled,
        updatedBy: ctx.userId,
      });
      if (written.changed) {
        await ctx.audit(tx, {
          action: APP_AUDIT_ACTIONS.backupScheduleChange,
          targetType: "app_stack",
          targetId: stack.id,
          details: { enabled },
        });
      }
      return written.state;
    });
    return toDto(state, canChange);
  }
}
