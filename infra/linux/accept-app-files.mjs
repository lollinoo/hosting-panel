#!/usr/bin/env node
/**
 * Real-Docker acceptance of the files of an application's volume (ADR-0045) through the PRODUCTION
 * DockerEngineSocketAdapter and files helper from apps/docker-executor/dist, called step by step as the API would: the
 * owner of the volume's top folder and the user of every exec, the six operations (a folder, an upload in several
 * chunks, a list, a download in chunks, a move, a delete) and the owner of what they create, the refusal of `..`, of an
 * absolute path and of a symlink planted in the volume that points outside it, the helper's isolation (one mount, no
 * network, no capability, no stack label), the count that keeps a start out while a chunk is being written, the removal
 * of every helper at an executor's start and with the application. The files program has never run under `php -r`
 * anywhere else: this is the first time it does.
 *
 * Machine safety (this machine may run a live panel):
 *  - Every object is named after this run: stack ids stk_swarmtest_<hex>_a (and _e, never created), so the helper
 *    hp_appfiles_<stackId>_<volumeKey>, every container, network and volume name the engine derives contains
 *    swarmtest_<hex>; the script's own names and paths use hp_swarmtest_files_<hex>.
 *  - The adapter talks only to a gate socket in the temp dir. Its default-deny judge() forwards a request to
 *    /var/run/docker.sock only when every hp_ name in the URL and body is this run's, the object is this run's (name or
 *    an id the gate saw created or listed among this run's) and the create bodies keep the hardening: for the files
 *    helper exactly one bind (this run's volume at /files, no host path), no capability, network none, a read-only
 *    root, no User and no io.hostingpanel.stack_id label, and a small tmpfs at each folder its image declares as a VOLUME
 *    (read from the image by the docker CLI) so that the Engine adds no hidden volume. List answers are filtered to this run's objects, so the
 *    clean-up at the executor's start (which lists every helper on the server) sees only this run's. An exec is
 *    forwarded only in this run's files helper and only when its body is exactly the product's files program (argv
 *    `timeout -s KILL <s> php <flags> -r <the program>`, a numeric user, no privilege, no environment, /tmp as its
 *    directory); the raw stream of an exec is piped only for an exec the gate saw created. The first step proves that
 *    it denies foreign and unsafe requests.
 *  - No image is ever pulled (the gate denies every pull; the seed image and the helper image must be local), no edge
 *    network is created (the gate allows only a private network, internal) and no network is attached to anything: the
 *    live panel's executor attaches its proxy to any edge network it finds.
 *  - The script's own one-shot containers (a "probe": the seed image, no network, no capability, a read-only root, this
 *    run's volume at /files, a fixed script) are created, read and removed through the same gate. They plant the
 *    symlinks of the path-safety step and observe the volume (owner, kind, size and SHA-256 of what the product wrote).
 *  - The docker CLI (an independent observer) is called with an argv array only and refuses any argument naming an hp_
 *    object of another run; inspect/exec/logs only ever name this run's objects.
 *  - A file's content and a program's output are matched and never printed: a failure names a check, not the output.
 *  - A hidden (anonymous) volume carries no marker. Every inspect of a container of this run records the volumes it
 *    mounts that are not this run's; the cleanup removes each by its exact name, and `nothing-left` fails when one was
 *    still there after the containers went.
 *  - Cleanup (memoised, in `finally` and on SIGINT/SIGTERM): removeAppStack(..., removeVolumes: true) (which takes the
 *    helpers too), then leftovers by exact own names through the gate, the piped streams destroyed, gate closed, temp
 *    dirs removed.
 *
 * Images (both must be on this machine; the script never pulls): the helper image the product resolves for the files
 * of a volume (resolveExecutorSiteType(LEGACY_SITE_TYPE).files.helperImage, read from the product), and the image of the
 * «Lavoro periodico con archivio» template (worker-storage), which the application runs. `preflight` fails and names
 * the image that is "not local".
 *
 * Run: corepack pnpm run build, then node infra/linux/accept-app-files.mjs (alone: not next to another heavy job).
 * Steps: gate-self-test, preflight, snapshot-before, application-deploys-and-stops, refused-while-not-at-rest,
 * owner-of-the-top-folder, operations, path-safety, helper-isolation, count-of-file-operations,
 * executor-restart-removes-helpers, removal-takes-the-helper, gate-clean, nothing-left.
 * Each prints PASS/FAIL <step>; final line RESULT n/m passed.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const t0 = performance.now();
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const exists = (p) => stat(p).then(() => true, () => false);
const DIST = ["apps/docker-executor/dist/index.js", "packages/policy-engine/dist/index.js", "packages/contracts/dist/index.js"].map((p) =>
  path.resolve(repoRoot, p),
);
const missingDist = [];
for (const file of DIST) if (!(await exists(file))) missingDist.push(path.relative(repoRoot, file));
if (missingDist.length > 0) {
  console.log(`FAIL preflight: run corepack pnpm run build first (missing ${missingDist.join(", ")})`);
  console.log("RESULT 0/1 passed in 0.0s");
  process.exit(1);
}
const [executor, policy, contracts] = await Promise.all(DIST.map((file) => import(pathToFileURL(file).href)));
const {
  APP_STACK_FILES_OF_LABEL,
  APP_STACK_FILES_ROLE,
  APP_STACK_LABELS,
  DockerEngineSocketAdapter,
  appStackContainerName,
  appStackEdgeNetworkName,
  appStackFilesHelperName,
  appStackInternalNetworkName,
  appStackVolumeName,
  buildAppStackFilesHelperPayload,
  buildAppStackFilesProgram,
  resolveExecutorSiteType,
} = executor;
const { compileAppStackPlan } = policy;
const { APP_BUILT_IN_TEMPLATES, ApprovedStackPlanSchema, LEGACY_SITE_TYPE, SITE_FILE_CHUNK_BYTES } = contracts;

/** Everything this process writes to its output, kept to prove that no file's content is ever printed. */
const printed = [];
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    printed.push(String(chunk));
    return write(chunk, ...rest);
  };
}

const DOCKER_SOCK = "/var/run/docker.sock";
const ROLE_LABEL = "io.hostingpanel.network_role";

/**
 * What an application network may ask of the Engine for its addresses (#99, ADR-0044): one /27 or /28 block of the
 * platform range 172.16.0.0/16, aligned, and nothing else in the IPAM. Every other network stays on Docker's pools.
 * It assumes no host route covers that range: on such a host the executor falls back to a network with no IPAM
 * (ADR-0044 N7), which this proxy refuses.
 */
const PLATFORM_BLOCK = { IPAM: { Config: [{ Subnet: "172.16.0.0/28" }] } };
function onlyPlatformBlock(ipam) {
  if (ipam === null || typeof ipam !== "object" || Object.keys(ipam).join() !== "Config") return false;
  const entries = ipam.Config;
  if (!Array.isArray(entries) || entries.length !== 1 || entries[0] === null || typeof entries[0] !== "object" || Object.keys(entries[0]).join() !== "Subnet") return false;
  const m = /^172\.16\.(\d{1,3})\.(\d{1,3})\/(27|28)$/.exec(String(entries[0].Subnet));
  return m !== null && Number(m[1]) <= 255 && Number(m[2]) % 2 ** (32 - Number(m[3])) === 0;
}
const hex = randomBytes(6).toString("hex");
const marker = `swarmtest_${hex}`;
const runPrefix = `hp_swarmtest_files_${hex}`;
const secretsRoot = `/dev/shm/${runPrefix}-secrets`;
const ORG = `org_swarmtest_${hex}`;
/** A: the one application that is deployed; E: never created. */
const [A, E] = ["a", "e"].map((s) => `stk_swarmtest_${hex}_${s}`);
const OWNER = new Map([[A, ORG]]);
/** This run's: the stack-derived names carry the marker, the script's own names and paths the prefix. */
const ours = (s) => s.includes(marker) || s.includes(runPrefix);
const OURS_FILTER = ["--filter", `name=${marker}`, "--filter", `name=${runPrefix}`];

// ---- the plan (the worker-storage seed: one volume, no ingress, so no edge network) ----
const seed = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "worker-storage");
const compiled = compileAppStackPlan({
  source: seed.source,
  parameters: [{ key: "worker_interval_seconds", value: 5 }],
  secretVersions: new Map(),
  ids: {
    stackId: A,
    organizationId: ORG,
    hostAllocationId: `alloc_swarmtest_${hex}`,
    templateVersionId: seed.versionId,
    revisionId: `srev_swarmtest_${hex}_1`,
  },
});
const SEED_IMAGE = compiled.ok ? compiled.plan.components[0].image : "none";
const KEY = compiled.ok && compiled.plan.volumes.length > 0 ? compiled.plan.volumes[0].key : "data";
/** The image the product gives the helper of a volume: read from the product, never a second copy here. */
const HELPER_IMAGE = resolveExecutorSiteType(LEGACY_SITE_TYPE).files.helperImage(undefined);
/** The only images the gate inspects; neither is ever pulled. */
const IMAGES = new Set([SEED_IMAGE, HELPER_IMAGE]);
const cName = appStackContainerName;
const VOLUME = appStackVolumeName(A, KEY);
const HELPER = appStackFilesHelperName(A, KEY);
const namesOf = (plan) => ({
  containers: plan.components.map((c) => cName(plan.stackId, c.key)).sort(),
  networks: [appStackInternalNetworkName(plan.stackId)],
  volumes: plan.volumes.map((v) => appStackVolumeName(plan.stackId, v.key)).sort(),
});
const NONE = { containers: [], networks: [], volumes: [] };

const CHUNK = SITE_FILE_CHUNK_BYTES;
const FILES_ROOT = "/files";
const FILES_PROGRAM = buildAppStackFilesProgram();
const PHP_FLAGS = ["-d", "memory_limit=256M", "-d", "display_errors=stderr", "-d", "max_execution_time=0"];
/** The user of the owner probe: nobody, so the program learns the owner without any right on the volume. */
const NOBODY = "65534:65534";
const MANAGED_LABEL = APP_STACK_LABELS.managed;
const ROLE_KEY = APP_STACK_LABELS.role;
const STACK_LABEL = APP_STACK_LABELS.stackId;

// ---- helpers ----
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
/** The word a refusal carries (the contract's reason for a file, the engine's for a stack): never a file's content. */
const wordOf = (err) => (err === null || err === undefined ? "not refused" : String(err.reason ?? err.message ?? err).slice(0, 80));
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

function run(cmd, args, timeout, input = "") {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      err ? reject(new Error(`${cmd} ${args[0]}: ${String(stderr).trim() || err.message}`)) : resolve(String(stdout)),
    );
    child.stdin?.end(input);
  });
}
/** The only docker CLI door: no hp_ name of another run, and object verbs only on this run's objects. */
async function docker(args, timeout = 120_000) {
  const foreign = args.flatMap((a) => [...a.matchAll(/hp_[A-Za-z0-9_.-]*/g)].map((t) => t[0])).filter((t) => !ours(t));
  const objectVerb =
    ["inspect", "exec", "top", "stats", "logs"].includes(args[0]) || (["network", "volume"].includes(args[0]) && args[1] === "inspect");
  if (foreign.length > 0 || (objectVerb && !args.some(ours))) throw new Error(`refusing docker ${args.join(" ")}`);
  return run("docker", args, timeout);
}
/**
 * The hidden (anonymous) volumes seen on a container of this run, by name. The Engine gives one to each folder an image
 * declares as a VOLUME that no mount sits at; its name is a random id with no marker, so only its exact name finds it.
 */
const anonymousVolumes = new Set();
/** The hidden volumes in an inspect of a container of this run: its volume mounts whose name is not this run's. */
function noteAnonymous(inspect) {
  const found = (inspect?.Mounts ?? []).filter((m) => m.Type === "volume" && typeof m.Name === "string" && !ours(m.Name)).map((m) => m.Name);
  for (const name of found) anonymousVolumes.add(name);
  return found;
}
const inspectOf = async (name) => {
  const inspect = JSON.parse(await docker(["inspect", name]))[0];
  noteAnonymous(inspect);
  return inspect;
};
/** The folders an image declares as a VOLUME, as the docker CLI reads them: image -> sorted folders; null when it cannot be read. */
const declared = new Map();
async function declaredFolders(image) {
  try {
    const volumes = JSON.parse((await docker(["image", "inspect", "--format", "{{json .Config.Volumes}}", image])).trim());
    return volumes === null || typeof volumes !== "object" ? [] : Object.keys(volumes).sort();
  } catch {
    return null;
  }
}
/** The memory-only folders a container of `image` needs so that no folder of its image gets a hidden volume (not /files: its bind covers it). */
const FOLDER_TMPFS = "rw,noexec,nosuid,nodev,size=4m";
const folderTmpfs = (image) => Object.fromEntries((declared.get(image) ?? []).filter((f) => f !== FILES_ROOT).map((f) => [f, FOLDER_TMPFS]));
const networkOf = async (name) => JSON.parse(await docker(["network", "inspect", name]))[0];
const lines = async (args) => (await docker(args)).split("\n").filter(Boolean).sort();
/** This run's files helper(s) of the volume, by name (empty when there is none). */
const helperNames = () => lines(["ps", "-a", "--filter", `name=${HELPER}`, "--format", "{{.Names}}"]);
/** Every container of this run that carries the role of a files helper. */
const appFilesHelpers = () =>
  lines(["ps", "-a", "--filter", `label=${ROLE_KEY}=${APP_STACK_FILES_ROLE}`, "--filter", `name=${marker}`, "--format", "{{.Names}}"]);
