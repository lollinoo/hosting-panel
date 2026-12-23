import { expect, it } from "vitest";
import { CloudBackupTargetSchema } from "../src/cloud-backup.js";

const target = { kind: "cloud", targetId: "bkt_" + "d".repeat(32), folder: "private/data" };
const drive = { provider: "drive", accessToken: "test", rootFolderId: "root" };
it("accepts only typed cloud destinations without rclone syntax or nested paths", () => {
  expect(CloudBackupTargetSchema.parse({ ...target, remote: drive }).remote).toEqual(drive);
  for (const folder of ["../top", "/home", "x:bucket", "a//b", "a/..", "a\n[b]"]) {
    expect(CloudBackupTargetSchema.safeParse({ ...target, folder, remote: drive }).success).toBe(false);
  }
  for (const remote of [
    { ...drive, provider: "local" }, { ...drive, command: "sync" }, { ...drive, accessToken: "x\ntype=local" },
    { provider: "sftp", host: "server.test", port: 22, user: "me", password: "pass" },
    { provider: "webdav", url: "http://example.test", user: "me", password: "pass" },
  ]) expect(CloudBackupTargetSchema.safeParse({ ...target, remote }).success).toBe(false);
});

it("only stages cloud jobs and gives every upload attempt its own job", async () => {
  const { BackupsIpcRequestSchema } = await import("../src/ipc-schemas.js");
  const sourceJobId = "op_" + "1".repeat(32);
  const start = { action: "start", siteId: "site_01", serviceInstanceId: "svc_01",
    jobId: sourceJobId, target: { ...target, remote: drive }, transfer: { action: "stage" } };
  expect(BackupsIpcRequestSchema.safeParse(start).success).toBe(true);
  expect(BackupsIpcRequestSchema.safeParse({ ...start, target: { kind: "local", targetId: target.targetId } }).success).toBe(false);
  const send = { ...start, transfer: { action: "send", sourceJobId, snapshotId: "e".repeat(64) } };
  expect(BackupsIpcRequestSchema.safeParse(send).success).toBe(false);
  expect(BackupsIpcRequestSchema.safeParse({ ...send, jobId: "op_" + "2".repeat(32) }).success).toBe(true);
});
