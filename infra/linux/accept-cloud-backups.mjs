// Run after build:tests on Linux with the two pinned images cached. Pass --webdav for TLS instead of SFTP.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DockerSocketHttpClient } from "../../apps/docker-executor/dist/docker-engine-adapter.js";
import { BackupRunner } from "../../apps/docker-executor/dist/backup-runner.js";
import { appStackVolumeName, getManagedVolumeName } from "../../apps/docker-executor/dist/index.js";
import { RCLONE_IMAGE, RESTIC_IMAGE } from "../../packages/contracts/dist/index.js";

const hex = () => randomBytes(16).toString("hex");
const id = hex().slice(0, 12);
const name = "hp_cloud_test_" + id;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
docker("image", "inspect", "-f", "{{.Id}}", RCLONE_IMAGE, RESTIC_IMAGE);
const dir = mkdtempSync("/tmp/" + name);
const secrets = mkdtempSync("/dev/shm/" + name);
const client = new DockerSocketHttpClient({ socketPath: "/var/run/docker.sock" });
const volumes = new Set();
const webdav = process.argv.includes("--webdav");
const makeRunner = () => new BackupRunner({
  request: (...args) => {
    // Trust the disposable server certificate in these test containers only.
    if (webdav && args[1].startsWith("/containers/create")) {
      args[2].HostConfig.Binds.push(secrets + "/web.crt:/etc/ssl/certs/ca-certificates.crt:ro");
    }
    return client.request(...args);
  },
  ensureImage: async () => {}, ensureBackupNetwork: async () => {}, listSiteDatabases: async () => [],
  executorUser: process.getuid() + ":" + process.getgid(), backupNetworkName: name,
  backupWorkDir: dir + "/work", backupKeyFile: secrets + "/key", secretsRootDir: secrets + "/jobs",
  panelDumpDir: dir + "/panel", sharedDbRootKeyFile: secrets + "/db", sharedDbNetworkName: name,
});

async function wait(runner, request) {
  let status = await runner.run(request);
  for (let n = 0; n < 600 && status.state === "running"; n++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    status = await runner.run({ action: "status", jobId: request.jobId });
  }
  assert.equal(status.state, "succeeded", request.action + " " + request.transfer.action + " " + status.failure);
  return status.snapshot;
}

function seed(volume, labels = []) {
  assert.equal(docker("volume", "ls", "--format", "{{.Name}}", "--filter", "name=^" + volume + "$"), "");
  docker("volume", "create", ...labels.flatMap((label) => ["--label", "io.hostingpanel." + label]), volume);
  volumes.add(volume);
  docker("run", "--pull=never", "--rm", "--network=none", "-v", volume + ":/data", "--entrypoint", "/bin/sh",
    RESTIC_IMAGE, "-c", "echo test-plaintext-sentinel > /data/test");
}

function startServer(password) {
  const run = ["run", "--pull=never", "--name", name, "--network", name, "--rm", "-d", "--env-file", secrets + "/server"];
  const auth = { user: "test", password, approvedPrivate: true };
  if (webdav) {
    const host = docker("network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", name).replace(/\.1$/, ".2");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", secrets + "/web.key",
      "-out", secrets + "/web.crt", "-days", "1", "-nodes", "-subj", "/CN=" + host, "-addext", "subjectAltName=IP:" + host],
    { stdio: "pipe" });
    docker(...run, "--ip", host, "-v", secrets + "/web.key:/key:ro", "-v", secrets + "/web.crt:/crt:ro",
      RCLONE_IMAGE, "serve", "webdav", "/data", "--addr", ":8443", "--cert", "/crt", "--key", "/key", "--user", auth.user);
    return { provider: "webdav", url: "https://" + host + ":8443/", ...auth };
  }
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", secrets + "/host"]);
  const hostKey = readFileSync(secrets + "/host.pub", "utf8").split(" ").slice(0, 2).join(" ");
  docker(...run, "-v", secrets + "/host:/key:ro", RCLONE_IMAGE, "serve", "sftp", "/data", "--addr", ":2222",
    "--key", "/key", "--user", auth.user);
  const host = docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name);
  return { provider: "sftp", host, port: 2222, hostKey, ...auth };
}

try {
  const password = hex();
  writeFileSync(secrets + "/key", hex() + hex());
  writeFileSync(secrets + "/server", "RCLONE_PASS=" + password);
  docker("network", "create", "--internal", name);
  const target = { kind: "cloud", targetId: "bkt_" + hex(), folder: "test", remote: startServer(password) };
  mkdirSync(dir + "/work/transfers", { recursive: true, mode: 0o700 });
  chmodSync(dir + "/work/transfers", 0o2700);
  process.umask(0o007);
  const test = await makeRunner().run({ action: "test", target });
  assert.equal(test.outcome, "ok", test.problem);
  assert.equal(docker("exec", name, "find", "/data", "-type", "f"), "");
  const serviceInstanceId = "svc_" + id;
  const stackId = "stk_" + id;
  const organizationId = "org_" + id;
  const site = getManagedVolumeName(serviceInstanceId, "html");
  const app = appStackVolumeName(stackId, "data");
  seed(site);
  seed(app, ["managed=true", "stack_id=" + stackId, "organization_id=" + organizationId, "app_volume_key=data"]);
  mkdirSync(dir + "/panel");
  chmodSync(dir + "/panel", 0o770);
  for (const request of [
    { action: "start", siteId: "site_" + id, serviceInstanceId, volume: site },
    { action: "stackStart", stackId, organizationId, volumeKeys: ["data"], volume: app },
    { action: "panelStart", masterKey: "4".repeat(64), retentionDays: 3 },
  ]) {
    const { volume, ...fields } = request;
    const jobId = "op_" + hex();
    if (!volume) writeFileSync(dir + "/panel/" + jobId + ".dump", "PGDMPtest-plaintext-sentinel");
    const stage = await wait(makeRunner(), { ...fields, jobId, target, transfer: { action: "stage" } });
    // The send must survive executor restart and loss of the original source.
    if (volume) {
      docker("volume", "rm", volume);
      volumes.delete(volume);
    }
    const copy = await wait(makeRunner(), { ...fields, jobId: "op_" + hex(), target,
      transfer: { action: "send", sourceJobId: jobId, snapshotId: stage.snapshotId } });
    assert.equal(copy.totalBytes, stage.totalBytes);
    assert.ok(copy.totalBytes > 0);
    assert.deepEqual(readdirSync(dir + "/work/transfers"), []);
  }
  assert.equal(docker("exec", name, "sh", "-c", "grep -arl test-plaintext-sentinel /data; test $? -eq 1"), "");
  const restored = await makeRunner().fetchPanelCopy(target, dir + "/panel");
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(dir + "/panel/restore.pgdump", "utf8"), "PGDMPtest-plaintext-sentinel");
  console.log(target.remote.provider + " probe, encrypted site, stack and panel transfers and panel recovery passed.");
} finally {
  for (const volume of volumes) docker("volume", "rm", volume);
  try { docker("rm", "-f", name); } finally {
    try { docker("network", "rm", name); } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(secrets, { recursive: true, force: true });
    }
  }
}
