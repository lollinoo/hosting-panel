import { BackupsIpcRequestSchema, RCLONE_IMAGE, type CloudBackupTarget } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { buildBackupRepoContainerPayload, resolveBackupRepository } from "../src/backup-jobs.js";
import { cloudHost, cloudQuota, cloudSecrets, withCloudTools } from "../src/cloud-backup.js";

const target: CloudBackupTarget = {
  kind: "cloud", targetId: "bkt_" + "a".repeat(32), folder: "private/data",
  remote: { provider: "drive", rootFolderId: "root", sharedDriveId: "team", accessToken: "secret-sentinel" },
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
    const repo = resolveBackupRepository(target, { kind: "site", siteId: "private-site" }, { backupNetworkName: "hp_backup" });
    expect(repo.repository).toMatch(/^rclone:hp:sites\/[a-f0-9]{64}$/);
    const { payload } = buildBackupRepoContainerPayload({
      mode: "test", repo, testId: "a".repeat(16),
      secretBinds: ["/safe/CLOUD_CONFIG:/run/secrets/CLOUD_CONFIG:ro"],
      secretFileEnv: ["CLOUD_CONFIG_FILE=/run/secrets/CLOUD_CONFIG"],
    });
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

  it("does not claim capacity when a remote omits the numbers", () => {
    expect(cloudQuota('{"free":0,"total":1200}')).toEqual({ availableBytes: 0, totalBytes: 1200 });
    for (const s of ["", "not available", '{"free":-1}', '{"total":null}']) expect(cloudQuota(s)).toEqual({});
  });
});
