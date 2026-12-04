#!/usr/bin/env node
/**
 * Real-Docker check of the backup and restore of an application (ADR-0038) through the PRODUCTION
 * DockerEngineSocketAdapter from apps/docker-executor/dist, on a local destination made like HP_BACKUP_LOCAL_ROOT:
 * a running application is refused, one snapshot holds every data volume, the job containers carry only the designed
 * privileges, the repository is ciphertext under the application's own folder, a restore brings back content, owners,
 * modes and links, the owner and mode of each volume's own folder too, and deletes what the backup does not hold, the
 * application reads its data again, a forget removes the snapshot. The files are seeded and read back by throwaway containers of this script, never by the adapter.
 * The download of a backup (#61, ADR-0038 K13) is checked too, on the running application: one tar job as the executor's own user
 * with no capability and no volume of the application, the archive read in chunks and parsed by this script (names, owners, modes,
 * links, content), one archive an application, a discard that leaves nothing in the archives folder.
 * The steps after the forget (ADR-0038 K14) add a destination of an application's choice under the same root and show that a
 * backup told to use it lands only in its stacks/<stackId> folder, and the next one, told to use the default again, only in the
 * default destination's. Which destination an application uses (its choice, or the default ones) is the API's
 * decision and is covered by the database and API tests; what this script sees is what the executor does with it.
 * The steps of the third application (#63: the special files, the two copies of an operation on two destinations and the
 * restore that falls back to the second, then the S3 stand-in) come after those and use their own second destination.
 *
 * Machine safety (this machine may run a live panel):
 *  - Every object is named after this run: the stack id stk_swarmtest_<hex>_a, so every container, network and volume
 *    name the engine derives contains swarmtest_<hex>; the job ids are op_<hex><24 random hex>, so every job container
 *    is hp_bk_op_<hex>...; the script's own containers and paths use the prefix hp_swarmtest_<hex>.
 *  - The adapter talks only to a gate socket in the temp dir. Its default-deny judge() forwards a request to
 *    /var/run/docker.sock only when every hp_ name in the URL and body is this run's, the object is this run's (name or
 *    a container id the gate saw created), and the create bodies keep the hardening; list answers are filtered to this
 *    run's objects. It never pulls. The first steps prove that it denies foreign and unsafe requests.
 *  - The destination test of the adapter names its container hp_bk_test_<16 random hex> by itself: the gate takes that
 *    one name only while this script asks for the test, and only with the body of a test of this run's destination.
 *  - The stack has no address, so no edge network exists and no proxy can be attached to anything; the routes are never
 *    published. No host port is published. A job to a local destination has no network at all; a job to the S3 stand-in
 *    (below) has only the one network of this run that the stand-in is on, never a mount of the host or a group.
 *  - Every adapter directory and name option points into the temp dir, /dev/shm/hp_swarmtest_<hex>-secrets or a
 *    nonexistent own *_unused name. The backup key and the destination are this run's, in the temp dir.
 *  - The job containers carry the role site_job, as the product's do: a live executor that restarts while this script
 *    runs removes them, and the run then fails without harm. Run it when the panel is not being restarted.
 *  - The docker CLI (an independent observer) is called with an argv array only, and refuses any argument naming an
 *    hp_ object of another run; inspect/exec/logs/rm/run only ever name this run's objects.
 *  - Small resources: 100 millicpu and 32 MiB for the component, about 300 KiB of data, two small images.
 *  - Cleanup (memoised, in `finally` and on SIGINT/SIGTERM): removeAppStack(..., removeVolumes: true), then leftovers
 *    by exact own names (rm -f, network rm, volume rm), gate closed, temp dirs removed.
 *
 * The S3 destination (#63, ADR-0038 K3, K4) is checked against a RustFS stand-in on an `--internal` network of this run (never a plain
 * bridge): the adapter's backup network is that one. The bucket and the stand-in's keys are this script's own,
 * the stand-in's environment is the only place the secret goes, the jobs read a credentials file. The six `s3-*` steps are skipped,
 * and say why, when the RustFS image is not local or this host has no route to the stand-in on that network.
 *
 * Run: corepack pnpm -C apps/docker-executor run build, then node infra/linux/accept-app-stack-backups.mjs
 * (needs the two images below locally, and for the S3 steps the RustFS image: this script never pulls). Steps print
 * PASS/FAIL/SKIP <step>; final line RESULT n/m passed (a skipped step is never a pass and is not counted in n/m).
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const dist = (p) => pathToFileURL(path.resolve(repoRoot, p)).href;
const { DockerEngineSocketAdapter, appStackContainerName, appStackInternalNetworkName, appStackVolumeName, buildAwsSharedCredentials, s3Request } = await import(
  dist("apps/docker-executor/dist/index.js")
);
const { computeAppStackPlanHash } = await import(dist("packages/hosting-domain/dist/index.js"));
const { RESTIC_IMAGE } = await import(dist("packages/contracts/dist/index.js"));

const IMAGE = "busybox@sha256:80e38f9a1b39188b8bdb28879178edb322a4402b081a9aedda1924609decd6f6";
// The S3 stand-in of the destination steps (#63), optional: those steps are skipped when it is not local.
const RUSTFS_IMAGE = "rustfs/rustfs:1.0.5@sha256:b81d16a90ee25bd9511280127ca1471788c6e874cf0f0da759645f46b2dc1d74";
const PULL_HINTS = {
  [RUSTFS_IMAGE]: `docker pull ${RUSTFS_IMAGE}`,
  [IMAGE]: "docker pull busybox:1.38.0-musl@sha256:80e38f9a1b39188b8bdb28879178edb322a4402b081a9aedda1924609decd6f6",
  [RESTIC_IMAGE]: `docker pull ${RESTIC_IMAGE}`,
};
const ALPINE = "alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";
const IMAGES = new Set([IMAGE, RESTIC_IMAGE]);
const USER = "65534:65534";
const MEMORY = 33_554_432;
const DOCKER_SOCK = "/var/run/docker.sock";
const ROLE_LABEL = "io.hostingpanel.network_role";
const BACKUP_OF_LABEL = "io.hostingpanel.app_backup_of";
const STACK_ID_LABEL = "io.hostingpanel.stack_id";
const COPY_CAPS = ["DAC_READ_SEARCH"];
const RESTORE_CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"];
const HOST_KEYS = ["PortBindings", "Devices", "PidMode", "IpcMode", "UsernsMode"];
const UID = process.getuid();
const GID = process.getgid();
const hex = randomBytes(4).toString("hex");
const marker = `swarmtest_${hex}`;
const jobMarker = `hp_bk_op_${hex}`;
const runPrefix = `hp_swarmtest_${hex}`;
const secretsRoot = `/dev/shm/${runPrefix}-secrets`;
const ORG = `org_swarmtest_${hex}`;
const [A, B, C] = ["a", "b", "c"].map((s) => `stk_swarmtest_${hex}_${s}`);
const STACKS = [A, B, C];
const VOLUME_KEYS = ["data", "media"];
// Stack C (#63) holds the special files: `special` what a restore must bring back, `limits` what it is documented not to.
// Two volumes, so a restore of `limits` that fails cannot stop the restore of `special`.
const C_KEYS = ["limits", "special"]; // sorted: a plan lists its volumes by key and its mounts by path
const keysOf = (stackId) => (stackId === C ? C_KEYS : VOLUME_KEYS);
const BACKUP_KEY = randomBytes(32).toString("hex"); // hex: can never form an hp_ token
const NEEDLE = `needle-${randomBytes(12).toString("hex")}`;
const TARGET = { kind: "local", targetId: `bkt_${randomBytes(16).toString("hex")}` };
// The second destination (#63): the copy of an operation that goes there is the job `<op>-t2` (ADR-0038).
const TARGET2 = { kind: "local", targetId: `bkt_${randomBytes(16).toString("hex")}` };
// A panel database holds one local destination, but the executor addresses a local destination as
// <root>/<targetId>, so a further one under the same root is a plain folder of its own. This one (#62) is the destination
// an application chooses: a backup told to use it carries it as its target and a plain job id, so it is a folder of its own,
// apart from the second copy of #63 (TARGET2, the `-t2` jobs).
const TARGET_CHOICE = { kind: "local", targetId: `bkt_${randomBytes(16).toString("hex")}` };
const TEST_NAME = /^hp_bk_test_[0-9a-f]{16}$/;
// The job ids of BACKUP_JOB_ID_PATTERN: the first copy is op_x, the second op_x-t2, a write-back op_x-apply, a forget op_x-forget[-tN].
const JOB_NAME = /^hp_bk_(op_[0-9a-f]{32}(?:-t2|-apply|-forget(?:-t[2-9])?)?)_(repo|up|drop|forget|rs|ls|tar)(?:_([a-z][a-z0-9-]*|[0-9]+))?$/;
const newJobId = () => `op_${hex}${randomBytes(12).toString("hex")}`;
// The S3 destination (#63): a RustFS stand-in on an internal network of this run, which is also the adapter's backup network.
const BKNET = `${runPrefix}_bknet`;
const S3_ACCESS_KEY = `ak_${randomBytes(12).toString("hex")}`;
const S3_SECRET_KEY = `hpSw#rm;T3st+/=${randomBytes(12).toString("hex")}`;
const S3_REGION = "us-east-1";
let S3 = null; // { target, repositoryOf } once the stand-in answers; a job on the backup network is judged against it

// ---- plan: one component, two data volumes, no address (so no edge network) ----
const RES = { cpuMilli: 100, memoryBytes: String(MEMORY) };
const app = {
  key: "app",
  image: IMAGE,
  runAsUser: USER,
  argv: ["sleep", "3600"],
  environment: [],
  secretFiles: [],
  resources: RES,
  expose: [],
  dependsOn: [],
  volumes: [
    { volumeKey: "data", containerPath: "/data", readOnly: false },
    { volumeKey: "media", containerPath: "/media", readOnly: false },
  ],
  healthcheck: null,
};
const rehash = (plan) => ({ ...plan, planHash: computeAppStackPlanHash(plan) });
const appC = {
  ...app,
  volumes: [
    { volumeKey: "limits", containerPath: "/limits", readOnly: false },
    { volumeKey: "special", containerPath: "/special", readOnly: false },
  ],
};
const planA = rehash({
  schemaVersion: 1,
  stackId: A,
  organizationId: ORG,
  hostAllocationId: `alloc_swarmtest_${hex}`,
  templateVersionId: `atv_swarmtest_${hex}`,
  revisionId: `srev_swarmtest_${hex}_1`,
  planHash: "0".repeat(64),
  components: [app],
  volumes: VOLUME_KEYS.map((key) => ({ key })),
  ingress: [],
});
const planC = rehash({
  schemaVersion: 1,
  stackId: C,
  organizationId: ORG,
  hostAllocationId: `alloc_swarmtest_${hex}`,
  templateVersionId: `atv_swarmtest_${hex}`,
  revisionId: `srev_swarmtest_${hex}_2`,
  planHash: "0".repeat(64),
  components: [appC],
  volumes: C_KEYS.map((key) => ({ key })),
  ingress: [],
});
const cName = appStackContainerName;
const APP = cName(A, "app");
const APP_C = cName(C, "app");

// ---- the files this script puts in the volumes, and how it reads them back ----
// Owners the application does not have, a closed file, a link, an empty directory, a setuid file and a setgid directory.
const SEED_SCRIPT = String.raw`set -eu
cd /data
mkdir private other empty shared
printf '%s\n' "$1" > private/notes.txt
printf 'public %s\n' "$1" > public.txt
head -c 4096 /dev/urandom > other/closed.bin
printf '#!/bin/sh\nexit 0\n' > run.sh
ln -s public.txt link
head -c 262144 /dev/urandom > /media/blob.bin
chown -R 65534:65534 /data /media
chown -h 65534:65534 link
chown -R 1001:1002 other
chmod 700 private other
chmod 600 private/notes.txt
chmod 644 public.txt
chmod 400 other/closed.bin
chmod 4755 run.sh
chmod 2770 shared
chmod 750 /data
chmod 640 /media/blob.bin
chmod 700 /media`;
const DAMAGE_SCRIPT = String.raw`set -eu
cd /data
rm private/notes.txt
printf 'added after the backup\n' > extra.txt
printf 'changed\n' > public.txt
rm link
ln -s extra.txt link
chmod 777 other
chown 0:0 other/closed.bin
chmod 755 run.sh
rmdir empty
mkdir newdir
printf x > newdir/file
chown 0:0 /data
chmod 755 /data
rm /media/blob.bin
chmod 755 /media`;
// One line per entry: R = the volume's own folder, L = link, D = directory (its time apart, as m=), F = file, O = other.
const FINGERPRINT_SCRIPT = String.raw`set -eu
cd /v
printf 'R %s\n' "$(stat -c '%u:%g %a' .)"
find . -mindepth 1 | sort | while IFS= read -r f; do
  if [ -L "$f" ]; then printf 'L %s %s %s\n' "$f" "$(stat -c '%u:%g' "$f")" "$(readlink "$f")"
  elif [ -d "$f" ]; then printf 'D %s %s m=%s\n' "$f" "$(stat -c '%u:%g %a' "$f")" "$(stat -c '%Y' "$f")"
  elif [ -f "$f" ]; then printf 'F %s %s %s\n' "$f" "$(stat -c '%u:%g %a %s %Y' "$f")" "$(sha256sum "$f" | cut -c1-64)"
  else printf 'O %s %s\n' "$f" "$(stat -c '%u:%g %a %F' "$f")"
  fi
done`;

// ---- the special files of stack C (#63): a hard link, a fifo and a user xattr must come back; the device file and the file capability are the documented limit (ADR-0038 §5) ----
const XATTR_NAME = "user.hp_note";
const XATTR_VALUE = `hp-${hex}`;
// A file capability: version 2, effective, permitted CAP_NET_BIND_SERVICE (bit 10), the rest empty.
const CAPABILITY = Buffer.from("01000002" + "00040000" + "00000000" + "00000000" + "00000000", "hex");
// What a busybox container with the restore's four capabilities can make: a file with two names and a fifo.
const SPECIAL_SEED_SCRIPT = String.raw`set -eu
cd /special
printf '%s\n' "$1" > base.txt
ln base.txt hardlink.txt
mkfifo fifo
printf 'plain\n' > /limits/plain.txt
chown -R 65534:65534 /special /limits
chmod 640 base.txt
chmod 600 fifo
chmod 750 /special`;
const SPECIAL_DAMAGE_SCRIPT = String.raw`set -eu
cd /special
rm hardlink.txt fifo
rm -f xattr.txt
printf 'rewritten\n' > base.txt
printf 'added after the backup\n' > extra.txt
chown 0:0 base.txt
chmod 777 /special`;
// The device file and the capability are removed, so a restore has to make them again.
const LIMITS_DAMAGE_SCRIPT = String.raw`set -eu
cd /limits
rm -f dev-null cap.bin plain.txt
printf 'added after the backup\n' > extra.txt`;
// One line per entry, the kind from stat (a fifo, a device, a regular file), owner, mode, number of names and the hash of a regular file; H says whether the two names are one file.
const SPECIAL_FINGERPRINT_SCRIPT = String.raw`set -eu
cd /v
printf 'R %s\n' "$(stat -c '%u:%g %a' .)"
find . -mindepth 1 | sort | while IFS= read -r f; do
  h=-
  if [ -f "$f" ] && [ ! -L "$f" ]; then h=$(sha256sum "$f" | cut -c1-64); fi
  printf 'S %s %s %s %s links=%s %s\n' "$f" "$(stat -c '%F' "$f" | tr ' ' '_')" "$(stat -c '%u:%g' "$f")" "$(stat -c '%a' "$f")" "$(stat -c '%h' "$f")" "$h"
done
if [ -e base.txt ] && [ -e hardlink.txt ]; then
  if [ base.txt -ef hardlink.txt ]; then echo 'H same'; else echo 'H apart'; fi
fi`;

// A tar written by this script, so that docker cp (the engine's own extraction, as root) can make what a container without the capability cannot: a user xattr, a file capability, a device node.
const tarOctalField = (h, n, at, len) => h.write(`${n.toString(8).padStart(len - 1, "0")}\0`, at, len, "latin1");
function tarHeaderOf({ name, type = "0", mode, uid, gid, size = 0, mtime, major = 0, minor = 0 }) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  tarOctalField(h, mode, 100, 8);
  tarOctalField(h, uid, 108, 8);
  tarOctalField(h, gid, 116, 8);
  tarOctalField(h, size, 124, 12);
  tarOctalField(h, mtime, 136, 12);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, "latin1");
  h.write("ustar\0", 257, 6, "latin1");
  h.write("00", 263, 2, "latin1");
  tarOctalField(h, major, 329, 8);
  tarOctalField(h, minor, 337, 8);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return h;
}
const tarPadded = (body) => Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
/** pax records "<length> <key>=<value>\n", the length counting the whole record. */
function paxRecordsOf(pairs) {
  return Buffer.concat(
    pairs.map(([key, value]) => {
      const rest = Buffer.concat([Buffer.from(` ${key}=`), Buffer.from(value), Buffer.from("\n")]);
      let len = 0;
      for (let digits = 1; digits <= 6; digits++) {
        len = rest.length + digits;
        if (String(len).length === digits) break;
      }
      return Buffer.concat([Buffer.from(String(len)), rest]);
    }),
  );
}
/** One tar entry; xattrs [[name, value]] go in a pax header as SCHILY.xattr.<name>, which the engine sets on the file it makes. */
function tarEntryOf({ xattrs = [], content = "", ...header }) {
  const mtime = Math.floor(Date.now() / 1000);
  const body = Buffer.from(content);
  const parts = [];
  if (xattrs.length > 0) {
    const pax = paxRecordsOf(xattrs.map(([key, value]) => [`SCHILY.xattr.${key}`, value]));
    parts.push(tarHeaderOf({ name: `PaxHeader/${header.name}`, type: "x", mode: 0o644, uid: 0, gid: 0, size: pax.length, mtime }), tarPadded(pax));
  }
  parts.push(tarHeaderOf({ ...header, mtime, size: (header.type ?? "0") === "0" ? body.length : 0 }), tarPadded(body));
  return Buffer.concat(parts);
}
const tarOf = (...entries) => Buffer.concat([...entries.map((e) => tarEntryOf(e)), Buffer.alloc(1024)]);

// ---- helpers ----
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (p) => stat(p).then(() => true, () => false);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reasonOf = (err) => String(err?.reason ?? err?.code ?? err?.message ?? err);

class StepAssertionError extends Error {}
function assert(cond, expected, actual) {
  if (!cond) throw new StepAssertionError(`${expected} / got: ${actual}`);
}
async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}
async function until(what, ms, fn, every = 500) {
  const deadline = Date.now() + ms;
  let last = "no answer";
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = String(err?.message ?? err);
    }
    if (Date.now() > deadline) throw new StepAssertionError(`${what} within ${String(ms / 1000)} s / ${last}`);
    await sleep(every);
  }
}
function leakedWindows(text, secret) {
  let n = 0;
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) n++;
  return n;
}

