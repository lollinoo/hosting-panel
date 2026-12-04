import { describe, expect, it } from "vitest";
import {
  APP_FOREIGN_ID_PATTERN,
  APP_ID_PREFIXES,
  APP_AUDIT_ACTIONS,
  APP_STACK_ALLOWED_ACTION_KINDS,
  APP_STACK_BACKUP_OPERATION_KINDS,
  APP_STACK_ENQUEUE_TRANSITIONS,
  APP_STACK_ID_PATTERN,
  APP_STACK_OPERATION_KINDS,
  APP_STACK_STEP_KEYS,
  APP_STACK_STEP_LABELS,
  APP_STACK_STEPS_BY_KIND,
  AppForeignIdSchema,
  AppStackOperationPayloadSchema,
  OPERATION_KINDS,
  OPERATION_RESOURCE_TYPES,
  appStackLockKey,
  appStackOperationSteps,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
} from "../src/index.js";

const guards = (value: unknown): string[][] => [
  findPlaintextSecretKeys(value),
  findForbiddenPublicDtoKeys(value),
  findPemValues(value),
];

describe("application stack operations", () => {
  it("the stack kinds and resource type are operation kinds and resource types", () => {
    for (const kind of APP_STACK_OPERATION_KINDS) expect(OPERATION_KINDS).toContain(kind);
    expect(OPERATION_KINDS.slice(-13)).toEqual([...APP_STACK_OPERATION_KINDS, ...APP_STACK_BACKUP_OPERATION_KINDS, "stack.task"]);
    expect(OPERATION_RESOURCE_TYPES).toContain("stack");
  });

  it("recreating one component is a kind of its own: its steps, its audit action, the states it starts from", () => {
    expect(APP_STACK_OPERATION_KINDS).toContain("stack.recreate_component");
    expect(APP_STACK_STEPS_BY_KIND["stack.recreate_component"]).toEqual(["validate", "create", "start", "health", "publish", "settle"]);
    expect(APP_AUDIT_ACTIONS.stackRecreateComponent).toBe("app.stack.recreate_component");
    // A stopped application is refused: the customer is asked to start it first.
    expect(APP_STACK_ENQUEUE_TRANSITIONS["stack.recreate_component"]).toEqual({
      running: "updating",
      degraded: "updating",
      failed: "updating",
      unknown: "updating",
    });
  });

  it("no customer is ever offered the recreation: it is not an allowed action", () => {
    // Written out, not derived from the stack kinds: a kind added there must not reach a customer's page by itself.
    expect(APP_STACK_ALLOWED_ACTION_KINDS).toEqual([
      "stack.deploy", "stack.start", "stack.stop", "stack.restart", "stack.upgrade", "stack.rollback", "stack.delete",
      "stack.backup", "stack.restore",
    ]);
    expect(APP_STACK_ALLOWED_ACTION_KINDS).not.toContain("stack.recreate_component");
  });

  it("steps by kind are step keys; deploy runs the nine steps in order", () => {
    for (const kind of APP_STACK_OPERATION_KINDS) {
      for (const step of APP_STACK_STEPS_BY_KIND[kind]) expect(APP_STACK_STEP_KEYS).toContain(step);
    }
    expect(APP_STACK_STEPS_BY_KIND["stack.deploy"]).toEqual([
      "validate", "reserve", "pull", "prepare", "create", "start", "health", "publish", "settle",
    ]);
    expect(appStackOperationSteps("stack.stop")).toEqual([
      { key: "validate", label: "Check the request" },
      { key: "unpublish", label: "Withdraw the web addresses" },
      { key: "stop", label: "Stop the components" },
      { key: "settle", label: "Finish" },
    ]);
  });

  it("step labels name no technical object", () => {
    for (const key of APP_STACK_STEP_KEYS) {
      expect(APP_STACK_STEP_LABELS[key], key).not.toMatch(/container|image|volume|service|network|template/i);
    }
  });

  it("lock key", () => {
    expect(appStackLockKey("stk_a")).toBe("stack:stk_a");
  });

  it("the outbox payload passes the secret guards and the schema strips the envelope keys", () => {
    const business = { stackId: "stk_0123456789abcdef01234567", deploymentId: "sdep_0123456789abcdef01234567", revisionId: null };
    const payload = {
      operationId: "op_1",
      organizationId: "org_1",
      kind: "stack.deploy",
      resourceType: "stack",
      resourceId: business.stackId,
      ...business,
    };
    expect(guards(payload)).toEqual([[], [], []]);
    expect(AppStackOperationPayloadSchema.parse(payload)).toEqual(business);
    expect(AppStackOperationPayloadSchema.safeParse({ ...business, stackId: "Stk-1" }).success).toBe(false);
    // A recreation names its component; the other kinds carry none.
    expect(AppStackOperationPayloadSchema.parse({ ...payload, componentKey: "web" })).toEqual({ ...business, componentKey: "web" });
    expect(AppStackOperationPayloadSchema.safeParse({ ...business, componentKey: "Web 1" }).success).toBe(false);
    const foreign = { ...payload, organizationId: "org_3984baf6-928d-40dd-b388-bfac50b5e54f" };
    expect(AppStackOperationPayloadSchema.parse(foreign)).toEqual(business);
  });

  it("foreign ids: hyphenated UUID forms up to 128 characters, minted ids keep the stack id pattern", () => {
    for (const id of ["org_3984baf6-928d-40dd-b388-bfac50b5e54f", "usr_3984baf6-928d-40dd-b388-bfac50b5e54f", "alloc_0123", `o${"a".repeat(127)}`]) {
      expect(id).toMatch(APP_FOREIGN_ID_PATTERN);
      expect(AppForeignIdSchema.safeParse(id).success, id).toBe(true);
    }
    for (const id of ["", "Org_1", "1org", "-org", "org.1", "org 1", `o${"a".repeat(128)}`]) {
      expect(AppForeignIdSchema.safeParse(id).success, id).toBe(false);
    }
    expect("stk_3984baf6-928d").not.toMatch(APP_STACK_ID_PATTERN);
  });

  it("secret metadata passes the secret guards", () => {
    expect(guards({ key: "admin_password", set: true, version: 2, rotatedAt: "2026-11-22T10:00:00.000Z" })).toEqual([[], [], []]);
  });

  it("every id prefix mints ids that match the id pattern", () => {
    for (const prefix of Object.values(APP_ID_PREFIXES)) {
      expect(`${prefix}_0123456789abcdef01234567`).toMatch(APP_STACK_ID_PATTERN);
    }
    expect(Object.values(APP_ID_PREFIXES)).toEqual(["atpl", "atv", "stk", "srev", "sdep", "sdom", "ssec", "sbak", "sbkc", "slnk", "srun"]);
  });
});
