import { BackupsIpcRequestSchema, RCLONE_IMAGE, type CloudBackupTarget } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { SimulatedBackups } from "../src/simulator-backups.js";
import { classifyResticExitCode, buildBackupRepoContainerPayload, resolveBackupRepository } from "../src/backup-jobs.js";
import { cloudHost, cloudQuota, cloudSecrets, withCloudTools } from "../src/cloud-backup.js";

const target: CloudBackupTarget = {
  kind: "cloud", targetId: "bkt_" + "a".repeat(32), folder: "private/data",
  remote: { provider: "drive", rootFolderId: "leaf", sharedDriveId: "team", accessToken: "secret-sentinel" },
};
const sftp = {
  provider: "sftp", host: "10.10.10.10", port: 2222, user: "backup",
  password: "pass-sentinel", hostKey: "ssh-ed25519 YWJj",
} as const;

describe("encrypted cloud repositories", () => {
  it("uses a pinned image and keeps credentials and user-controlled paths off Docker metadata", () => {
    expect(BackupsIpcRequestSchema.safeParse({ action: "test", target }).success).toBe(true);
    const files = cloudSecrets(target);
    expect(files.CLOUD_CONFIG).toContain("team_drive = team");
    expect(files.CLOUD_CONFIG).toContain("root_folder_id = leaf");
    expect(files.CLOUD_CONFIG).toContain("remote = store:\n");
    const repo = resolveBackupRepository(target, { kind: "site", siteId: "private-site" }, { backupNetworkName: "hp_backup" });
    expect(repo.repository).toMatch(/^rclone:hp:sites\/[a-f0-9]{64}$/);
    const { payload } = buildBackupRepoContainerPayload({
      mode: "test", repo, testId: "a".repeat(16),
      secretBinds: ["/safe/CLOUD_CONFIG:/run/secrets/CLOUD_CONFIG:ro"],
      secretFileEnv: ["CLOUD_CONFIG_FILE=/run/secrets/CLOUD_CONFIG"],
    });
    const probe = buildBackupRepoContainerPayload({
      mode: "job", jobId: "op_" + "1".repeat(32), siteId: "private-site", repo, init: false,
      secretBinds: [], secretFileEnv: [],
    });
    expect(probe.payload.Entrypoint?.join(" ")).not.toContain("unlock");
    const job = withCloudTools(payload);
    expect(job.HostConfig.Mounts).toContainEqual({ Type: "image", Source: RCLONE_IMAGE, Target: "/opt/cloud", ReadOnly: true });
    expect(JSON.stringify(job)).not.toMatch(/s3\.region|private-site|private\/data|secret-sentinel|team_drive|restic init/);
    expect(job.Entrypoint.join(" ")).toContain("rclone deletefile");
    expect(cloudSecrets({ ...target, remote: sftp }).CLOUD_HOSTS).toBe("[10.10.10.10]:2222 ssh-ed25519 YWJj\n");
    expect(cloudSecrets({ ...target, remote: sftp }).CLOUD_CONFIG).not.toContain(sftp.password);
  });

  it("denies loopback, metadata and private addresses before contacting the remote", async () => {
    await expect(cloudHost(sftp)).rejects.toThrow("address denied");
    for (const host of ["127.0.0.1", "169.254.169.254", "0.0.0.0"]) {
      await expect(cloudHost({ ...sftp, host, approvedPrivate: true })).rejects.toThrow("address denied");
    }
    await expect(cloudHost({ ...sftp, approvedPrivate: true })).resolves.toBeUndefined();
  });

  it("keeps a stage private across a failed send and consumes it on success", async () => {
    const sim = new SimulatedBackups();
    const sourceJobId = "op_" + "1".repeat(32);
    const site = { action: "start" as const, siteId: "site_a", serviceInstanceId: "svc_a", target };
    await sim.handle({ ...site, jobId: sourceJobId, transfer: { action: "stage" } });
    const stage = await sim.handle({ action: "status", jobId: sourceJobId });
    const transfer = { action: "send" as const, sourceJobId, snapshotId: stage.snapshot!.snapshotId };
    const send = async (id: string, destination = target) => {
      const jobId = "op_" + id.repeat(32);
      await sim.handle({ ...site, jobId, target: destination, transfer });
      return sim.handle({ action: "status", jobId });
    };
    expect(sim.snapshots("site_a", target)).toEqual([]);
    expect((await send("2", { ...target, targetId: "bkt_" + "b".repeat(32) })).state).toBe("failed");
    sim.failNext("unreachable");
    expect((await send("3")).failure).toBe("unreachable");
    expect(sim.snapshots("site_a", target)).toEqual([]);
    const copy = await send("4");
    expect(sim.snapshots("site_a", target)).toEqual([copy.snapshot!.snapshotId]);
    expect((await send("5")).state).toBe("failed");
  });

  it("distinguishes capacity and revoked access from temporary cloud outages", () => {
    expect(classifyResticExitCode(1, "storageQuotaExceeded", "cloud")).toBe("no_space");
    expect(classifyResticExitCode(5, "invalid_grant", "cloud")).toBe("auth_failed");
    expect(classifyResticExitCode(5, "503 unavailable", "cloud")).toBe("unreachable");
  });

  it("does not claim capacity when a remote omits the numbers", () => {
    expect(cloudQuota('{"free":0,"total":1200}')).toEqual({ availableBytes: 0, totalBytes: 1200 });
    for (const s of ["", "not available", '{"free":-1}', '{"total":null}']) expect(cloudQuota(s)).toEqual({});
  });
});