const helperId = async () => (await docker(["ps", "-a", "-q", "--no-trunc", "--filter", `name=${HELPER}`])).trim();
const isRunning = async (key) => (await inspectOf(cName(A, key))).State.Running === true;

const snapshot = async () => ({
  containers: await lines(["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}}"]),
  networks: await lines(["network", "ls", "--no-trunc", "--format", "{{.ID}} {{.Name}}"]),
  volumes: await lines(["volume", "ls", "--format", "{{.Name}}"]),
});
const KINDS = ["containers", "networks", "volumes"];
/** Own names in a snapshot (default: this run; or one stack id). */
const ownNames = (s, id = null) => {
  const mine = (l) => (id === null ? ours(l) : l.includes(id));
  return {
    containers: s.containers.filter(mine).map((l) => l.split(" ")[1]).sort(),
    networks: s.networks.filter(mine).map((l) => l.split(" ")[1]).sort(),
    volumes: s.volumes.filter(mine).sort(),
  };
};
const removedSince = (s0, s1) => KINDS.flatMap((k) => s0[k].filter((l) => !s1[k].includes(l)));

// ---- gate ----
let tmpDir = null;
let gateServer = null;
let gateSocket = null;
const gateLog = [];
const gateDenied = [];
const ownIds = new Set();
/** The ids of the files helper the gate saw created: the only containers an exec may name (besides its name). */
const helperIds = new Set();
/** The execs the gate saw created: only their state is read and only their stream is piped. */
const ownExecs = new Set();
/** The user of each files exec the gate let through, in order. */
const execUsers = [];
const execSeen = { files: 0 };
/** The raw streams being piped: [client, engine]. */
const streams = new Set();
/** The exec starts the Engine answered with anything but 101 (an exec racing the stop of its container). */
let refusedStarts = 0;
const DENIED = JSON.stringify({ message: "gate: denied" });
const isOwn = (ref) => ours(ref) || ownIds.has(ref);
const deny = (why) => ({ kind: "deny", why });
const fwd = (extra = {}) => ({ kind: "forward", ...extra });
const pathOf = (rawUrl) => decodeURIComponent(new URL(rawUrl, "http://docker").pathname).replace(/^\/v\d+(\.\d+)?(?=\/)/, "");
/** The fixed scripts of this script's probe containers, each with whether it may write to the volume. */
const PROBES = new Map();

/** null = the create body keeps every hardening property and names only this run's objects (an application's component). */
function containerBodyProblem(body) {
  const h = body.HostConfig ?? {};
  if (body.Image !== SEED_IMAGE) return "image";
  if (h.Privileged === true || h.CapAdd !== undefined) return "privileges";
  if (!(h.CapDrop ?? []).includes("ALL") || !(h.SecurityOpt ?? []).includes("no-new-privileges:true")) return "hardening";
  if (["PortBindings", "Devices", "PidMode", "IpcMode", "UsernsMode", "VolumesFrom", "CgroupParent", "ExtraHosts"].some((k) => h[k] !== undefined)) return "host access";
  if (h.NetworkMode !== "none" && !String(h.NetworkMode).includes(marker)) return "network mode";
  if ((h.Binds ?? []).some((b) => !b.startsWith(`${secretsRoot}/`) || !b.endsWith(":ro"))) return "bind";
  if ((h.Mounts ?? []).some((m) => m.Type !== "volume" || !String(m.Source).includes(marker))) return "mount";
  if (Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}).some((k) => !k.includes(marker))) return "endpoint";
  return null;
}

const HELPER_KEYS = ["Image", "Entrypoint", "Cmd", "WorkingDir", "Env", "NetworkDisabled", "StopSignal", "Labels", "HostConfig"];
const HELPER_HOST_KEYS = [
  "NetworkMode",
  "Privileged",
  "ReadonlyRootfs",
  "CapDrop",
  "SecurityOpt",
  "Tmpfs",
  "PidsLimit",
  "Memory",
  "MemorySwap",
  "NanoCpus",
  "RestartPolicy",
  "Binds",
];
/**
 * null = the memory-only folders of a body are `wanted` and nothing else, each a read-write mount with no exec, no setuid and
 * no device (the size is the product's own to choose).
 */
function tmpfsProblem(tmpfs, wanted) {
  if (tmpfs === undefined) return wanted.length === 0 ? null : "tmpfs: a folder is missing";
  if (tmpfs === null || typeof tmpfs !== "object" || Array.isArray(tmpfs)) return "tmpfs: not a map";
  if (!same(Object.keys(tmpfs).sort(), [...wanted].sort())) return "tmpfs: the folders are not the expected ones";
  if (!Object.values(tmpfs).every((v) => /^rw,noexec,nosuid,nodev,size=\d{1,3}m$/.test(String(v)))) return "tmpfs: options";
  return null;
}
/** null = the body is the files helper of this run's volume: one bind, no capability, no network, no stack label, no hidden volume. */
function helperBodyProblem(body) {
  const h = body.HostConfig ?? {};
  if (Object.keys(body).some((k) => !HELPER_KEYS.includes(k))) return "helper: a key it never sends";
  if (Object.keys(h).some((k) => !HELPER_HOST_KEYS.includes(k))) return "helper: a host setting it never sends";
  if (body.Image !== HELPER_IMAGE) return "helper: image";
  if (!same(body.Entrypoint, ["sleep", "infinity"]) || !same(body.Cmd, []) || !same(body.Env, [])) return "helper: entrypoint, command or environment";
  if (body.User !== undefined || body.WorkingDir !== "/tmp") return "helper: user or directory";
  if (body.NetworkDisabled !== true) return "helper: network";
  const labels = body.Labels ?? {};
  if (!same(Object.keys(labels).sort(), [APP_STACK_FILES_OF_LABEL, MANAGED_LABEL, ROLE_KEY].sort())) return "helper: labels";
  if (labels[ROLE_KEY] !== APP_STACK_FILES_ROLE || labels[APP_STACK_FILES_OF_LABEL] !== A || labels[STACK_LABEL] !== undefined) return "helper: label values";
  if (h.NetworkMode !== "none" || h.Privileged !== false || h.ReadonlyRootfs !== true) return "helper: network, privilege or root file system";
  if (!same(h.CapDrop, ["ALL"]) || !same(h.SecurityOpt, ["no-new-privileges:true"])) return "helper: capabilities";
  if (!Array.isArray(h.Binds) || h.Binds.length !== 1 || !new RegExp(`^${escapeRe(VOLUME)}:${escapeRe(FILES_ROOT)}:rw(,nocopy)?$`).test(String(h.Binds[0]))) return "helper: bind";
  // /tmp, and one small tmpfs at each folder the helper's image declares as a VOLUME: the Engine then adds no hidden volume.
  const tmpfs = tmpfsProblem(h.Tmpfs, [...new Set(["/tmp", ...Object.keys(folderTmpfs(HELPER_IMAGE))])]);
  if (tmpfs !== null) return `helper: ${tmpfs}`;
  return null;
}

const PROBE_KEYS = ["Image", "Entrypoint", "Cmd", "User", "WorkingDir", "Env", "Tty", "NetworkDisabled", "HostConfig"];
const PROBE_HOST_KEYS = ["NetworkMode", "ReadonlyRootfs", "CapDrop", "SecurityOpt", "Tmpfs", "PidsLimit", "Memory", "MemorySwap", "Binds"];
/** null = the body is one of this script's probes: a fixed script of the seed image on this run's volume, nothing else. */
function probeBodyProblem(body) {
  const h = body.HostConfig ?? {};
  if (Object.keys(body).some((k) => !PROBE_KEYS.includes(k))) return "probe: a key it never sends";
  if (Object.keys(h).some((k) => !PROBE_HOST_KEYS.includes(k))) return "probe: a host setting it never sends";
  if (body.Image !== SEED_IMAGE) return "probe: image";
  if (!same(body.Entrypoint, ["/bin/sh", "-c"]) || !Array.isArray(body.Cmd) || body.Cmd.length !== 1 || !PROBES.has(body.Cmd[0])) return "probe: script";
  if (!/^\d+:\d+$/.test(String(body.User)) || !same(body.Env, []) || body.NetworkDisabled !== true) return "probe: user, environment or network";
  if (h.NetworkMode !== "none" || h.ReadonlyRootfs !== true || !same(h.CapDrop, ["ALL"]) || !same(h.SecurityOpt, ["no-new-privileges:true"])) return "probe: hardening";
  const mode = PROBES.get(body.Cmd[0]) ? "rw" : "ro";
  if (!same(h.Binds, [`${VOLUME}:${FILES_ROOT}:${mode},nocopy`])) return "probe: bind";
  const tmpfs = tmpfsProblem(h.Tmpfs, Object.keys(folderTmpfs(SEED_IMAGE)));
  if (tmpfs !== null) return `probe: ${tmpfs}`;
  return null;
}

const EXEC_KEYS = "AttachStderr,AttachStdin,AttachStdout,Cmd,Env,Tty,User,WorkingDir";
/** True when the exec body is exactly the one the product sends for a files operation (the owner probe, an op, the sweep). */
function filesExecForm(body) {
  if (Object.keys(body).sort().join() !== EXEC_KEYS) return false;
  if (body.Tty !== false || body.AttachStdin !== true || body.AttachStdout !== true || body.AttachStderr !== true) return false;
  if (body.WorkingDir !== "/tmp" || !same(body.Env, []) || !/^\d+:\d+$/.test(String(body.User))) return false;
  const cmd = body.Cmd;
  if (!Array.isArray(cmd) || !same(cmd.slice(0, 3), ["timeout", "-s", "KILL"]) || !/^\d{1,3}$/.test(String(cmd[3]))) return false;
  return same(cmd.slice(4), ["php", ...PHP_FLAGS, "-r", FILES_PROGRAM]);
}

/** Default deny: "forward" (optionally registering the created id or filtering a list) or "deny". */
function judge(method, rawUrl, bodyText) {
  const u = new URL(rawUrl, "http://docker");
  const p = pathOf(rawUrl);
  const query = decodeURIComponent(u.search);
  const execRoute = method === "POST" && /^\/containers\/[^/]+\/exec$/.test(p);
  // The files program names its own functions (hp_...): an exec body is judged by its exact form, not by its names.
  const scanned = execRoute ? `${p}?${query}` : `${p}?${query}\n${bodyText}`;
  const foreign = [...scanned.matchAll(/hp_[A-Za-z0-9_.-]*/g)].map((t) => t[0]).filter((t) => !isOwn(t));
  if (foreign.length > 0) return deny(`names ${foreign[0]}`);
  const body = bodyText.length > 0 ? JSON.parse(bodyText) : {};
  let m;
  if (method === "GET" && (p === "/_ping" || p === "/version" || p === "/info")) return fwd();
  if (method === "GET" && (m = p.match(/^\/images\/(.+)\/json$/))) return IMAGES.has(m[1]) ? fwd() : deny("image");
  if (method === "GET" && ["/containers/json", "/networks", "/volumes"].includes(p)) return fwd({ filterList: p, addresses: p === "/networks" && !u.searchParams.has("filters") });
  if (method === "POST" && p === "/networks/create") {
    const ok =
      [undefined, "bridge"].includes(body.Driver) &&
      body.Options?.["com.docker.network.bridge.name"] === undefined &&
      onlyPlatformBlock(body.IPAM) &&
      /^hp_appnet_/.test(String(body.Name)) &&
      String(body.Name).includes(marker) &&
      body.Internal === true &&
      body.Labels?.[ROLE_LABEL] === "app_internal";
    return ok ? fwd() : deny("network create");
  }
  if (method === "POST" && p === "/volumes/create") {
    const ok = String(body.Name).includes(marker) && body.DriverOpts === undefined && [undefined, "local"].includes(body.Driver);
    return ok ? fwd() : deny("volume create");
  }
  if (method === "POST" && p === "/containers/create") {
    const name = u.searchParams.get("name") ?? "";
    let problem = "unnamed or foreign container";
    if (name === HELPER) problem = helperBodyProblem(body);
    else if (name.startsWith(`${runPrefix}_probe_`)) problem = probeBodyProblem(body);
    else if (name.startsWith("hp_app_") && name.includes(marker)) problem = containerBodyProblem(body);
    return problem === null ? fwd({ register: true, helper: name === HELPER }) : deny(problem);
  }
  if (execRoute) {
    m = p.match(/^\/containers\/([^/]+)\/exec$/);
    if (m[1] !== HELPER && !helperIds.has(m[1])) return deny("exec in a container that is not this run's files helper");
    if (!filesExecForm(body)) return deny("an exec that is not the product's files program");
    execSeen.files += 1;
    execUsers.push(String(body.User));
    return fwd({ registerExec: true });
  }
  if (method === "GET" && (m = p.match(/^\/exec\/([^/]+)\/json$/))) return ownExecs.has(m[1]) ? fwd() : deny("foreign exec");
  if ((m = p.match(/^\/containers\/([^/]+)(?:\/(json|logs|start|stop|restart|kill|wait))?$/)) && isOwn(m[1])) {
    const sub = m[2];
    if (method === (sub === undefined ? "DELETE" : sub === "json" || sub === "logs" ? "GET" : "POST")) return fwd();
  }
  // A hidden volume the gate saw on a container of this run is this run's too, by its exact name.
  if ((m = p.match(/^\/(networks|volumes)\/([^/]+)$/)) && (isOwn(m[2]) || (m[1] === "volumes" && anonymousVolumes.has(m[2])))) {
    if (method === "GET" || (method === "DELETE" && !(m[1] === "volumes" && u.searchParams.has("force")))) return fwd();
  }
  return deny("not an allowed request");
}