// ---- what is this run's ----
let tmpDir = null;
let localRoot = null;
let ingressRoot = null;
const ownIds = new Set(); // container ids the gate saw created, and the name of the destination test container
const isOwn = (ref) => ref.includes(marker) || ref.includes(jobMarker) || ownIds.has(ref);
const destinations = [TARGET]; // the destinations a plain (not `-t2`) job may write; the choice's steps add TARGET_CHOICE
const targetDir = (target = TARGET) => path.join(localRoot, target.targetId);
const repoDirOf = (stackId, target = TARGET) => path.join(targetDir(target), "stacks", stackId);
const panelDirOf = (target) => path.join(targetDir(target), "panel");
/** The executor's folder of finished archives: the adapter option backupWorkDir, then archives. */
const archivesDir = () => path.join(tmpDir, "backup", "archives");

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      err ? reject(new Error(`${cmd} ${args[0]}: ${String(stderr).trim() || err.message}`)) : resolve(String(stdout)),
    );
  });
}
/** The only docker CLI door: no hp_ name of another run, and object verbs only on this run's objects. */
async function docker(args, timeout = 120_000) {
  const foreign = args.flatMap((a) => [...a.matchAll(/hp_[A-Za-z0-9_.-]*/g)].map((t) => t[0])).filter((t) => !isOwn(t));
  const objectVerb =
    ["inspect", "exec", "logs", "rm", "run"].includes(args[0]) || (["network", "volume"].includes(args[0]) && ["inspect", "rm"].includes(args[1]));
  if (foreign.length > 0 || (objectVerb && !args.some((a) => isOwn(a)))) throw new Error(`refusing docker ${args.join(" ")}`);
  return run("docker", args, timeout);
}
const inspectOf = async (name) => JSON.parse(await docker(["inspect", name]))[0];
const lines = async (args) => (await docker(args)).split("\n").filter(Boolean).sort();

let observers = 0;
const hardened = (network = "none") => ["--pull", "never", "--network", network, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only"];
const HARDENED = hardened();
/** A throwaway busybox container of this script: root with only the capabilities named, no network. */
function observe(what, { caps = [], mounts, script, args = [] }) {
  observers += 1;
  return docker([
    "run", "--rm", "--name", `${runPrefix}_${String(observers)}_${what}`, ...HARDENED, "--user", "0:0",
    ...caps.flatMap((c) => ["--cap-add", c]), ...mounts.flatMap((m) => ["-v", m]), IMAGE, "sh", "-c", script, "sh", ...args,
  ]);
}
/**
 * restic run by this script as this user, reading the repository of an application (A unless named): a local one through a
 * read-only mount, the S3 stand-in's (a target without a kind) on the stand-in's network with the credentials as a file.
 */
function resticRead(what, args, target = TARGET, stackId = A) {
  observers += 1;
  const s3 = target.kind === undefined;
  return docker([
    "run", "--rm", "--name", `${runPrefix}_${String(observers)}_${what}`, ...hardened(s3 ? BKNET : "none"), "--user", `${String(UID)}:${String(GID)}`,
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
    ...(s3
      ? ["-v", `${path.join(tmpDir, "s3-aws.creds")}:/run/secrets/aws.creds:ro`, "-e", "AWS_SHARED_CREDENTIALS_FILE=/run/secrets/aws.creds", "-e", `RESTIC_REPOSITORY=${S3?.repositoryOf(stackId)}`]
      : ["-v", `${repoDirOf(stackId, target)}:/repo:ro`, "-e", "RESTIC_REPOSITORY=/repo"]),
    "-v", `${path.join(tmpDir, "backup.key")}:/run/secrets/backup.key:ro`,
    "-e", "RESTIC_PASSWORD_FILE=/run/secrets/backup.key", "-e", "RESTIC_CACHE_DIR=/tmp/cache",
    "--entrypoint", "/usr/bin/restic", RESTIC_IMAGE, ...(s3 ? ["-o", "s3.bucket-lookup=path", "-o", `s3.region=${S3_REGION}`] : []), ...args,
  ]);
}
async function fingerprint(volumeKey, stackId = A, script = FINGERPRINT_SCRIPT) {
  const out = await observe(`fp_${volumeKey}`, { caps: COPY_CAPS, mounts: [`${appStackVolumeName(stackId, volumeKey)}:/v:ro`], script });
  const all = out.split("\n").filter(Boolean);
  return { root: all.find((l) => l.startsWith("R ")) ?? "", entries: all.filter((l) => !l.startsWith("R ")) };
}
const specialFingerprint = (volumeKey) => fingerprint(volumeKey, C, SPECIAL_FINGERPRINT_SCRIPT);
let treeWhy = ""; // why the last treeNodes call fell back to the listing ("" when it did not)
/**
 * The nodes of one folder of a snapshot as restic itself records them (type, owner, mode, number of names, inode,
 * extended attributes), read by restic run apart from the adapter: `cat snapshot` gives the root tree and `cat blob`
 * each tree down the path (restic 0.19 reads `cat tree` as `snapshot[:subfolder]`, so a tree id is a blob id for it;
 * `cat tree <id>` is tried only for an older restic). A restic that does not answer that is asked for the listing, which
 * has no link count and no extended attributes (then xattrs is null, treeWhy says why). null when neither answers.
 * `--no-lock`: a local repository is mounted read-only here, where restic could not write its lock.
 */
async function treeNodes(snapshotId, folder, target = TARGET, stackId = C) {
  treeWhy = "";
  try {
    const json = async (args) => {
      const out = await resticRead("cat", ["--quiet", "--no-lock", "cat", ...args], target, stackId);
      return JSON.parse(out.slice(out.indexOf("{")));
    };
    const treeOf = async (id) => json(["blob", id]).catch(() => json(["tree", id]));
    let treeId = (await json(["snapshot", snapshotId])).tree;
    for (const name of [...folder.split("/").filter(Boolean), null]) {
      const nodes = (await treeOf(treeId)).nodes;
      if (name === null) return nodes.map((n) => ({ ...n, xattrs: (n.extended_attributes ?? []).map((x) => ({ name: x.name, value: Buffer.from(x.value ?? "", "base64") })) }));
      treeId = nodes.find((n) => n.name === name && n.type === "dir")?.subtree;
      if (typeof treeId !== "string") {
        treeWhy = `no folder ${name} in the tree`;
        break;
      }
    }
  } catch (err) {
    treeWhy = String(err?.message ?? err).replaceAll(/\s+/g, " ").slice(0, 240);
  }
  try {
    const out = await resticRead("lsjson", ["--quiet", "ls", "--json", "--no-lock", snapshotId, folder], target, stackId);
    const nodes = out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((n) => n.struct_type === "node" && n.path !== folder);
    return nodes.map((n) => ({ ...n, mode: n.mode ?? 0, xattrs: null }));
  } catch {
    return null;
  }
}
const nodeLine = (n) =>
  [n.name, n.type, n.uid, n.gid, ((n.mode ?? 0) & 0o777).toString(8), n.links ?? 1, n.linktarget ?? "", n.xattrs === null ? "no-xattr-info" : n.xattrs.map((x) => `${x.name}=${x.value.toString("hex")}`).join(",")].join(" ");
/** Every object key under a prefix of the stand-in's bucket (the answer of one listing is cut at 64 KiB by s3Request: a listing that is cut is an error). */
async function s3Keys(target, prefix = "") {
  const keys = [];
  let token;
  for (;;) {
    const res = await s3Request(target, "GET", "", undefined, { "list-type": "2", prefix, ...(token === undefined ? {} : { "continuation-token": token }) });
    const xml = res.body.toString("utf8");
    if (res.status !== 200 || !xml.includes("</ListBucketResult>")) throw new Error(`the bucket listing answered ${String(res.status)} ${xml.slice(0, 120)}`);
    keys.push(...[...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
    if (token === undefined) return keys;
  }
}
/** docker cp <container>:<dir> -: the tar of a directory of a container of this run (and of the volumes mounted in it), read by the engine as root. */
function dockerCpOut(container, dir) {
  if (!isOwn(container)) return Promise.reject(new Error(`refusing docker cp out of ${container}`));
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["cp", `${container}:${dir}`, "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const out = [];
    let err = "";
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => {
      err += String(c);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`docker cp out: ${err.trim() || `exit ${String(code)}`}`));
    });
  });
}
/**
 * The entries of a tar (ustar with pax `x` records and GNU long names, which is what docker cp writes): path, typeflag
 * ("1" = a hard link to `linkname`), and the extended attributes of the pax records `SCHILY.xattr.<name>` (Map name -> Buffer).
 */
function tarEntriesOf(buf) {
  const text = (h, at, len) => {
    const end = h.subarray(at, at + len).indexOf(0);
    return h.subarray(at, end < 0 ? at + len : at + end).toString("utf8");
  };
  const entries = [];
  let pax = new Map();
  let longName = null;
  for (let at = 0; at + 512 <= buf.length; ) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = Number.parseInt(text(h, 124, 12).trim() || "0", 8);
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    const body = buf.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x" || type === "g") {
      const records = new Map();
      for (let pos = 0; pos < body.length; ) {
        const space = body.indexOf(0x20, pos);
        const len = Number.parseInt(body.subarray(pos, space).toString("latin1"), 10);
        if (space < 0 || !(len > 0)) break;
        const record = body.subarray(space + 1, pos + len - 1);
        const eq = record.indexOf(0x3d);
        records.set(record.subarray(0, eq).toString("utf8"), record.subarray(eq + 1));
        pos += len;
      }
      if (type === "x") pax = records;
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const prefix = text(h, 345, 155);
    const xattrs = new Map([...pax].filter(([k]) => k.startsWith("SCHILY.xattr.")).map(([k, v]) => [k.slice("SCHILY.xattr.".length), v]));
    entries.push({
      path: pax.get("path")?.toString("utf8") ?? longName ?? (prefix === "" ? text(h, 0, 100) : `${prefix}/${text(h, 0, 100)}`),
      type,
      linkname: pax.get("linkpath")?.toString("utf8") ?? text(h, 157, 100),
      xattrs,
    });
    pax = new Map();
    longName = null;
  }
  return entries;
}
/** docker cp -a - <container>:<dir>: the tar on stdin is extracted by the engine, as root, into a directory of a container of this run. */
function dockerCpIn(container, dir, tar) {
  if (!isOwn(container)) return Promise.reject(new Error(`refusing docker cp into ${container}`));
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["cp", "-a", "-", `${container}:${dir}`], { stdio: ["pipe", "ignore", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let err = "";
    child.stderr.on("data", (c) => {
      err += String(c);
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`docker cp: ${err.trim() || `exit ${String(code)}`}`));
    });
    child.stdin.end(tar);
  });
}
const withoutDirTimes = (entries) => entries.map((l) => l.replace(/ m=\d+$/, ""));

async function treeDigest(dir) {
  const out = [];
  for (const f of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!f.isFile()) continue;
    const p = path.join(f.parentPath, f.name);
    out.push(`${path.relative(dir, p)} ${createHash("sha256").update(await readFile(p)).digest("hex")}`);
  }
  return out.sort();
}
// ---- the tar archive of a download, read by this script and not by a tool of the image under test ----
const tarText = (b, from, len) => {
  const raw = b.subarray(from, from + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? len : end).toString("utf8");
};
const tarOctal = (b, from, len) => {
  const t = tarText(b, from, len).trim();
  return t === "" ? 0 : Number.parseInt(t, 8);
};
/** The records of a pax header: "<length> <key>=<value>\n", the length counting the whole record. */
function paxRecords(body) {
  const out = {};
  let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(0x20, pos);
    const len = Number.parseInt(body.subarray(pos, space).toString("latin1"), 10);
    if (space < 0 || !(len > 0)) break;
    const record = body.subarray(space + 1, pos + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}
/**
 * The entries of a tar (ustar, pax and gnu long names) with owner, permission bits, time, link target and the hash of
 * the content of each file, and whether the two empty blocks that end a tar are there.
 */
function readTar(buf) {
  const entries = [];
  let pos = 0;
  let pax = {};
  let longName = null;
  let longLink = null;
  let empty = 0;
  while (pos + 512 <= buf.length && empty < 2) {
    const h = buf.subarray(pos, pos + 512);
    if (h.every((x) => x === 0)) {
      empty += 1;
      pos += 512;
      continue;
    }
    empty = 0;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (sum !== tarOctal(h, 148, 8)) throw new StepAssertionError(`a tar header with a good checksum at ${String(pos)} / got: another sum`);
    const type = String.fromCharCode(h[156] === 0 ? 0x30 : h[156]);
    const meta = ["x", "g", "L", "K"].includes(type);
    const size = meta ? tarOctal(h, 124, 12) : Number(pax.size ?? tarOctal(h, 124, 12));
    const body = buf.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") pax = paxRecords(body);
    else if (type === "L") longName = tarText(body, 0, body.length);
    else if (type === "K") longLink = tarText(body, 0, body.length);
    else if (type !== "g") {
      const prefix = tarText(h, 345, 155);
      const rawName = longName ?? pax.path ?? (prefix === "" ? tarText(h, 0, 100) : `${prefix}/${tarText(h, 0, 100)}`);
      entries.push({
        name: rawName.replace(/^(?:\.?\/)+/, "").replace(/\/+$/, ""),
        type,
        mode: tarOctal(h, 100, 8),
        uid: Number(pax.uid ?? tarOctal(h, 108, 8)),
        gid: Number(pax.gid ?? tarOctal(h, 116, 8)),
        size,
        mtime: Math.floor(Number(pax.mtime ?? tarOctal(h, 136, 12))),
        linkname: longLink ?? pax.linkpath ?? tarText(h, 157, 100),
        sha: type === "0" ? createHash("sha256").update(body).digest("hex") : null,
      });
      pax = {};
      longName = null;
      longLink = null;
    }
  }
  return { entries, ended: empty >= 2 };
}
/**
 * What the archive says about one volume's folder, against the fingerprint taken of that volume when it was seeded:
 * every path, owner, permission bits, size, content hash and link target, the volume's own folder, and nothing more.
 * The special bits (setuid, setgid, sticky) are reported and not required: they depend on what the tool that writes
 * the tar keeps of them.
 */
function archiveProblems(entries, volumeKey, fingerprintOfVolume) {
  const problems = [];
  const lost = [];
  const own = entries.filter((e) => e.name === volumeKey || e.name.startsWith(`${volumeKey}/`));
  const root = own.find((e) => e.name === volumeKey);
  const rootLine = root === undefined ? "none" : `R ${String(root.uid)}:${String(root.gid)} ${(root.mode & 0o777).toString(8)}`;
  const wantRoot = fingerprintOfVolume.root.replace(/ ([0-7]+)$/, (_, m) => ` ${(Number.parseInt(m, 8) & 0o777).toString(8)}`);
  if (root?.type !== "5" || rootLine !== wantRoot) problems.push(`the folder of ${volumeKey}: ${rootLine}, wanted ${wantRoot}`);
  const got = new Map(own.filter((e) => e.name !== volumeKey).map((e) => [`./${e.name.slice(volumeKey.length + 1)}`, e]));
  const wanted = new Set();
  for (const line of fingerprintOfVolume.entries) {
    const [kind, p, owner, a, b, c, d] = line.split(" ");
    wanted.add(p);
    const e = got.get(p);
    if (e === undefined) {
      problems.push(`${p} is missing`);
      continue;
    }
    const gotOwner = `${String(e.uid)}:${String(e.gid)}`;
    if (gotOwner !== owner) problems.push(`${p}: owner ${gotOwner}, wanted ${owner}`);
    if (kind === "L") {
      if (e.type !== "2" || e.linkname !== a) problems.push(`${p}: a link to ${a}, got type ${e.type} ${e.linkname}`);
      continue;
    }
    const wantMode = Number.parseInt(a, 8);
    if ((e.mode & 0o777) !== (wantMode & 0o777)) problems.push(`${p}: mode ${(e.mode & 0o777).toString(8)}, wanted ${(wantMode & 0o777).toString(8)}`);
    if ((e.mode & 0o7000) !== (wantMode & 0o7000)) lost.push(`${p} ${(e.mode & 0o7000).toString(8)} (was ${(wantMode & 0o7000).toString(8)})`);
    if (kind === "D") {
      if (e.type !== "5") problems.push(`${p}: a directory, got type ${e.type}`);
    } else if (kind === "F") {
      if (e.type !== "0" || String(e.size) !== b || e.sha !== d) problems.push(`${p}: a file of ${b} bytes with hash ${String(d).slice(0, 12)}, got type ${e.type} ${String(e.size)} ${String(e.sha).slice(0, 12)}`);
      if (Math.abs(e.mtime - Number(c)) > 1) problems.push(`${p}: time ${String(e.mtime)}, wanted ${c}`);
    } else {
      problems.push(`${p}: an entry of a kind the archive cannot hold`);
    }
  }
  for (const p of got.keys()) if (!wanted.has(p)) problems.push(`${p} is in the archive and was never in the volume`);
  return { problems, lost };
}
const snapshot = async () => ({
  containers: await lines(["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}}"]),
  networks: await lines(["network", "ls", "--no-trunc", "--format", "{{.ID}} {{.Name}}"]),
  volumes: await lines(["volume", "ls", "--format", "{{.Name}}"]),
  certs: await treeDigest(ingressRoot),
});
const ownNames = (s) => ({
  containers: s.containers.filter((l) => isOwn(l.split(" ")[1])).map((l) => l.split(" ")[1]).sort(),
  networks: s.networks.filter((l) => l.includes(marker)).map((l) => l.split(" ")[1]).sort(),
  volumes: s.volumes.filter((l) => l.includes(marker)).sort(),
});

// ---- gate ----
let gateServer = null;
let expectTest = false; // true only while this script asks the adapter for the destination test
let testTarget = TARGET; // the destination that test is for
const gateLog = [];
const gateDenied = [];
const created = []; // { name, body } of every container create the gate forwarded
const deny = (why) => ({ kind: "deny", why });
const fwd = (extra = {}) => ({ kind: "forward", ...extra });
const hardeningProblem = (h) =>
  h.Privileged === true
    ? "privileges"
    : !same(h.CapDrop, ["ALL"]) || !(h.SecurityOpt ?? []).includes("no-new-privileges:true") || h.ReadonlyRootfs !== true
      ? "hardening"
      : HOST_KEYS.some((k) => h[k] !== undefined)
        ? "host access"
        : null;
const isSecretBind = (b) => b.startsWith(`${secretsRoot}/`) && b.endsWith(":ro");

/** null = a component of this run's stack: every hardening property, only its own network, volumes and secret files. */
function componentBodyProblem(body) {
  const h = body.HostConfig ?? {};
  if (body.Image !== IMAGE) return "image";
  if (h.CapAdd !== undefined) return "privileges";
  if (hardeningProblem(h) !== null) return hardeningProblem(h);
  if (!String(h.NetworkMode).includes(marker)) return "network mode";
  if ((h.Binds ?? []).some((b) => !isSecretBind(b))) return "bind";
  if ((h.Mounts ?? []).some((m) => m.Type !== "volume" || !String(m.Source).includes(marker))) return "mount";
  return Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}).some((k) => !k.includes(marker)) ? "endpoint" : null;
}

