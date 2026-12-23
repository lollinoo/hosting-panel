import { BackupsIpcRequestSchema, BACKUPS_RESULT_SCHEMAS } from "@hosting-panel/contracts";
import { expect, it } from "vitest";

it("permits only credential-free cloud templates and armored recovery results", () => {
  const request = (accessToken: string, password = "a long enough kit password") =>
    BackupsIpcRequestSchema.safeParse({
      action: "recoveryKit", password,
      destinations: [{ kind: "cloud", targetId: "bkt_" + "a".repeat(32), folder: "ops",
        remote: { provider: "dropbox", accessToken } }],
    }).success;
  expect(request("REAUTHORIZE")).toBe(true);
  expect(request("actual-access-token")).toBe(false);
  expect(request("REAUTHORIZE", "first secret\nsecond secret")).toBe(false);
  expect(BACKUPS_RESULT_SCHEMAS.recoveryKit.safeParse({ armored: "a".repeat(64) }).success).toBe(false);
});

it("bounds the encrypted result with room for two large destination templates", () => {
  const destinations = ["a", "b"].map((id) => ({
    kind: "cloud", targetId: "bkt_" + id.repeat(32), folder: "ops",
    remote: { provider: "sftp", host: "store.example", port: 22, user: "backup",
      password: "REAUTHORIZE", hostKey: "ssh-rsa " + "A".repeat(4088), approvedPrivate: false },
  }));
  expect(BackupsIpcRequestSchema.safeParse({
    action: "recoveryKit", password: "a long enough kit password", destinations,
  }).success).toBe(true);
  const armored = (size: number) => "-----BEGIN AGE ENCRYPTED FILE-----\n" + "A".repeat(size) + "\n-----END AGE ENCRYPTED FILE-----\n";
  expect(BACKUPS_RESULT_SCHEMAS.recoveryKit.safeParse({ armored: armored(16_384) }).success).toBe(true);
  expect(BACKUPS_RESULT_SCHEMAS.recoveryKit.safeParse({ armored: armored(32_768) }).success).toBe(false);
});