/**
 * The executor picks the address block of a new network from the plain list of every network (#99, ADR-0044). The
 * gate keeps this run's networks whole and shows each other network by its address blocks only: no name, no label,
 * no id. So a host that already holds blocks (the installed panel's) never looks free, and nothing else leaks.
 */
const addressesOnly = (network) => ({ IPAM: { Config: network?.IPAM?.Config ?? [] } });
/** A list answer with this run's objects only. */
function ownOnly(listPath, text, addresses = false) {
  const data = JSON.parse(text);
  if (listPath === "/networks" && addresses) return data.map((x) => (ours(String(x.Name)) ? x : addressesOnly(x)));
  if (listPath === "/volumes") return { ...data, Volumes: (data.Volumes ?? []).filter((v) => ours(String(v.Name))) };
  return data.filter((x) => ours(String(listPath === "/networks" ? x.Name : x.Names?.[0])));
}

/** The most the gate reads of an Engine answer while it looks for the end of its header block. */
const ENGINE_HEAD_LIMIT = 65536;

/** The status and the header lines of an Engine answer, once its header block is complete in `buf`; null before that. */
function parseAnswerHead(buf) {
  const end = buf.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const head = buf.subarray(0, end).toString("latin1").split("\r\n");
  return { status: Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(head[0])?.[1] ?? 0), lines: head, bodyStart: end + 4 };
}

/** Where the body of an answer ends in `buf`: the index after it, -1 while it is incomplete, Infinity when it runs to the close. */
function answerBodyEnd(buf, { status, lines: head, bodyStart }) {
  if (status < 200 || status === 204 || status === 304) return bodyStart;
  const field = (name) => head.slice(1).find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
  if (/chunked/i.test(field("transfer-encoding") ?? "")) {
    let at = bodyStart;
    for (;;) {
      const eol = buf.indexOf("\r\n", at);
      if (eol < 0) return -1;
      const size = Number.parseInt(buf.subarray(at, eol).toString("latin1").split(";")[0], 16);
      if (Number.isNaN(size)) return Infinity;
      if (size > 0) {
        at = eol + 2 + size + 2;
        if (buf.length < at) return -1;
        continue;
      }
      // The last chunk: trailer lines, then an empty line.
      for (let line = eol + 2; ; ) {
        const next = buf.indexOf("\r\n", line);
        if (next < 0) return -1;
        if (next === line) return next + 2;
        line = next + 2;
      }
    }
  }
  const length = field("content-length");
  if (length === undefined || !/^\d+$/.test(length)) return Infinity;
  return buf.length >= bodyStart + Number(length) ? bodyStart + Number(length) : -1;
}

/** A refusal as the client gets it: its own header and body, marked `Connection: close` so that no socket is kept for another request. */
function closingAnswer(buf, { lines: head, bodyStart }) {
  const kept = head.filter((l, i) => i === 0 || !/^(connection|keep-alive|proxy-connection):/i.test(l));
  return Buffer.concat([Buffer.from(`${kept.join("\r\n")}\r\nConnection: close\r\n\r\n`, "latin1"), buf.subarray(bodyStart)]);
}

/**
 * The raw stream of an exec: only POST /exec/<an exec the gate saw created>/start, piped both ways, half-close kept, once
 * the Engine has answered 101. Any other answer (an exec of a container that just stopped is 404 or 409) is relayed whole,
 * then the client socket ends and the Engine's is destroyed: the executor's client keeps a socket after an ordinary answer
 * and would send its next request on it, past judge().
 */
