import { describe, expect, it } from "vitest";
import {
  APP_AUDIT_ACTIONS,
  APP_ID_PREFIXES,
  APP_STACK_BACKUP_OPERATION_KINDS,
  APP_STACK_BACKUP_STEP_KEYS,
  APP_STACK_BACKUP_STEP_LABELS,
  APP_STACK_BACKUP_STEPS_BY_KIND,
  APP_STACK_OPERATION_KINDS,
  APP_STACK_STATUSES,
  AdminAppStackBackupsDtoSchema,
  AppStackBackupDtoSchema,
  AppStackBackupOperationPayloadSchema,
  AppStackBackupsDtoSchema,
  BACKUP_JOB_ID_PATTERN,
  BACKUPS_RESULT_SCHEMAS,
  BackupsIpcRequestSchema,
  HEAVY_BACKUP_OPERATION_KINDS,
  OPERATION_KINDS,
  PERMISSION_KEYS,
  PrepareAppStackDownloadInputSchema,
  RestoreAppStackBackupInputSchema,
  appStackBackupEnqueueTarget,
  appStackBackupOperationSteps,
  canTransitionAppStack,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
} from "../src/index.js";

const OP = `op_${"0123456789abcdef".repeat(2)}`;
const STACK = "stk_0123456789abcdef01234567";
const SNAPSHOT = "ab".repeat(32);
const LOCAL_TARGET = { kind: "local", targetId: `bkt_${"0123456789abcdef".repeat(2)}` };

const guards = (value: unknown): string[][] => [
  findPlaintextSecretKeys(value),
  findForbiddenPublicDtoKeys(value),
  findPemValues(value),
];

describe("application backups: operations", () => {
  it("four kinds of their own, after the seven stack kinds", () => {
    expect(APP_STACK_BACKUP_OPERATION_KINDS).toEqual(["stack.backup", "stack.restore", "stack.prune", "stack.download"]);
    for (const kind of APP_STACK_BACKUP_OPERATION_KINDS) {
      expect(OPERATION_KINDS).toContain(kind);
      expect(APP_STACK_OPERATION_KINDS as readonly string[]).not.toContain(kind);
      // The sites' hourly limit list stays as it is: applications have their own limit.
      expect(HEAVY_BACKUP_OPERATION_KINDS as readonly string[]).not.toContain(kind);
    }
  });

  it("steps by kind", () => {
    for (const kind of APP_STACK_BACKUP_OPERATION_KINDS) {
      for (const step of APP_STACK_BACKUP_STEPS_BY_KIND[kind]) expect(APP_STACK_BACKUP_STEP_KEYS).toContain(step);
    }
    expect(appStackBackupOperationSteps("stack.backup").map((s) => s.key)).toEqual([
      "validate", "unpublish", "stop", "copy", "settle",
    ]);
    expect(appStackBackupOperationSteps("stack.restore").map((s) => s.key)).toEqual([
      "validate", "unpublish", "stop", "copy", "restore", "settle",
    ]);
    expect(appStackBackupOperationSteps("stack.prune")).toEqual([
      { key: "validate", label: "Check the request" },
      { key: "expire", label: "Remove old backups" },
      { key: "settle", label: "Finish" },
    ]);
    // The download only prepares a file from a copy: the application is never stopped, so no stop or copy step.
    expect(appStackBackupOperationSteps("stack.download")).toEqual([
      { key: "validate", label: "Check the request" },
      { key: "prepare", label: "Prepare the download" },
      { key: "settle", label: "Finish" },
    ]);
  });

  it("step labels name no technical object", () => {
    for (const key of APP_STACK_BACKUP_STEP_KEYS) {
      expect(APP_STACK_BACKUP_STEP_LABELS[key], key).not.toMatch(/container|image|volume|service|network|template|restic|snapshot/i);
    }
  });

  it("a live application is stopped first, a stopped one stays stopped, anything else is refused", () => {
    const accepted = { running: "stopping", degraded: "stopping", failed: "stopping", stopped: "stopped" } as const;
    for (const status of APP_STACK_STATUSES) {
      const target = appStackBackupEnqueueTarget(status);
      expect(target, status).toBe((accepted as Record<string, string>)[status] ?? null);
      if (target !== null && target !== status) expect(canTransitionAppStack(status, target), status).toBe(true);
    }
    expect(canTransitionAppStack("stopping", "stopped")).toBe(true);
  });

  it("the outbox payload carries ids only and passes the secret guards", () => {
    const business = { stackId: STACK, backupId: "sbak_0123456789abcdef01234567", sourceBackupId: null };
    const payload = { operationId: OP, organizationId: "org_1", kind: "stack.backup", resourceType: "stack", resourceId: STACK, ...business };
    expect(guards(payload)).toEqual([[], [], []]);
    expect(AppStackBackupOperationPayloadSchema.parse(payload)).toEqual(business);
    expect(AppStackBackupOperationPayloadSchema.parse({ stackId: STACK, backupId: null, sourceBackupId: null }).backupId).toBeNull();
    expect(AppStackBackupOperationPayloadSchema.safeParse({ ...business, stackId: "Stk-1" }).success).toBe(false);
  });

  it("no new permission; two audit actions; two id prefixes", () => {
    // Backups of applications use the application permissions that exist: the list of those is unchanged.
    expect(PERMISSION_KEYS.filter((key) => key.startsWith("app."))).toEqual([
      "app.read",
      "app.create",
      "app.update",
      "app.control",
      "app.delete",
    ]);
    expect(APP_AUDIT_ACTIONS.backupCreate).toBe("app.stack.backup.create");
    expect(APP_AUDIT_ACTIONS.backupRestore).toBe("app.stack.backup.restore");
    expect(APP_ID_PREFIXES.backup).toBe("sbak");
    expect(APP_ID_PREFIXES.backupCopy).toBe("sbkc");
  });
});

