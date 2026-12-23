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
