import { describe, expect, it } from "vitest";
import {
  APP_STACK_FILES_OPS,
  APP_STACK_FILES_RESULT_SCHEMAS,
  AdminAppStackDtoSchema,
  AppStackFilesIpcRequestSchema,
  SITE_FILE_BATCH_MAX,
} from "../src/index.js";

// ADR-0045: the files of one volume of an application, for a server administrator.

const STACK = "stk_0123456789abcdef01234567";
const ORG = "org_1";
const UPLOAD = "up_0123456789abcdef";
const ref = { stackId: STACK, organizationId: ORG, volumeKey: "data" } as const;

const REQUESTS = {
  list: { op: "list", path: "" },
  read: { op: "read", path: "a/b.txt", offset: 0, length: 1024 },
  write: { op: "write", path: "a/b.txt", uploadId: UPLOAD, offset: 0, dataBase64: "aGk=", final: true, overwrite: false },
  mkdir: { op: "mkdir", path: "a/new" },
  move: { op: "move", from: "a/b.txt", to: "a/c.txt" },
  delete: { op: "delete", paths: ["a/c.txt"] },
} as const;

describe("application files contract", () => {
  it("offers the six operations of v1 and no zip, extract, stat, sweep or owner", () => {
    expect([...APP_STACK_FILES_OPS]).toEqual(["list", "read", "write", "mkdir", "move", "delete"]);
    expect(Object.keys(APP_STACK_FILES_RESULT_SCHEMAS).sort()).toEqual([...APP_STACK_FILES_OPS].sort());
    for (const op of ["archive", "extract", "stat", "sweep", "owner", "import.put"]) {
      expect(AppStackFilesIpcRequestSchema.safeParse({ ...ref, op, path: "x", paths: ["x"], to: "y.zip" }).success, op).toBe(false);
    }
  });

  it.each(Object.entries(REQUESTS))("accepts a %s request that names the application, its customer and the volume", (_op, body) => {
    expect(AppStackFilesIpcRequestSchema.safeParse({ ...ref, ...body }).success).toBe(true);
  });

  it.each(Object.entries(REQUESTS))("refuses a %s request with a field of a site, a user, a mount or a command", (_op, body) => {
    for (const extra of ["serviceInstanceId", "siteType", "user", "uid", "bind", "volume", "volumeName", "image", "cmd", "root", "HP_FILES_ROOT"]) {
      expect(AppStackFilesIpcRequestSchema.safeParse({ ...ref, ...body, [extra]: "x" }).success, extra).toBe(false);
    }
  });

  it("refuses a request that lacks the application, its customer or the volume", () => {
    for (const key of ["stackId", "organizationId", "volumeKey"] as const) {
      const { [key]: _gone, ...rest } = ref;
      expect(AppStackFilesIpcRequestSchema.safeParse({ ...rest, ...REQUESTS.list }).success, key).toBe(false);
    }
  });

  it("refuses an identifier that could leave the derived volume name", () => {
    for (const stackId of ["", "Stk_1", "stk-1", "stk_1/../x", "stk_1 x", `s${"a".repeat(64)}`]) {
      expect(AppStackFilesIpcRequestSchema.safeParse({ ...ref, stackId, ...REQUESTS.list }).success, stackId).toBe(false);
    }
    for (const volumeKey of ["", "Data", "data_1", "-data", "data-", "da ta", "data/..", "../data", `d${"a".repeat(32)}`]) {
      expect(AppStackFilesIpcRequestSchema.safeParse({ ...ref, volumeKey, ...REQUESTS.list }).success, volumeKey).toBe(false);
    }
  });

  it("keeps the site rules for a path, a chunk and a batch", () => {
    const bad = (body: Record<string, unknown>) => AppStackFilesIpcRequestSchema.safeParse({ ...ref, ...body }).success;
    expect(bad({ op: "list", path: "/etc" })).toBe(false);
    expect(bad({ op: "list", path: "../x" })).toBe(false);
    expect(bad({ op: "mkdir", path: "" })).toBe(false);
    expect(bad({ op: "read", path: "a", offset: 0, length: 524_289 })).toBe(false);
    expect(bad({ op: "delete", paths: [] })).toBe(false);
    expect(bad({ op: "delete", paths: Array.from({ length: SITE_FILE_BATCH_MAX + 1 }, (_, i) => `f${String(i)}`) })).toBe(false);
    expect(bad({ op: "delete", paths: Array.from({ length: SITE_FILE_BATCH_MAX }, (_, i) => `f${String(i)}`) })).toBe(true);
    expect(bad({ ...REQUESTS.write, uploadId: "short" })).toBe(false);
  });

  it("answers with the site shapes", () => {
    expect(APP_STACK_FILES_RESULT_SCHEMAS.list.safeParse({ entries: [], truncated: false }).success).toBe(true);
    expect(APP_STACK_FILES_RESULT_SCHEMAS.read.safeParse({ dataBase64: "", size: 0, eof: true }).success).toBe(true);
    expect(APP_STACK_FILES_RESULT_SCHEMAS.write.safeParse({ received: 2 }).success).toBe(true);
    for (const op of ["mkdir", "move", "delete"] as const) {
      expect(APP_STACK_FILES_RESULT_SCHEMAS[op].safeParse({}).success, op).toBe(true);
      expect(APP_STACK_FILES_RESULT_SCHEMAS[op].safeParse({ path: "x" }).success, op).toBe(false);
    }
  });

  it("the administrator's page of an application lists the keys of its volumes and nothing else about them", () => {
    const dto = {
      id: STACK, name: "Shop", organizationId: ORG, organizationName: "Rossi", templateId: "atpl_0123456789abcdef01234567",
      templateName: "Shop", versionNumber: 1, status: "stopped", primaryHostname: null, olderSettings: false,
      components: [{ key: "web", health: "stopped", profile: "standard" }],
      volumes: [{ key: "site" }, { key: "db" }],
    };
    expect(AdminAppStackDtoSchema.parse(dto)).toEqual(dto);
    expect(AdminAppStackDtoSchema.safeParse({ ...dto, volumes: [{ key: "site", name: "hp_vol_x" }] }).success).toBe(false);
    expect(AdminAppStackDtoSchema.safeParse({ ...dto, volumes: [{ key: "Site" }] }).success).toBe(false);
    expect(AdminAppStackDtoSchema.safeParse({ ...dto, volumes: undefined }).success).toBe(false);
  });
});