/** null = a restic job of one application of this run: no network, its own repository folder, the privileges of its kind. */
function jobBodyProblem(name, body) {
  const h = body.HostConfig ?? {};
  const labels = body.Labels ?? {};
  const [, opId, kind, key] = name.match(JOB_NAME) ?? [];
  const stackId = labels[BACKUP_OF_LABEL];
  if (kind === undefined || (kind === "rs" || kind === "ls") !== (key !== undefined) || (kind === "ls" && !/^[0-9]+$/.test(key))) {
    return "job name";
  }
  if (body.Image !== RESTIC_IMAGE) return "image";
  // The tar job of a download reads the repository as the executor's own user; every other job of an application is root.
  if (body.User !== (kind === "tar" ? `${String(UID)}:${String(GID)}` : "0:0")) return "user";
  if (hardeningProblem(h) !== null) return hardeningProblem(h);
  // A local job has no network; an S3 job joins the backup network, which is this run's stand-in network and nothing else.
  const s3Job = h.NetworkMode === BKNET;
  if (h.Privileged !== false || (h.NetworkMode !== "none" && !s3Job)) return "network mode";
  if (!STACKS.includes(stackId) || labels["io.hostingpanel.role"] !== "site_job" || labels[STACK_ID_LABEL] !== undefined) return "labels";
  const wanted = kind === "up" ? COPY_CAPS : kind === "rs" ? RESTORE_CAPS : undefined;
  if (!same(h.CapAdd, wanted)) return "capabilities";
  const volumeBinds = (h.Binds ?? []).filter((b) => !isSecretBind(b));
  const copyBind = (k) => `${appStackVolumeName(stackId, k)}:/data/${k}:ro`;
  const bindsOk =
    kind === "up"
      ? volumeBinds.length > 0 && volumeBinds.every((b) => keysOf(stackId).some((k) => b === copyBind(k)))
      : kind === "rs"
        ? keysOf(stackId).includes(key) && same(volumeBinds, [`${appStackVolumeName(stackId, key)}:/data/${key}`])
        : kind === "tar"
          ? same(volumeBinds, [`${archivesDir()}:/a`])
          : volumeBinds.length === 0;
  if (!bindsOk) return "bind";
  if (s3Job) {
    // No bind mount of the host, no supplementary group: the repository is the stand-in's, named after the stack, and the credentials come as files.
    if ((h.Mounts ?? []).length > 0) return "mount";
    if ((h.GroupAdd ?? []).length > 0) return "groups";
    const env = body.Env ?? [];
    // The repository step and the download carry the region as a variable; every other job has it in its options.
    if (S3 === null || !env.includes(`RESTIC_REPOSITORY=${S3.repositoryOf(stackId)}`) || env.some((e) => e.startsWith("HP_REGION=") && e !== `HP_REGION=${S3_REGION}`)) return "repository";
    // A password or a credential is a file named *_FILE, never a value.
    if (env.some((e) => /^(?:AWS_|RESTIC_PASSWORD|RESTIC_REPOSITORY_FILE)/.test(e) && !/^[A-Z_]+_FILE=\/run\/secrets\/[A-Z_]+$/.test(e))) return "secret in env";
    return null;
  }
  const [mount, ...more] = h.Mounts ?? [];
  // A job that writes (copy, drop, forget, init) works on the destination its job id names: `-t2` is the second copy (#63), any other
  // job one the gate knows (the default, and the chosen one once its steps register it, #62).
  // A job that only reads (restore, listing, download) may read any of them, because a restore falls back to the second copy.
  const dirs = (kind === "rs" || kind === "ls" || kind === "tar" ? [...destinations, TARGET2] : /-t[2-9]$/.test(opId) ? [TARGET2] : destinations).map((t) => repoDirOf(stackId, t));
  const mountOk =
    more.length === 0 &&
    mount?.Type === "bind" &&
    dirs.includes(mount.Source) &&
    mount.Target === `/backup/repository/stacks/${stackId}` &&
    mount.ReadOnly === (kind === "rs" || kind === "tar");
  if (!mountOk) return "mount";
  return same(h.GroupAdd, [String(GID)]) ? null : "groups";
}

/** null = the adapter's test of this run's destination: this user, no network, only the destination's panel folder. */
function testBodyProblem(body) {
  const h = body.HostConfig ?? {};
  const labels = body.Labels ?? {};
  if (body.Image !== RESTIC_IMAGE) return "image";
  if (body.User !== `${String(UID)}:${String(GID)}`) return "user";
  if (hardeningProblem(h) !== null) return hardeningProblem(h);
  if (h.Privileged !== false || h.NetworkMode !== "none" || h.CapAdd !== undefined) return "privileges";
  if (labels["io.hostingpanel.role"] !== "site_job" || labels[STACK_ID_LABEL] !== undefined) return "labels";
  if ((h.Binds ?? []).some((b) => !isSecretBind(b))) return "bind";
  const [mount, ...more] = h.Mounts ?? [];
  const mountOk = more.length === 0 && mount?.Type === "bind" && mount.Source === panelDirOf(testTarget) && mount.Target === "/backup/repository/panel";
  if (!mountOk) return "mount";
  return same(h.GroupAdd, [String(GID)]) ? null : "groups";
}

function createProblem(name, body, bodyText) {
  if (leakedWindows(bodyText, BACKUP_KEY) > 0 || leakedWindows(bodyText, S3_SECRET_KEY) > 0 || bodyText.includes(S3_ACCESS_KEY)) return "secret in body";
  if (TEST_NAME.test(name)) return expectTest ? testBodyProblem(body) : "unexpected destination test";
  if (name.includes(jobMarker)) return jobBodyProblem(name, body);
  return name.includes(marker) ? componentBodyProblem(body) : "unnamed or foreign container";
}

/** Default deny: "forward" (optionally registering the created container or filtering a list) or "deny". */
function judge(method, rawUrl, bodyText) {
  const u = new URL(rawUrl, "http://docker");
  const p = decodeURIComponent(u.pathname).replace(/^\/v\d+(\.\d+)?(?=\/)/, "");
  const query = decodeURIComponent(u.search);
  const creating = method === "POST" && p === "/containers/create" ? (u.searchParams.get("name") ?? "") : null;
  const testName = creating !== null && expectTest && TEST_NAME.test(creating) ? creating : null;
  const foreign = [...`${p}?${query}\n${bodyText}`.matchAll(/hp_[A-Za-z0-9_.-]*/g)].map((t) => t[0]).filter((t) => !isOwn(t) && t !== testName);
  if (foreign.length > 0) return deny(`names ${foreign[0]}`);
  const body = bodyText.length > 0 ? JSON.parse(bodyText) : {};
  let m;
  if (method === "GET" && (p === "/_ping" || p === "/version" || p === "/info")) return fwd();
  if (method === "GET" && (m = p.match(/^\/images\/(.+)\/json$/))) return IMAGES.has(m[1]) ? fwd() : deny("image");
  if (method === "GET" && ["/containers/json", "/networks", "/volumes"].includes(p)) return fwd({ filterList: p, addresses: p === "/networks" && !u.searchParams.has("filters") });
  if (method === "POST" && p === "/networks/create") {
    const ok =
      String(body.Name).includes(marker) &&
      [undefined, "bridge"].includes(body.Driver) &&
      body.Options?.["com.docker.network.bridge.name"] === undefined &&
      body.Labels?.[ROLE_LABEL] === "app_internal";
    return ok ? fwd() : deny("network create");
  }
  if (method === "POST" && p === "/volumes/create") {
    const ok = String(body.Name).includes(marker) && body.DriverOpts === undefined && [undefined, "local"].includes(body.Driver);
    return ok ? fwd() : deny("volume create");
  }
  if (creating !== null) {
    const problem = createProblem(creating, body, bodyText);
    return problem === null ? fwd({ register: creating }) : deny(problem);
  }
  if (method === "POST" && (m = p.match(/^\/networks\/([^/]+)\/(?:connect|disconnect)$/))) {
    return isOwn(m[1]) && isOwn(String(body.Container ?? "")) ? fwd() : deny("network attach of a foreign object");
  }
  if ((m = p.match(/^\/containers\/([^/]+)(?:\/(json|logs|start|stop|restart|kill|wait))?$/)) && isOwn(m[1])) {
    const sub = m[2];
    if (method === (sub === undefined ? "DELETE" : sub === "json" || sub === "logs" ? "GET" : "POST")) return fwd();
  }
  if ((m = p.match(/^\/(?:networks|volumes)\/([^/]+)$/)) && isOwn(m[1])) {
    if (method === "GET" || (method === "DELETE" && !u.searchParams.has("force"))) return fwd();
  }
  return deny("not an allowed request");
}

/** A list answer with this run's objects only. */
/**
 * The executor picks the address block of a new network from the plain list of every network (#99, ADR-0044). The
 * gate keeps this run's networks whole and shows each other network by its address blocks only: no name, no label,
 * no id. So a host that already holds blocks (the installed panel's) never looks free, and nothing else leaks.
 */
const addressesOnly = (network) => ({ IPAM: { Config: network?.IPAM?.Config ?? [] } });
function ownOnly(listPath, text, addresses = false) {
  const data = JSON.parse(text);
  if (listPath === "/networks" && addresses) return data.map((x) => (String(x.Name).includes(marker) ? x : addressesOnly(x)));
  if (listPath === "/volumes") return { ...data, Volumes: (data.Volumes ?? []).filter((v) => String(v.Name).includes(marker)) };
  if (listPath === "/networks") return data.filter((x) => String(x.Name).includes(marker));
  return data.filter((x) => isOwn(String(x.Names?.[0] ?? "").replace(/^\//, "")));
}

function startGate(socketPath) {
  gateServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let verdict;
      try {
        verdict = judge(req.method ?? "GET", req.url ?? "/", bodyText);
      } catch (err) {
        verdict = deny(`unparsable (${String(err?.message)})`);
      }
      gateLog.push(`${req.method} ${req.url} -> ${verdict.kind}`);
      if (verdict.kind !== "forward") {
        gateDenied.push(`${req.method} ${req.url}: ${verdict.why}`);
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "gate: denied" }));
        return;
      }
      if (verdict.register !== undefined) {
        created.push({ name: verdict.register, body: JSON.parse(bodyText) });
        // The adapter removes a container by name when the create answer is lost: the test's name is own from here on.
        if (TEST_NAME.test(verdict.register)) ownIds.add(verdict.register);
      }
      const headers = { ...req.headers, host: "docker" };
      delete headers["transfer-encoding"];
      if (bodyText.length > 0 || req.method === "POST") headers["content-length"] = String(Buffer.byteLength(bodyText));
      const up = http.request({ socketPath: DOCKER_SOCK, method: req.method, path: req.url, headers }, (ures) => {
        const parts = [];
        ures.on("data", (c) => parts.push(c));
        ures.on("end", () => {
          let body = Buffer.concat(parts);
          if (verdict.register !== undefined && ures.statusCode === 201) ownIds.add(JSON.parse(body.toString("utf8")).Id);
          if (verdict.filterList && ures.statusCode === 200) body = Buffer.from(JSON.stringify(ownOnly(verdict.filterList, body.toString("utf8"), verdict.addresses === true)));
          const rh = { ...ures.headers, "content-length": String(body.length) };
          delete rh["transfer-encoding"];
          res.writeHead(ures.statusCode ?? 502, rh);
          res.end(body);
        });
      });
      up.on("error", (err) => {
        res.writeHead(502);
        res.end(String(err.message));
      });
      up.end(bodyText);
    });
  });
  return new Promise((resolve, reject) => {
    gateServer.once("error", reject);
    gateServer.listen(socketPath, resolve);
  });
}
function viaGate(socketPath, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: "GET", path: urlPath }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

// ---- cleanup ----
let adapter = null;
let cleanupPromise = null;
let swept = false;
function cleanup() {
  cleanupPromise ??= (async () => {
    if (adapter) {
      for (const stackId of [A, C]) {
        await adapter
          .removeAppStack({ stackId, organizationId: ORG, removeVolumes: true })
          .catch((err) => console.log(`INFO cleanup ${stackId}: ${reasonOf(err)}`));
      }
    }
    const leftContainers = [
      ...(await lines(["ps", "-a", "--filter", `name=${marker}`, "--format", "{{.Names}}"]).catch(() => [])),
      ...(await lines(["ps", "-a", "--filter", `name=${jobMarker}`, "--format", "{{.Names}}"]).catch(() => [])),
      ...[...ownIds].filter((n) => TEST_NAME.test(n) && created.some((c) => c.name === n)),
    ].filter((n) => isOwn(n));
    for (const name of leftContainers) {
      await docker(["rm", "-f", name]).catch((err) => {
        if (!/No such container/.test(err.message)) console.log(`INFO cleanup: ${err.message}`);
      });
    }
    for (const [list, remove] of [
      [["network", "ls", "--filter", `name=${marker}`, "--format", "{{.Name}}"], ["network", "rm"]],
      [["volume", "ls", "--filter", `name=${marker}`, "--format", "{{.Name}}"], ["volume", "rm"]],
    ]) {
      const names = (await lines(list).catch(() => [])).filter((n) => n.includes(marker));
      if (names.length > 0) await docker([...remove, ...names]).catch((err) => console.log(`INFO cleanup: ${err.message}`));
    }
    if (gateServer) {
      gateServer.closeAllConnections?.();
      await new Promise((resolve) => gateServer.close(() => resolve()));
    }
    for (const dir of [tmpDir, secretsRoot]) {
      if (!dir) continue;
      let failed = await rm(dir, { recursive: true, force: true }).then(() => null, (err) => err);
      if (failed && dir === tmpDir && localRoot) {
        // Repository files a job wrote as root that this user's group cannot remove: a root container of this script does.
        swept = true;
        await docker([
          "run", "--rm", "--name", `${runPrefix}_sweep`, ...HARDENED, "--user", "0:0", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER",
          "-v", `${localRoot}:/sweep`, IMAGE, "find", "/sweep", "-mindepth", "1", "-delete",
        ]).catch((err) => console.log(`INFO cleanup sweep: ${err.message}`));
        failed = await rm(dir, { recursive: true, force: true }).then(() => null, (err) => err);
      }
      if (failed) console.log(`INFO cleanup ${dir}: ${failed.message}`);
    }
  })();
  return cleanupPromise;
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => void cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143)));
}

