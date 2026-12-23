import { expect, it } from "vitest";
import { AgeRecipientSchema, ArchiveSettingsSchema } from "@hosting-panel/contracts";
import { challengeJob, EXPORT } from "../src/owner-archive.js";

it("accepts only a single public recipient and isolates challenge generation", () => {
  const recipient = "age1" + "q".repeat(58);
  expect(AgeRecipientSchema.safeParse("AGE-SECRET-KEY-1" + "Q".repeat(58)).success).toBe(false);
  expect(AgeRecipientSchema.safeParse(recipient + "\n-r attacker").success).toBe(false);
  expect(ArchiveSettingsSchema.safeParse({
    action: "challenge", recipient, targetId: "bkt_" + "a".repeat(32), organizationId: "org_1", identity: "secret",
  }).success).toBe(false);
  const { payload } = challengeJob("job", AgeRecipientSchema.parse(recipient));
  expect(payload.HostConfig).toMatchObject({ NetworkMode: "none", CapDrop: ["ALL"], ReadonlyRootfs: true });
  expect(payload.HostConfig.Binds).toEqual(["/usr/local/lib/hosting-panel/age:/opt/age:ro"]);
  expect(payload.Env).toEqual([]);
  expect(EXPORT).toContain("set -eu -o pipefail");
  expect(EXPORT).toContain('rclone copyto /var/tmp/archive.age "hp:archives/$object.$format.age"');
});
