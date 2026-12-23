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
