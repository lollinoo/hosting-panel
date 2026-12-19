import { describe, expect, it } from "vitest";
import {
  ALERT_KINDS,
  ALERT_SEVERITY,
  APP_AUDIT_ACTIONS,
  APP_STACK_BACKUP_KINDS,
  APP_STACK_BACKUP_SKIP_REASONS,
  APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX,
  APP_STACK_STATUSES,
  AppStackBackupDtoSchema,
  AppStackBackupScheduleDtoSchema,
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX,
  RESERVED_IDEMPOTENCY_KEY_PREFIXES,
  UpdateAppStackBackupScheduleInputSchema,
  WARM_SYNC_IDEMPOTENCY_KEY_PREFIX,
  appStackScheduledBackupSkip,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
} from "../src/index.js";

const guards = (value: unknown): string[][] => [
  findPlaintextSecretKeys(value),
  findForbiddenPublicDtoKeys(value),
  findPemValues(value),
];

describe("application backups every night (#59): kinds and skips", () => {
  it("a backup the nightly phase made has a kind of its own", () => {
    expect(APP_STACK_BACKUP_KINDS).toEqual(["manual", "pre_restore", "scheduled"]);
    const dto = {
      id: "sbak_0123456789abcdef01234567",
      kind: "scheduled",
      status: "succeeded",
      problem: null,
      sizeBytes: 10,
      volumeKeys: ["data"],
      copies: [{ priority: 1, status: "succeeded", problem: null }],
      startedAt: "2026-12-03T02:00:00.000Z",
      finishedAt: "2026-12-03T02:01:00.000Z",
      restore: null,
      restorable: true,
      incompleteData: false,
      lacksCurrentData: false,
    };
    expect(AppStackBackupDtoSchema.parse(dto).kind).toBe("scheduled");
  });

  it("only a running or a stopped application is saved, and every other status has its reason", () => {
    const answers = Object.fromEntries(APP_STACK_STATUSES.map((status) => [status, appStackScheduledBackupSkip(status)]));
    expect(answers).toEqual({
      draft: "not_ready",
      queued: "operation_in_progress",
      deploying: "operation_in_progress",
      running: null,
      degraded: "degraded",
      failed: "failed",
      unknown: "unknown",
      stopping: "operation_in_progress",
      stopped: null,
      starting: "operation_in_progress",
      updating: "operation_in_progress",
      deleting: "not_ready",
      deleted: "not_ready",
      delete_failed: "not_ready",
    });
    for (const reason of Object.values(answers)) {
      if (reason !== null) expect(APP_STACK_BACKUP_SKIP_REASONS).toContain(reason);
    }
    expect(APP_STACK_BACKUP_SKIP_REASONS).toEqual(["operation_in_progress", "degraded", "failed", "unknown", "no_data", "no_space", "not_ready", "queue_failed", "no_destination"]);
  });

  it("the key of the night has a prefix of its own, which a customer's key never takes (ADR-0038 K12)", () => {
    expect(APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX).toBe("app-backup:");
  });

  it("the keys the server builds for its own work are one reserved list, and the night's prefix is in it (#354)", () => {
    expect(FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX).toBe("failover-restore:");
    expect(HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX).toBe("host-drain:");
    expect(WARM_SYNC_IDEMPOTENCY_KEY_PREFIX).toBe("warm-sync:");
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toEqual([
      "app-backup:",
      "app-prune:",
      "failover-restore:",
      "host-drain:",
      "panel-backup:",
      "resume:",
      "warm-sync:",
    ]);
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toContain(APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX);
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toContain(FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX);
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toContain(HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX);
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toContain(WARM_SYNC_IDEMPOTENCY_KEY_PREFIX);
    // Every prefix ends with the separator and no prefix starts another, so a key matches one prefix at most.
    for (const prefix of RESERVED_IDEMPOTENCY_KEY_PREFIXES) {
      expect(prefix).toMatch(/^[a-z][a-z-]*:$/);
      expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES.filter((other) => other.startsWith(prefix))).toEqual([prefix]);
    }
  });
});

describe("application backups every night (#59): the switch", () => {
  it("the DTO says whether it is on, the last night that was skipped and whether this viewer may change it", () => {
    const dto = { enabled: true, lastSkip: { night: "2026-12-02", reason: "no_space" }, canChange: false };
    expect(AppStackBackupScheduleDtoSchema.parse(dto)).toEqual(dto);
    expect(AppStackBackupScheduleDtoSchema.parse({ enabled: false, lastSkip: null, canChange: true }).lastSkip).toBeNull();
    expect(guards(dto)).toEqual([[], [], []]);
    expect(AppStackBackupScheduleDtoSchema.safeParse({ ...dto, lastSkip: { night: "yesterday", reason: "no_space" } }).success).toBe(false);
    expect(AppStackBackupScheduleDtoSchema.safeParse({ ...dto, lastSkip: { night: "2026-12-02", reason: "a path" } }).success).toBe(false);
    expect(AppStackBackupScheduleDtoSchema.safeParse({ ...dto, enabled: "yes" }).success).toBe(false);
  });

  it("the input is one boolean and nothing else", () => {
    expect(UpdateAppStackBackupScheduleInputSchema.parse({ enabled: true })).toEqual({ enabled: true });
    for (const bad of [{}, { enabled: "true" }, { enabled: true, targetId: "x" }, { enabled: null }]) {
      expect(UpdateAppStackBackupScheduleInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("names the audit rows of the switch and of a backup the phase queued", () => {
    expect(APP_AUDIT_ACTIONS.backupScheduleChange).toBe("app.stack.backup.schedule");
    expect(APP_AUDIT_ACTIONS.backupScheduled).toBe("app.stack.backup.scheduled");
  });
});

describe("application backups every night (#59): the alert", () => {
  it("app_backup_failed is a warning, listed with the other kinds", () => {
    expect(ALERT_KINDS).toContain("app_backup_failed");
    expect(ALERT_SEVERITY.app_backup_failed).toBe("warning");
  });
});