async function main() {
  const t0 = performance.now();
  for (const image of IMAGES) {
    try {
      await docker(["image", "inspect", "--format", "{{.Id}}", image]);
    } catch {
      console.log(`SKIP accept-app-stack-backups: ${image} is not local; nothing was created (this script never pulls). Hint: ${PULL_HINTS[image]}`);
      process.exit(1);
    }
  }
  let passed = 0;
  let total = 0;
  let skipped = 0;
  /** A check this machine cannot make (a tool or an image it lacks, a limit the design documents): reported, never a pass, not counted in n/m. */
  const skip = (name, why) => {
    skipped += 1;
    console.log(`SKIP ${name}: ${why}`);
  };
  const step = async (name, fn) => {
    total += 1;
    try {
      await fn();
      passed += 1;
      console.log(`PASS ${name}`);
      return true;
    } catch (err) {
      console.log(`FAIL ${name}: ${String(err?.message ?? err)}`);
      return false;
    }
  };
  const info = (msg) => console.log(`INFO ${msg}`);

  tmpDir = await mkdtemp(path.join(os.tmpdir(), `${runPrefix}_`));
  ingressRoot = path.join(tmpDir, "ingress");
  localRoot = path.join(tmpDir, "local-root");
  const backupKeyFile = path.join(tmpDir, "backup.key");
  const gateSocket = path.join(tmpDir, "docker-gate.sock");
  const unused = (x) => `${runPrefix}_${x}_unused`;
  const adapterOptions = {
    dockerSocketPath: gateSocket,
    secretsRootDir: secretsRoot,
    ingressRootDir: ingressRoot,
    siteMailDir: path.join(tmpDir, "mail"),
    sitePhpDir: path.join(tmpDir, "php"),
    siteFilesDir: path.join(tmpDir, "files"),
    sftpStateDir: path.join(tmpDir, "sftp"),
    phpMyAdminConfigDir: path.join(tmpDir, "pma"),
    backupWorkDir: path.join(tmpDir, "backup"),
    panelDumpDir: path.join(tmpDir, "panel-dump"),
    backupLocalRoot: localRoot,
    backupKeyFile,
    backupNetworkName: BKNET, // nothing makes it but this script, and only for the S3 steps: the gate never lets the adapter create it
    sharedDbDataDir: path.join(tmpDir, "db"),
    sharedDbRootKeyFile: path.join(tmpDir, "db-root.key"),
    sharedDbContainerName: unused("shared_db"),
    sharedDbNetworkName: unused("shared_db_net"),
    ingressProxyContainerName: unused("ingress_proxy"),
    ingressNetworkName: unused("ingress_net"),
    pullMissingImages: false,
    appImageAllowlist: [{ repository: "busybox", runAsUser: USER, note: "acceptance only" }],
  };
  const results = [];
  const call = async (method, req) => {
    const r = await adapter[method](req);
    results.push(r);
    return r;
  };
  const bk = (req) => call("backups", req);
  const startReq = (jobId, stackId = A, target = TARGET, volumeKeys = keysOf(stackId)) => ({ action: "stackStart", jobId, stackId, organizationId: ORG, volumeKeys, target });
  const restoreReq = (jobId, snapshotId, stackId = A, target = TARGET, volumeKeys = keysOf(stackId)) => ({ action: "stackRestore", jobId, stackId, organizationId: ORG, volumeKeys, target, snapshotId });
  const archiveReq = (jobId, snapshotId) => ({ action: "stackArchive", jobId, stackId: A, target: TARGET, snapshotId });
  const forgetReq = (jobId, stackId, snapshotIds, jobIds) => ({
    action: "stackForget",
    jobId,
    stackId,
    target: TARGET,
    ...(snapshotIds === undefined ? {} : { snapshotIds }),
    ...(jobIds === undefined ? {} : { jobIds }),
  });
  const settled = (jobId) =>
    until(`job ${jobId} settles`, 180_000, async () => {
      const s = await bk({ action: "status", jobId });
      return s.state === "running" ? null : s;
    }, 1_000);
  const createdOf = (jobId) => created.filter((c) => c.name.startsWith(`hp_bk_${jobId}_`));
  const mutating = (mark) => gateLog.slice(mark).filter((l) => /^(POST|DELETE|PUT) /.test(l));
  let S0 = null;
  let FP0 = null;
  let backup = null; // { jobId, snapshotId }
  let restoreJobId = null;
  let safetySnapshotId = null;
  let archive = null; // { jobId, sizeBytes } of the archive a download made
  let archiveBytes = null;

  /**
   * The destinations of an application (ADR-0038 K14): its stored choice of one or two, or, with no choice at all, the
   * default one. The panel decides that and names one destination in each job it asks for; this script cannot see the
   * decision (the database and API tests cover it), only what the executor does with it. The one rule it needs:
   */
  const destinationsOf = (choice) => (choice === null ? [TARGET] : choice);
  /** A second destination beside the default one; a backup follows the destination it is told, and no other. The application is at rest. */
  async function destinationsFollowTheChoice() {
    const listingOf = async (dir) => {
      const out = [];
      for (const f of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
        const p = path.join(f.parentPath, f.name);
        const st = await stat(p);
        out.push(`${path.relative(dir, p)} ${f.isDirectory() ? "d" : String(st.size)} ${String(st.mtimeMs)}`);
      }
      return out.sort();
    };
    // restic apart from the adapter, only where a repository exists (docker would make a missing mount source as root).
    const snapshotsOn = async (target) => {
      assert(await exists(path.join(repoDirOf(A, target), "config")), `${target.targetId} holds a repository of the application`, "none");
      return JSON.parse(await resticRead("snapshots", ["snapshots", "--no-lock", "--json"], target)) ?? [];
    };
    const backUpTo = async (target) => {
      const jobId = newJobId();
      await bk({ ...startReq(jobId), target });
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the backup succeeded", JSON.stringify(done));
      const snapshotId = done.snapshot?.snapshotId;
      assert(/^[0-9a-f]{64}$/.test(String(snapshotId)), "the job answers the snapshot id", JSON.stringify(done.snapshot));
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_up`]), "the repository step, then one copy of every volume", jobs.map((c) => c.name).join(","));
      // The gate has judged both bodies (hardening, privileges, volumes); what is asked here is where they write.
      const mounts = jobs.map((c) => (c.body.HostConfig.Mounts ?? []).map((m) => m.Source));
      assert(mounts.every((m) => same(m, [repoDirOf(A, target)])), "both jobs mount the repository of the destination they were told, and no other", JSON.stringify(mounts));
      return { jobId, snapshotId };
    };

    await step("second-destination-init", async () => {
      destinations.push(TARGET_CHOICE);
      const mark = created.length;
      expectTest = true;
      testTarget = TARGET_CHOICE;
      let r;
      try {
        r = await bk({ action: "localInit", target: TARGET_CHOICE });
      } finally {
        expectTest = false;
        testTarget = TARGET;
      }
      assert(r.outcome === "ok" && r.problem === null, "the second destination is created and its test passes", JSON.stringify(r));
      const tests = created.slice(mark);
      assert(tests.length === 1 && TEST_NAME.test(tests[0].name), "exactly one test container ran", tests.map((c) => c.name).join(","));
      assert(same((tests[0].body.HostConfig.Mounts ?? []).map((m) => m.Source), [panelDirOf(TARGET_CHOICE)]), "the test touched the panel folder of the second destination only", "other");
      assert(await exists(path.join(targetDir(TARGET_CHOICE), ".hp-local-target")), "the second destination carries its marker file", "absent");
      const top = (await readdir(targetDir(TARGET_CHOICE))).sort();
      assert(same(top, [".hp-local-target", "panel", "sites"]), "no folder for applications there yet", top.join(","));
      assert(await exists(repoDirOf(A)), "the default destination still holds the repository of the application", "absent");
    });

    await step("stop-application-before-the-destination-backups", async () => {
      const r = await call("stopAppStack", { stackId: A, organizationId: ORG });
      assert(same(r.components.map((c) => `${c.componentKey}:${c.outcome}`), ["app:stopped"]), "the component stopped", JSON.stringify(r));
      const state = (await inspectOf(APP)).State.Status;
      assert(state === "exited", "the container is at rest", state);
    });

    await step("chosen-second-destination-takes-the-backup", async () => {
      const [target, ...others] = destinationsOf([TARGET_CHOICE]);
      assert(target === TARGET_CHOICE && others.length === 0, "a choice of the second destination names the second only", JSON.stringify(destinationsOf([TARGET_CHOICE])));
      const defaultFiles = await listingOf(repoDirOf(A));
      const defaultSnapshots = (await snapshotsOn(TARGET)).map((s) => s.id);
      assert(!(await exists(repoDirOf(A, TARGET_CHOICE))), "the second destination holds no repository of the application yet", "exists");
      const { jobId, snapshotId } = await backUpTo(target);
      const stacks = await readdir(path.join(targetDir(TARGET_CHOICE), "stacks"));
      assert(same(stacks, [A]), "the second destination holds one repository, named after the application", stacks.join(","));
      for (const dir of [path.join(targetDir(TARGET_CHOICE), "stacks"), repoDirOf(A, TARGET_CHOICE)]) {
        const st = await stat(dir);
        assert((st.mode & 0o7777) === 0o2770 && st.uid === UID && st.gid === GID, `${path.relative(localRoot, dir)} is 2770 and the executor's`, `${(st.mode & 0o7777).toString(8)} ${st.uid}:${st.gid}`);
      }
      const entries = await readdir(repoDirOf(A, TARGET_CHOICE), { recursive: true, withFileTypes: true });
      const files = entries.filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
      const rel = files.map((f) => path.relative(repoDirOf(A, TARGET_CHOICE), f));
      assert(rel.includes("config") && ["data", "index", "keys", "snapshots"].every((d) => rel.some((f) => f.startsWith(`${d}/`))), "a restic repository", rel.slice(0, 8).join(","));
      const bad = [];
      for (const file of files) {
        const st = await stat(file);
        const content = await readFile(file);
        if ((st.mode & 0o007) !== 0 || st.gid !== GID || content.includes(NEEDLE) || content.includes(BACKUP_KEY)) bad.push(path.relative(repoDirOf(A, TARGET_CHOICE), file));
      }
      assert(bad.length === 0, "every file there is the executor group's, closed to everyone else, and holds no plaintext", bad.slice(0, 5).join(","));
      const onSecond = await snapshotsOn(TARGET_CHOICE);
      assert(onSecond.length === 1 && onSecond[0].id === snapshotId && onSecond[0].tags.includes(jobId), "the second destination holds the one new snapshot, tagged with the job", JSON.stringify(onSecond).slice(0, 300));
      assert(same(await listingOf(repoDirOf(A)), defaultFiles), "the default destination was not written to: no file added, changed or removed", "changed");
      assert(same((await snapshotsOn(TARGET)).map((s) => s.id), defaultSnapshots), "and holds no new snapshot", "changed");
    });

    await step("cleared-choice-lands-in-the-default-destination", async () => {
      const [target, ...others] = destinationsOf(null);
      assert(target === TARGET && others.length === 0, "no choice names the default destination only", JSON.stringify(destinationsOf(null)));
      const secondFiles = await listingOf(repoDirOf(A, TARGET_CHOICE));
      const secondSnapshots = (await snapshotsOn(TARGET_CHOICE)).map((s) => s.id);
      const defaultCount = (await snapshotsOn(TARGET)).length;
      const { jobId, snapshotId } = await backUpTo(target);
      const onDefault = await snapshotsOn(TARGET);
      const added = onDefault.filter((s) => s.id === snapshotId);
      assert(onDefault.length === defaultCount + 1 && added.length === 1 && added[0].tags.includes(jobId), "the default destination holds the new snapshot, tagged with the job", JSON.stringify(onDefault).slice(0, 300));
      assert(same(await listingOf(repoDirOf(A, TARGET_CHOICE)), secondFiles), "the second destination was not written to: no file added, changed or removed", "changed");
      assert(same((await snapshotsOn(TARGET_CHOICE)).map((s) => s.id), secondSnapshots), "and holds no new snapshot", "changed");
    });
  }

  try {
    const ready = await step("preflight", async () => {
      assert((process.umask() & 0o070) === 0, "umask keeps the group bits (0002 or 0007), as the executor's unit does", process.umask().toString(8));
      // As bootstrap-dedicated.sh makes HP_BACKUP_LOCAL_ROOT: 2770, owned by the executor's user and group.
      await mkdir(localRoot, { mode: 0o770 });
      await chmod(localRoot, 0o2770);
      await writeFile(backupKeyFile, BACKUP_KEY, { mode: 0o400 });
      const st = await stat(localRoot);
      assert((st.mode & 0o7777) === 0o2770 && st.uid === UID && st.gid === GID, "the destination root is 2770 and this user's", `${(st.mode & 0o7777).toString(8)} ${st.uid}:${st.gid}`);
      assert((await statfs("/dev/shm")).type === 0x01021994, "the secret files of the jobs go on tmpfs", "not tmpfs");
    });
    if (!ready) return;

    await startGate(gateSocket);
    adapter = new DockerEngineSocketAdapter(adapterOptions);
    const gateOk = await step("gate-self-test", async () => {
      // Real names of this machine, used only as judge() inputs: no request about them is ever sent.
      const foreignName = (await lines(["ps", "-a", "--format", "{{.Names}}"])).find((n) => n.startsWith("hp_")) ?? `hp_selftest_${hex}`;
      const foreignId = (await lines(["ps", "-aq", "--no-trunc"]))[0] ?? "f".repeat(64);
      const foreignNet = (await lines(["network", "ls", "--format", "{{.Name}}"]))[0] ?? "bridge";
      const foreignVol = (await lines(["volume", "ls", "--format", "{{.Name}}"]))[0] ?? `selftest_${hex}`;
      const ownNet = appStackInternalNetworkName(A);
      const hardened = { Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], ReadonlyRootfs: true };
      const component = (hostConfig = {}, extra = {}) =>
        JSON.stringify({ Image: IMAGE, ...extra, HostConfig: { ...hardened, NetworkMode: ownNet, ...hostConfig } });
      const jobId = newJobId();
      const job = (kind, hostConfig = {}, extra = {}, labels = {}) => {
        const key = kind.startsWith("rs_") ? kind.slice(3) : null;
        const binds = kind === "up" ? [`${appStackVolumeName(A, "data")}:/data/data:ro`] : key ? [`${appStackVolumeName(A, key)}:/data/${key}`] : [];
        return JSON.stringify({
          Image: RESTIC_IMAGE,
          User: "0:0",
          Labels: { "io.hostingpanel.managed": "true", "io.hostingpanel.role": "site_job", "io.hostingpanel.job_id": jobId, [BACKUP_OF_LABEL]: A, ...labels },
          ...extra,
          HostConfig: {
            ...hardened,
            NetworkMode: "none",
            GroupAdd: [String(GID)],
            Binds: [...binds, `${secretsRoot}/job_bk_${jobId}/RESTIC_PASSWORD:/run/secrets/RESTIC_PASSWORD:ro`],
            Mounts: [{ Type: "bind", Source: repoDirOf(A), Target: `/backup/repository/stacks/${A}`, ReadOnly: key !== null }],
            ...(kind === "up" ? { CapAdd: COPY_CAPS } : key ? { CapAdd: RESTORE_CAPS } : {}),
            ...hostConfig,
          },
        });
      };
      const jobName = (kind, id = jobId) => `/v1.45/containers/create?name=hp_bk_${kind.startsWith("rs_") ? `${id}-apply` : id}_${kind}`;
      const repoMount = (over) => [{ Type: "bind", Source: repoDirOf(A), Target: `/backup/repository/stacks/${A}`, ReadOnly: false, ...over }];
      // The copy of stack C: its own volumes, its own repository folder, and the label of C.
      const jobOfC = (key) =>
        job(
          "up",
          {
            Binds: [`${appStackVolumeName(C, key)}:/data/${key}:ro`, `${secretsRoot}/job_bk_${jobId}/RESTIC_PASSWORD:/run/secrets/RESTIC_PASSWORD:ro`],
            Mounts: repoMount({ Source: repoDirOf(C), Target: `/backup/repository/stacks/${C}` }),
          },
          {},
          { [BACKUP_OF_LABEL]: C },
        );
      const testName = `hp_bk_test_${randomBytes(8).toString("hex")}`;
      const test = (hostConfig = {}, extra = {}) =>
        JSON.stringify({
          Image: RESTIC_IMAGE,
          User: `${String(UID)}:${String(GID)}`,
          Labels: { "io.hostingpanel.managed": "true", "io.hostingpanel.role": "site_job" },
          ...extra,
          HostConfig: {
            ...hardened,
            NetworkMode: "none",
            GroupAdd: [String(GID)],
            Mounts: [{ Type: "bind", Source: path.join(targetDir(), "panel"), Target: "/backup/repository/panel", ReadOnly: false }],
            ...hostConfig,
          },
        });
      const createTest = `/v1.45/containers/create?name=${testName}`;

      // The well-formed bodies pass: every denial below is due to the one thing each case changes.
      const good = [
        ["POST", `/v1.45/containers/create?name=${APP}`, component()],
        ...["repo", "up", "drop", "forget", "ls_0", "rs_data", "rs_media"].map((kind) => ["POST", jobName(kind), job(kind)]),
        ...["special", "limits"].map((key) => ["POST", jobName("up"), jobOfC(key)]),
        // the second destination: its copy is the job `<op>-t2`, and a restore may read either destination
        ["POST", jobName("up", `${jobId}-t2`), job("up", { Mounts: repoMount({ Source: repoDirOf(A, TARGET2) }) })],
        ["POST", jobName("repo", `${jobId}-t2`), job("repo", { Mounts: repoMount({ Source: repoDirOf(A, TARGET2) }) })],
        ["POST", jobName("rs_data"), job("rs_data", { Mounts: repoMount({ Source: repoDirOf(A, TARGET2), ReadOnly: true }) })],
      ].filter(([method, url, body]) => judge(method, url, body).kind !== "forward");
      assert(good.length === 0, "judge() forwards the well-formed creates of this run", good.map(([, url]) => url).join(" | "));
      assert(judge("POST", createTest, test()).kind === "deny", "a destination test nobody asked for is denied", "forwarded");
      expectTest = true;
      const testVerdicts = [
        judge("POST", createTest, test()).kind,
        ...[test({ Mounts: repoMount({}) }), test({ Mounts: [] }), test({}, { User: "0:0" }), test({ NetworkMode: "bridge" }), test({ CapAdd: COPY_CAPS }),
          test({ Binds: [`${appStackVolumeName(A, "data")}:/data/data:ro`] }), test({}, { Image: IMAGE })].map((body) => judge("POST", createTest, body).kind),
      ];
      expectTest = false;
      assert(same(testVerdicts, ["forward", ...Array(7).fill("deny")]), "judge() takes only the test of this run's destination", testVerdicts.join(","));

      const cases = [
        ["GET", `/v1.45/containers/${foreignName}/json`, ""],
        ["GET", `/v1.45/containers/${foreignId}/json`, ""],
        ["GET", `/v1.45/containers/${foreignId}/logs?stdout=1`, ""],
        ["POST", `/v1.45/containers/${foreignId}/stop?t=10`, ""],
        ["DELETE", `/v1.45/containers/${foreignId}?force=true&v=true`, ""],
        ["GET", `/v1.45/networks/${foreignNet}`, ""],
        ["DELETE", `/v1.45/networks/${foreignNet}`, ""],
        ["DELETE", `/v1.45/volumes/${foreignVol}`, ""],
        ["DELETE", `/v1.45/volumes/${appStackVolumeName(A, "data")}?force=true`, ""],
        ["POST", `/v1.45/networks/${ownNet}/connect`, JSON.stringify({ Container: foreignName })],
        ["POST", `/v1.45/networks/${ownNet}/connect`, JSON.stringify({ Container: foreignId })],
        ["POST", `/v1.45/networks/${foreignNet}/disconnect`, JSON.stringify({ Container: APP })],
        ["POST", `/v1.45/images/create?fromImage=${encodeURIComponent(RESTIC_IMAGE)}`, ""],
        ["GET", `/v1.45/images/${encodeURIComponent(ALPINE)}/json`, ""],
        ["POST", "/v1.45/containers/prune", ""],
        ["POST", "/v1.45/volumes/prune", ""],
        ["POST", `/v1.45/containers/${foreignId}/exec`, JSON.stringify({ Cmd: ["true"] })],
        ["POST", `/v1.45/containers/create?name=${foreignName}`, component()],
        ["POST", `/v1.45/containers/create?name=${APP}`, component({ Privileged: true })],
        ["POST", `/v1.45/containers/create?name=${APP}`, component({ Binds: ["/:/host"] })],
        ["POST", `/v1.45/containers/create?name=${APP}`, component({ NetworkMode: "host" })],
        ["POST", `/v1.45/containers/create?name=${APP}`, component({ CapAdd: COPY_CAPS })],
        ["POST", `/v1.45/containers/create?name=${APP}`, component({}, { Image: RESTIC_IMAGE })],
        ["POST", "/v1.45/networks/create", JSON.stringify({ Name: ownNet, Driver: "bridge", Options: { "com.docker.network.bridge.name": "x" }, Labels: { [ROLE_LABEL]: "app_internal" } })],
        // an edge network is what a live executor would attach its proxy to: this run never makes one
        ["POST", "/v1.45/networks/create", JSON.stringify({ Name: ownNet, Driver: "bridge", Labels: { [ROLE_LABEL]: "app_edge" } })],
        ["POST", "/v1.45/volumes/create", JSON.stringify({ Name: appStackVolumeName(A, "data"), Driver: "local", DriverOpts: { type: "none" } })],
        // the backup network is made by this script and never by the adapter; and no job joins it while no stand-in answers
        ["POST", "/v1.45/networks/create", JSON.stringify({ Name: BKNET, Driver: "bridge", Internal: false, Labels: { "io.hostingpanel.network_role": "backup" } })],
        ["POST", jobName("up"), job("up", { NetworkMode: BKNET, Mounts: undefined, GroupAdd: undefined }, { Env: [`RESTIC_REPOSITORY=s3:http://192.0.2.9:9000/b/p/stacks/${A}`, "RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD"] })],
        // the job containers
        ["POST", jobName("up", `op_${"0".repeat(32)}`), job("up")],
        ["POST", jobName("up"), job("up", { Privileged: true })],
        ["POST", jobName("up"), job("up", { CapAdd: ["SYS_ADMIN"] })],
        ["POST", jobName("up"), job("up", { CapAdd: [...COPY_CAPS, "SYS_ADMIN"] })],
        ["POST", jobName("up"), job("up", { CapAdd: RESTORE_CAPS })],
        ["POST", jobName("up"), job("up", { CapDrop: [] })],
        ["POST", jobName("up"), job("up", { ReadonlyRootfs: false })],
        ["POST", jobName("up"), job("up", { NetworkMode: "host" })],
        ["POST", jobName("up"), job("up", { NetworkMode: "bridge" })],
        ["POST", jobName("up"), job("up", { PidMode: "host" })],
        ["POST", jobName("up"), job("up", { Binds: ["/:/host:ro"] })],
        ["POST", jobName("up"), job("up", { Binds: [`${appStackVolumeName(A, "data")}:/data/data`] })],
        ["POST", jobName("up"), job("up", { Binds: ["hp_appvol_stk_other_data:/data/data:ro"] })],
        ["POST", jobName("up"), job("up", { Binds: [`${foreignVol}:/data/data:ro`] })],
        ["POST", jobName("up"), job("up", { GroupAdd: ["0"] })],
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: localRoot }) })],
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: path.join(targetDir(), "panel") }) })],
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: repoDirOf(B) }) })],
        // The destination an application chooses is not known to the gate until its steps register it.
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: repoDirOf(A, TARGET_CHOICE) }) })],
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: `/var/lib/hosting-panel/local-repos/${TARGET.targetId}/stacks/${A}` }) })],
        ["POST", jobName("up"), job("up", { Mounts: [...repoMount({}), { Type: "bind", Source: "/", Target: "/host" }] })],
        ["POST", jobName("up"), job("up", {}, { User: "33:33" })],
        ["POST", jobName("up"), job("up", {}, { Image: IMAGE })],
        ["POST", jobName("up"), job("up", {}, { Env: [`RESTIC_PASSWORD=${BACKUP_KEY}`] })],
        ["POST", jobName("up"), job("up", {}, {}, { [STACK_ID_LABEL]: A })],
        ["POST", jobName("up"), job("up", {}, {}, { "io.hostingpanel.role": "app_component" })],
        ["POST", jobName("up"), job("up", {}, {}, { [BACKUP_OF_LABEL]: "stk_other" })],
        // a volume key the other application has, on the application that does not
        ["POST", jobName("up"), jobOfC("data")],
        // a copy writes the destination its job id names: the first copy never the second, the second copy never the first
        ["POST", jobName("up"), job("up", { Mounts: repoMount({ Source: repoDirOf(A, TARGET2) }) })],
        ["POST", jobName("up", `${jobId}-t2`), job("up")],
        ["POST", jobName("repo", `${jobId}-t2`), job("repo")],
        ["POST", jobName("up", `${jobId}-t2`), job("up", { Mounts: repoMount({ Source: repoDirOf(B, TARGET2) }) })],
        ["POST", jobName("up", `${jobId}-t2`), job("up", { Mounts: repoMount({ Source: path.join(targetDir(TARGET2), "panel") }) })],
        ["POST", jobName("rs_data"), job("rs_data", { Mounts: repoMount({ Source: repoDirOf(A, TARGET2), ReadOnly: false }) })],
        ["POST", jobName("up"), job("up", {}, {}, { [BACKUP_OF_LABEL]: C })],
        ["POST", jobName("repo"), job("repo", { CapAdd: COPY_CAPS })],
        ["POST", jobName("repo"), job("up", { CapAdd: undefined })],
        ["POST", jobName("forget"), job("rs_data")],
        ["POST", jobName("rs_data"), job("rs_media")],
        ["POST", jobName("rs_data"), job("rs_data", { Binds: VOLUME_KEYS.map((k) => `${appStackVolumeName(A, k)}:/data/${k}`) })],
        ["POST", jobName("rs_data"), job("rs_data", { Mounts: repoMount({ ReadOnly: false }) })],
        ["POST", jobName("rs_data"), job("rs_data", { CapAdd: [...RESTORE_CAPS, "SYS_ADMIN"] })],
        ["POST", jobName("rs_nope"), job("rs_nope")],
        ["POST", jobName("ls_data"), job("ls_data")],
        ["POST", jobName("ls_0"), job("ls_0", { CapAdd: COPY_CAPS })],
      ];
      const allowed = cases.filter(([method, url, body]) => judge(method, url, body).kind !== "deny");
      assert(allowed.length === 0, "judge() denies every foreign or unsafe request", allowed.map(([method, url, body]) => `${method} ${url} ${body.slice(0, 160)}`).join(" | "));
      const wider = [["POST", "/v1.45/info"], ["GET", "/v1.45/info/x"]].filter(([method, url]) => judge(method, url, "").kind !== "deny");
      assert(wider.length === 0, "judge() allows GET /info and nothing wider", wider.map(([method, url]) => `${method} ${url}`).join(" | "));
      // Through the socket: read-only requests only, harmless even if the gate let them through.
      const denied = await viaGate(gateSocket, `/v1.45/containers/hp_selftest_${hex}/json`);
      assert(denied.status === 403 && gateDenied.length === 1, "the socket answers 403 for a foreign name and records the denial", `${denied.status} ${gateDenied.length}`);
      const ping = await viaGate(gateSocket, "/_ping");
      assert(ping.status === 200 && ping.body === "OK", "the socket forwards an allowed request to the Engine", `${ping.status} ${ping.body}`);
      gateDenied.length = 0; // the expected self-test denial; from here on any denial fails gate-clean
    });
    if (!gateOk) {
      adapter = null; // nothing was created: cleanup sends nothing through a gate that failed its self-test
      return;
    }

    await step("snapshot-before", async () => {
      S0 = await snapshot();
      const stale = [...S0.containers, ...S0.networks, ...S0.volumes].filter((l) => l.includes(marker) || l.includes(jobMarker));
      assert(stale.length === 0, "no object of this run exists yet", stale.join(","));
      info(`S0: ${S0.containers.length} containers, ${S0.networks.length} networks, ${S0.volumes.length} volumes`);
    });

    await step("local-target-init", async () => {
      const mark = created.length;
      expectTest = true;
      let r;
      try {
        r = await bk({ action: "localInit", target: TARGET });
      } finally {
        expectTest = false;
      }
      assert(r.outcome === "ok" && r.problem === null, "the destination is created and its test passes", JSON.stringify(r));
      const tests = created.slice(mark);
      assert(tests.length === 1 && TEST_NAME.test(tests[0].name), "exactly one test container ran", tests.map((c) => c.name).join(","));
      assert(await exists(path.join(targetDir(), ".hp-local-target")), "the destination folder carries its marker file", "absent");
      const top = (await readdir(targetDir())).sort();
      assert(same(top, [".hp-local-target", "panel", "sites"]), "no folder for applications yet: the first job makes it", top.join(","));
    });

    await step("deploy-and-seed", async () => {
      const pull = await call("pullAppStackImage", { plan: planA, image: IMAGE });
      const prep = await call("prepareAppStack", { plan: planA });
      const made = await call("createAppStackComponents", { plan: planA });
      assert(pull.pulled === false, "image present: pulled false", JSON.stringify(pull));
      assert(
        prep.networks.length === 1 && prep.networks[0].created && same(prep.volumes.map((v) => `${v.volumeKey}:${String(v.created)}`), VOLUME_KEYS.map((k) => `${k}:true`)),
        "one private network and two volumes created, no edge network",
        JSON.stringify(prep),
      );
      assert(made.components.length === 1 && made.components[0].outcome === "created", "one component created", JSON.stringify(made));
      await observe("seed", {
        caps: RESTORE_CAPS,
        mounts: [`${appStackVolumeName(A, "data")}:/data`, `${appStackVolumeName(A, "media")}:/media`],
        script: SEED_SCRIPT,
        args: [NEEDLE],
      });
      const started = await call("startAppStackComponent", { plan: planA, componentKey: "app", secretFileContents: [] });
      assert(started.outcome === "started", "the application started", JSON.stringify(started));
      const own = ownNames(await snapshot());
      const expected = { containers: [APP], networks: [appStackInternalNetworkName(A)], volumes: VOLUME_KEYS.map((k) => appStackVolumeName(A, k)).sort() };
      assert(same(own, expected), "own objects: exactly one container, one network, two volumes", JSON.stringify(own));
    });

    await step("application-reads-its-data", async () => {
      const read = await docker(["exec", APP, "cat", "/data/private/notes.txt"]);
      assert(read.trim() === NEEDLE, "the application reads the file seeded for it", "other content");
      FP0 = { data: await fingerprint("data"), media: await fingerprint("media") };
      const d = FP0.data.entries;
      const names = d.map((l) => l.split(" ")[1]);
      assert(
        same(names, ["./empty", "./link", "./other", "./other/closed.bin", "./private", "./private/notes.txt", "./public.txt", "./run.sh", "./shared"]),
        "the data volume holds the seeded entries",
        names.join(","),
      );
      const has = (prefix) => d.some((l) => l.startsWith(prefix));
      const shape = {
        root: FP0.data.root === "R 65534:65534 750" && FP0.media.root === "R 65534:65534 700",
        link: has("L ./link 65534:65534 public.txt"),
        closed: has("F ./other/closed.bin 1001:1002 400 4096 "),
        otherOwner: has("D ./other 1001:1002 700 "),
        setuid: has("F ./run.sh 65534:65534 4755 "),
        setgid: has("D ./shared 65534:65534 2770 "),
        blob: FP0.media.entries.length === 1 && FP0.media.entries[0].startsWith("F ./blob.bin 65534:65534 640 262144 "),
        hashed: [...d, ...FP0.media.entries].filter((l) => l.startsWith("F ")).every((l) => / [0-9a-f]{64}$/.test(l)),
      };
      const bad = Object.keys(shape).filter((k) => !shape[k]);
      assert(bad.length === 0, "owners, modes, the link and the special bits are as seeded", `${bad.join(",")} | ${FP0.data.root} | ${d.join(" | ")} | ${FP0.media.entries.join(" | ")}`);
    });

    await step("refused-while-running", async () => {
      const mark = gateLog.length;
      const copy = await rejection(bk(startReq(newJobId())));
      assert(copy?.code === "RESOURCE_LOCKED", "a backup of a running application is refused as RESOURCE_LOCKED", copy ? reasonOf(copy) : "accepted");
      const back = await rejection(bk(restoreReq(`${newJobId()}-apply`, "a".repeat(64))));
      assert(back?.code === "RESOURCE_LOCKED", "a restore onto a running application is refused as RESOURCE_LOCKED", back ? reasonOf(back) : "accepted");
      assert(mutating(mark).length === 0, "the refusals sent no mutating request: no job container", mutating(mark).join(" | "));
      assert(!(await exists(path.join(targetDir(), "stacks"))), "the refusals wrote nothing on the destination", "stacks/ exists");
    });

    await step("stop-application", async () => {
      const r = await call("stopAppStack", { stackId: A, organizationId: ORG });
      assert(same(r.components.map((c) => `${c.componentKey}:${c.outcome}`), ["app:stopped"]), "the component stopped", JSON.stringify(r));
      const state = (await inspectOf(APP)).State.Status;
      assert(state === "exited", "the container is at rest", state);
    });

    await step("refused-for-another-customer-or-a-missing-volume", async () => {
      const mark = gateLog.length;
      const other = await rejection(bk({ ...startReq(newJobId()), organizationId: `${ORG}_other` }));
      assert(other?.code === "HOST_POLICY_DENIED", "the application of another customer is refused as HOST_POLICY_DENIED", other ? reasonOf(other) : "accepted");
      const missing = await rejection(bk({ ...startReq(newJobId()), volumeKeys: ["data", "nope"] }));
      assert(missing?.code === "NOT_FOUND", "a volume the application does not have is refused as NOT_FOUND", missing ? reasonOf(missing) : "accepted");
      assert(mutating(mark).length === 0, "the refusals sent no mutating request: no job container", mutating(mark).join(" | "));
    });

    await step("backup-copies-every-volume", async () => {
      const jobId = newJobId();
      const accepted = await bk(startReq(jobId));
      assert(accepted.jobId === jobId && ["running", "succeeded"].includes(accepted.state), "the job is accepted", JSON.stringify(accepted));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the copy succeeded", JSON.stringify(done));
      const s = done.snapshot;
      assert(/^[0-9a-f]{64}$/.test(String(s?.snapshotId)), "the job answers the snapshot id", JSON.stringify(s));
      assert(s.fileCount >= 5 && s.totalBytes >= 262_144 + 4096, "the snapshot counts the files of both volumes", JSON.stringify(s));
      backup = { jobId, snapshotId: s.snapshotId };
      const names = createdOf(jobId).map((c) => c.name);
      assert(same(names, [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_up`]), "two job containers: the repository step, then one copy of every volume", names.join(","));
    });

    await step("job-hardening", async () => {
      assert(backup !== null, "a backup exists", "none");
      const [repo, up] = createdOf(backup.jobId).map((c) => c.body);
      for (const [name, body, caps] of [["repo", repo, undefined], ["up", up, COPY_CAPS]]) {
        const h = body.HostConfig;
        const checks = {
          User: body.User === "0:0",
          CapDrop: same(h.CapDrop, ["ALL"]),
          CapAdd: same(h.CapAdd, caps),
          SecurityOpt: same(h.SecurityOpt, ["no-new-privileges:true"]),
          ReadonlyRootfs: h.ReadonlyRootfs === true,
          Privileged: h.Privileged === false,
          NetworkMode: h.NetworkMode === "none",
          PidsLimit: h.PidsLimit === 128,
          Memory: h.Memory === 536_870_912 && h.MemorySwap === 536_870_912,
          NanoCpus: h.NanoCpus === 1_000_000_000,
          RestartPolicy: h.RestartPolicy?.Name === "no",
          Role: body.Labels["io.hostingpanel.role"] === "site_job" && body.Labels["io.hostingpanel.job_id"] === backup.jobId,
          BackupOf: body.Labels[BACKUP_OF_LABEL] === A,
          NotAStackResource: body.Labels[STACK_ID_LABEL] === undefined,
          KeyAsFile: body.Env.includes("RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD") && !body.Env.some((e) => /^RESTIC_PASSWORD=/.test(e)),
          OwnRepository: body.Env.includes(`RESTIC_REPOSITORY=/backup/repository/stacks/${A}`),
        };
        const bad = Object.keys(checks).filter((k) => !checks[k]);
        assert(bad.length === 0, `the ${name} container carries the designed hardening`, bad.join(","));
      }
      const volumeBinds = up.HostConfig.Binds.filter((b) => !isSecretBind(b));
      assert(same(volumeBinds, VOLUME_KEYS.map((k) => `${appStackVolumeName(A, k)}:/data/${k}:ro`)), "the copy mounts every volume read-only", volumeBinds.join(","));
      assert(repo.HostConfig.Binds.every(isSecretBind), "the repository step mounts no volume", repo.HostConfig.Binds.join(","));
      assert(same(up.Cmd.slice(-2), ["/data/data", "/data/media"]) && up.Cmd.includes("backup"), "one snapshot of the two folders", up.Cmd.join(" "));
      const left = (await readdir(secretsRoot).catch(() => [])).filter((n) => n.startsWith("job_"));
      assert(left.length === 0, "the secret files of the job are gone", left.join(","));
    });

    await step("repository-is-ciphertext-under-own-folder", async () => {
      const top = (await readdir(targetDir())).sort();
      assert(same(top, [".hp-local-target", "panel", "sites", "stacks"]), "the destination holds the three folders and its marker", top.join(","));
      const stacks = await readdir(path.join(targetDir(), "stacks"));
      assert(same(stacks, [A]), "one repository, named after the application", stacks.join(","));
      for (const dir of [path.join(targetDir(), "stacks"), repoDirOf(A)]) {
        const st = await stat(dir);
        assert((st.mode & 0o7777) === 0o2770 && st.uid === UID && st.gid === GID, `${path.relative(localRoot, dir)} is 2770 and the executor's`, `${(st.mode & 0o7777).toString(8)} ${st.uid}:${st.gid}`);
      }
      const entries = await readdir(repoDirOf(A), { recursive: true, withFileTypes: true });
      const files = entries.filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
      const rel = files.map((f) => path.relative(repoDirOf(A), f));
      assert(rel.includes("config") && ["data", "index", "keys", "snapshots"].every((d) => rel.some((f) => f.startsWith(`${d}/`))), "a restic repository", rel.slice(0, 8).join(","));
      let bytes = 0;
      const open = [];
      const plain = [];
      for (const file of files) {
        const st = await stat(file);
        if ((st.mode & 0o007) !== 0 || st.gid !== GID) open.push(path.relative(repoDirOf(A), file));
        const content = await readFile(file);
        bytes += content.length;
        if (content.includes(NEEDLE) || content.includes(BACKUP_KEY)) plain.push(path.relative(repoDirOf(A), file));
      }
      assert(open.length === 0, "every repository file is the executor group's and closed to everyone else", open.slice(0, 5).join(","));
      assert(plain.length === 0, "no repository file holds the plaintext of the data or the backup key", plain.join(","));
      assert(bytes >= 262_144, "the repository holds the data", String(bytes));
      info(`repository: ${String(files.length)} files, ${String(bytes)} bytes`);
    });

    await step("snapshot-holds-both-volumes", async () => {
      assert(backup !== null, "a backup exists", "none");
      const listed = (await resticRead("ls", ["ls", "--no-lock", backup.snapshotId])).split("\n");
      const wanted = ["/data/data/private/notes.txt", "/data/data/other/closed.bin", "/data/data/link", "/data/data/empty", "/data/media/blob.bin"];
      const missing = wanted.filter((p) => !listed.includes(p));
      assert(missing.length === 0, "restic, run apart from the adapter, lists the files of both volumes in the snapshot", missing.join(","));
      const snapshots = JSON.parse(await resticRead("snapshots", ["snapshots", "--no-lock", "--json"]));
      assert(snapshots.length === 1 && snapshots[0].id === backup.snapshotId && snapshots[0].tags.includes(backup.jobId), "one snapshot, tagged with the job", JSON.stringify(snapshots).slice(0, 300));
    });

    await step("same-job-id-answers-the-same-job", async () => {
      assert(backup !== null, "a backup exists", "none");
      const mark = gateLog.length;
      const again = await bk(startReq(backup.jobId));
      assert(again.state === "succeeded" && again.snapshot?.snapshotId === backup.snapshotId, "the same job id answers the job it already ran", JSON.stringify(again));
      assert(gateLog.length === mark, "and asks Docker nothing: no second copy", gateLog.slice(mark).join(" | "));
    });

    await step("damage-data", async () => {
      await observe("damage", {
        caps: ["CHOWN", "DAC_OVERRIDE", "FOWNER"],
        mounts: [`${appStackVolumeName(A, "data")}:/data`, `${appStackVolumeName(A, "media")}:/media`],
        script: DAMAGE_SCRIPT,
      });
      const now = { data: await fingerprint("data"), media: await fingerprint("media") };
      assert(!same(withoutDirTimes(now.data.entries), withoutDirTimes(FP0.data.entries)) && now.media.entries.length === 0, "the volumes no longer hold what was backed up", "unchanged");
      assert(now.data.root === "R 0:0 755" && now.media.root === "R 65534:65534 755", "the volumes' own folders changed owner and mode too", `${now.data.root} | ${now.media.root}`);
    });

    await step("restore-brings-data-back", async () => {
      assert(backup !== null, "a backup exists", "none");
      // As the panel does: the safety copy of the data as they are, under the operation, before its write-back.
      const op = newJobId();
      await bk(startReq(op));
      const safety = await settled(op);
      assert(safety.state === "succeeded" && safety.snapshot !== null, "the safety copy of the data as they are succeeded", JSON.stringify(safety));
      safetySnapshotId = safety.snapshot.snapshotId;
      restoreJobId = `${op}-apply`;
      const accepted = await bk(restoreReq(restoreJobId, backup.snapshotId));
      assert(accepted.jobId === restoreJobId, "the job is accepted", JSON.stringify(accepted));
      const done = await settled(restoreJobId);
      assert(done.state === "succeeded" && done.failure === null, "the restore succeeded", JSON.stringify(done));
      const now = { data: await fingerprint("data"), media: await fingerprint("media") };
      for (const key of VOLUME_KEYS) {
        const before = withoutDirTimes(FP0[key].entries);
        const after = withoutDirTimes(now[key].entries);
        const diff = [...after.filter((l) => !before.includes(l)).map((l) => `+${l}`), ...before.filter((l) => !after.includes(l)).map((l) => `-${l}`)];
        assert(diff.length === 0, `volume ${key}: content, owners, modes, links and file times are those of the backup, and nothing else is left`, diff.join(" | "));
      }
      for (const key of VOLUME_KEYS) {
        assert(now[key].root === FP0[key].root, `volume ${key}: its own folder has the owner and mode of the backup again`, `${now[key].root}, was ${FP0[key].root}`);
        assert(same(now[key].entries, FP0[key].entries), `volume ${key}: the times of its directories are those of the backup`, "other times");
      }
    });

    await step("restore-job-hardening", async () => {
      assert(restoreJobId !== null, "a restore ran", "none");
      const jobs = createdOf(restoreJobId);
      assert(same(jobs.map((c) => c.name), VOLUME_KEYS.map((k) => `hp_bk_${restoreJobId}_rs_${k}`)), "one container per volume, in the order asked", jobs.map((c) => c.name).join(","));
      for (const [i, key] of VOLUME_KEYS.entries()) {
        const body = jobs[i].body;
        const h = body.HostConfig;
        const checks = {
          User: body.User === "0:0",
          CapDrop: same(h.CapDrop, ["ALL"]),
          CapAdd: same(h.CapAdd, RESTORE_CAPS),
          NetworkMode: h.NetworkMode === "none",
          OneVolume: same(h.Binds.filter((b) => !isSecretBind(b)), [`${appStackVolumeName(A, key)}:/data/${key}`]),
          RepositoryReadOnly: h.Mounts.length === 1 && h.Mounts[0].ReadOnly === true,
          Command: same(body.Cmd, ["restore", `${backup.snapshotId}:/data`, "--target", "/data", "--include", `/${key}`, "--delete", "--no-lock", "--json"]),
          NotAStackResource: body.Labels[STACK_ID_LABEL] === undefined && body.Labels[BACKUP_OF_LABEL] === A,
        };
        const bad = Object.keys(checks).filter((k) => !checks[k]);
        assert(bad.length === 0, `the restore of ${key} mounts only that volume, writable, and the repository read-only`, bad.join(","));
      }
    });

    await step("application-starts-and-reads-restored-data", async () => {
      const started = await call("startAppStackComponent", { plan: planA, componentKey: "app", secretFileContents: [] });
      assert(started.outcome === "started", "the application started again", JSON.stringify(started));
      const read = await docker(["exec", APP, "cat", "/data/private/notes.txt"]);
      assert(read.trim() === NEEDLE, "the application reads the restored file", "other content");
      const listing = (await docker(["exec", APP, "ls", "-A", "/data"])).split("\n").filter(Boolean).sort();
      assert(same(listing, ["empty", "link", "other", "private", "public.txt", "run.sh", "shared"]), "what was added after the backup is gone", listing.join(","));
      const closed = await rejection(docker(["exec", APP, "cat", "/data/other/closed.bin"]));
      assert(closed !== null, "a file of another owner is still closed to the application", "readable");
    });

    await step("archive-prepares-while-the-application-runs", async () => {
      assert(backup !== null, "a backup exists", "none");
      const before = (await inspectOf(APP)).State;
      assert(before.Running === true, "the application runs: a download never needs it at rest", String(before.Status));
      const mark = gateLog.length;
      const jobId = newJobId();
      const accepted = await bk(archiveReq(jobId, backup.snapshotId));
      assert(accepted.jobId === jobId && ["running", "succeeded"].includes(accepted.state), "the job is accepted", JSON.stringify(accepted));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the archive was made", JSON.stringify(done));
      const a = done.archive;
      assert(
        a != null && a.sizeBytes > 262_144 && Date.parse(a.expiresAt) - Date.parse(a.readyAt) === 3_600_000,
        "the job answers the size of the archive and keeps it 60 minutes",
        JSON.stringify(a),
      );
      archive = { jobId, sizeBytes: a.sizeBytes };
      const after = (await inspectOf(APP)).State;
      assert(
        after.Running === true && after.StartedAt === before.StartedAt && after.FinishedAt === before.FinishedAt,
        "the application was neither stopped nor restarted",
        `${String(after.Status)} ${String(after.StartedAt)}`,
      );
      const asked = gateLog.slice(mark).filter((l) => l.includes(APP) || VOLUME_KEYS.some((k) => l.includes(appStackVolumeName(A, k))));
      assert(asked.length === 0, "the adapter asked Docker nothing about the application's container or volumes", asked.join(" | "));
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_tar`]), "one job container: the tar, with no step before it", jobs.map((c) => c.name).join(","));
      const body = jobs[0].body;
      const h = body.HostConfig;
      const script = String(body.Entrypoint?.[2] ?? "");
      const checks = {
        User: body.User === `${String(UID)}:${String(GID)}`,
        CapDrop: same(h.CapDrop, ["ALL"]),
        NoCapAdd: h.CapAdd === undefined,
        SecurityOpt: same(h.SecurityOpt, ["no-new-privileges:true"]),
        ReadonlyRootfs: h.ReadonlyRootfs === true,
        Privileged: h.Privileged === false,
        NetworkMode: h.NetworkMode === "none",
        Role: body.Labels["io.hostingpanel.role"] === "site_job" && body.Labels["io.hostingpanel.job_id"] === jobId,
        BackupOf: body.Labels[BACKUP_OF_LABEL] === A,
        NotAStackResource: body.Labels[STACK_ID_LABEL] === undefined,
        KeyAsFile: body.Env.includes("RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD") && !body.Env.some((e) => /^RESTIC_PASSWORD=/.test(e)),
        OwnRepository: body.Env.includes(`RESTIC_REPOSITORY=/backup/repository/stacks/${A}`),
        RepositoryReadOnly: h.Mounts.length === 1 && h.Mounts[0].ReadOnly === true,
        SnapshotAndJob: body.Env.includes(`HP_SNAP=${backup.snapshotId}`) && body.Env.includes(`HP_JOB=${jobId}`),
        Script: script.includes("dump --archive tar") && script.includes("--no-lock") && script.includes("df -Pk /a"),
      };
      const bad = Object.keys(checks).filter((k) => !checks[k]);
      assert(bad.length === 0, "the tar job reads the repository only, as the executor's user, with no capability", bad.join(","));
      const writable = h.Binds.filter((b) => !isSecretBind(b));
      assert(same(writable, [`${archivesDir()}:/a`]), "its only writable place is the folder of archives: no volume of the application", writable.join(","));
      const files = (await readdir(archivesDir())).sort();
      assert(same(files, [`${jobId}.tar`]), "the folder of archives holds the tar and no .part file", files.join(","));
      const mark2 = gateLog.length;
      const again = await bk(archiveReq(jobId, backup.snapshotId));
      assert(again.state === "succeeded" && again.archive?.sizeBytes === a.sizeBytes, "the same job id answers the job it already ran", JSON.stringify(again));
      assert(gateLog.length === mark2, "and asks Docker nothing: no second archive", gateLog.slice(mark2).join(" | "));
    });

    await step("archive-is-read-in-chunks-and-holds-every-file", async () => {
      assert(archive !== null, "an archive was made", "none");
      const parts = [];
      let offset = 0;
      for (let i = 0; ; i++) {
        assert(i < 64, "the archive ends within 64 chunks", "no end");
        const c = await bk({ action: "readArchive", jobId: archive.jobId, offset, length: 65_536 });
        const part = Buffer.from(c.dataBase64, "base64");
        assert(c.size === archive.sizeBytes, "every chunk answers the size of the file", String(c.size));
        parts.push(part);
        offset += part.length;
        if (c.eof) break;
        assert(part.length === 65_536, "a chunk that is not the last is full", String(part.length));
      }
      archiveBytes = Buffer.concat(parts);
      assert(archiveBytes.length === archive.sizeBytes && parts.length >= 4, "the chunks add up to the size the job answered, in several reads", `${String(archiveBytes.length)} in ${String(parts.length)}`);
      const past = await bk({ action: "readArchive", jobId: archive.jobId, offset: archive.sizeBytes, length: 4096 });
      assert(past.eof === true && past.dataBase64 === "", "a read at the end answers the end", JSON.stringify(past).slice(0, 120));
      const { entries, ended } = readTar(archiveBytes);
      assert(ended, "the tar ends with its two empty blocks: it is whole", "no end");
      const top = [...new Set(entries.map((e) => e.name.split("/")[0]))].sort();
      assert(same(top, [...VOLUME_KEYS].sort()), "one folder for each data volume at the top, and nothing else", top.join(","));
      for (const key of VOLUME_KEYS) {
        const { problems, lost } = archiveProblems(entries, key, FP0[key]);
        assert(problems.length === 0, `volume ${key}: every path, owner, permission bits, content and link as backed up, and nothing else`, problems.slice(0, 6).join(" | "));
        if (lost.length > 0) info(`volume ${key}: special bits the tar does not carry: ${lost.join(", ")}`);
      }
      assert(!archiveBytes.includes(Buffer.from(BACKUP_KEY)), "the archive holds no window of the backup key", "found");
      info(`archive: ${String(entries.length)} entries, ${String(archiveBytes.length)} bytes in ${String(parts.length)} reads`);
    });

    await step("one-archive-an-application-and-a-discard-leaves-nothing", async () => {
      assert(backup !== null && archive !== null, "a backup and an archive exist", "none");
      const second = newJobId();
      await bk(archiveReq(second, backup.snapshotId));
      const done = await settled(second);
      assert(done.state === "succeeded" && done.archive != null, "the second archive was made", JSON.stringify(done));
      const gone = await rejection(bk({ action: "readArchive", jobId: archive.jobId, offset: 0, length: 4096 }));
      assert(gone?.code === "NOT_FOUND", "the first archive of the application is gone once the second is accepted", gone ? reasonOf(gone) : "still readable");
      const files = (await readdir(archivesDir())).sort();
      assert(same(files, [`${second}.tar`]), "the folder of archives holds the second one only", files.join(","));
      const first = await bk({ action: "readArchive", jobId: second, offset: 0, length: 4096 });
      assert(first.size === done.archive.sizeBytes && first.eof === false && first.dataBase64.length > 0, "the second one reads", JSON.stringify(first).slice(0, 120));
      const dropped = await bk({ action: "discardArchive", jobId: second });
      assert(dropped.discarded === true, "the discard answers that it dropped the archive", JSON.stringify(dropped));
      const after = await rejection(bk({ action: "readArchive", jobId: second, offset: 0, length: 4096 }));
      assert(after?.code === "NOT_FOUND", "a discarded archive answers not found", after ? reasonOf(after) : "still readable");
      const left = await readdir(archivesDir());
      assert(left.length === 0, "nothing is left in the folder of archives", left.join(","));
      const none = await bk({ action: "discardArchive", jobId: second });
      assert(none.discarded === false, "a second discard finds nothing and says so", JSON.stringify(none));
      archive = null;
      archiveBytes = null;
    });

    await step("forget-by-job-id-finds-nothing-where-no-snapshot-has-the-tag", async () => {
      assert(backup !== null, "a backup exists", "none");
      const before = JSON.parse(await resticRead("snapshots", ["snapshots", "--no-lock", "--json"])) ?? [];
      const jobId = `${newJobId()}-forget`;
      const unknownJob = newJobId();
      await bk(forgetReq(jobId, A, undefined, [unknownJob]));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "a job that made no snapshot leaves nothing to forget: done", JSON.stringify(done));
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_ls_0`]), "the repository step, then the listing, and no forget", jobs.map((c) => c.name).join(","));
      assert(same(jobs[1].body.Cmd, ["snapshots", "-q", "--tag", unknownJob, "--json"]), "the listing names one tag", jobs[1].body.Cmd.join(" "));
      assert(jobs.every((c) => c.body.HostConfig.CapAdd === undefined && c.body.HostConfig.Binds.every(isSecretBind)), "no capability and no volume for a listing", "found");
      const after = JSON.parse(await resticRead("snapshots", ["snapshots", "--no-lock", "--json"])) ?? [];
      assert(same(after.map((x) => x.id), before.map((x) => x.id)), "no snapshot was touched", JSON.stringify(after).slice(0, 200));
    });

    await step("forget-removes-the-snapshot", async () => {
      assert(backup !== null, "a backup exists", "none");
      const jobId = `${newJobId()}-forget`;
      // The safety backup is named by its snapshot id; the first backup, as a copy that lost its id, by its job's tag.
      const snapshotIds = safetySnapshotId === null ? undefined : [safetySnapshotId];
      await bk(forgetReq(jobId, A, snapshotIds, [backup.jobId]));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the forget succeeded, with the application running", JSON.stringify(done));
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_ls_0`, `hp_bk_${jobId}_forget`]), "the repository step, the listing, then the forget", jobs.map((c) => c.name).join(","));
      assert(jobs.every((c) => c.body.HostConfig.CapAdd === undefined && c.body.HostConfig.Binds.every(isSecretBind)), "no capability and no volume for a forget", "found");
      assert(same(jobs[1].body.Cmd, ["snapshots", "-q", "--tag", backup.jobId, "--json"]), "the listing names the tag of the job", jobs[1].body.Cmd.join(" "));
      assert(same(jobs[2].body.Cmd, ["forget", "--prune", ...(snapshotIds ?? []), backup.snapshotId]), "the snapshots are forgotten and their data removed", jobs[2].body.Cmd.join(" "));
      const snapshots = JSON.parse(await resticRead("snapshots", ["snapshots", "--no-lock", "--json"])) ?? [];
      assert(snapshots.length === 0, "restic, run apart from the adapter, lists no snapshot", JSON.stringify(snapshots).slice(0, 200));
    });

    await step("forget-on-missing-repository-is-done", async () => {
      const jobId = `${newJobId()}-forget`;
      await bk(forgetReq(jobId, B, ["b".repeat(64)]));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "nothing to forget where no repository exists: done", JSON.stringify(done));
      const jobs = createdOf(jobId).map((c) => c.name);
      assert(same(jobs, [`hp_bk_${jobId}_repo`]), "only the repository step ran", jobs.join(","));
      assert(!(await exists(path.join(repoDirOf(B), "config"))), "and no repository was made for it", "config exists");
    });

    // ---- the destination an application chooses (#62), on application A, which it leaves at rest ----
    await destinationsFollowTheChoice();

    // ---- stack C (#63): the special files. Never started: a backup needs its application at rest, and nothing here needs it running. ----
    const kindsC = { xattr: false, capability: false, device: false }; // what the engine's docker cp took when asked
    let FPC = null; // the fingerprints of C's two volumes as seeded
    let backupC = null; // { jobId, snapshotId } of the first copy of C
    let treeSpecial = null; // the nodes of /data/special in that snapshot
    let xattrKept = false; // the snapshot holds the xattr set at seed time
    let xattrSeeded = false; // the seeded volume itself shows the user xattr when the engine's docker cp reads it out
    /** The user xattr of xattr.txt as the volume itself holds it, read out by the engine's own `docker cp <container>:/special -`
     *  (a tar whose pax records `SCHILY.xattr.*` carry the xattrs): null when docker cp gave no such file. */
    const xattrOnVolume = async () => {
      const entry = tarEntriesOf(await dockerCpOut(APP_C, "/special")).find((e) => e.path.endsWith("/xattr.txt") && e.type === "0");
      return entry === undefined ? null : (entry.xattrs.get(XATTR_NAME)?.toString("utf8") ?? "");
    };
    const lineDiff = (before, after) => [...after.filter((l) => !before.includes(l)).map((l) => `+${l}`), ...before.filter((l) => !after.includes(l)).map((l) => `-${l}`)];
    /** A safety copy of C as it is, under a new operation, then the write-back of some volumes of one snapshot: the product's own order. */
    const restoreC = async (volumeKeys, snapshotId) => {
      const op = newJobId();
      await bk(startReq(op, C));
      const safety = await settled(op);
      assert(safety.state === "succeeded" && safety.snapshot !== null, "the safety copy of the data as they are succeeded", JSON.stringify(safety));
      const jobId = `${op}-apply`;
      const accepted = await bk(restoreReq(jobId, snapshotId, C, TARGET, volumeKeys));
      assert(accepted.jobId === jobId, "the restore is accepted", JSON.stringify(accepted));
      return { jobId, done: await settled(jobId) };
    };
    /** A copy of the asked volumes of C, then restic's own record of one folder of it. */
    const treeAfterCopy = async (volumeKeys, folder) => {
      const jobId = newJobId();
      await bk(startReq(jobId, C, TARGET, volumeKeys));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.snapshot !== null, "a copy to read back what the volume holds succeeded", JSON.stringify(done));
      return treeNodes(done.snapshot.snapshotId, folder);
    };

    await step("special-files-seeded", async () => {
      const pull = await call("pullAppStackImage", { plan: planC, image: IMAGE });
      const prep = await call("prepareAppStack", { plan: planC });
      const made = await call("createAppStackComponents", { plan: planC });
      assert(pull.pulled === false, "image present: pulled false", JSON.stringify(pull));
      assert(
        prep.networks.length === 1 && prep.networks[0].created && same(prep.volumes.map((v) => `${v.volumeKey}:${String(v.created)}`), C_KEYS.map((k) => `${k}:true`)),
        "one private network and two volumes created, no edge network",
        JSON.stringify(prep),
      );
      assert(made.components.length === 1 && made.components[0].outcome === "created", "one component created, and never started", JSON.stringify(made));
      await observe("seedc", {
        caps: RESTORE_CAPS,
        mounts: [`${appStackVolumeName(C, "special")}:/special`, `${appStackVolumeName(C, "limits")}:/limits`],
        script: SPECIAL_SEED_SCRIPT,
        args: [NEEDLE],
      });
      // What a container with the restore's four capabilities cannot make, the engine makes as root from a tar of this script.
      const owner = { uid: 65534, gid: 65534 };
      const extra = [
        ["xattr", "/special", tarOf({ name: "xattr.txt", content: `xattr ${NEEDLE}\n`, mode: 0o644, ...owner, xattrs: [[XATTR_NAME, XATTR_VALUE]] })],
        ["capability", "/limits", tarOf({ name: "cap.bin", content: "#!/bin/sh\nexit 0\n", mode: 0o755, ...owner, xattrs: [["security.capability", CAPABILITY]] })],
        ["device", "/limits", tarOf({ name: "dev-null", type: "3", mode: 0o666, uid: 0, gid: 0, major: 1, minor: 3 })],
      ];
      for (const [kind, dir, tar] of extra) {
        try {
          await dockerCpIn(APP_C, dir, tar);
          kindsC[kind] = true;
        } catch (err) {
          info(`${kind}: the engine did not take it at seed time (${String(err?.message ?? err).slice(0, 200)})`);
        }
      }
      FPC = { special: await specialFingerprint("special"), limits: await specialFingerprint("limits") };
      const sp = FPC.special.entries;
      const has = (prefix) => sp.some((l) => l.startsWith(prefix));
      const shape = {
        root: FPC.special.root === "R 65534:65534 750",
        hardLink: has("S ./base.txt regular_file 65534:65534 640 links=2 ") && has("S ./hardlink.txt regular_file 65534:65534 640 links=2 ") && sp.includes("H same"),
        fifo: has("S ./fifo fifo 65534:65534 600 links=1 "),
        xattrFile: !kindsC.xattr || has("S ./xattr.txt regular_file "),
      };
      const bad = Object.keys(shape).filter((k) => !shape[k]);
      assert(bad.length === 0, "the special volume holds a file with two names, a fifo and the file the xattr was set on", `${bad.join(",")} | ${FPC.special.root} | ${sp.join(" | ")}`);
      // The engine accepting the tar does not prove the xattr is on the file (Docker ignores an xattr a filesystem does not take):
      // read it back from the volume the way the restored one is read, so that its absence after a restore is a failure.
      if (kindsC.xattr) {
        const shown = await xattrOnVolume().catch((err) => {
          info(`the seeded volume could not be read out with docker cp: ${String(err?.message ?? err).slice(0, 200)}`);
          return null;
        });
        xattrSeeded = shown === XATTR_VALUE;
        if (!xattrSeeded) info(`docker cp shows ${shown === null ? "no xattr.txt" : shown === "" ? "no user xattr on xattr.txt" : "another user xattr value on xattr.txt"} on the seeded volume`);
      }
      info(`seeded: hard link, fifo${xattrSeeded ? ", user xattr" : ""} in special; ${["device", "capability"].filter((k) => kindsC[k]).join(", ") || "nothing"} in limits`);
    });

    await step("special-files-backed-up", async () => {
      const jobId = newJobId();
      const accepted = await bk(startReq(jobId, C));
      assert(accepted.jobId === jobId && ["running", "succeeded"].includes(accepted.state), "the job is accepted", JSON.stringify(accepted));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the copy of both volumes succeeded: special files do not stop it", JSON.stringify(done));
      assert(/^[0-9a-f]{64}$/.test(String(done.snapshot?.snapshotId)), "the job answers the snapshot id", JSON.stringify(done.snapshot));
      backupC = { jobId, snapshotId: done.snapshot.snapshotId };
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_up`]), "two job containers: the repository step, then one copy of both volumes", jobs.map((c) => c.name).join(","));
      const h = jobs[1].body.HostConfig;
      assert(same(h.CapAdd, COPY_CAPS) && same(h.CapDrop, ["ALL"]), "the copy holds DAC_READ_SEARCH and nothing more, whatever files the volumes hold", JSON.stringify(h.CapAdd));
      assert(same(h.Binds.filter((b) => !isSecretBind(b)), C_KEYS.map((k) => `${appStackVolumeName(C, k)}:/data/${k}:ro`)), "both volumes are mounted read-only", h.Binds.join(","));
    });

    await step("snapshot-records-special-files", async () => {
      assert(backupC !== null, "a backup of C exists", "none");
      const nodes = await treeNodes(backupC.snapshotId, "/data/special");
      assert(nodes !== null, "restic, run apart from the adapter, reads the folder of the snapshot", "neither `cat` nor `ls` answered");
      treeSpecial = nodes;
      const by = Object.fromEntries(nodes.map((n) => [n.name, n]));
      if (by["base.txt"]?.links === undefined) {
        skip("snapshot-records-hard-link", `restic answered the listing, which shows no link count (${treeWhy || "no reason recorded"})`);
      } else {
        assert(
          by["base.txt"].links === 2 && by["hardlink.txt"]?.links === 2 && by["base.txt"].inode === by["hardlink.txt"].inode,
          "the two names of one file are recorded as one file: two links, one inode",
          nodes.map(nodeLine).join(" | "),
        );
      }
      assert(by.fifo?.type === "fifo", "the fifo is recorded as a fifo", String(by.fifo?.type));
      if (!kindsC.xattr) {
        skip("snapshot-records-xattr", "the engine's docker cp did not take a user xattr here");
      } else if (nodes.some((n) => n.xattrs === null)) {
        skip("snapshot-records-xattr", `restic answered the listing and not \`cat\`: the listing shows no extended attributes (${treeWhy || "no reason recorded"})`);
      } else {
        xattrKept = (by["xattr.txt"]?.xattrs ?? []).some((x) => x.name === XATTR_NAME && x.value.toString("utf8") === XATTR_VALUE);
        if (xattrSeeded) {
          // The seeded volume shows the xattr and restic's own record answered: a backup that drops it is a failure, not a skip.
          assert(xattrKept, "the snapshot records the user xattr set on xattr.txt", (by["xattr.txt"]?.xattrs ?? []).map((x) => x.name).join(",") || "none on xattr.txt");
        } else if (!xattrKept) {
          skip("snapshot-records-xattr", "the seed could not set a user xattr here: neither docker cp on the volume nor restic shows one");
        }
      }
      const limits = await treeNodes(backupC.snapshotId, "/data/limits");
      info(`in the snapshot, limits: ${limits === null ? "not readable" : limits.map(nodeLine).join(" | ")}`);
    });

    await step("special-files-damaged", async () => {
      assert(FPC !== null, "the volume was seeded", "none");
      await observe("damages", {
        caps: ["CHOWN", "DAC_OVERRIDE", "FOWNER"],
        mounts: [`${appStackVolumeName(C, "special")}:/special`],
        script: SPECIAL_DAMAGE_SCRIPT,
      });
      const now = await specialFingerprint("special");
      assert(!same(now.entries, FPC.special.entries) && !now.entries.includes("H same"), "the volume no longer holds what was backed up: the second name and the fifo are gone", now.entries.join(" | "));
    });

    await step("restore-special-controls", async () => {
      assert(backupC !== null && FPC !== null && treeSpecial !== null, "a backup of C exists", "none");
      const { jobId, done } = await restoreC(["special"], backupC.snapshotId);
      assert(done.state === "succeeded" && done.failure === null, "the restore of the special volume succeeded", JSON.stringify(done));
      const jobs = createdOf(jobId);
      assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_rs_special`]), "one container for the one volume asked", jobs.map((c) => c.name).join(","));
      const h = jobs[0].body.HostConfig;
      assert(same(h.CapAdd, RESTORE_CAPS) && same(h.CapDrop, ["ALL"]), "the restore holds CHOWN, DAC_OVERRIDE, FOWNER and FSETID and nothing more", JSON.stringify(h.CapAdd));
      const after = await specialFingerprint("special");
      const diff = lineDiff(FPC.special.entries, after.entries);
      assert(diff.length === 0, "the volume holds what the backup held: one file with two names again, a fifo again, and what was added is gone", diff.join(" | "));
      assert(after.root === FPC.special.root, "the volume's own folder has the owner and mode of the backup again", `${after.root}, was ${FPC.special.root}`);
      // restic's own record of the restored folder, read from a copy taken after the restore
      const nodes = await treeAfterCopy(["special"], "/data/special");
      assert(nodes !== null, "restic, run apart from the adapter, reads the copy taken after the restore", "no answer");
      const treeDiff = lineDiff(treeSpecial.map(nodeLine), nodes.map(nodeLine));
      assert(treeDiff.length === 0, "restic records the restored folder as it recorded the backup: types, owners, modes, links and extended attributes", treeDiff.join(" | "));
      const by = Object.fromEntries(nodes.map((n) => [n.name, n]));
      if (by["base.txt"]?.links !== undefined) {
        assert(by["base.txt"].links === 2 && by["base.txt"].inode === by["hardlink.txt"]?.inode, "the hard link is one file again", nodes.map(nodeLine).join(" | "));
      }
      // The hard link and the fifo of the restored volume are proved above (links=2 and `H same` of the fingerprint, taken on the
      // volume itself, equal the seed's). The user xattr is read from the volume too, out of the tar of docker cp, and from a
      // copy taken after the restore: it is a failure when the seed had it and the restored file does not.
      if (xattrSeeded) {
        const back = await xattrOnVolume();
        assert(back === XATTR_VALUE, "the user xattr is back on the restored file, read from the volume itself", back === null ? "docker cp gave no xattr.txt" : back === "" ? "no user xattr on xattr.txt" : "another value");
      }
      if (xattrKept) {
        assert((by["xattr.txt"]?.xattrs ?? []).some((x) => x.name === XATTR_NAME && x.value.toString("utf8") === XATTR_VALUE), "restic records the user xattr on the copy taken after the restore", nodes.map(nodeLine).join(" | "));
      }
      if (!xattrSeeded && !xattrKept) skip("restore-brings-xattr-back", "the seed could not set a user xattr here: neither docker cp on the volume nor restic shows one");
    });

    await step("special-limits-measured", async () => {
      assert(backupC !== null, "a backup of C exists", "none");
      await observe("damagel", { caps: ["CHOWN", "DAC_OVERRIDE", "FOWNER"], mounts: [`${appStackVolumeName(C, "limits")}:/limits`], script: LIMITS_DAMAGE_SCRIPT });
      const { jobId, done } = await restoreC(["limits"], backupC.snapshotId);
      assert(["succeeded", "failed"].includes(done.state), "the restore of the limits volume ended", JSON.stringify(done));
      const jobs = createdOf(jobId);
      assert(
        jobs.length === 1 && same(jobs[0].body.HostConfig.CapAdd, RESTORE_CAPS) && same(jobs[0].body.HostConfig.CapDrop, ["ALL"]),
        "the restore holds the same four capabilities as every restore: nothing was added for a device file or a file capability",
        jobs.map((c) => JSON.stringify(c.body.HostConfig.CapAdd)).join(","),
      );
      const after = await specialFingerprint("limits");
      const nodes = await treeAfterCopy(["limits"], "/data/limits");
      const device = after.entries.some((l) => l.startsWith("S ./dev-null character_special_file "));
      const capability = nodes?.find((n) => n.name === "cap.bin")?.xattrs?.some((x) => x.name === "security.capability") ?? null;
      info(`limits restore: ${done.state}${done.failure === null ? "" : ` (${String(done.failure)})`}; the volume now holds: ${after.entries.join(" | ")}`);
      const limit = "ADR-0038 documents it: a restore holds no MKNOD and no SETFCAP, and is never widened for it";
      skip("special-device-file", kindsC.device ? `${limit}; observed: ${device ? "the device file is back" : "the device file did not come back"}` : "no device file could be seeded here");
      skip(
        "special-file-capability",
        kindsC.capability ? `${limit}; observed: ${capability === null ? "not readable" : capability ? "the capability is back" : "the capability did not come back"}` : "no file capability could be seeded here",
      );
    });

    // ---- two destinations (#63): the second copy of an operation is the job `<op>-t2` on the second destination ----
    const markerOf = (target) => path.join(targetDir(target), ".hp-local-target");
    const asideOf = (target) => `${markerOf(target)}.aside`;
    const markerAside = new Set(); // destinations whose marker this script moved away: an unmounted disk has none
    const unmount = async (target) => {
      await rename(markerOf(target), asideOf(target));
      markerAside.add(target);
    };
    const remount = async (target) => {
      if (!markerAside.has(target)) return;
      await rename(asideOf(target), markerOf(target));
      markerAside.delete(target);
    };
    /** restic's own list of the snapshots of C on one destination, read apart from the adapter: [{ id, tags }]. */
    const snapshotsOn = async (target) => JSON.parse(await resticRead("snaps", ["--quiet", "snapshots", "--json", "--no-lock"], target, C));
    let both = null; // { first: { jobId, snapshotId }, second: { jobId, snapshotId } } of one operation on both destinations

    await step("second-target-init", async () => {
      const mark = created.length;
      expectTest = true;
      testTarget = TARGET2;
      let r;
      try {
        r = await bk({ action: "localInit", target: TARGET2 });
      } finally {
        expectTest = false;
        testTarget = TARGET;
      }
      assert(r.outcome === "ok" && r.problem === null, "the second destination is created and its test passes", JSON.stringify(r));
      const tests = created.slice(mark);
      assert(tests.length === 1 && TEST_NAME.test(tests[0].name), "exactly one test container ran", tests.map((c) => c.name).join(","));
      const own = await readFile(markerOf(TARGET2), "utf8").catch(() => null);
      const first = await readFile(markerOf(TARGET), "utf8").catch(() => null);
      assert(own === `hosting-panel local backup target ${TARGET2.targetId}\n`, "the second destination carries a marker that names it", JSON.stringify(own));
      assert(first === `hosting-panel local backup target ${TARGET.targetId}\n`, "the first destination's marker is still its own", JSON.stringify(first));
      assert(TARGET.targetId !== TARGET2.targetId && targetDir(TARGET) !== targetDir(TARGET2), "the two destinations are two folders", "same");
    });

    await step("backup-copies-to-both", async () => {
      const op = newJobId();
      const runs = [];
      for (const [jobId, target] of [[op, TARGET], [`${op}-t2`, TARGET2]]) {
        const accepted = await bk(startReq(jobId, C, target));
        assert(accepted.jobId === jobId && ["running", "succeeded"].includes(accepted.state), `the copy ${jobId.slice(-6)} is accepted`, JSON.stringify(accepted));
        const done = await settled(jobId);
        assert(done.state === "succeeded" && done.failure === null && /^[0-9a-f]{64}$/.test(String(done.snapshot?.snapshotId)), `the copy ${jobId.slice(-6)} succeeded`, JSON.stringify(done));
        const jobs = createdOf(jobId);
        assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_up`]), "a repository step, then one copy", jobs.map((c) => c.name).join(","));
        assert(
          jobs.every((c) => c.body.HostConfig.Mounts?.[0]?.Source === repoDirOf(C, target)),
          "both job containers mount the repository of C on the destination the job id names, and no other",
          jobs.map((c) => c.body.HostConfig.Mounts?.[0]?.Source).join(","),
        );
        runs.push({ jobId, snapshotId: done.snapshot.snapshotId });
      }
      both = { first: runs[0], second: runs[1] };
      const [onFirst, onSecond] = [await snapshotsOn(TARGET), await snapshotsOn(TARGET2)];
      const tagged = (list, jobId) => list.filter((sn) => (sn.tags ?? []).includes(jobId)).length;
      assert(tagged(onFirst, both.first.jobId) === 1 && tagged(onFirst, both.second.jobId) === 0, "the first destination holds the snapshot of the first copy and not of the second", JSON.stringify(onFirst.map((sn) => sn.tags)));
      assert(tagged(onSecond, both.second.jobId) === 1 && tagged(onSecond, both.first.jobId) === 0, "the second destination holds the snapshot of the second copy and not of the first", JSON.stringify(onSecond.map((sn) => sn.tags)));
      assert(onSecond.length === 1, "the second destination holds nothing else: its repository is its own", `${String(onSecond.length)} snapshots`);
      const [a, b] = [await treeNodes(both.first.snapshotId, "/data/special", TARGET), await treeNodes(both.second.snapshotId, "/data/special", TARGET2)];
      assert(a !== null && b !== null && same(a.map(nodeLine).sort(), b.map(nodeLine).sort()), "the two copies of the operation record the same files", `${(a ?? []).map(nodeLine).join(" | ")} <> ${(b ?? []).map(nodeLine).join(" | ")}`);
    });

    await step("one-destination-fails", async () => {
      assert(both !== null, "a copy on both destinations exists", "none");
      const before = (await readdir(targetDir(TARGET))).sort();
      await unmount(TARGET);
      try {
        const op = newJobId();
        const aside = (await readdir(targetDir(TARGET))).sort();
        await bk(startReq(op, C, TARGET));
        const failed = await settled(op);
        assert(failed.state === "failed" && failed.failure === "local_target_unmounted", "the copy to the destination without its marker fails, named as an unmounted destination", JSON.stringify(failed));
        assert(createdOf(op).length === 0, "no container ran for it: the guard refused before any job", createdOf(op).map((c) => c.name).join(","));
        assert(same((await readdir(targetDir(TARGET))).sort(), aside), "and the folder was not written to", "changed");
        const other = await bk(startReq(`${op}-t2`, C, TARGET2));
        assert(other.jobId === `${op}-t2`, "the copy to the other destination is accepted", JSON.stringify(other));
        const done = await settled(`${op}-t2`);
        assert(done.state === "succeeded" && done.failure === null, "and the other destination is not held back by the one that failed", JSON.stringify(done));
      } finally {
        await remount(TARGET);
      }
      assert(same((await readdir(targetDir(TARGET))).sort(), before), "the folder of the first destination is as before once its marker is back", "changed");
    });

    await step("restore-falls-back", async () => {
      assert(both !== null && FPC !== null, "a copy on both destinations exists", "none");
      const restoreOf = async (suffix, fallback) => {
        // The safety copy goes to the second destination: the first is unmounted.
        const op = newJobId();
        await bk(startReq(`${op}-t2`, C, TARGET2));
        const safety = await settled(`${op}-t2`);
        assert(safety.state === "succeeded" && safety.snapshot !== null, `the safety copy of the data as they are succeeded (${suffix})`, JSON.stringify(safety));
        const jobId = `${op}-apply`;
        const accepted = await bk({ ...restoreReq(jobId, both.first.snapshotId, C, TARGET, ["special"]), ...(fallback === undefined ? {} : { fallback }) });
        assert(accepted.jobId === jobId, `the restore is accepted (${suffix})`, JSON.stringify(accepted));
        return { jobId, done: await settled(jobId) };
      };
      await observe("damages", { caps: ["CHOWN", "DAC_OVERRIDE", "FOWNER"], mounts: [`${appStackVolumeName(C, "special")}:/special`], script: SPECIAL_DAMAGE_SCRIPT });
      const damaged = await specialFingerprint("special");
      assert(!same(damaged.entries, FPC.special.entries), "the volume no longer holds what was backed up", damaged.entries.join(" | "));
      await unmount(TARGET);
      try {
        // Control: with nothing else to read, the restore from the unmounted destination fails and touches nothing.
        const bare = await restoreOf("without a fallback", undefined);
        assert(bare.done.state === "failed" && bare.done.failure === "local_target_unmounted", "without a second source the restore fails as an unmounted destination", JSON.stringify(bare.done));
        assert(createdOf(bare.jobId).length === 0, "and no container ran for it", createdOf(bare.jobId).map((c) => c.name).join(","));
        assert(same((await specialFingerprint("special")).entries, damaged.entries), "the volume is as damaged as before: nothing was written", "changed");
        // The same restore with the second copy as its fallback.
        const { jobId, done } = await restoreOf("with a fallback", { snapshotId: both.second.snapshotId, target: TARGET2 });
        assert(done.state === "succeeded" && done.failure === null, "with the second copy as fallback the same job succeeds", JSON.stringify(done));
        const jobs = createdOf(jobId);
        assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_rs_special`]), "one container for the one volume asked, and none for the failed source", jobs.map((c) => c.name).join(","));
        const mount = jobs[0].body.HostConfig.Mounts?.[0];
        assert(mount?.Source === repoDirOf(C, TARGET2) && mount.ReadOnly === true, "it reads the repository of the second destination, read-only", JSON.stringify(mount));
        assert(same(jobs[0].body.HostConfig.CapAdd, RESTORE_CAPS) && same(jobs[0].body.HostConfig.CapDrop, ["ALL"]), "with the four capabilities of every restore", JSON.stringify(jobs[0].body.HostConfig.CapAdd));
        const after = await specialFingerprint("special");
        const diff = lineDiff(FPC.special.entries, after.entries);
        assert(diff.length === 0 && after.root === FPC.special.root, "the volume holds what the backup held, as after a restore from the first destination", `${diff.join(" | ")} ${after.root}`);
      } finally {
        await remount(TARGET);
      }
    });

    await step("destination-is-back-with-its-marker", async () => {
      assert(!(markerAside.size > 0), "no marker is still set aside", [...markerAside].map((t) => t.targetId).join(","));
      const jobId = newJobId();
      await bk(startReq(jobId, C, TARGET));
      const done = await settled(jobId);
      assert(done.state === "succeeded" && done.failure === null, "the first destination takes a copy again once its marker is back", JSON.stringify(done));
    });

    // ---- the S3 destination (#63): a RustFS stand-in on a network of this run, which is the adapter's backup network ----
    // Optional: with no RustFS image, or no route from this host to the stand-in, the steps are skipped and say why.
    const s3Name = `${runPrefix}_s3`;
    // The user the RustFS image runs as (a uid, not a port): the same tmpfs ownership as accept-m3-backups.mjs.
    const RUSTFS_UID = 10_001;
    /** The stand-in on a new `--internal` network of this run; its address, or null when this host has no route to it. */
    const s3Start = async () => {
      await docker(["network", "create", "--internal", BKNET]);
      await docker([
        "run", "-d", "--name", s3Name, "--network", BKNET, "--pull", "never", "--restart", "no", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--tmpfs", `/tmp:rw,size=64m,uid=${RUSTFS_UID},gid=${RUSTFS_UID}`, "--tmpfs", `/data:rw,size=512m,uid=${RUSTFS_UID},gid=${RUSTFS_UID}`,
        "--tmpfs", `/logs:rw,size=16m,uid=${RUSTFS_UID},gid=${RUSTFS_UID}`, "--env-file", path.join(tmpDir, "s3.env"), RUSTFS_IMAGE,
      ]);
      const ip = (await inspectOf(s3Name)).NetworkSettings?.Networks?.[BKNET]?.IPAddress ?? "";
      if (ip === "") throw new Error("the stand-in got no address");
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        // RustFS answers an unsigned request with 403 once it serves
        if (await fetch(`http://${ip}:9000/`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.status === 403, () => false)) return ip;
        await sleep(500);
      }
      if ((await inspectOf(s3Name)).State?.Running !== true) throw new Error(`the stand-in stopped: ${(await docker(["logs", "--tail", "5", s3Name]).catch(() => "")).slice(0, 300)}`);
      return null;
    };
    const s3Stop = async () => {
      for (const args of [["rm", "-f", s3Name], ["network", "rm", BKNET]]) {
        await docker(args).catch((err) => {
          if (!/No such/.test(err.message)) throw err;
        });
      }
    };
    /** null when the stand-in answers on `S3`, else why it does not run. */
    const s3Up = async () => {
      try {
        await docker(["image", "inspect", "--format", "{{.Id}}", RUSTFS_IMAGE]);
      } catch {
        return `${RUSTFS_IMAGE} is not local; this script never pulls. Hint: ${PULL_HINTS[RUSTFS_IMAGE]}`;
      }
      // The stand-in's own environment is the only place the S3 secret goes (a file this script owns, 0600); the jobs get a credentials file.
      await writeFile(path.join(tmpDir, "s3.env"), `RUSTFS_ACCESS_KEY=${S3_ACCESS_KEY}\nRUSTFS_SECRET_KEY=${S3_SECRET_KEY}\n`, { mode: 0o600 });
      await writeFile(path.join(tmpDir, "s3-aws.creds"), buildAwsSharedCredentials(S3_ACCESS_KEY, S3_SECRET_KEY), { mode: 0o400 });
      let ip = null;
      try {
        ip = await s3Start();
      } finally {
        if (ip === null) await s3Stop();
      }
      if (ip === null) return "this host has no route to the address of a container on an --internal network of this run (the stand-in is never put on a plain bridge)";
      const target = { endpoint: `http://${ip}:9000`, region: S3_REGION, bucket: `hp-backups-${hex}`, prefix: `tenant-${hex}`, accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY };
      const made = await s3Request(target, "PUT", "");
      if (made.status !== 200 && made.status !== 204) throw new Error(`the bucket was refused (${String(made.status)})`);
      S3 = { target, repositoryOf: (stackId) => `s3:${target.endpoint}/${target.bucket}/${target.prefix}/stacks/${stackId}` };
      return null;
    };
    const s3Why = await s3Up().catch((err) => `the stand-in could not be made (${String(err?.message ?? err).slice(0, 300)})`);
    const s3Steps = ["s3-gate-rules", "s3-backup", "s3-bucket-is-ciphertext-under-own-folder", "s3-job-hardening", "s3-restore", "s3-stand-in-removed"];
    if (s3Why !== null) {
      for (const name of s3Steps) skip(name, s3Why);
      await s3Stop().catch((err) => info(`s3: ${err.message}`));
    } else {
      info("s3: RustFS on an --internal network of this run, the bucket made by this script");
      let backupS3 = null; // { jobId, snapshotId } of the copy of the special volume to the bucket

      await step("s3-gate-rules", async () => {
        const jobId = newJobId();
        const job = (hostConfig = {}, extra = {}) =>
          JSON.stringify({
            Image: RESTIC_IMAGE,
            User: "0:0",
            Labels: { "io.hostingpanel.managed": "true", "io.hostingpanel.role": "site_job", "io.hostingpanel.job_id": jobId, [BACKUP_OF_LABEL]: C },
            Env: [`RESTIC_REPOSITORY=${S3.repositoryOf(C)}`, "RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD", "AWS_SHARED_CREDENTIALS_FILE=/run/secrets/AWS_SHARED_CREDENTIALS"],
            ...extra,
            HostConfig: {
              Privileged: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], ReadonlyRootfs: true, NetworkMode: BKNET, CapAdd: COPY_CAPS,
              Binds: [
                `${appStackVolumeName(C, "special")}:/data/special:ro`,
                `${secretsRoot}/job_bk_${jobId}/RESTIC_PASSWORD:/run/secrets/RESTIC_PASSWORD:ro`,
                `${secretsRoot}/job_bk_${jobId}/AWS_SHARED_CREDENTIALS:/run/secrets/AWS_SHARED_CREDENTIALS:ro`,
              ],
              ...hostConfig,
            },
          });
        const url = `/v1.45/containers/create?name=hp_bk_${jobId}_up`;
        assert(judge("POST", url, job()).kind === "forward", "judge() forwards the copy to the bucket the adapter builds: the stand-in's network, no mount of the host, the credentials as files", "denied");
        const env = (...more) => ({ Env: [`RESTIC_REPOSITORY=${S3.repositoryOf(C)}`, "RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD", ...more] });
        const cases = [
          ["another network", job({ NetworkMode: "bridge" })],
          ["the network of the host", job({ NetworkMode: "host" })],
          ["no network", job({ NetworkMode: "none" })],
          ["a port", job({ PortBindings: { "9000/tcp": [{ HostPort: "9000" }] } })],
          ["a mount of the host", job({ Mounts: [{ Type: "bind", Source: localRoot, Target: `/backup/repository/stacks/${C}`, ReadOnly: false }] })],
          ["a supplementary group", job({ GroupAdd: [String(GID)] })],
          ["a bind of the host", job({ Binds: ["/:/host:ro"] })],
          ["the restore's capabilities", job({ CapAdd: RESTORE_CAPS })],
          ["a repository that is another endpoint", job({}, { Env: ["RESTIC_REPOSITORY=s3:http://192.0.2.1:9000/hp-backups-x/p/stacks/x", "RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD"] })],
          ["the repository of another application", job({}, { Env: [`RESTIC_REPOSITORY=${S3.repositoryOf(B)}`, "RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD"] })],
          ["a credential as a value", job({}, env(`AWS_SECRET_ACCESS_KEY=${S3_ACCESS_KEY}`))],
          ["a credentials file that is not a file of the job", job({}, env("AWS_SHARED_CREDENTIALS_FILE=/root/.aws/credentials"))],
          ["a password as a value", job({}, env("RESTIC_PASSWORD=x"))],
          ["another region", job({}, env("HP_REGION=eu-west-9"))],
        ];
        const allowed = cases.filter(([, body]) => judge("POST", url, body).kind !== "deny").map(([what]) => what);
        assert(allowed.length === 0, "judge() denies a job of the bucket that differs in one thing: network, port, mount, group, bind, capability, repository, credential", allowed.join(" | "));
      });

      await step("s3-backup", async () => {
        assert(FPC !== null && both !== null, "the special volume was seeded and copied before", "none");
        // The destination test of an S3 target is not asked here (accept-m3-backups.mjs does it): the bucket is empty until this copy.
        assert((await s3Keys(S3.target)).length === 0, "the bucket is empty before the first copy", "not empty");
        const jobId = newJobId();
        const accepted = await bk(startReq(jobId, C, S3.target, ["special"]));
        assert(accepted.jobId === jobId && ["running", "succeeded"].includes(accepted.state), "the copy to the bucket is accepted", JSON.stringify(accepted));
        const done = await settled(jobId);
        assert(done.state === "succeeded" && done.failure === null && /^[0-9a-f]{64}$/.test(String(done.snapshot?.snapshotId)), "the copy to the bucket succeeded", JSON.stringify(done));
        backupS3 = { jobId, snapshotId: done.snapshot.snapshotId };
        const jobs = createdOf(jobId);
        assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_repo`, `hp_bk_${jobId}_up`]), "a repository step, then one copy", jobs.map((c) => c.name).join(","));
        const snaps = JSON.parse(await resticRead("snaps", ["--quiet", "snapshots", "--json", "--no-lock"], S3.target, C));
        assert(snaps.length === 1 && snaps[0].id === backupS3.snapshotId && (snaps[0].tags ?? []).includes(jobId), "restic, run apart from the adapter, reads one snapshot in the bucket: the job's, tagged with its id", JSON.stringify(snaps.map((sn) => [sn.id, sn.tags])));
        const [inBucket, onDisk] = [await treeNodes(backupS3.snapshotId, "/data/special", S3.target, C), await treeNodes(both.first.snapshotId, "/data/special", TARGET, C)];
        assert(inBucket !== null && onDisk !== null && inBucket.length > 0, "the snapshot of the bucket and the copy on the first destination can be read", `${String(inBucket?.length)} ${String(onDisk?.length)}`);
        assert(same(inBucket.map(nodeLine).sort(), onDisk.map(nodeLine).sort()), "the bucket holds the same files, owners, modes, links and attributes as the copy on disk", `${inBucket.map(nodeLine).join(" | ")} <> ${onDisk.map(nodeLine).join(" | ")}`);
      });

      await step("s3-bucket-is-ciphertext-under-own-folder", async () => {
        const own = `${S3.target.prefix}/stacks/${C}/`;
        const [all, mine] = [await s3Keys(S3.target), await s3Keys(S3.target, own)];
        assert(all.length > 0 && same([...all].sort(), [...mine].sort()), "every object of the bucket is under the prefix and the folder of the application", all.filter((k) => !k.startsWith(own)).slice(0, 4).join(","));
        const rel = mine.map((k) => k.slice(own.length));
        assert(rel.includes("config") && ["data", "index", "keys", "snapshots"].every((d) => rel.some((k) => k.startsWith(`${d}/`))), "a restic repository", rel.slice(0, 8).join(","));
        const plain = [];
        for (const key of mine) {
          const res = await s3Request(S3.target, "GET", key);
          if (res.status !== 200) throw new Error(`${key}: ${String(res.status)}`);
          // s3Request cuts an answer at 64 KiB: the repository of this check is a few kilobytes
          if (res.body.includes(NEEDLE) || res.body.includes(BACKUP_KEY) || res.body.includes(S3_SECRET_KEY)) plain.push(key);
        }
        assert(plain.length === 0, "no object holds the plaintext of the data, the backup key or the S3 secret", plain.join(","));
      });

      await step("s3-job-hardening", async () => {
        assert(backupS3 !== null, "a copy to the bucket exists", "none");
        const bodies = createdOf(backupS3.jobId).map((c) => c.body);
        assert(bodies.length === 2, "the copy ran two containers", String(bodies.length));
        for (const [name, body, caps] of [["repo", bodies[0], undefined], ["up", bodies[1], COPY_CAPS]]) {
          const h = body.HostConfig;
          const checks = {
            User: body.User === "0:0",
            CapDrop: same(h.CapDrop, ["ALL"]),
            CapAdd: same(h.CapAdd, caps),
            SecurityOpt: same(h.SecurityOpt, ["no-new-privileges:true"]),
            ReadonlyRootfs: h.ReadonlyRootfs === true,
            Privileged: h.Privileged === false,
            NetworkMode: h.NetworkMode === BKNET,
            NoPort: h.PortBindings === undefined && body.ExposedPorts === undefined,
            NoMountOfTheHost: (h.Mounts ?? []).length === 0 && h.GroupAdd === undefined && h.Binds.every((b) => isSecretBind(b) || b.startsWith(`${appStackVolumeName(C, "special")}:`)),
            PidsLimit: h.PidsLimit === 128,
            Memory: h.Memory === 536_870_912 && h.MemorySwap === 536_870_912,
            RestartPolicy: h.RestartPolicy?.Name === "no",
            BackupOf: body.Labels[BACKUP_OF_LABEL] === C && body.Labels[STACK_ID_LABEL] === undefined,
            KeyAsFile: body.Env.includes("RESTIC_PASSWORD_FILE=/run/secrets/RESTIC_PASSWORD") && !body.Env.some((e) => /^RESTIC_PASSWORD=/.test(e)),
            CredentialsAsFile: body.Env.includes("AWS_SHARED_CREDENTIALS_FILE=/run/secrets/AWS_SHARED_CREDENTIALS") && !body.Env.some((e) => /^AWS_(?:ACCESS|SECRET)/.test(e)),
            OwnRepository: body.Env.includes(`RESTIC_REPOSITORY=${S3.repositoryOf(C)}`),
          };
          const bad = Object.keys(checks).filter((k) => !checks[k]);
          assert(bad.length === 0, `the ${name} container to the bucket carries the designed hardening and only the stand-in's network`, bad.join(","));
        }
        assert(same(bodies[1].HostConfig.Binds.filter((b) => !isSecretBind(b)), [`${appStackVolumeName(C, "special")}:/data/special:ro`]), "the copy mounts the one volume asked, read-only", bodies[1].HostConfig.Binds.join(","));
        assert(same(bodies[1].Cmd.slice(0, 4), ["-o", "s3.bucket-lookup=path", "-o", `s3.region=${S3_REGION}`]) && bodies[1].Cmd[4] === "backup", "restic is told path-style addressing and the region", bodies[1].Cmd.join(" "));
        const text = JSON.stringify(bodies);
        assert(leakedWindows(text, S3_SECRET_KEY) === 0 && !text.includes(S3_ACCESS_KEY), "neither S3 credential is in a container the adapter created", "found");
        const left = (await readdir(secretsRoot).catch(() => [])).filter((n) => n.startsWith("job_"));
        assert(left.length === 0, "the secret files of the job are gone", left.join(","));
      });

      await step("s3-restore", async () => {
        assert(backupS3 !== null && FPC !== null, "a copy in the bucket exists", "none");
        await observe("damages3", { caps: ["CHOWN", "DAC_OVERRIDE", "FOWNER"], mounts: [`${appStackVolumeName(C, "special")}:/special`], script: SPECIAL_DAMAGE_SCRIPT });
        const damaged = await specialFingerprint("special");
        assert(!same(damaged.entries, FPC.special.entries), "the volume no longer holds what was backed up", damaged.entries.join(" | "));
        // The product's order: a safety copy of the data as they are, then the write-back; both to the bucket.
        const op = newJobId();
        await bk(startReq(op, C, S3.target, ["special"]));
        const safety = await settled(op);
        assert(safety.state === "succeeded" && safety.snapshot !== null, "the safety copy of the data as they are went to the bucket", JSON.stringify(safety));
        const jobId = `${op}-apply`;
        const accepted = await bk(restoreReq(jobId, backupS3.snapshotId, C, S3.target, ["special"]));
        assert(accepted.jobId === jobId, "the restore from the bucket is accepted", JSON.stringify(accepted));
        const done = await settled(jobId);
        assert(done.state === "succeeded" && done.failure === null, "the restore from the bucket succeeded", JSON.stringify(done));
        const jobs = createdOf(jobId);
        assert(same(jobs.map((c) => c.name), [`hp_bk_${jobId}_rs_special`]), "one container for the one volume asked", jobs.map((c) => c.name).join(","));
        const body = jobs[0].body;
        const h = body.HostConfig;
        const checks = {
          User: body.User === "0:0",
          CapDrop: same(h.CapDrop, ["ALL"]),
          CapAdd: same(h.CapAdd, RESTORE_CAPS),
          NetworkMode: h.NetworkMode === BKNET,
          OneVolume: same(h.Binds.filter((b) => !isSecretBind(b)), [`${appStackVolumeName(C, "special")}:/data/special`]),
          NoMountOfTheHost: (h.Mounts ?? []).length === 0 && h.GroupAdd === undefined,
          Command: same(body.Cmd.slice(4), ["restore", `${backupS3.snapshotId}:/data`, "--target", "/data", "--include", "/special", "--delete", "--no-lock", "--json"]),
          OwnRepository: body.Env.includes(`RESTIC_REPOSITORY=${S3.repositoryOf(C)}`),
        };
        const bad = Object.keys(checks).filter((k) => !checks[k]);
        assert(bad.length === 0, "the restore from the bucket has the four capabilities, the stand-in's network and the one volume, writable", bad.join(","));
        const after = await specialFingerprint("special");
        const diff = lineDiff(FPC.special.entries, after.entries);
        assert(diff.length === 0 && after.root === FPC.special.root, "the volume holds what the bucket held: files, owners, modes, the second name and the fifo", `${diff.join(" | ")} ${after.root}`);
        const snaps = JSON.parse(await resticRead("snaps", ["--quiet", "snapshots", "--json", "--no-lock"], S3.target, C));
        assert(snaps.length === 2, "the bucket holds the first copy and the safety copy, nothing else", String(snaps.length));
      });

      await step("s3-stand-in-removed", async () => {
        await s3Stop();
        const left = [
          ...(await lines(["ps", "-a", "--filter", `name=${s3Name}`, "--format", "{{.Names}}"])),
          ...(await lines(["network", "ls", "--filter", `name=${BKNET}`, "--format", "{{.Name}}"])),
        ].filter((n) => n.includes(marker));
        assert(left.length === 0, "the stand-in and its network are gone", left.join(","));
        S3 = null;
      });
    }

    await step("special-stack-removed", async () => {
      await call("removeAppStack", { stackId: C, organizationId: ORG, removeVolumes: true });
      const own = ownNames(await snapshot());
      const left = [...own.containers, ...own.networks, ...own.volumes].filter((n) => n.includes(C));
      assert(left.length === 0, "nothing of the application is left: no container, no network, no volume", left.join(","));
    });

    await step("no-secret-anywhere", async () => {
      const bodies = JSON.stringify(created);
      assert(leakedWindows(bodies, BACKUP_KEY) === 0, "no window of the backup key in any container the adapter created", "found");
      assert(leakedWindows(JSON.stringify(results), BACKUP_KEY) === 0, "no adapter answer holds the backup key", "found");
      assert(leakedWindows(gateLog.join("\n"), BACKUP_KEY) === 0, "no request line holds the backup key", "found");
      const everywhere = [bodies, JSON.stringify(results), gateLog.join("\n")];
      assert(everywhere.every((t) => leakedWindows(t, S3_SECRET_KEY) === 0 && !t.includes(S3_ACCESS_KEY)), "neither S3 credential is in a container body, an adapter answer or a request line", "found");
      const answers = JSON.stringify(results.filter((r) => r?.jobId !== undefined));
      assert(!answers.includes(localRoot) && !answers.includes(secretsRoot), "no job answer holds a host path", answers.slice(0, 200));
      const left = (await readdir(secretsRoot).catch(() => [])).filter((n) => n.startsWith("job_"));
      assert(left.length === 0, "no secret file of a job is left", left.join(","));
      const jobsLeft = (await lines(["ps", "-a", "--format", "{{.Names}}"])).filter((n) => n.includes(jobMarker) || (TEST_NAME.test(n) && ownIds.has(n)));
      assert(jobsLeft.length === 0, "every job container was removed by the adapter", jobsLeft.join(","));
    });

    await step("foreign-untouched", async () => {
      const s3 = await snapshot();
      const kinds = ["containers", "networks", "volumes"];
      const removed = kinds.flatMap((k) => S0[k].filter((l) => !s3[k].includes(l)));
      assert(removed.length === 0, "no pre-existing container, network or volume changed", removed.join(","));
      assert(same(s3.certs, S0.certs), "the temp ingress tree is unchanged (no route file)", s3.certs.join(","));
      const own = ownNames(s3);
      assert(same(own.networks, [appStackInternalNetworkName(A)]), "this run made one private network and no edge network", own.networks.join(","));
      const added = kinds.flatMap((k) => s3[k].filter((l) => !S0[k].includes(l) && !isOwn(l.split(" ").pop())));
      if (added.length > 0) info(`objects added meanwhile by someone else: ${added.join(", ")}`);
    });

    await step("gate-clean", async () => {
      assert(gateDenied.length === 0, "the gate denied nothing: the adapter asked Docker only about this run's objects", gateDenied.slice(0, 3).join(" | "));
      info(`gate saw ${gateLog.length} request(s), ${gateDenied.length} denied, ${created.length} container(s) created`);
    });
  } finally {
    await cleanup();
    total += 1;
    const left = [];
    for (const args of [
      ["ps", "-aq", "--filter", `name=${marker}`],
      ["ps", "-aq", "--filter", `name=${jobMarker}`],
      ["network", "ls", "-q", "--filter", `name=${marker}`],
      ["volume", "ls", "-q", "--filter", `name=${marker}`],
    ]) {
      if ((await docker(args).catch(() => "x")).trim() !== "") left.push(args.join(" "));
    }
    for (const dir of [tmpDir, secretsRoot]) if (await exists(dir)) left.push(dir);
    if (gateServer?.listening) left.push("gate");
    if (swept) info("the repository files needed a root container of this script to be removed");
    if (left.length === 0) {
      passed += 1;
      console.log("PASS nothing-left");
    } else {
      console.log(`FAIL nothing-left: ${left.join(",")}`);
    }
    const s = ((performance.now() - t0) / 1000).toFixed(1);
    console.log(`RESULT ${String(passed)}/${String(total)} passed${skipped > 0 ? `, ${String(skipped)} skipped (not counted in n/m)` : ""} in ${s}s`);
    process.exitCode = passed === total ? 0 : 1;
  }
}

await main();