describe("application backups: DTO and inputs", () => {
  const dto = {
    id: "sbak_0123456789abcdef01234567",
    kind: "manual",
    status: "partial",
    problem: null,
    sizeBytes: 1024,
    volumeKeys: ["data", "db"],
    copies: [
      { priority: 1, status: "succeeded", problem: null },
      { priority: 2, status: "failed", problem: "unreachable" },
    ],
    startedAt: "2026-11-23T10:00:00.000Z",
    finishedAt: "2026-11-23T10:05:00.000Z",
    restore: { status: "failed", problem: "interrupted", at: "2026-11-23T11:00:00.000Z" },
    restorable: true,
    incompleteData: false,
    lacksCurrentData: true,
  };

  it("a backup row names no destination, address, path or key", () => {
    expect(AppStackBackupDtoSchema.parse(dto)).toEqual(dto);
    expect(guards(dto)).toEqual([[], [], []]);
    expect(Object.keys(dto.copies[0] ?? {})).toEqual(["priority", "status", "problem"]);
    expect(AppStackBackupsDtoSchema.parse({ backups: [dto], unavailableReason: "no_destination", goBackTo: dto.id }).backups).toHaveLength(1);
    expect(AppStackBackupsDtoSchema.safeParse({ backups: [], unavailableReason: "other", goBackTo: null }).success).toBe(false);
    expect(AppStackBackupsDtoSchema.safeParse({ backups: [], unavailableReason: null, goBackTo: "../other" }).success).toBe(false);
  });

  it("says whether the backup lacks data the application has now, as a boolean and never as a name (#268)", () => {
    expect(AppStackBackupDtoSchema.parse({ ...dto, lacksCurrentData: false }).lacksCurrentData).toBe(false);
    for (const lacksCurrentData of [undefined, null, "data", ["data"]]) {
      expect(AppStackBackupDtoSchema.safeParse({ ...dto, lacksCurrentData }).success, String(lacksCurrentData)).toBe(false);
    }
  });

  it("a restore asks for the application's name and nothing else", () => {
    expect(RestoreAppStackBackupInputSchema.parse({ confirmName: "Shop" })).toEqual({ confirmName: "Shop" });
    expect(RestoreAppStackBackupInputSchema.safeParse({}).success).toBe(false);
    expect(RestoreAppStackBackupInputSchema.safeParse({ confirmName: "Shop", targetId: "x" }).success).toBe(false);
  });
});

