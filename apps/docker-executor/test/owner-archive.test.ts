import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArchiveUploads, unpackJob } from "../src/archive-import.js";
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

it("claims exact archive bytes once and rejects wrong digest, offset or scope", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hp-age-"));
  try {
    const uploads = new ArchiveUploads(root);
    const digest = createHash("sha256").update("archive").digest("hex");
    const chunk = { action: "archiveUpload" as const, uploadId: "c".repeat(64), digest, offset: 0,
      dataBase64: Buffer.from("archive").toString("base64"), last: true };
    const job = "op_" + "f".repeat(32);
    await expect(uploads.append({ ...chunk, digest: "0".repeat(64) })).rejects.toThrow();
    await expect(uploads.claim(chunk, job)).rejects.toThrow();
    await expect(uploads.append({ ...chunk, offset: 3 })).rejects.toThrow();
    expect(await uploads.append(chunk)).toEqual({ verified: true });
    await expect(uploads.claim({ ...chunk, uploadId: "d".repeat(64) }, job)).rejects.toThrow();
    const file = await uploads.claim(chunk, job);
    expect(await readFile(file, "utf8")).toEqual("archive");
    await expect(uploads.claim(chunk, job)).rejects.toThrow();
    const { payload } = unpackJob(job, file, "volume", true, {});
    expect(payload.HostConfig.NetworkMode).toEqual("none");
    expect(payload.HostConfig.Binds).toEqual([file + ":/input:ro", "volume:/unpack"]);
    expect(payload.Env).toEqual([]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
