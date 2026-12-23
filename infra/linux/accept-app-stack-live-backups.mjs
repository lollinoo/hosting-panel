#!/usr/bin/env node
// Run after build:tests. Only these pinned local images, fresh volumes, no published ports or external networks.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { APP_BUILT_IN_TEMPLATES, RESTIC_IMAGE } from "../../packages/contracts/dist/index.js";
import { compileAppStackPlan } from "../../packages/policy-engine/dist/index.js";
import {
  appDatabaseStageName,
  buildAppMariaBackupJob,
  buildAppStackBackupCopyContainerPayload,
  buildAppStackRestoreContainerPayload,
} from "../../apps/docker-executor/dist/app-stack-backup-jobs.js";
import { appStackContainerName, appStackVolumeName } from "../../apps/docker-executor/dist/app-stacks/names.js";

const token = randomBytes(16).toString("hex");
const stackId = `stk_${token}`;
const jobId = `op_${token}`;
const template = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "mariadb");
const result = compileAppStackPlan({
  source: template.source.replace("  data: {}", "  data:\n    x-hp-backup: mariadb"),
  parameters: [],
  secretVersions: new Map([["admin_password", 1], ["database_password", 1]]),
  ids: { stackId, organizationId: "org_live", hostAllocationId: "alloc_live", templateVersionId: template.versionId, revisionId: `astr_${token}` },
  platform: { applicationHost: null },
});
assert(result.ok);
const plan = result.plan;
const [db] = plan.components;
const name = appStackContainerName(stackId, db.key);
const data = appStackVolumeName(stackId, "data");
const stage = appDatabaseStageName(token);
const repo = `hp_test_repo_${token}`;
const volumes = new Set([data, stage, repo]);
const created = [];
const exec = promisify(execFile);
const docker = async (...argv) => {
  try {
    return (await exec("docker", argv, { timeout: 120_000 })).stdout.trim();
  } catch (error) {
    throw new Error(`Docker ${argv[0]} failed: ${error.stderr || error.code}`, { cause: error });
  }
};
for (const image of [db.image, RESTIC_IMAGE]) await docker("image", "inspect", image);
const dir = await mkdtemp("/dev/shm/hp-live-");
const password = randomBytes(32).toString("hex");
const secret = (key, content) => writeFile(`${dir}/${key}`, content, { mode: 0o444, flag: "wx" });
const hardening = [
  "--pull=never", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
  "--memory=512m", "--pids-limit=128", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777",
];
const bind = (value) => {
  assert(volumes.has(value.split(":")[0]));
  return ["--volume", value];
};
const runJob = async ({ payload: p }) => {
  assert([db.image, RESTIC_IMAGE].includes(p.Image));
  assert.deepEqual(p.HostConfig.CapDrop, ["ALL"]);
  assert.equal(p.HostConfig.ReadonlyRootfs, true);
  assert(["none", `container:${name}`].includes(p.HostConfig.NetworkMode));
  const restic = p.Image === RESTIC_IMAGE;
  const [entry, ...args] = p.Entrypoint ?? ["/usr/bin/restic"];
  const flags = (p.HostConfig.CapAdd ?? []).flatMap((cap) => {
    assert(["DAC_READ_SEARCH", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"].includes(cap));
    return ["--cap-add", cap];
  });
  return docker("run", "--rm", ...hardening, ...flags, "--network", p.HostConfig.NetworkMode, "--user", p.User,
    ...p.HostConfig.Binds.flatMap(bind),
    ...(restic ? [
      ...bind(`${repo}:/repo${p.Cmd[0] === "restore" ? ":ro" : ""}`),
      "-v", `${dir}/key:/key:ro`, "-e", "RESTIC_PASSWORD_FILE=/key",
      "-e", `RESTIC_REPOSITORY=/repo/stacks/${stackId}`, "-e", "RESTIC_CACHE_DIR=/tmp/cache",
    ] : []),
    "--entrypoint", entry, p.Image, ...args, ...(p.Cmd ?? []));
};
let active;
const start = async () => {
  active = await docker("run", "-d", "--name", name, ...hardening, "--network=none", "--log-driver=none",
    "--user", db.runAsUser, ...bind(`${data}:/var/lib/mysql`), "-v", `${dir}/client.cnf:/test/client.cnf:ro`, "-v", `${dir}/password:/test/password:ro`,
    ...db.environment.flatMap((e) => ["-e", `${e.name}=${e.value}`]),
    "-e", "MARIADB_RANDOM_ROOT_PASSWORD=1", "-e", "MARIADB_PASSWORD_FILE=/test/password", db.image, ...db.argv);
  assert.match(active, /^[a-f0-9]{64}$/);
  for (let i = 0; i < 100; i++) {
    if (await sql("SELECT @@skip_networking").catch(() => "") === "0") return;
    await sleep(200);
  }
  throw new Error("MariaDB never accepted a query");
};
const sql = (query) => docker("exec", active, "mariadb", "--defaults-file=/test/client.cnf", "-N", "app", "-e", query);
const count = async () => Number(await sql("SELECT COUNT(*) FROM payments"));
const base = {
  stackId, jobId, secretBinds: [], secretFileEnv: [],
  repo: { kind: "local", repository: `/repo/stacks/${stackId}`, networkMode: "none", resticOptions: [], mounts: [], groupAdd: [], env: [] },
};
try {
  await secret("key", randomBytes(32).toString("hex"));
  await secret("password", password);
  await secret("client.cnf", `[client]\nuser=app\npassword=${password}\nsocket=/tmp/mysqld.sock\n`);
  for (const volume of volumes) {
    const found = await docker("volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}");
    assert.equal(found, "");
    assert.equal(await docker("volume", "create", volume), volume);
    created.push(volume);
  }
  await start();
  await sql(`CREATE TABLE payments (id INT PRIMARY KEY, amount INT) ENGINE=InnoDB;
    CREATE TABLE receipts LIKE payments;
    CREATE TABLE payload (data MEDIUMBLOB) ENGINE=InnoDB;
    INSERT INTO payload SELECT REPEAT('a',1048576) FROM seq_1_to_96;
    DELIMITER //
    CREATE PROCEDURE writer() BEGIN
      DECLARE i INT DEFAULT 1;
      WHILE i <= 5000 DO
        START TRANSACTION;
        INSERT INTO payments VALUES (i, i);
        INSERT INTO receipts VALUES (i, -i);
        COMMIT;
        SET i=i+1;
        DO SLEEP(0.005);
      END WHILE;
    END //
    DELIMITER ;`);
  const writer = sql("CALL writer()").catch(() => undefined);
  await sleep(300);
  const before = await count();
  assert(before > 0);
  await runJob(buildAppMariaBackupJob(plan, jobId, "data", token, "backup"));
  const after = await count();
  assert(after > before);
  await runJob(buildAppMariaBackupJob(plan, jobId, "data", token, "prepare"));
  const copy = buildAppStackBackupCopyContainerPayload({ ...base, volumeKeys: ["data"], stages: new Map([["data", token]]) });
  await runJob({ payload: { ...copy.payload, Cmd: ["init"], HostConfig: { ...copy.payload.HostConfig, Binds: [] } } });
  const result = await runJob(copy);
  const snapshotId = JSON.parse(result.split("\n").at(-1)).snapshot_id;
  assert.match(snapshotId, /^[0-9a-f]{64}$/);
  await sql("CREATE TABLE after_backup (id INT)");
  await docker("stop", active);
  await docker("rm", "-v", active);
  active = undefined;
  await writer;
  await runJob(buildAppStackRestoreContainerPayload({ ...base, jobId: `${jobId}-apply`, volumeKey: "data", snapshotId }));
  await start();
  const restored = await count();
  assert(restored >= before && restored <= after);
  assert.equal(await sql("SELECT COUNT(*) FROM receipts"), String(restored));
  assert.equal(await sql("SELECT COUNT(*) FROM payments JOIN receipts USING(id) WHERE payments.amount + receipts.amount = 0"), String(restored));
  assert.equal(await sql("SHOW TABLES LIKE 'after_backup'"), "");
  assert.equal(await sql("SELECT COUNT(*) FROM payload"), "96");
  console.log(`PASS: ${before} to ${after} committed payments during live backup, ${restored} matched pairs restored.`);
} finally {
  if (active) await docker("rm", "-f", "-v", active);
  for (const volume of created) await docker("volume", "rm", volume);
  await rm(dir, { recursive: true, force: true });
}