describe("application backups: the administrator's download (#61)", () => {
  const row = {
    id: "sbak_0123456789abcdef01234567",
    kind: "scheduled",
    startedAt: "2026-11-23T10:00:00.000Z",
    sizeBytes: 2048,
    destinations: [{ targetId: LOCAL_TARGET.targetId, name: "Local disk", kind: "local" }],
    archive: null,
  };

  it("lists the good backups with the name of the destination and the state of an archive", () => {
    const dto = { available: true, backups: [row, { ...row, archive: { status: "ready", readyUntil: "2026-11-23T11:00:00.000Z", problem: null } }] };
    expect(AdminAppStackBackupsDtoSchema.parse(dto)).toEqual(dto);
    expect(guards(dto)).toEqual([[], [], []]);
    for (const status of ["preparing", "failed"] as const) {
      expect(AdminAppStackBackupsDtoSchema.safeParse({ ...dto, backups: [{ ...row, archive: { status, readyUntil: null, problem: null } }] }).success).toBe(true);
    }
    expect(AdminAppStackBackupsDtoSchema.safeParse({ ...dto, backups: [{ ...row, archive: { status: "gone", readyUntil: null, problem: null } }] }).success).toBe(false);
  });

  it("names no path, address, snapshot or secret, and refuses any other key", () => {
    for (const extra of [{ snapshotId: "ab".repeat(32) }, { path: "/srv/x" }, { endpoint: "https://x" }, { jobId: "op_1" }]) {
      expect(AdminAppStackBackupsDtoSchema.safeParse({ available: true, backups: [{ ...row, ...extra }] }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(AdminAppStackBackupsDtoSchema.safeParse({ available: true, backups: [{ ...row, destinations: [] }] }).success).toBe(false);
    expect(AdminAppStackBackupsDtoSchema.safeParse({ available: true, backups: [{ ...row, destinations: [{ ...row.destinations[0], bucket: "b" }] }] }).success).toBe(false);
  });

  it("a request names at most the copy to read, as a destination id", () => {
    expect(PrepareAppStackDownloadInputSchema.parse({})).toEqual({});
    expect(PrepareAppStackDownloadInputSchema.parse({ targetId: LOCAL_TARGET.targetId })).toEqual({ targetId: LOCAL_TARGET.targetId });
    for (const bad of [{ targetId: "../x" }, { format: "tar.age" }, { recipient: "age1x" }, { path: "/x" }]) {
      expect(PrepareAppStackDownloadInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("application backups: executor requests", () => {
  const start = { action: "stackStart", jobId: OP, stackId: STACK, organizationId: "org_1", volumeKeys: ["data", "db"], target: LOCAL_TARGET };
  const restore = { ...start, action: "stackRestore", jobId: `${OP}-apply`, snapshotId: SNAPSHOT };
  const forget = { action: "stackForget", jobId: `${OP}-forget`, stackId: STACK, target: LOCAL_TARGET, snapshotIds: [SNAPSHOT] };
  const ok = (value: unknown): boolean => BackupsIpcRequestSchema.safeParse(value).success;

  it("accepts the three closed requests", () => {
    expect(ok(start)).toBe(true);
    expect(ok({ ...start, jobId: `${OP}-t2` })).toBe(true);
    expect(ok(restore)).toBe(true);
    expect(ok({ ...restore, sourceStackId: STACK })).toBe(true);
    expect(ok({ ...restore, sourceStackId: "../other" })).toBe(false);
    expect(ok({ ...start, sourceStackId: STACK })).toBe(false);
    expect(ok({ ...forget, sourceStackId: STACK })).toBe(false);
    expect(ok(forget)).toBe(true);
    expect(ok({ ...forget, jobId: `${OP}-forget-t2` })).toBe(true);
    for (const action of ["stackStart", "stackRestore", "stackForget"] as const) {
      expect(BACKUPS_RESULT_SCHEMAS[action]).toBe(BACKUPS_RESULT_SCHEMAS.start);
    }
  });

  it("refuses a recovery key from another organization on either copy", () => {
    const source = { ...restore, sourceStackId: "stk_old" };
    const foreign = { backupKeyOverride: "a".repeat(32), repoKeyScope: { organizationId: "org_2", keyVersion: 1 } };
    expect(ok({ ...source, ...foreign, repoKeyScope: { organizationId: start.organizationId, keyVersion: 1 } })).toBe(true);
    expect(ok({ ...source, ...foreign })).toBe(false);
    expect(ok({ ...source, fallback: { ...foreign, target: LOCAL_TARGET, snapshotId: SNAPSHOT } })).toBe(false);
  });

  it("a download names its operation, the application, one destination and one snapshot, and nothing else (#61)", () => {
    const archive = { action: "stackArchive", jobId: OP, stackId: STACK, target: LOCAL_TARGET, snapshotId: SNAPSHOT };
    expect(ok(archive)).toBe(true);
    expect(BACKUPS_RESULT_SCHEMAS.stackArchive).toBe(BACKUPS_RESULT_SCHEMAS.start);
    for (const bad of [
      { ...archive, jobId: `${OP}-t2` },
      { ...archive, jobId: `${OP}-apply` },
      { ...archive, stackId: "../x" },
      { ...archive, snapshotId: "latest" },
      { ...archive, snapshotId: undefined },
      { ...archive, target: undefined },
      { ...archive, organizationId: "org_1" },
      { ...archive, volumeKeys: ["data"] },
      { ...archive, path: "/srv/other" },
      { ...archive, repository: "/srv/other" },
      { ...archive, format: "tar.age" },
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses a name, a path or a repository chosen by the caller", () => {
    expect(ok({ ...start, volumeName: "hp_appvol_x" })).toBe(false);
    expect(ok({ ...start, repository: "/srv/other" })).toBe(false);
    expect(ok({ ...start, volumeKeys: [] })).toBe(false);
    expect(ok({ ...start, volumeKeys: ["data", "data"] })).toBe(false);
    expect(ok({ ...start, volumeKeys: ["../etc"] })).toBe(false);
    expect(ok({ ...start, volumeKeys: Array.from({ length: 9 }, (_, i) => `v${String(i)}`) })).toBe(false);
    expect(ok({ ...start, stackId: "../x" })).toBe(false);
    expect(ok({ ...start, stackId: "Stk_1" })).toBe(false);
    expect(ok({ ...start, organizationId: "Org 1" })).toBe(false);
    expect(ok({ ...start, jobId: `${OP}-apply` })).toBe(false);
    expect(ok({ ...restore, jobId: OP })).toBe(false);
    expect(ok({ ...restore, snapshotId: "latest" })).toBe(false);
    expect(ok({ ...forget, snapshotIds: [] })).toBe(false);
    expect(ok({ ...forget, snapshotIds: ["latest"] })).toBe(false);
    expect(ok({ ...forget, organizationId: "org_1" })).toBe(false);
  });

  it("a forget names the copies that lost their snapshot id by the job that made them, never by a path or a tag of its own", () => {
    const jobIds = [OP, `${OP}-t2`];
    expect(ok({ ...forget, jobIds })).toBe(true);
    expect(ok({ ...forget, snapshotIds: undefined, jobIds })).toBe(true);
    expect(ok({ ...forget, snapshotIds: [], jobIds })).toBe(false);
    expect(ok({ ...forget, snapshotIds: undefined, jobIds: undefined })).toBe(false);
    for (const bad of [[], [`${OP}-apply`], [`${OP}-forget`], [`${OP}-forget-t2`], [`${OP}-t3`], ["latest"], [`${OP}; rm -rf /`], [OP, OP]]) {
      expect(ok({ ...forget, jobIds: bad }), JSON.stringify(bad)).toBe(false);
    }
    expect(ok({ ...forget, jobIds: Array.from({ length: 101 }, (_, i) => `op_${i.toString(16).padStart(32, "0")}`) })).toBe(false);
    expect(ok({ ...forget, jobIds, tag: "x" })).toBe(false);
  });

  it("a restore may carry a second source, checked like the first, and nothing else", () => {
    const second = { snapshotId: "cd".repeat(32), target: { kind: "local", targetId: `bkt_${"fedcba9876543210".repeat(2)}` } };
    expect(ok({ ...restore, fallback: second })).toBe(true);
    expect(ok({ ...restore, fallback: undefined })).toBe(true);
    expect(ok({ ...restore, fallback: { ...second, snapshotId: "latest" } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, snapshotId: undefined } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, target: undefined } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, target: { kind: "local", targetId: "../x" } } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, target: { endpoint: "ftp://x" } } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, volumeKeys: ["data"] } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, jobId: `${OP}-apply` } })).toBe(false);
    expect(ok({ ...restore, fallback: { ...second, repository: "/srv/other" } })).toBe(false);
    expect(ok({ ...restore, fallback: [second] })).toBe(false);
    expect(ok({ ...start, fallback: second })).toBe(false);
    expect(ok({ ...forget, fallback: second })).toBe(false);
  });

  it("the job id pattern gains only the apply suffix", () => {
    expect(BACKUP_JOB_ID_PATTERN.test(`${OP}-apply`)).toBe(true);
    for (const id of [`${OP}-restore`, `${OP}-archive`, `${OP}-apply-t2`, `${OP}-applyx`, `${OP}-t2-apply`]) {
      expect(BACKUP_JOB_ID_PATTERN.test(id), id).toBe(false);
    }
  });
});