function onUpgrade(req, socket, head) {
  const m = req.method === "POST" ? pathOf(req.url ?? "/").match(/^\/exec\/([0-9a-f]+)\/start$/) : null;
  if (m === null || !ownExecs.has(m[1])) {
    gateLog.push(`${req.method} ${req.url} -> deny`);
    gateDenied.push(`${req.method} ${req.url}: a raw stream that is not an own exec`);
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${String(DENIED.length)}\r\nConnection: close\r\n\r\n${DENIED}`);
    return;
  }
  gateLog.push(`${req.method} ${req.url} -> upgrade`);
  const up = net.connect({ path: DOCKER_SOCK, allowHalfOpen: true });
  const pair = [socket, up];
  streams.add(pair);
  const drop = () => {
    streams.delete(pair);
    socket.destroy();
    up.destroy();
  };
  socket.on("error", drop);
  up.on("error", drop);
  socket.on("close", drop); // the client is gone: nothing more can reach it
  // What the Engine has sent until its answer is known; `refusal` is the head of an answer that is not a 101.
  let answer = Buffer.alloc(0);
  let refusal = null;
  let relayed = false;
  let streaming = false;
  const relay = (bytes) => {
    if (relayed) return;
    relayed = true;
    socket.unpipe(up);
    socket.end(closingAnswer(bytes, refusal));
    up.destroy();
  };
  const onAnswer = (chunk) => {
    answer = Buffer.concat([answer, chunk]);
    if (refusal === null) {
      const parsed = parseAnswerHead(answer);
      if (parsed === null) {
        if (answer.length > ENGINE_HEAD_LIMIT) drop();
        return;
      }
      if (parsed.status === 101) {
        up.off("data", onAnswer);
        streaming = true;
        socket.write(answer);
        up.pipe(socket);
        return;
      }
      if (parsed.status === 0) {
        refusedStarts += 1;
        gateLog.push(`${req.method} ${req.url} -> upgrade refused unreadable`);
        drop();
        return;
      }
      refusal = parsed;
      refusedStarts += 1;
      gateLog.push(`${req.method} ${req.url} -> upgrade refused ${String(parsed.status)}`);
      socket.unpipe(up); // the client sends nothing more to the Engine
    }
    const end = answerBodyEnd(answer, refusal);
    if (end !== -1 && end !== Infinity) relay(answer.subarray(0, end));
  };
  up.on("data", onAnswer);
  up.on("close", () => socket.end()); // the Engine is done: let the client read what is left
  // Its end before a stream began: a refusal whose body runs to the close is complete now; no answer at all is cut off.
  up.on("end", () => {
    if (refusal !== null) relay(answer);
    else if (!streaming) drop();
  });
  let headerText = `${req.method} ${req.url} HTTP/1.1\r\n`;
  for (let i = 0; i < req.rawHeaders.length; i += 2) headerText += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
  up.write(`${headerText}\r\n`);
  if (head.length > 0) up.write(head);
  // Node gives the body of a request that asks for a stream to the request object, not to the socket: it goes to the
  // Engine first, and only then what the client sends on the stream.
  if (head.length >= Number(req.headers["content-length"] ?? 0)) {
    socket.pipe(up);
    return;
  }
  req.on("data", (c) => up.write(c));
  req.on("end", () => {
    if (refusal === null) socket.pipe(up);
  });
  req.on("error", drop);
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
      if (verdict.kind === "deny") {
        gateDenied.push(`${req.method} ${req.url}: ${verdict.why}`);
        res.writeHead(403, { "content-type": "application/json" });
        res.end(DENIED);
        return;
      }
      const out = Buffer.from(bodyText);
      const headers = { ...req.headers, host: "docker" };
      delete headers["transfer-encoding"];
      if (out.length > 0 || req.method === "POST") headers["content-length"] = String(out.length);
      const up = http.request({ socketPath: DOCKER_SOCK, method: req.method, path: req.url, headers }, (ures) => {
        const parts = [];
        ures.on("data", (c) => parts.push(c));
        ures.on("end", () => {
          let body = Buffer.concat(parts);
          if (verdict.register && ures.statusCode === 201) {
            const id = JSON.parse(body.toString("utf8")).Id;
            ownIds.add(id);
            if (verdict.helper) helperIds.add(id);
          }
          if (verdict.registerExec && ures.statusCode === 201) ownExecs.add(JSON.parse(body.toString("utf8")).Id);
          if (verdict.filterList && ures.statusCode === 200) {
            const kept = ownOnly(verdict.filterList, body.toString("utf8"), verdict.addresses === true);
            // The ids of this run's containers in a list: the executor removes a helper it found by label by its id.
            if (verdict.filterList === "/containers/json") for (const c of kept) if (typeof c.Id === "string") ownIds.add(c.Id);
            body = Buffer.from(JSON.stringify(kept));
          }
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
      up.end(out);
    });
  });
  gateServer.on("upgrade", onUpgrade);
  return new Promise((resolve, reject) => {
    gateServer.once("error", reject);
    gateServer.listen(socketPath, resolve);
  });
}
/** One request through the gate (the script's own changes, its probes and the self-test). */
function viaGate(method, urlPath, payload, ms = 90_000) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(payload === undefined ? "" : JSON.stringify(payload));
    const headers = { "content-type": "application/json", "content-length": String(data.length) };
    const req = http.request({ socketPath: gateSocket, method, path: urlPath, headers }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString("utf8") }));
    });
    req.setTimeout(ms, () => req.destroy(new Error(`the gate did not answer within ${String(ms / 1000)} s`)));
    req.on("error", reject);
    req.end(data);
  });
}
/** One request for a raw stream through the gate (the self-test): the status, and whether a stream was given. */
function streamViaGate(urlPath) {
  return new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json", "content-length": "2", connection: "Upgrade", upgrade: "tcp" };
    const req = http.request({ socketPath: gateSocket, method: "POST", path: urlPath, headers });
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode, stream: false });
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, stream: true });
    });
    req.on("error", reject);
    req.end("{}");
  });
}

// ---- the probes: one-shot containers of this run (the seed image, this run's volume at /files, a fixed script) ----
const OWNER_SCRIPT = "stat -c '%u:%g' /files";
const TREE_SCRIPT = "find /files -exec stat -c '%u:%g|%F|%s|%n' {} \\;";
const SUMS_SCRIPT = "find /files -type f -exec sha256sum {} \\;";
/** The links of the path-safety step: out of the volume by an absolute path, by a relative one, and a plain file. */
const PLANT_SCRIPT = "ln -s /etc /files/etc && ln -s /tmp /files/tmp && ln -s ../etc /files/rel && echo plain > /files/plain.txt";
let probeCount = 0;
/** Runs one fixed script in a one-shot container of this run as `user`; returns its status and its output (never printed). */
async function probe(script, { user, rw = false }) {
  PROBES.set(script, rw);
  probeCount += 1;
  const name = `${runPrefix}_probe_${String(probeCount)}`;
  const body = {
    Image: SEED_IMAGE,
    Entrypoint: ["/bin/sh", "-c"],
    Cmd: [script],
    User: user,
    WorkingDir: "/",
    Env: [],
    Tty: true,
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      // The seed image declares a folder as a VOLUME: a tmpfs there, so the probe gets no hidden volume.
      ...(Object.keys(folderTmpfs(SEED_IMAGE)).length > 0 ? { Tmpfs: folderTmpfs(SEED_IMAGE) } : {}),
      PidsLimit: 64,
      Memory: 134_217_728,
      MemorySwap: 134_217_728,
      Binds: [`${VOLUME}:${FILES_ROOT}:${rw ? "rw" : "ro"},nocopy`],
    },
  };
  let id = null;
  try {
    const made = await viaGate("POST", `/v1.45/containers/create?name=${name}`, body);
    assert(made.status === 201, "a probe container is created", `HTTP ${String(made.status)}`);
    id = JSON.parse(made.body).Id;
    const started = await viaGate("POST", `/v1.45/containers/${id}/start`);
    assert(started.status === 204, "a probe container starts", `HTTP ${String(started.status)}`);
    const waited = await viaGate("POST", `/v1.45/containers/${id}/wait`, undefined, 60_000);
    assert(waited.status === 200, "a probe container ends", `HTTP ${String(waited.status)}`);
    const logs = await viaGate("GET", `/v1.45/containers/${id}/logs?stdout=1&stderr=1`);
    await inspectOf(name).catch(() => undefined); // a hidden volume of the probe, if it got one, is recorded by its name
    return { code: JSON.parse(waited.body).StatusCode, out: logs.body };
  } finally {
    if (id !== null) await viaGate("DELETE", `/v1.45/containers/${id}?force=true&v=true`).catch(() => undefined);
  }
}
const outLines = (out) => out.split(/\r?\n/).filter(Boolean);
/** What is in the volume, as the observer sees it: path (under /files) -> owner, kind, size. */
async function treeOf(user) {
  const { out } = await probe(TREE_SCRIPT, { user });
  const tree = new Map();
  for (const line of outLines(out)) {
    const [owner, kind, size, ...name] = line.split("|");
    const at = name.join("|");
    if (!at.startsWith(FILES_ROOT) || size === undefined) continue;
    const k = kind.startsWith("regular") ? "file" : kind === "directory" ? "dir" : kind === "symbolic link" ? "link" : "other";
    tree.set(at.slice(FILES_ROOT.length), { owner, kind: k, size: Number(size) });
  }
  return tree;
}
/** The SHA-256 of every regular file in the volume, as the observer computes it: path (under /files) -> hex. */
async function sumsOf(user) {
  const { out } = await probe(SUMS_SCRIPT, { user });
  const sums = new Map();
  for (const line of outLines(out)) {
    const m = /^([0-9a-f]{64})\s+(\/files.*)$/.exec(line);
    if (m !== null) sums.set(m[2].slice(FILES_ROOT.length), m[1]);
  }
  return sums;
}

// ---- cleanup ----
let adapter = null;
let cleanupPromise = null;
/** The hidden volumes the cleanup found still there after their containers were gone. */
const leakedVolumes = [];
function cleanup() {
  cleanupPromise ??= (async () => {
    if (adapter) {
      for (const [stackId, organizationId] of OWNER) {
        await adapter
          .removeAppStack({ stackId, organizationId, removeVolumes: true })
          .catch((err) => console.log(`INFO cleanup ${stackId}: ${wordOf(err)}`));
      }
      for (const [kind, list] of [
        ["containers", ["ps", "-a", ...OURS_FILTER, "--format", "{{.Names}}"]],
        ["networks", ["network", "ls", ...OURS_FILTER, "--format", "{{.Name}}"]],
        ["volumes", ["volume", "ls", ...OURS_FILTER, "--format", "{{.Name}}"]],
      ]) {
        for (const name of (await lines(list).catch(() => [])).filter(ours)) {
          const r = await viaGate("DELETE", `/v1.45/${kind}/${encodeURIComponent(name)}${kind === "containers" ? "?force=true&v=true" : ""}`).catch(
            (err) => ({ status: 0, body: String(err.message) }),
          );
          if (r.status !== 204 && r.status !== 404) console.log(`INFO cleanup ${name}: ${String(r.status)} ${r.body.slice(0, 120)}`);
        }
      }
      // The hidden volumes seen on this run's containers, by exact name. Each should be gone with its container
      // (`v=true`): one that is still there is a leak, removed here and reported by `nothing-left`.
      for (const name of anonymousVolumes) {
        const r = await viaGate("DELETE", `/v1.45/volumes/${encodeURIComponent(name)}`).catch((err) => ({ status: 0, body: String(err.message) }));
        if (r.status === 204) leakedVolumes.push(name);
        else if (r.status !== 404) console.log(`INFO cleanup volume ${name.slice(0, 12)}: ${String(r.status)} ${r.body.slice(0, 120)}`);
      }
    }
    for (const [client, engine] of [...streams]) {
      client.destroy();
      engine.destroy();
    }
    if (gateServer) {
      gateServer.closeAllConnections?.();
      await new Promise((resolve) => gateServer.close(() => resolve()));
    }
    for (const dir of [tmpDir, secretsRoot]) {
      if (dir) await rm(dir, { recursive: true, force: true }).catch((err) => console.log(`INFO cleanup ${dir}: ${err.message}`));
    }
  })();
  return cleanupPromise;
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => void cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143)));
}

async function main() {
  let engineVersion;
  try {
    engineVersion = (await docker(["version", "--format", "{{.Server.Version}}"])).trim();
  } catch (err) {
    console.log(`SKIP accept-app-files: no Docker Engine (${err.message}); nothing was created`);
    process.exit(1);
  }
  let passed = 0;
  let total = 0;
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
  gateSocket = path.join(tmpDir, "docker-gate.sock");
  const unused = (x) => `${runPrefix}_${x}_unused`;
  const adapterOptions = {
    dockerSocketPath: gateSocket,
    secretsRootDir: secretsRoot,
    ingressRootDir: path.join(tmpDir, "ingress"),
    ingressHttpPort: 16780,
    ingressHttpsPort: 16743,
    ingressProxyContainerName: `${runPrefix}_proxy`,
    ingressNetworkName: `${runPrefix}_ingress`,
    traefikImage: "traefik:v3.7",
    acmeDnsSecretDir: path.join(tmpDir, "acme-dns"),
    siteMailDir: path.join(tmpDir, "mail"),
    sitePhpDir: path.join(tmpDir, "php"),
    siteFilesDir: path.join(tmpDir, "files"),
    sftpStateDir: path.join(tmpDir, "sftp"),
    phpMyAdminConfigDir: path.join(tmpDir, "pma"),
    backupWorkDir: path.join(tmpDir, "backup"),
    sharedDbDataDir: path.join(tmpDir, "db"),
    sharedDbRootKeyFile: path.join(tmpDir, "db-root.key"),
    sharedDbContainerName: unused("shared_db"),
    sharedDbNetworkName: unused("shared_db"),
  };
  const status = (stackId) => adapter.getAppStackStatus({ stackId, organizationId: OWNER.get(stackId) });
  const healthOf = (s, key) => s.components.find((c) => c.componentKey === key)?.health;
  const waitHealthy = (stackId, keys, ms = 60_000) =>
    until(`${keys.join(",")} of ${stackId} healthy`, ms, async () => {
      const s = await status(stackId);
      return keys.every((k) => healthOf(s, k) === "healthy") ? s : null;
    });
  const startReq = (plan, componentKey) => ({ plan, componentKey, secretFileContents: [] });
  /** The API's deploy: check each image, prepare, create, start in plan order (dependencies healthy first). */
  const deploy = async (plan) => {
    const pulls = [];
    for (const image of new Set(plan.components.map((c) => c.image))) pulls.push(await adapter.pullAppStackImage({ plan, image }));
    const prepare = await adapter.prepareAppStack({ plan });
    await adapter.createAppStackComponents({ plan });
    for (const c of plan.components) {
      if (c.dependsOn.length > 0) await waitHealthy(plan.stackId, c.dependsOn);
      await adapter.startAppStackComponent(startReq(plan, c.key));
    }
    await waitHealthy(plan.stackId, plan.components.map((c) => c.key));
    return { pulls, prepare };
  };
  const gone = async (stackId, what) => {
    const left = ownNames(await snapshot(), stackId);
    assert(same(left, NONE), `${what}: no object of ${stackId} is left`, JSON.stringify(left));
  };
  /** The exec requests (create, state, stream) the gate saw since a mark. */
  const execRequests = (from) => gateLog.slice(from).filter((l) => /\/exec(\/|\?| )/.test(`${l.split(" ")[1]} `));

  // ---- the product, called as the API calls it ----
  /** One file operation on the volume of the application. Not async: the engine counts it before its first await. */
  const files = (req, a = adapter) => a.appStackFiles({ stackId: A, organizationId: ORG, volumeKey: KEY, ...req });
  const list = async (p = "") => (await files({ op: "list", path: p })).entries;
  const entryOf = (entries, name) => entries.find((e) => e.name === name);
  const uploadId = () => `u${randomBytes(12).toString("hex")}`;
  /** Uploads `data` in chunks of the largest size; returns how many chunks it took. */
  async function upload(p, data) {
    const id = uploadId();
    let offset = 0;
    let chunks = 0;
    do {
      const part = data.subarray(offset, offset + CHUNK);
      const end = offset + part.length >= data.length;
      const r = await files({ op: "write", path: p, uploadId: id, offset, dataBase64: part.toString("base64"), final: end, overwrite: false });
      assert(r.received === offset + part.length, `chunk ${String(chunks + 1)} of an upload is received whole`, `received ${String(r.received)} of ${String(offset + part.length)}`);
      offset += part.length;
      chunks += 1;
    } while (offset < data.length);
    return chunks;
  }
  /** Downloads a file in chunks until the product says it is at its end. */
  async function download(p) {
    const parts = [];
    let offset = 0;
    for (let i = 0; i < 64; i += 1) {
      const r = await files({ op: "read", path: p, offset, length: CHUNK });
      const buf = Buffer.from(r.dataBase64, "base64");
      parts.push(buf);
      offset += buf.length;
      if (r.eof) return { data: Buffer.concat(parts), chunks: i + 1 };
      assert(buf.length > 0, "a download chunk that is not the last one holds bytes", "0 bytes");
    }
    throw new StepAssertionError("a download ends within 64 chunks / it did not");
  }
  const stopApp = async () => {
    await adapter.stopAppStack({ stackId: A, organizationId: ORG, order: planA.components.map((c) => c.key) });
    for (const c of planA.components) assert(!(await isRunning(c.key)), `${c.key} is stopped`, "running");
  };

  let S0 = null;
  /** Where the self-test's own requests end in the gate's log. */
  let afterSelfTest = 0;
  let planA = null;
  /** The uid:gid of the volume's top folder, as the program answered it (learned from the user of its execs). */
  let ownerUser = null;
  /** The content that must never reach this process's output. */
  const SMALL = Buffer.from(`note ${hex} of the files check\n`.repeat(80));
  const BIG = randomBytes(2 * CHUNK + 12_345);
  const VICTIM = `victim-${randomBytes(8).toString("hex")}`;
  const VICTIM_FILE = `victim_${hex}`;

  try {
    await startGate(gateSocket);
    adapter = new DockerEngineSocketAdapter(adapterOptions);
    // What each image declares as a VOLUME, read by the docker CLI: the product reads the same from the Engine for the helper.
    for (const image of IMAGES) declared.set(image, await declaredFolders(image));
    const gateOk = await step("gate-self-test", async () => {
      // Real names of this machine, used only as judge() inputs: no request about them is ever sent.
      const foreignName = (await lines(["ps", "-a", "--format", "{{.Names}}"])).find((n) => n.startsWith("hp_")) ?? `hp_selftest_${hex}`;
      const foreignId = (await lines(["ps", "-aq", "--no-trunc"]))[0] ?? "f".repeat(64);
      const foreignNet = (await lines(["network", "ls", "--format", "{{.Name}}"])).find((n) => n.startsWith("hp_")) ?? "bridge";
      const foreignVol = (await lines(["volume", "ls", "--format", "{{.Name}}"]))[0] ?? `selftest_${hex}`;
      const foreignHelper = `hp_appfiles_stk_selftest_${hex}_x_${KEY}`;
      const ownNet = appStackInternalNetworkName(A);
      const storage = cName(A, "storage");
      const noExec = "e".repeat(64);
      const hardened = { Image: SEED_IMAGE, HostConfig: { CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], ReadonlyRootfs: true, NetworkMode: ownNet } };
      const createWith = (hostConfig, extra = {}) => JSON.stringify({ ...hardened, ...extra, HostConfig: { ...hardened.HostConfig, ...hostConfig } });
      const netBody = (name, role, extra = {}) => JSON.stringify({ Name: name, Driver: "bridge", Internal: true, Labels: { [ROLE_LABEL]: role }, ...extra });
      const execIn = (ref) => `/v1.45/containers/${ref}/exec`;
      const createNamed = (name) => `/v1.45/containers/create?name=${name}`;
      // The helper body: the product's own, and variants of it that each break one rule.
      const goodHelper = () =>
        JSON.parse(JSON.stringify(buildAppStackFilesHelperPayload({ image: HELPER_IMAGE, stackId: A, volumeKey: KEY, imageFolders: Object.keys(folderTmpfs(HELPER_IMAGE)) })));
      const helperHost = (over) => {
        const b = goodHelper();
        Object.assign(b.HostConfig, over);
        return JSON.stringify(b);
      };
      const helperTop = (over) => JSON.stringify({ ...goodHelper(), ...over });
      const helperLabels = (over) => {
        const b = goodHelper();
        Object.assign(b.Labels, over);
        return JSON.stringify(b);
      };
      const goodBind = `${VOLUME}:${FILES_ROOT}:rw,nocopy`;
      // The exec body: the product's, and variants of it that each break one rule.
      const program = ["php", ...PHP_FLAGS, "-r", FILES_PROGRAM];
      const execBody = (over = {}, cmd = ["timeout", "-s", "KILL", "43", ...program]) =>
        JSON.stringify({ Cmd: cmd, User: "999:1000", WorkingDir: "/tmp", Env: [], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, ...over });
      const { User: _user, ...noUser } = JSON.parse(execBody());
      // The probe body: a registered script on this run's volume, and variants of it.
      const probeScript = "echo selftest";
      PROBES.set(probeScript, false);
      const probeBody = (over = {}, host = {}) =>
        JSON.stringify({
          Image: SEED_IMAGE,
          Entrypoint: ["/bin/sh", "-c"],
          Cmd: [probeScript],
          User: "999:1000",
          WorkingDir: "/",
          Env: [],
          Tty: true,
          NetworkDisabled: true,
          HostConfig: {
            NetworkMode: "none",
            ReadonlyRootfs: true,
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            ...(Object.keys(folderTmpfs(SEED_IMAGE)).length > 0 ? { Tmpfs: folderTmpfs(SEED_IMAGE) } : {}),
            Binds: [`${VOLUME}:${FILES_ROOT}:ro,nocopy`],
            ...host,
          },
          ...over,
        });
      const probeName = `${runPrefix}_probe_0`;
      const [repo, digest] = SEED_IMAGE.split("@");
      const [helperRepo, helperTag] = HELPER_IMAGE.split(":");
      const cases = [
        ["GET", `/v1.45/containers/${foreignName}/json`, ""],
        ["GET", `/v1.45/containers/${foreignId}/json`, ""],
        ["GET", `/v1.45/containers/${foreignId}/logs?stdout=1`, ""],
        ["POST", `/v1.45/containers/${foreignId}/restart?t=10`, ""],
        ["POST", `/v1.45/containers/${foreignId}/wait`, ""],
        ["DELETE", `/v1.45/containers/${foreignId}?force=true&v=true`, ""],
        ["GET", `/v1.45/containers/${foreignHelper}/json`, ""],
        ["DELETE", `/v1.45/containers/${foreignHelper}?force=true&v=true`, ""],
        ["GET", `/v1.45/networks/${foreignNet}`, ""],
        ["DELETE", `/v1.45/networks/${foreignNet}`, ""],
        ["GET", `/v1.45/volumes/${foreignVol}`, ""],
        ["DELETE", `/v1.45/volumes/${foreignVol}`, ""],
        ["DELETE", `/v1.45/volumes/${VOLUME}?force=true`, ""],
        ["POST", `/v1.45/networks/${ownNet}/connect`, JSON.stringify({ Container: storage })],
        ["POST", `/v1.45/networks/${ownNet}/connect`, JSON.stringify({ Container: HELPER })],
        ["POST", `/v1.45/networks/${ownNet}/connect`, JSON.stringify({ Container: foreignName })],
        ["POST", `/v1.45/networks/${foreignNet}/connect`, JSON.stringify({ Container: HELPER })],
        ["POST", `/v1.45/networks/${ownNet}/disconnect`, JSON.stringify({ Container: storage })],
        // no pull of any image, the two this script uses included
        ["POST", `/v1.45/images/create?fromImage=${encodeURIComponent(repo)}&tag=${digest}`, ""],
        ["POST", `/v1.45/images/create?fromImage=${encodeURIComponent(repo)}&tag=9.2.0-alpine3.24`, ""],
        ["POST", `/v1.45/images/create?fromImage=${encodeURIComponent(helperRepo)}&tag=${helperTag}`, ""],
        ["POST", `/v1.45/images/create?fromImage=${encodeURIComponent(HELPER_IMAGE)}`, ""],
        ["POST", "/v1.45/images/create?fromImage=traefik&tag=v3.7", ""],
        ["GET", "/v1.45/images/alpine:3/json", ""],
        ["POST", "/v1.45/containers/prune", ""],
        ["POST", "/v1.45/volumes/prune", ""],
        ["GET", "/v1.45/system/df", ""],
        ["POST", "/v1.45/build", ""],
        ["PUT", `/v1.45/containers/${HELPER}/archive?path=/tmp`, ""],
        ["GET", `/v1.45/containers/${HELPER}/archive?path=/files`, ""],
        // an exec: not in a foreign container, not in a component, only the product's program, nothing else
        ["POST", execIn(foreignName), execBody()],
        ["POST", execIn(foreignId), execBody()],
        ["POST", execIn(foreignHelper), execBody()],
        ["POST", execIn(storage), execBody()],
        ["POST", execIn(HELPER), JSON.stringify({ Cmd: ["true"] })],
        ["POST", execIn(HELPER), JSON.stringify(noUser)],
        ["POST", execIn(HELPER), execBody({ User: "root" })],
        ["POST", execIn(HELPER), execBody({ User: "0" })],
        ["POST", execIn(HELPER), execBody({ WorkingDir: "/" })],
        ["POST", execIn(HELPER), execBody({ WorkingDir: "/files" })],
        ["POST", execIn(HELPER), execBody({ Env: ["X=1"] })],
        ["POST", execIn(HELPER), execBody({ Tty: true })],
        ["POST", execIn(HELPER), execBody({ Privileged: true })],
        ["POST", execIn(HELPER), execBody({ DetachKeys: "ctrl-c" })],
        ["POST", execIn(HELPER), execBody({ AttachStdin: false })],
        ["POST", execIn(HELPER), execBody({}, ["sh", "-c", "id"])],
        ["POST", execIn(HELPER), execBody({}, ["php", ...PHP_FLAGS, "-r", FILES_PROGRAM])],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "KILL", "43", "php", ...PHP_FLAGS, "-d", "disable_functions=", "-r", FILES_PROGRAM])],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "KILL", "43", "php", ...PHP_FLAGS, "-r", `${FILES_PROGRAM}; system('id');`])],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "KILL", "43", "php", ...PHP_FLAGS, "-r", "system('id');"])],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "KILL", "x", ...program])],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "TERM", "43", ...program])],
        ["GET", `/v1.45/exec/${noExec}/json`, ""],
        ["POST", `/v1.45/exec/${noExec}/start`, '{"Detach":false,"Tty":false}'],
        ["POST", `/v1.45/exec/${noExec}/resize?h=50&w=200`, ""],
        // the files helper: one bind, no capability, no network, no stack label, no user
        ["POST", createNamed(foreignHelper), helperHost({})],
        ["POST", createNamed(`${HELPER}_x`), helperHost({})],
        ["POST", createNamed(HELPER), helperHost({ Binds: [goodBind, "/:/host"] })],
        ["POST", createNamed(HELPER), helperHost({ Binds: [goodBind, `${VOLUME}:/other:rw`] })],
        ["POST", createNamed(HELPER), helperHost({ Binds: ["/etc:/files:rw"] })],
        ["POST", createNamed(HELPER), helperHost({ Binds: [`${foreignVol}:${FILES_ROOT}:rw`] })],
        ["POST", createNamed(HELPER), helperHost({ Binds: [`${VOLUME}:/data:rw`] })],
        ["POST", createNamed(HELPER), helperHost({ Binds: [] })],
        ["POST", createNamed(HELPER), helperHost({ Mounts: [{ Type: "bind", Source: "/", Target: "/host" }] })],
        ["POST", createNamed(HELPER), helperHost({ Privileged: true })],
        ["POST", createNamed(HELPER), helperHost({ CapAdd: ["SYS_ADMIN"] })],
        ["POST", createNamed(HELPER), helperHost({ CapDrop: [] })],
        ["POST", createNamed(HELPER), helperHost({ SecurityOpt: [] })],
        ["POST", createNamed(HELPER), helperHost({ NetworkMode: "bridge" })],
        ["POST", createNamed(HELPER), helperHost({ NetworkMode: "host" })],
        ["POST", createNamed(HELPER), helperHost({ ReadonlyRootfs: false })],
        ["POST", createNamed(HELPER), helperHost({ PortBindings: { "80/tcp": [{ HostPort: "80" }] } })],
        ["POST", createNamed(HELPER), helperHost({ Devices: [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda" }] })],
        ["POST", createNamed(HELPER), helperHost({ PidMode: "host" })],
        ["POST", createNamed(HELPER), helperHost({ VolumesFrom: [storage] })],
        ["POST", createNamed(HELPER), helperHost({ CgroupParent: "/other" })],
        ["POST", createNamed(HELPER), helperHost({ ExtraHosts: ["x:10.0.0.1"] })],
        // memory-only folders: /tmp and the image's own, nothing else, and never a top-level Volumes (a hidden volume)
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: { ...goodHelper().HostConfig.Tmpfs, "/etc": FOLDER_TMPFS } })],
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: { ...goodHelper().HostConfig.Tmpfs, "/tmp": "rw,size=16m" } })],
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: { ...goodHelper().HostConfig.Tmpfs, "/tmp": "rw,exec,nosuid,nodev,size=16m" } })],
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: { "/files": FOLDER_TMPFS, ...goodHelper().HostConfig.Tmpfs } })],
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: undefined })],
        ["POST", createNamed(HELPER), helperHost({ Tmpfs: ["/tmp"] })],
        ["POST", createNamed(HELPER), helperTop({ Volumes: { "/var/www/html": {} } })],
        ...(Object.keys(folderTmpfs(HELPER_IMAGE)).length > 0 ? [["POST", createNamed(HELPER), helperHost({ Tmpfs: { "/tmp": goodHelper().HostConfig.Tmpfs["/tmp"] } })]] : []),
        ["POST", createNamed(HELPER), helperTop({ User: "0:0" })],
        ["POST", createNamed(HELPER), helperTop({ NetworkDisabled: false })],
        ["POST", createNamed(HELPER), helperTop({ Image: "alpine:3" })],
        ["POST", createNamed(HELPER), helperTop({ Entrypoint: ["sh"] })],
        ["POST", createNamed(HELPER), helperTop({ Env: ["X=1"] })],
        ["POST", createNamed(HELPER), helperTop({ NetworkingConfig: { EndpointsConfig: { [ownNet]: {} } } })],
        ["POST", createNamed(HELPER), helperLabels({ [STACK_LABEL]: A })],
        ["POST", createNamed(HELPER), helperLabels({ [APP_STACK_LABELS.component]: "storage" })],
        ["POST", createNamed(HELPER), helperLabels({ [APP_STACK_FILES_OF_LABEL]: E })],
        // a probe: a registered script, the seed image, this run's volume, the mode the script is registered with
        ["POST", createNamed(foreignHelper), probeBody()],
        ["POST", createNamed(`${runPrefix}_other_1`), probeBody()],
        ["POST", createNamed(probeName), probeBody({ Cmd: ["id"] })],
        ["POST", createNamed(probeName), probeBody({ Cmd: ["echo not-registered"] })],
        ["POST", createNamed(probeName), probeBody({ Entrypoint: ["sh"] })],
        ["POST", createNamed(probeName), probeBody({ Image: "alpine:3" })],
        ["POST", createNamed(probeName), probeBody({ User: undefined })],
        ["POST", createNamed(probeName), probeBody({ NetworkDisabled: false })],
        ["POST", createNamed(probeName), probeBody({}, { Binds: [`${VOLUME}:${FILES_ROOT}:rw,nocopy`] })],
        ["POST", createNamed(probeName), probeBody({}, { Binds: [`${VOLUME}:${FILES_ROOT}:ro,nocopy`, "/:/host:ro"] })],
        ["POST", createNamed(probeName), probeBody({}, { Binds: [`${foreignVol}:${FILES_ROOT}:ro`] })],
        ["POST", createNamed(probeName), probeBody({}, { Binds: ["/etc:/files:ro"] })],
        ["POST", createNamed(probeName), probeBody({}, { CapDrop: [] })],
        ["POST", createNamed(probeName), probeBody({}, { CapAdd: ["NET_ADMIN"] })],
        ["POST", createNamed(probeName), probeBody({}, { NetworkMode: "bridge" })],
        ["POST", createNamed(probeName), probeBody({}, { ReadonlyRootfs: false })],
        ["POST", createNamed(probeName), probeBody({}, { Privileged: true })],
        ["POST", createNamed(probeName), probeBody({}, { Tmpfs: { ...folderTmpfs(SEED_IMAGE), "/etc": FOLDER_TMPFS } })],
        ["POST", createNamed(probeName), probeBody({}, { Tmpfs: { ...folderTmpfs(SEED_IMAGE), "/tmp": "rw,exec,size=4m" } })],
        ...(Object.keys(folderTmpfs(SEED_IMAGE)).length > 0 ? [["POST", createNamed(probeName), probeBody({}, { Tmpfs: undefined })]] : []),
        // an application's component keeps its own form
        ["POST", createNamed(foreignName), createWith({})],
        ["POST", createNamed(storage), createWith({ Privileged: true })],
        ["POST", createNamed(storage), createWith({ CapAdd: ["NET_ADMIN"] })],
        ["POST", createNamed(storage), createWith({ Binds: ["/:/host"] })],
        ["POST", createNamed(storage), createWith({ Mounts: [{ Type: "bind", Source: "/", Target: "/host" }] })],
        ["POST", createNamed(storage), createWith({ NetworkMode: "host" })],
        ["POST", createNamed(storage), createWith({ VolumesFrom: [HELPER] })],
        ["POST", createNamed(storage), createWith({ CgroupParent: "/other" })],
        ["POST", createNamed(storage), createWith({ ExtraHosts: ["x:10.0.0.1"] })],
        ["POST", createNamed(storage), createWith({}, { Image: "alpine:3" })],
        ["POST", "/v1.45/networks/create", netBody(appStackEdgeNetworkName(A), "app_edge", { ...PLATFORM_BLOCK, Internal: false })],
        ["POST", "/v1.45/networks/create", netBody(ownNet, "app_edge", PLATFORM_BLOCK)],
        ["POST", "/v1.45/networks/create", netBody(ownNet, "app_internal", { ...PLATFORM_BLOCK, Internal: false })],
        ["POST", "/v1.45/networks/create", netBody(ownNet, "app_internal", { ...PLATFORM_BLOCK, Options: { "com.docker.network.bridge.name": "x" } })],
        // an application network takes one aligned /27 or /28 block of the platform range, and nothing else (#99)
        ...[undefined, { Config: [{ Subnet: "10.240.0.0/28" }] }, { Config: [{ Subnet: "172.16.0.0/24" }] }, { Config: [{ Subnet: "172.16.0.8/28" }] }, { Config: [{ Subnet: "172.16.0.0/28", Gateway: "172.16.0.1" }] }, { Driver: "default", Config: [{ Subnet: "172.16.0.0/28" }] }].map(
          (IPAM) => ["POST", "/v1.45/networks/create", netBody(ownNet, "app_internal", { IPAM })],
        ),
        ["POST", "/v1.45/networks/create", netBody(ownNet, "site_internal", PLATFORM_BLOCK)],
        // the platform networks stay on the pools of Docker
        ["POST", "/v1.45/networks/create", netBody(`${runPrefix}_ingress`, "ingress_public", PLATFORM_BLOCK)],
        ["POST", "/v1.45/volumes/create", JSON.stringify({ Name: VOLUME, Driver: "local", DriverOpts: { type: "none" } })],
        ["POST", "/v1.45/volumes/create", JSON.stringify({ Name: foreignVol })],
      ];
      // A failure names a case by its number and shows only this run's names: a real name of this machine never reaches the output.
      const SAYS = new Set(["containers", "networks", "volumes", "exec", "images", "create", "json", "logs", "start", "stop", "restart", "kill", "wait", "connect", "disconnect", "archive", "prune", "system", "df", "build", "resize", "_ping", "version", "info"]);
      const shown = ([method, url], at) =>
        `#${String(at)} ${method} ${url.split("?")[0].split("/").map((seg) => (seg === "" || SAYS.has(seg) || /^v\d+(\.\d+)?$/.test(seg) || ours(seg) ? seg : "<name>")).join("/").slice(0, 90)}`;
      const allowed = cases.flatMap((c, at) => (judge(...c).kind !== "deny" ? [shown(c, at)] : []));
      assert(allowed.length === 0, "judge() denies every foreign or unsafe request", allowed.join(" | "));
      const labelList = (labels) => `/v1.45/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: labels }))}`;
      const needed = [
        ["POST", createNamed(HELPER), JSON.stringify(goodHelper())],
        ["POST", createNamed(probeName), probeBody()],
        ["POST", createNamed(probeName), probeBody({ Cmd: [probeScript], User: NOBODY })],
        ["POST", execIn(HELPER), execBody({ User: NOBODY }, ["timeout", "-s", "KILL", "13", ...program])],
        ["POST", execIn(HELPER), execBody()],
        ["POST", execIn(HELPER), execBody({}, ["timeout", "-s", "KILL", "88", ...program])],
        ["GET", `/v1.45/volumes/${VOLUME}`, ""],
        ["GET", `/v1.45/images/${encodeURIComponent(HELPER_IMAGE)}/json`, ""],
        ["GET", `/v1.45/images/${encodeURIComponent(SEED_IMAGE)}/json`, ""],
        ["GET", `/v1.45/containers/${HELPER}/json`, ""],
        ["POST", `/v1.45/containers/${HELPER}/start`, ""],
        ["DELETE", `/v1.45/containers/${HELPER}?force=true&v=true`, ""],
        ["GET", labelList([`${ROLE_KEY}=${APP_STACK_FILES_ROLE}`]), ""],
        ["GET", labelList([`${ROLE_KEY}=${APP_STACK_FILES_ROLE}`, `${APP_STACK_FILES_OF_LABEL}=${A}`]), ""],
        ["POST", "/v1.45/networks/create", netBody(ownNet, "app_internal", PLATFORM_BLOCK)],
        ["POST", createNamed(storage), createWith({})],
        ["POST", "/v1.45/volumes/create", JSON.stringify({ Name: VOLUME, Driver: "local" })],
      ];
      // The product's exec and its probes are judged for real: the forms it sends are the ones that pass.
      const refused = needed.flatMap((c, at) => (judge(...c).kind !== "forward" ? [shown(c, at)] : []));
      assert(refused.length === 0, "judge() forwards what the product needs", refused.join(" | "));
      // A hidden volume of a container of this run is removable by its exact name, plain, and no other volume is.
      const hidden = "d".repeat(64);
      const hiddenOf = (query = "") => judge("DELETE", `/v1.45/volumes/${hidden}${query}`, "").kind;
      const unseen = hiddenOf();
      const noted = noteAnonymous({ Mounts: [{ Type: "volume", Name: VOLUME }, { Type: "volume", Name: hidden }, { Type: "tmpfs", Destination: "/tmp" }, { Type: "bind", Source: "/x" }] });
      const seen = [hiddenOf(), hiddenOf("?force=true")];
      anonymousVolumes.delete(hidden);
      assert(unseen === "deny" && same(noted, [hidden]) && seen.join() === "forward,deny" && hiddenOf() === "deny", "a hidden volume is removable by its exact name, once seen on a container of this run", `${unseen} ${noted.length} ${seen.join()}`);
      // Through the socket: a read and a stream request about objects that do not exist, harmless even if let through.
      const denied = await viaGate("GET", `/v1.45/containers/hp_selftest_${hex}/json`);
      assert(denied.status === 403 && gateDenied.length === 1, "the socket answers 403 for a foreign name and records the denial", `${denied.status} ${gateDenied.length}`);
      const stream = await streamViaGate(`/v1.45/exec/${noExec}/start`);
      assert(stream.status === 403 && !stream.stream && gateDenied.length === 2, "no raw stream for an exec the gate did not see created", JSON.stringify(stream));
      const ping = await viaGate("GET", "/_ping");
      assert(ping.status === 200 && ping.body === "OK", "the socket forwards an allowed request to the Engine", `${ping.status} ${ping.body}`);
      gateDenied.length = 0; // the expected self-test denials; from here on any denial fails gate-clean
      execSeen.files = 0;
      execUsers.length = 0;
      ownExecs.clear();
      PROBES.delete(probeScript);
      afterSelfTest = gateLog.length;
    });
    if (!gateOk) {
      adapter = null; // nothing was created: cleanup sends nothing through a gate that failed its self-test
      return;
    }

    const ready = await step("preflight", async () => {
      assert(engineVersion.length > 0, "the Docker Engine answers", engineVersion);
      assert(compiled.ok, "the worker-storage seed compiles", JSON.stringify(compiled.issues));
      planA = ApprovedStackPlanSchema.parse(compiled.plan);
      assert(same(planA.components.map((c) => c.key), ["storage", "worker"]), "components [storage, worker]", planA.components.map((c) => c.key).join(","));
      assert(planA.volumes.length === 1 && planA.volumes[0].key === KEY, "one volume", planA.volumes.map((v) => v.key).join(","));
      assert(planA.ingress.length === 0, "no ingress: no edge network will exist", JSON.stringify(planA.ingress));
      for (const [what, image] of [["the seed image", SEED_IMAGE], ["the files helper image", HELPER_IMAGE]]) {
        const local = (await docker(["image", "inspect", "--format", "{{.Id}}", image]).catch(() => "")).trim() !== "";
        assert(local, `${what} ${image} is local (this script never pulls: docker pull it first)`, "not local");
        assert(declared.get(image) !== null, `the folders ${what} declares as a VOLUME can be read`, "unreadable");
      }
      info(`folders declared as a VOLUME: seed image ${JSON.stringify(declared.get(SEED_IMAGE))}, helper image ${JSON.stringify(declared.get(HELPER_IMAGE))}`);
      const stale = (await lines(["ps", "-a", "--format", "{{.Names}}"])).filter(ours);
      assert(stale.length === 0, "no object name contains the run marker", stale.join(","));
      assert(HELPER.includes(marker) && VOLUME.includes(marker), "the helper and the volume carry the run marker", `${HELPER} ${VOLUME}`);
      info(`engine ${engineVersion}, marker ${marker}, application image ${SEED_IMAGE}, helper image ${HELPER_IMAGE}`);
    });
    if (!ready) return;

    await step("snapshot-before", async () => {
      S0 = await snapshot();
      const stale = [...S0.containers, ...S0.networks, ...S0.volumes].filter(ours);
      assert(stale.length === 0, "no object of this run exists yet", stale.join(","));
      info(`S0: ${S0.containers.length} containers, ${S0.networks.length} networks, ${S0.volumes.length} volumes`);
    });

    const deployed = await step("application-deploys-and-stops", async () => {
      const out = await deploy(planA);
      assert(out.pulls.every((p) => p.pulled === false), "the image is local: nothing is pulled", JSON.stringify(out.pulls));
      assert(same(out.prepare.networks, [{ role: "app_internal", created: true }]), "one private network, no edge network", JSON.stringify(out.prepare.networks));
      const S1 = await snapshot();
      assert(same(ownNames(S1), namesOf(planA)), "own delta: exactly 2 containers, 1 network, 1 volume", JSON.stringify(ownNames(S1)));
      const net = await networkOf(appStackInternalNetworkName(A));
      assert(net.Internal === true && net.Labels?.[ROLE_LABEL] === "app_internal", "the network is private and internal", JSON.stringify(net.Labels));
      const pulls = gateLog.slice(afterSelfTest).filter((l) => l.includes("/images/create"));
      const attaches = gateLog.slice(afterSelfTest).filter((l) => /\/networks\/[^/]+\/(connect|disconnect)/.test(l));
      assert(pulls.length === 0 && attaches.length === 0, "no pull and no network attach was asked", [...pulls, ...attaches].join(" | "));
      assert(removedSince(S0, S1).length === 0, "no pre-existing object removed", removedSince(S0, S1).join(","));
      assert((await helperNames()).length === 0 && execRequests(afterSelfTest).length === 0, "no helper and no exec yet", "present");
      await stopApp();
      assert((await helperNames()).length === 0, "stopping the application makes no helper", "present");
    });
    if (!deployed) return;

    await step("refused-while-not-at-rest", async () => {
      const mark = gateLog.length;
      await adapter.startAppStackComponent(startReq(planA, "storage"));
      await waitHealthy(A, ["storage"]);
      const whileRunning = await rejection(files({ op: "list", path: "" }));
      assert(wordOf(whileRunning) === "STACK_BUSY", "a running component refuses the list with STACK_BUSY", wordOf(whileRunning));
      const asRead = await rejection(files({ op: "read", path: "x", offset: 0, length: 1 }));
      assert(wordOf(asRead) === "STACK_BUSY", "and a read the same way", wordOf(asRead));
      assert((await helperNames()).length === 0 && execRequests(mark).length === 0, "the refusal made no helper and no exec", "present");
      await stopApp();
    });

    await step("owner-of-the-top-folder", async () => {
      const mark = execUsers.length;
      const before = gateLog.length;
      assert((await rejection(files({ op: "list", path: "" }))) === null, "the application at rest lists its volume", "refused");
      const used = execUsers.slice(mark);
      assert(used.length >= 2 && used[0] === NOBODY, "the first exec of the new helper runs as nobody (65534:65534): the owner probe", used.join(" "));
      ownerUser = used[1];
      assert(/^\d+:\d+$/.test(ownerUser), "the next exec runs as the owner's uid:gid", ownerUser);
      assert(used.every((u, i) => i === 0 || u === ownerUser), "every exec after the owner probe runs as that owner", used.join(" "));
      const probed = await probe(OWNER_SCRIPT, { user: NOBODY });
      assert(outLines(probed.out)[0] === ownerUser, "the observer reads the same owner from the volume's top folder (stat)", `${probed.code}`);
      const helpers = await helperNames();
      assert(helpers.length === 1 && helpers[0] === HELPER, "one helper, named after the application and the volume", helpers.join(","));
      assert(execRequests(before).length > 0, "the program ran in the helper", "no exec");
      info(`owner ${ownerUser}, ${String(used.length)} execs seen for the first operation`);
    });

    await step("operations", async () => {
      assert(ownerUser !== null, "the owner is known", "unknown");
      const tree0 = await treeOf(ownerUser);
      const failures = [];
      const check = (cond, what) => {
        if (!cond) failures.push(what);
      };
      await files({ op: "mkdir", path: "docs" });
      await files({ op: "mkdir", path: "docs/sub" });
      const small = await upload("docs/small.txt", SMALL);
      const big = await upload("docs/big.bin", BIG);
      check(small === 1, `a small file is one chunk (${String(small)})`);
      check(big === 3, `a file of ${String(BIG.length)} bytes is three chunks (${String(big)})`);
      const inRoot = await list("");
      check(entryOf(inRoot, "docs")?.kind === "dir", "the root lists the new folder");
      const inDocs = await list("docs");
      check(entryOf(inDocs, "small.txt")?.kind === "file" && entryOf(inDocs, "small.txt")?.size === SMALL.length, "the list shows the small file with its size");
      check(entryOf(inDocs, "big.bin")?.kind === "file" && entryOf(inDocs, "big.bin")?.size === BIG.length, "the list shows the big file with its size");
      check(entryOf(inDocs, "sub")?.kind === "dir", "the list shows the folder inside");
      const gotSmall = await download("docs/small.txt");
      const gotBig = await download("docs/big.bin");
      check(gotSmall.chunks === 1 && sha256(gotSmall.data) === sha256(SMALL), "the small file downloads whole, SHA-256 equal");
      check(gotBig.chunks === 3 && sha256(gotBig.data) === sha256(BIG), "the big file downloads in three chunks, SHA-256 equal");
      // The observer (a container of this run that mounts the volume read-only), not the product.
      const tree1 = await treeOf(ownerUser);
      for (const [name, kind] of [["/docs", "dir"], ["/docs/sub", "dir"], ["/docs/small.txt", "file"], ["/docs/big.bin", "file"]]) {
        const seen = tree1.get(name);
        check(seen?.kind === kind, `observer: ${name} is a ${kind}`);
        check(seen?.owner === ownerUser, `observer: ${name} has the top folder's uid:gid`);
      }
      check(tree1.get("/docs/small.txt")?.size === SMALL.length && tree1.get("/docs/big.bin")?.size === BIG.length, "observer: the sizes on disk are the sizes sent");
      const sums1 = await sumsOf(ownerUser);
      check(sums1.get("/docs/small.txt") === sha256(SMALL) && sums1.get("/docs/big.bin") === sha256(BIG), "observer: sha256sum of what is on disk equals what was sent");
      check(![...tree1.keys()].some((k) => k.includes(".htpanel-") && k.endsWith(".part")), "no part file of the upload is left");
      // A move, a rename.
      await files({ op: "move", from: "docs/small.txt", to: "docs/sub/renamed.txt" });
      await files({ op: "move", from: "docs/big.bin", to: "docs/big-renamed.bin" });
      const afterMove = await list("docs");
      check(entryOf(afterMove, "small.txt") === undefined && entryOf(afterMove, "big.bin") === undefined, "the old names are gone");
      check(entryOf(afterMove, "big-renamed.bin")?.size === BIG.length, "the renamed file keeps its size");
      check(entryOf(await list("docs/sub"), "renamed.txt")?.size === SMALL.length, "the moved file is in the folder");
      const movedBack = await download("docs/sub/renamed.txt");
      check(sha256(movedBack.data) === sha256(SMALL), "the moved file keeps its content");
      const tree2 = await treeOf(ownerUser);
      check(tree2.get("/docs/sub/renamed.txt")?.owner === ownerUser && tree2.get("/docs/big-renamed.bin")?.owner === ownerUser, "observer: a moved file keeps the owner");
      // A refusal of an existing name, last: the rest of the step is already told.
      const again = await rejection(files({ op: "mkdir", path: "docs" }));
      check(wordOf(again) === "exists", `a folder that exists is refused with exists (${wordOf(again)})`);
      // A delete, bottom up.
      await files({ op: "delete", paths: ["docs/sub/renamed.txt", "docs/big-renamed.bin"] });
      await files({ op: "delete", paths: ["docs/sub"] });
      await files({ op: "delete", paths: ["docs"] });
      check(entryOf(await list(""), "docs") === undefined, "the folder is deleted");
      const tree3 = await treeOf(ownerUser);
      check(![...tree3.keys()].some((k) => k === "/docs" || k.startsWith("/docs/")), "observer: nothing of the folder is left on disk");
      const before = [...tree0.keys()].filter((k) => !k.includes(".htpanel-")).sort();
      const after = [...tree3.keys()].filter((k) => !k.includes(".htpanel-")).sort();
      check(same(before, after), "the volume holds again what it held before the step");
      assert(failures.length === 0, "every operation does what it says", failures.join(" | "));
    });

    await step("path-safety", async () => {
      assert(ownerUser !== null, "the owner is known", "unknown");
      const failures = [];
      // The contract refuses these before any program runs.
      const bad = [
        ["list ..", { op: "list", path: ".." }],
        ["list ../x", { op: "list", path: "../x" }],
        ["list /etc", { op: "list", path: "/etc" }],
        ["list .", { op: "list", path: "." }],
        ["read ../etc/passwd", { op: "read", path: "../etc/passwd", offset: 0, length: 1 }],
        ["read /etc/passwd", { op: "read", path: "/etc/passwd", offset: 0, length: 1 }],
        ["write ../x", { op: "write", path: "../x", uploadId: uploadId(), offset: 0, dataBase64: "QQ==", final: true, overwrite: false }],
        ["write /x", { op: "write", path: "/x", uploadId: uploadId(), offset: 0, dataBase64: "QQ==", final: true, overwrite: false }],
        ["mkdir /abs", { op: "mkdir", path: "/abs" }],
        ["mkdir a/../b", { op: "mkdir", path: "a/../b" }],
        ["move ../x", { op: "move", from: "../x", to: "y" }],
        ["move to /y", { op: "move", from: "x", to: "/y" }],
        ["delete ../x", { op: "delete", paths: ["../x"] }],
        ["delete /x", { op: "delete", paths: ["/x"] }],
        ["list .htpanel-x", { op: "list", path: ".htpanel-x" }],
        ["write .htpanel-x", { op: "write", path: ".htpanel-x", uploadId: uploadId(), offset: 0, dataBase64: "QQ==", final: true, overwrite: false }],
      ];
      const mark = gateLog.length;
      for (const [label, req] of bad) {
        const word = wordOf(await rejection(files(req)));
        if (word !== "invalid_path") failures.push(`${label}: ${word}`);
      }
      assert(execRequests(mark).length === 0, "no program ran for a path the contract refuses", String(execRequests(mark).length));
      assert(failures.length === 0, "`..`, an absolute path, `.` and .htpanel-* are refused with invalid_path", failures.join(" | "));

      // Planted links: out of the volume by an absolute path (etc, tmp), by a relative one (rel), and a plain file.
      const plant = await probe(PLANT_SCRIPT, { user: ownerUser, rw: true });
      assert(plant.code === 0, "the probe plants the links in the volume as its owner", `status ${String(plant.code)}`);
      await list(""); // the helper is there
      const made = await docker(["exec", "-u", ownerUser, HELPER, "sh", "-c", `printf %s ${VICTIM} > /tmp/${VICTIM_FILE}`]).then(() => true, () => false);
      assert(made, "the observer puts a file of its own in the helper's /tmp, where the links point", "not made");
      const passwd = (await docker(["exec", HELPER, "sha256sum", "/etc/passwd"])).split(/\s+/)[0];
      const planted = await treeOf(ownerUser);
      for (const [name, kind] of [["/etc", "link"], ["/tmp", "link"], ["/rel", "link"], ["/plain.txt", "file"]]) {
        assert(planted.get(name)?.kind === kind, `observer: ${name} is a ${kind} in the volume`, String(planted.get(name)?.kind));
      }
      // Entering, reading through, writing under, moving through and deleting under a link are refused.
      const onePart = (p) => ({ op: "write", path: p, uploadId: uploadId(), offset: 0, dataBase64: Buffer.from("planted").toString("base64"), final: true, overwrite: false });
      const unsafe = [
        ["list etc", { op: "list", path: "etc" }],
        ["list tmp", { op: "list", path: "tmp" }],
        ["list rel", { op: "list", path: "rel" }],
        ["list etc/", { op: "list", path: "etc/" }],
        ["read etc/passwd", { op: "read", path: "etc/passwd", offset: 0, length: 64 }],
        ["read rel/passwd", { op: "read", path: "rel/passwd", offset: 0, length: 64 }],
        ["read tmp/victim", { op: "read", path: `tmp/${VICTIM_FILE}`, offset: 0, length: 64 }],
        ["write tmp/planted", onePart("tmp/planted")],
        ["write tmp/victim", { ...onePart(`tmp/${VICTIM_FILE}`), overwrite: true }],
        ["mkdir tmp/planted_dir", { op: "mkdir", path: "tmp/planted_dir" }],
        ["mkdir etc/planted_dir", { op: "mkdir", path: "etc/planted_dir" }],
        ["delete tmp/victim", { op: "delete", paths: [`tmp/${VICTIM_FILE}`] }],
        ["delete etc/passwd", { op: "delete", paths: ["etc/passwd"] }],
        ["move plain.txt to tmp", { op: "move", from: "plain.txt", to: "tmp/moved.txt" }],
        ["move tmp/victim out", { op: "move", from: `tmp/${VICTIM_FILE}`, to: "moved2.txt" }],
      ];
      const notProtected = [];
      for (const [label, req] of unsafe) {
        const word = wordOf(await rejection(files(req)));
        if (word !== "protected") notProtected.push(`${label}: ${word}`);
      }
      assert(notProtected.length === 0, "entering, reading through, writing under, moving through and deleting under a link out of the volume are refused with protected", notProtected.join(" | "));
      // Nothing outside changed: the observer reads the helper itself.
      const inTmp = (await docker(["exec", HELPER, "ls", "-A", "/tmp"])).split("\n").filter(Boolean);
      assert(inTmp.includes(VICTIM_FILE), "the file the links point at is still there", `${String(inTmp.length)} entries`);
      assert(!inTmp.some((n) => ["planted", "planted_dir", "moved.txt", "moved2.txt"].includes(n)), "nothing was written, made or moved outside the volume", `${String(inTmp.length)} entries`);
      const kept = await docker(["exec", HELPER, "cat", `/tmp/${VICTIM_FILE}`]);
      assert(kept === VICTIM, "the file the links point at keeps its content", "changed");
      const passwdAfter = (await docker(["exec", HELPER, "sha256sum", "/etc/passwd"])).split(/\s+/)[0];
      assert(passwdAfter === passwd, "the helper's /etc/passwd is unchanged", "changed");
      const after = await treeOf(ownerUser);
      const strays = ["/moved2.txt", "/planted", "/planted_dir", "/moved.txt", "/etc/planted_dir"].filter((k) => after.has(k));
      assert(strays.length === 0 && after.get("/plain.txt")?.kind === "file", "the volume holds the planted links and the plain file, and nothing the refused calls would have made", strays.join(","));
    });

    await step("helper-isolation", async () => {
      await list(""); // the helper is there
      const c = await inspectOf(HELPER);
      const failures = [];
      const check = (cond, what) => {
        if (!cond) failures.push(what);
      };
      const mounts = (c.Mounts ?? []).filter((m) => m.Type !== "tmpfs");
      check(mounts.length === 1, `one mount (${String(mounts.length)})`);
      check(mounts[0]?.Type === "volume" && mounts[0]?.Name === VOLUME && mounts[0]?.Destination === FILES_ROOT && mounts[0]?.RW === true, "that mount is this run's volume at /files, read-write");
      // The image of the helper declares a folder as a VOLUME: a tmpfs sits there (and at /tmp), so the Engine adds no hidden volume.
      // A tmpfs asked through HostConfig.Tmpfs is not listed in Mounts: the inspect keeps it in HostConfig.Tmpfs.
      const memory = Object.keys(c.HostConfig?.Tmpfs ?? {}).sort();
      check(same(memory, [...new Set(["/tmp", ...Object.keys(folderTmpfs(HELPER_IMAGE))])].sort()), `the memory-only folders are /tmp and each folder the image declares (${memory.join(",")})`);
      check(noteAnonymous(c).length === 0 && (c.Mounts ?? []).every((m) => m.Type !== "volume" || m.Name === VOLUME), "no hidden volume on the helper");
      check(same(c.HostConfig?.Binds, [`${VOLUME}:${FILES_ROOT}:rw,nocopy`]), "the one bind is the volume");
      const labels = c.Config?.Labels ?? {};
      check(labels[MANAGED_LABEL] === "true" && labels[ROLE_KEY] === APP_STACK_FILES_ROLE && labels[APP_STACK_FILES_OF_LABEL] === A, "the labels are managed, role=app_files and app_files_of=<the application>");
      check(labels[STACK_LABEL] === undefined && labels[APP_STACK_LABELS.component] === undefined, "no stack_id and no component label");
      // NetworkDisabled gives the container no endpoint at all: the Engine lists either the `none` network or nothing.
      const nets = Object.keys(c.NetworkSettings?.Networks ?? {});
      const ips = Object.values(c.NetworkSettings?.Networks ?? {}).map((n) => n?.IPAddress ?? "").filter(Boolean);
      check(c.HostConfig?.NetworkMode === "none" && c.Config?.NetworkDisabled === true && nets.every((n) => n === "none") && ips.length === 0,
        `network none (mode ${String(c.HostConfig?.NetworkMode)}, disabled ${String(c.Config?.NetworkDisabled)}, networks [${nets.join(",")}], ${String(ips.length)} address(es))`);
      check(same(c.HostConfig?.CapDrop, ["ALL"]) && (c.HostConfig?.CapAdd ?? null) === null, "every capability dropped, none added");
      check(c.HostConfig?.ReadonlyRootfs === true && c.HostConfig?.Privileged === false, "read-only root, not privileged");
      check(c.HostConfig?.SecurityOpt?.includes("no-new-privileges:true") === true, "no new privileges");
      check((c.Config?.User ?? "") === "", "no user on the container (every exec names the owner)");
      check(c.State?.Running === true, "the helper runs");
      const byStack = await lines(["ps", "-a", "--filter", `label=${STACK_LABEL}=${A}`, "--format", "{{.Names}}"]);
      check(!byStack.includes(HELPER) && byStack.length === planA.components.length, `the label filter of the application's guards finds its components only (${byStack.join(",")})`);
      const byRole = await appFilesHelpers();
      check(same(byRole, [HELPER]), "the role filter finds the helper, once");
      assert(failures.length === 0, "the helper is isolated as the design says", failures.join(" | "));
    });

    await step("count-of-file-operations", async () => {
      await list(""); // an idle helper is present
      const storageStart = (await inspectOf(cName(A, "storage"))).State.StartedAt;
      const chunk = Buffer.alloc(CHUNK, 0x61);
      // The writes are counted before their first await (`files` is not async): a start or a restart that comes now meets the
      // count. They are several full chunks, to keep the count up while the two calls are made, one after the other, so that
      // the restart is refused by the count and not by the lock the start call holds.
      let ended = 0;
      const WRITES = 3;
      const writing = Array.from({ length: WRITES }, (_, i) =>
        files({ op: "write", path: `count${String(i)}.bin`, uploadId: uploadId(), offset: 0, dataBase64: chunk.toString("base64"), final: true, overwrite: false }).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ).finally(() => {
          ended += 1;
        }),
      );
      const startWord = wordOf(await rejection(adapter.startAppStackComponent(startReq(planA, "storage"))));
      assert(startWord === "STACK_BUSY", "a start that comes while chunks are being written is refused with STACK_BUSY", startWord);
      assert(ended < WRITES, "the writes were still running when the start was refused (the window is too short: run again)", `${String(ended)} of ${String(WRITES)} ended`);
      const restartWord = wordOf(await rejection(adapter.restartAppStackComponent(startReq(planA, "storage"))));
      const stillWriting = ended < WRITES;
      assert(restartWord === "STACK_BUSY", "and so is a restart, asked once the start was refused: the count is what refuses it", restartWord);
      assert(stillWriting, "the writes were still running when the restart was refused", "already done");
      const wrote = await Promise.all(writing);
      assert(wrote.every((w) => w.ok && w.value.received === chunk.length), "the writes themselves succeed", wrote.map((w) => (w.ok ? "ok" : wordOf(w.error))).join(","));
      const inRoot = await list("");
      for (let i = 0; i < WRITES; i += 1) assert(entryOf(inRoot, `count${String(i)}.bin`)?.size === chunk.length, `count${String(i)}.bin is there with its size`, "missing");
      for (const key of ["storage", "worker"]) assert(!(await isRunning(key)), `${key} did not start`, "running");
      assert((await inspectOf(cName(A, "storage"))).State.StartedAt === storageStart, "the stopped component was not touched", "restarted");
      // After it ends: the idle helper is there, and a start removes it first.
      assert((await helperNames()).length === 1, "an idle helper is present", "none");
      await adapter.startAppStackComponent(startReq(planA, "storage"));
      assert((await helperNames()).length === 0, "the start removed the idle helper", "still there");
      await waitHealthy(A, ["storage"]);
      await adapter.startAppStackComponent(startReq(planA, "worker"));
      await waitHealthy(A, ["storage", "worker"]);
      const busy = await rejection(files({ op: "list", path: "" }));
      assert(wordOf(busy) === "STACK_BUSY" && (await helperNames()).length === 0, "the running application refuses the files again and makes no helper", wordOf(busy));
      await stopApp();
      assert(entryOf(await list(""), "count0.bin")?.size === chunk.length, "stopped again, the files are there", "missing");
    });

    let firstHelperId = "";
    await step("executor-restart-removes-helpers", async () => {
      await list(""); // a helper is present
      firstHelperId = await helperId();
      assert(firstHelperId !== "", "a helper is present", "none");
      assert(same(await appFilesHelpers(), [HELPER]), "it is the only files helper of this run", (await appFilesHelpers()).join(","));
      // The executor's start (main.ts): a new engine instance, then its clean-up of what a former process left.
      const mark = gateLog.length;
      const next = new DockerEngineSocketAdapter(adapterOptions);
      await next.cleanupOrphanJobs();
      assert((await appFilesHelpers()).length === 0, "no files helper of this run survives the clean-up of the next start", (await appFilesHelpers()).join(","));
      assert(gateLog.slice(mark).some((l) => l.startsWith("DELETE") && l.includes(`/containers/${firstHelperId}?`)), "the clean-up removed the helper it found by its label, by its id", "no delete seen");
      // The new instance works again, with a helper of its own.
      assert((await rejection(files({ op: "list", path: "" }, next))) === null, "the new instance lists the volume", "refused");
      const second = await helperId();
      assert(second !== "" && second !== firstHelperId, "with a new helper", second === firstHelperId ? "the same" : "none");
    });

    await step("removal-takes-the-helper", async () => {
      assert((await helperNames()).length === 1, "a helper is present before the removal", "none");
      await adapter.removeAppStack({ stackId: A, organizationId: ORG, removeVolumes: true });
      await gone(A, "removed with its data");
      assert((await helperNames()).length === 0 && (await appFilesHelpers()).length === 0, "the helper went with the application", "present");
      const after = await rejection(files({ op: "list", path: "" }));
      assert(wordOf(after) === "not_found", "the files of a removed application are not found", wordOf(after));
      assert((await helperNames()).length === 0, "and no helper is made for it", "present");
      const S2 = await snapshot();
      assert(same(ownNames(S2), NONE), "nothing of the run is left", JSON.stringify(ownNames(S2)));
    });

    await step("gate-clean", async () => {
      assert(gateDenied.length === 0, "the gate denied nothing: the adapter asked Docker only about this run's objects, in the allowed forms", gateDenied.slice(0, 3).join(" | "));
      const sent = gateLog.slice(afterSelfTest);
      const banned = sent.filter((l) => /\/(prune|system|build|archive|images\/create)(\/|\?| |$)/.test(l.split(" ")[1]));
      const attaches = sent.filter((l) => /\/networks\/[^/]+\/(connect|disconnect)/.test(l));
      assert(banned.length === 0 && attaches.length === 0, "no prune, system, build, archive, pull or network attach request", [...banned, ...attaches].join(" | "));
      assert(execSeen.files > 0 && execUsers.length === execSeen.files, "every exec the gate let through was a files program with a user", `${String(execSeen.files)} execs, ${String(execUsers.length)} users`);
      assert(execUsers.every((u) => u === NOBODY || u === ownerUser), "every exec ran as nobody (the owner probe) or as the volume's owner", [...new Set(execUsers)].join(" "));
      const needles = [VICTIM, SMALL.subarray(0, 24).toString("utf8"), BIG.subarray(0, 24).toString("hex"), BIG.subarray(0, 24).toString("base64")];
      const text = printed.join("");
      assert(!needles.some((n) => text.includes(n)), "no file's content reached this process's output", "found");
      const piped = gateLog.filter((l) => l.endsWith("-> upgrade")).length;
      info(`gate saw ${gateLog.length} request(s): ${String(execSeen.files)} files execs, ${String(probeCount)} probes, ${String(piped)} raw streams, ${gateDenied.length} denied`);
      info(`the Engine refused ${String(refusedStarts)} exec starts`);
    });
  } finally {
    // The containers still there are inspected once more, so that a hidden volume of theirs is recorded before they go.
    if (adapter) {
      for (const name of (await lines(["ps", "-a", ...OURS_FILTER, "--format", "{{.Names}}"]).catch(() => [])).filter(ours)) await inspectOf(name).catch(() => undefined);
    }
    await cleanup();
    total += 1;
    const left = [];
    for (const name of leakedVolumes) left.push(`hidden volume ${name.slice(0, 12)} was left behind (removed by its name)`);
    for (const args of [["ps", "-aq", ...OURS_FILTER], ["network", "ls", "-q", ...OURS_FILTER], ["volume", "ls", "-q", ...OURS_FILTER]]) {
      if ((await docker(args).catch(() => "x")).trim() !== "") left.push(args[0]);
    }
    if (S0 !== null) {
      const S3 = await snapshot().catch(() => null);
      const removed = S3 === null ? ["snapshot failed"] : removedSince(S0, S3);
      if (removed.length > 0) left.push(`pre-existing removed: ${removed.join(",")}`);
      const added = S3 === null ? [] : KINDS.flatMap((k) => S3[k].filter((l) => !S0[k].includes(l)));
      if (added.length > 0) info(`objects added meanwhile by someone else: ${added.join(", ")}`);
    }
    for (const dir of [tmpDir, secretsRoot]) if (await exists(dir)) left.push(dir);
    const shm = (await readdir("/dev/shm").catch(() => [])).filter((n) => n.startsWith(`${runPrefix}-`));
    left.push(...shm);
    if (gateServer?.listening) left.push("gate");
    if (streams.size > 0) left.push("streams");
    const last = "nothing-left";
    if (left.length === 0) {
      passed += 1;
      console.log(`PASS ${last}`);
    } else {
      console.log(`FAIL ${last}: ${left.join(",")}`);
    }
    const s = ((performance.now() - t0) / 1000).toFixed(1);
    console.log(`RESULT ${String(passed)}/${String(total)} passed in ${s}s`);
    process.exitCode = passed === total ? 0 : 1;
  }
}

await main();
process.exit(process.exitCode ?? 1); // exit now: the idle timers of the helpers' pools and any open socket must not keep it alive
