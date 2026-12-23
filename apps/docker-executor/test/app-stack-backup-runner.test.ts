import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APP_MARIADB_BACKUP_GRANTS, type BackupsIpcRequest, type BackupTarget } from "@hosting-panel/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { appStackComponentLabels } from "../src/app-stacks/names.js";
import { AppStackFileOps } from "../src/app-stack-file-ops.js";
import { AppStackEngine, type AppStackDockerRequest } from "../src/app-stacks/index.js";
import {
  BACKUP_RESTORE_FETCH_TIMEOUT_MS,
  BACKUPS_TIMEOUT_MS,
  BackupRunner,
  DockerEngineSocketAdapter,
  type BackupRunnerDeps,
  type DockerRequest,
} from "../src/index.js";
import { writeRestoreNote } from "../src/restore-jobs.js";
import { createAppStackFakeEngine } from "./support/app-stack-fake-engine.js";
import { TEST_ALLOWLIST, appStackTestPlan } from "./support/app-stack-plans.js";

const BACKUP_KEY = "deadbeef".repeat(8);
const SNAPSHOT_ID = "a1b2c3d4".repeat(8);
const TARGET_ID = `bkt_${"ab".repeat(16)}`;
const LOCAL_TARGET = { kind: "local", targetId: TARGET_ID } as const;
const S3_TARGET: BackupTarget = {
  endpoint: "https://storage.example.com:9000",
  region: "eu-central-1",
  bucket: "panel-backups",
  prefix: "prod",
  accessKeyId: "AKIASENTINEL0000",
  secretAccessKey: "sentinel-s3-secret-value",
};
const STACK = "stk_0123456789abcdef01234567";
const OTHER_STACK = "stk_fedcba9876543210fedcba98";
const ORG = "org_1";
const OP = (n: number, suffix = ""): string => `op_${n.toString(16).padStart(32, "0")}${suffix}`;
const UID = process.getuid?.() ?? 1000;
const GID = process.getgid?.() ?? 1000;
const GIB = 1024 * 1024 * 1024;

const cleanups: Array<() => Promise<unknown>> = [];
// The unit runs with UMask=0007; under a 0022 umask (a GitHub runner) the guard's 0770 folders would lose group write.
let oldUmask: number | undefined;
beforeAll(() => {
  try {
    oldUmask = process.umask(0o007);
  } catch {
    // worker threads cannot change the umask
  }
});
afterAll(() => {
  if (oldUmask !== undefined) process.umask(oldUmask);
});
afterEach(async () => {
  for (const task of cleanups.splice(0).reverse()) await task();
});

const frame = (stream: 1 | 2, text: string): Buffer => {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const summaryLine = (): string =>
  JSON.stringify({
    message_type: "summary",
    snapshot_id: SNAPSHOT_ID,
    data_added: 4096,
    total_bytes_processed: 65536,
    files_new: 4,
    files_changed: 0,
    files_unmodified: 0,
    total_duration: 1,
  });

interface Created {
  readonly name: string;
  readonly payload: {
    readonly User?: string;
    readonly Env?: readonly string[];
    readonly Cmd?: readonly string[];
    readonly Labels?: Readonly<Record<string, string>>;
    readonly HostConfig: {
      readonly NetworkMode: string;
      readonly CapDrop?: readonly string[];
      readonly CapAdd?: readonly string[];
      readonly Binds?: readonly string[];
      readonly Mounts?: readonly { Type: string; Source: string; Target: string; ReadOnly: boolean }[];
      readonly GroupAdd?: readonly string[];
    };
  };
  /** The files of the job's secret directory at create time. */
  readonly secrets: Record<string, string>;
}

interface StepBehavior {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly onStart?: () => Promise<void>;
}

const ownLabels = (stackId = STACK, organizationId = ORG): Record<string, string> => ({
  "io.hostingpanel.managed": "true",
  "io.hostingpanel.stack_id": stackId,
  "io.hostingpanel.organization_id": organizationId,
});
const containerView = (state: string, labels: Record<string, string> | null = ownLabels()) => ({
  Id: "c0ffee",
  Names: [`/hp_app_${STACK}_web`],
  State: state,
  Labels: labels === null ? null : { ...labels, "io.hostingpanel.role": "app_component" },
});
/** A job container an earlier restore of STACK left behind (its kill or its removal failed). */
const leftoverJob = (state: string) => ({
  Id: "b4c0ffee",
  Names: [`/hp_bk_${OP(70, "-apply")}_rs_data`],
  State: state,
  Labels: {
    "io.hostingpanel.managed": "true",
    "io.hostingpanel.role": "site_job",
    "io.hostingpanel.job_id": OP(70, "-apply"),
    "io.hostingpanel.app_backup_of": STACK,
  },
});
const volumeName = (key: string, stackId = STACK): string => `hp_appvol_${stackId}_${key}`;
const volumeView = (key: string, over: Record<string, unknown> = {}, stackId = STACK) => ({
  Name: volumeName(key, stackId),
  Driver: "local",
  Mountpoint: `/var/lib/docker/volumes/${volumeName(key, stackId)}/_data`,
  Labels: { ...ownLabels(stackId), "io.hostingpanel.app_volume_key": key },
  Options: null,
  ...over,
});

async function setup(opts?: { steps?: (name: string) => StepBehavior; now?: () => number }) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-runner-stack-"));
  cleanups.push(() => rm(tmp, { recursive: true, force: true }));
  const secretsRootDir = path.join(tmp, "secrets");
  await mkdir(secretsRootDir, { mode: 0o700 });
  const root = path.join(tmp, "repos");
  // What bootstrap-dedicated.sh does: the root is 2770, so the guard's folders inherit setgid.
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o2770);
  const panelDumpDir = path.join(tmp, "panel-dump");
  await mkdir(panelDumpDir, { mode: 0o770 });
  const backupKeyFile = path.join(tmp, "backup.key");
  await writeFile(backupKeyFile, `${BACKUP_KEY}\n`, { mode: 0o400 });
  const sharedDbRootKeyFile = path.join(tmp, "db-root.key");
  await writeFile(sharedDbRootKeyFile, "db-root-pass", { mode: 0o400 });

  /** What the fake Docker holds of the application; a test changes it before it sends a request. */
  const docker = {
    containers: [containerView("exited")] as unknown[],
    listStatus: 200,
    /** Job containers labelled as working for STACK, left by earlier jobs. */
    jobs: [] as unknown[],
    jobListStatus: 200,
    /** What the kill and the forced delete of a job container answer. */
    jobRemovalStatus: 204,
    /** What the creation of the job container of that name answers. */
    createStatus: (_name: string): number => 201,
    /** The next forced deletes of a job container: an error is a request that fails, a number is the answer. */
    removalFaults: [] as Array<Error | number>,
    volumes: new Map<string, unknown>([
      [volumeName("data"), volumeView("data")],
      [volumeName("db"), volumeView("db")],
      [volumeName("data", OTHER_STACK), volumeView("data", {}, OTHER_STACK)],
    ]),
  };
  const created: Created[] = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const behaviors = new Map<string, StepBehavior>();
  /** The first request whose "METHOD path" matches waits there until released. */
  const gates: Array<{ readonly match: RegExp; readonly arrive: () => void; readonly released: Promise<void> }> = [];
  const gate = (match: RegExp) => {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    gates.push({ match, arrive, released: new Promise<void>((resolve) => (release = resolve)) });
    return { reached, release };
  };
  const fetchSpy = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET") return new Response("<ListBucketResult/>", { status: 200 });
    if (method === "PUT") return new Response(null, { status: 200 });
    return new Response(null, { status: method === "DELETE" ? 204 : 405 });
  });
  const networkSpy = vi.fn(async () => undefined);

  const json = (statusCode: number, body: unknown) => ({ statusCode, body: Buffer.from(JSON.stringify(body)) });
  const empty = (statusCode: number) => ({ statusCode, body: Buffer.alloc(0) });
  const request: DockerRequest = async (method, reqPath, body) => {
    requests.push({ method, path: reqPath, body });
    const held = gates.findIndex((g) => g.match.test(`${method} ${reqPath}`));
    if (held >= 0) {
      const [g] = gates.splice(held, 1);
      g?.arrive();
      await g?.released;
    }
    const url = new URL(`http://docker${reqPath}`);
    const p = url.pathname;
    if (method === "GET" && p === "/containers/json") {
      if (docker.listStatus !== 200) return json(docker.listStatus, { message: "boom" });
      // Docker applies the label filter: what a test holds is the list of STACK, another application has no container.
      const filters = JSON.parse(url.searchParams.get("filters") ?? "{}") as { label?: string[] };
      if (filters.label?.includes(`io.hostingpanel.app_backup_of=${STACK}`) === true) {
        return docker.jobListStatus === 200 ? json(200, docker.jobs) : json(docker.jobListStatus, { message: "boom" });
      }
      const asked = filters.label?.includes(`io.hostingpanel.stack_id=${STACK}`) === true;
      return json(200, asked ? docker.containers : []);
    }
    if (method === "POST" && p === "/containers/create") {
      const name = url.searchParams.get("name") ?? "";
      const refused = docker.createStatus(name);
      if (refused !== 201) return json(refused, { message: "no such image" });
      behaviors.set(name, opts?.steps?.(name) ?? {});
      const secrets: Record<string, string> = {};
      const m = /job_bk_[^/]+/.exec(JSON.stringify(body));
      if (m) {
        const dir = path.join(secretsRootDir, m[0]);
        for (const f of await readdir(dir).catch(() => [])) secrets[f] = await readFile(path.join(dir, f), "utf8");
      }
      created.push({ name, payload: body as Created["payload"], secrets });
      return json(201, { Id: `id_${name}` });
    }
    const op = /^\/containers\/id_([^/]+)\/(start|wait|logs|kill)$/.exec(p);
    if (op) {
      const b = behaviors.get(op[1]!) ?? {};
      if (op[2] === "start") {
        await b.onStart?.();
        return empty(204);
      }
      if (op[2] === "wait") return json(200, { StatusCode: b.exitCode ?? 0 });
      if (op[2] === "logs") {
        const wantOut = url.searchParams.get("stdout") === "1";
        const text = wantOut ? b.stdout : b.stderr;
        return { statusCode: 200, body: text ? frame(wantOut ? 1 : 2, text) : Buffer.alloc(0) };
      }
      return empty(docker.jobRemovalStatus);
    }
    if (method === "DELETE" && p.startsWith("/containers/")) {
      const fault = docker.removalFaults.shift();
      if (fault instanceof Error) throw fault;
      return empty(fault ?? docker.jobRemovalStatus);
    }
    const vol = /^\/volumes\/([^/]+)$/.exec(p);
    if (vol && method === "GET") {
      const view = docker.volumes.get(decodeURIComponent(vol[1]!));
      return view === undefined ? json(404, { message: "no such volume" }) : json(200, view);
    }
    if (method === "POST" && p === "/volumes/create") {
      const stage = body as { Name: string };
      expect(stage.Name).toMatch(/^hp_bk_maria_[0-9a-f]{32}$/);
      docker.volumes.set(stage.Name, stage);
      return json(201, stage);
    }
    if (method === "DELETE" && vol?.[1]?.startsWith("hp_bk_maria_")) {
      docker.volumes.delete(vol[1]);
      return empty(204);
    }
    // Anything else (including starting or stopping an application container) is a bug.
    throw new Error(`Unexpected Docker call ${method} ${reqPath}`);
  };

  const deps: BackupRunnerDeps = {
    request,
    ensureImage: async () => undefined,
    ensureBackupNetwork: networkSpy,
    listSiteDatabases: async () => [],
    secretsRootDir,
    backupKeyFile,
    sharedDbRootKeyFile,
    sharedDbNetworkName: "hp_db_net",
    backupNetworkName: "hp_backup_net",
    executorUser: `${UID}:${GID}`,
    backupWorkDir: path.join(tmp, "backup-work"),
    panelDumpDir,
    sharedDbDataDir: path.join(tmp, "mariadb-data"),
    fetch: fetchSpy as unknown as typeof globalThis.fetch,
    ...(opts?.now === undefined ? {} : { now: opts.now }),
    localRepoRoot: root,
    localTargetStatfs: async () => ({
      bsize: 1n,
      blocks: 100n * BigInt(GIB),
      bavail: 50n * BigInt(GIB),
      files: 1000n,
      ffree: 1000n,
    }),
  };
  const runner = new BackupRunner(deps);
  const env = {
    runner,
    tmp,
    root,
    secretsRootDir,
    backupKeyFile,
    deps,
    docker,
    created,
    requests,
    fetchSpy,
    networkSpy,
    gate,
    createdNames: () => created.map((c) => c.name),
    lists: () => requests.filter((r) => r.path.startsWith("/containers/json")).length,
    newRunner: () => new BackupRunner(deps),
  };
  // The local target exists as the panel creates it: marker, sites/ and panel/.
  await expect(runner.run({ action: "localInit", target: LOCAL_TARGET })).resolves.toMatchObject({ outcome: "ok" });
  created.length = 0;
  requests.length = 0;
  networkSpy.mockClear();
  fetchSpy.mockClear();
  return env;
}
type Env = Awaited<ReturnType<typeof setup>>;

async function settled(runner: BackupRunner, jobId: string) {
  const until = performance.now() + 3_000;
  while (performance.now() < until) {
    const status = await runner.run({ action: "status", jobId });
    if (status.state !== "running") return status;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`job ${jobId} did not settle`);
}

type CopyRequest = Extract<BackupsIpcRequest, { action: "stackStart" }>;
type RestoreRequest = Extract<BackupsIpcRequest, { action: "stackRestore" }>;
type ForgetRequest = Extract<BackupsIpcRequest, { action: "stackForget" }>;

const copyReq = (jobId: string, extra: Partial<CopyRequest> = {}): CopyRequest => ({
  action: "stackStart",
  jobId,
  stackId: STACK,
  organizationId: ORG,
  volumeKeys: ["data", "db"],
  target: LOCAL_TARGET,
  ...extra,
});
const restoreReq = (jobId: string, extra: Partial<RestoreRequest> = {}): RestoreRequest => ({
  action: "stackRestore",
  jobId,
  stackId: STACK,
  organizationId: ORG,
  volumeKeys: ["data", "db"],
  target: LOCAL_TARGET,
  snapshotId: SNAPSHOT_ID,
  ...extra,
});
const forgetReq = (jobId: string, extra: Partial<ForgetRequest> = {}): ForgetRequest => ({
  action: "stackForget",
  jobId,
  stackId: STACK,
  target: LOCAL_TARGET,
  snapshotIds: [SNAPSHOT_ID],
  ...extra,
});

const upStep = (name: string): StepBehavior => (name.endsWith("_up") ? { stdout: summaryLine() } : {});
const repoDir = (env: Env, stackId = STACK): string => path.join(env.root, TARGET_ID, "stacks", stackId);

/**
 * A copy that succeeded, then a clean slate: the repository folder of the application exists (on a local destination).
 * Copy n is also the safety copy a write-back `OP(n, "-apply")` needs.
 */
async function copied(env: Env, n = 90, extra: Partial<CopyRequest> = {}, suffix = ""): Promise<void> {
  await env.runner.run(copyReq(OP(n, suffix), extra));
  await expect(settled(env.runner, OP(n, suffix))).resolves.toMatchObject({ state: "succeeded" });
  env.created.length = 0;
  env.requests.length = 0;
}

/** Nothing of a job is left behind, no secret went to Docker and no container of the application was touched. */
async function expectClean(env: Env): Promise<void> {
  expect(await readdir(env.secretsRootDir)).toEqual([]);
  const wire = JSON.stringify(env.requests);
  expect(wire).not.toContain(BACKUP_KEY);
  expect(wire).not.toContain(S3_TARGET.secretAccessKey);
  expect(wire).not.toContain(S3_TARGET.accessKeyId);
  for (const { method, path: reqPath } of env.requests) {
    expect(reqPath).not.toMatch(/\/(stop|pause|unpause|restart|exec|rename|update)(\?|$)/);
    if (method !== "GET") expect(reqPath).toMatch(/^\/containers\/(create\?name=hp_bk_|id_hp_bk_)/);
  }
  for (const c of env.created) {
    expect(c.name).toMatch(/^hp_bk_op_[0-9a-f]{32}/);
    expect(c.payload.User).toBe("0:0");
    expect(c.payload.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(Object.keys(c.payload.Labels ?? {})).not.toContain("io.hostingpanel.stack_id");
    expect(c.payload.Labels).toMatchObject({
      "io.hostingpanel.role": "site_job",
      "io.hostingpanel.app_backup_of": STACK,
    });
    expect(JSON.stringify(c.payload)).not.toContain("docker.sock");
    expect(env.requests).toContainEqual(expect.objectContaining({ method: "DELETE", path: expect.stringContaining(`id_${c.name}`) }));
  }
}

describe("the check before a copy or a restore of an application (ADR-0038 K4)", () => {
  async function expectRefused(env: Env, req: CopyRequest | RestoreRequest, code: string): Promise<void> {
    await expect(env.runner.run(req)).rejects.toMatchObject({ code });
    expect(env.created).toEqual([]);
    await expect(env.runner.run({ action: "status", jobId: req.jobId })).resolves.toMatchObject({ state: "unknown" });
    expect(await readdir(env.secretsRootDir)).toEqual([]);
    // Refused before the destination is touched: no folder for the application appears.
    await expect(stat(repoDir(env))).rejects.toMatchObject({ code: "ENOENT" });
  }
  const requestsOf = (n: number): Array<CopyRequest | RestoreRequest> => [copyReq(OP(n)), restoreReq(OP(n + 1, "-apply"))];

  it.each(["running", "restarting", "paused", "removing"])("refuses while a container of the application is %s", async (state) => {
    const env = await setup({ steps: upStep });
    env.docker.containers = [containerView("exited"), containerView(state)];
    for (const req of requestsOf(1)) await expectRefused(env, req, "RESOURCE_LOCKED");
  });

  it("lists every container carrying the id of the application, stopped ones included", async () => {
    const env = await setup({ steps: upStep });
    await env.runner.run(copyReq(OP(1)));
    await settled(env.runner, OP(1));
    const list = env.requests.find((r) => r.path.startsWith("/containers/json"));
    const url = new URL(`http://docker${list?.path ?? ""}`);
    expect(url.searchParams.get("all")).toBe("true");
    expect(JSON.parse(url.searchParams.get("filters") ?? "null")).toEqual({
      label: [`io.hostingpanel.stack_id=${STACK}`],
    });
  });

  it("accepts an application whose containers are created, exited or dead, or that has none", async () => {
    for (const containers of [[], [containerView("created"), containerView("exited"), containerView("dead")]]) {
      const env = await setup({ steps: upStep });
      env.docker.containers = containers;
      await expect(env.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
      await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    }
  });

  it.each(["running", "restarting", "paused", "removing"])(
    "refuses while a job container an earlier job of the application left behind is %s",
    async (state) => {
      const env = await setup({ steps: upStep });
      env.docker.jobs = [leftoverJob("exited"), leftoverJob(state)];
      for (const req of requestsOf(1)) await expectRefused(env, req, "RESOURCE_LOCKED");
    },
  );

  it("lists the job containers of the application by their own label and lets the stopped ones be", async () => {
    const env = await setup({ steps: upStep });
    // Stopped leftovers write nothing; the clean-up at the next executor start removes them.
    env.docker.jobs = [leftoverJob("exited"), leftoverJob("dead"), leftoverJob("created")];
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    const lists = env.requests
      .filter((r) => r.path.startsWith("/containers/json"))
      .map((r) => new URL(`http://docker${r.path}`).searchParams);
    expect(lists.map((q) => [q.get("all"), JSON.parse(q.get("filters") ?? "null")])).toEqual([
      ["true", { label: [`io.hostingpanel.stack_id=${STACK}`] }],
      ["true", { label: [`io.hostingpanel.app_backup_of=${STACK}`] }],
    ]);
  });

  it("refuses when Docker cannot list the job containers of the application", async () => {
    const env = await setup({ steps: upStep });
    env.docker.jobListStatus = 500;
    for (const req of requestsOf(1)) await expectRefused(env, req, "DOCKER_ENGINE_UNAVAILABLE");
    env.docker.jobListStatus = 200;
    env.docker.jobs = { not: "a list" } as unknown as unknown[];
    for (const req of requestsOf(3)) await expectRefused(env, req, "DOCKER_ENGINE_UNAVAILABLE");
  });

  it("refuses when a container carries the id of the application without being its own", async () => {
    const foreign: Array<Record<string, string> | null> = [
      ownLabels(STACK, "org_2"),
      { "io.hostingpanel.stack_id": STACK, "io.hostingpanel.organization_id": ORG },
      { ...ownLabels(), "io.hostingpanel.managed": "false" },
      null,
    ];
    for (const labels of foreign) {
      const env = await setup({ steps: upStep });
      env.docker.containers = [containerView("exited", labels)];
      for (const req of requestsOf(1)) await expectRefused(env, req, "HOST_POLICY_DENIED");
    }
  });

  it("refuses when Docker cannot list the containers", async () => {
    const env = await setup({ steps: upStep });
    env.docker.listStatus = 500;
    for (const req of requestsOf(1)) await expectRefused(env, req, "DOCKER_ENGINE_UNAVAILABLE");
    env.docker.listStatus = 200;
    env.docker.containers = { not: "a list" } as unknown as unknown[];
    for (const req of requestsOf(3)) await expectRefused(env, req, "DOCKER_ENGINE_UNAVAILABLE");
  });

  it("refuses a volume that does not exist", async () => {
    const env = await setup({ steps: upStep });
    env.docker.volumes.delete(volumeName("db"));
    for (const req of requestsOf(1)) await expectRefused(env, req, "NOT_FOUND");
  });

  it.each<[string, Record<string, unknown>]>([
    ["of another customer", { Labels: { ...ownLabels(STACK, "org_2"), "io.hostingpanel.app_volume_key": "db" } }],
    ["of another application", { Labels: { ...ownLabels(OTHER_STACK), "io.hostingpanel.app_volume_key": "db" } }],
    ["labelled with another key", { Labels: { ...ownLabels(), "io.hostingpanel.app_volume_key": "data" } }],
    ["without the key label", { Labels: ownLabels() }],
    ["without labels", { Labels: null }],
    ["not managed by the panel", { Labels: { ...ownLabels(), "io.hostingpanel.managed": "no", "io.hostingpanel.app_volume_key": "db" } }],
    ["under another name", { Name: `hp_appvol_${OTHER_STACK}_db` }],
    ["on another driver", { Driver: "nfs" }],
    ["with driver options", { Options: { type: "none", o: "bind", device: "/etc" } }],
  ])("refuses a volume %s", async (_label, over) => {
    const env = await setup({ steps: upStep });
    env.docker.volumes.set(volumeName("db"), volumeView("db", over));
    for (const req of requestsOf(1)) await expectRefused(env, req, "HOST_POLICY_DENIED");
  });

  it("refuses a request it could not have been sent by the panel", async () => {
    const env = await setup({ steps: upStep });
    const bad: unknown[] = [
      copyReq(OP(1, "-apply")),
      copyReq(OP(1, "-forget")),
      restoreReq(OP(1)),
      restoreReq(OP(1, "-t2")),
      copyReq(OP(1), { volumeKeys: [] }),
      copyReq(OP(1), { volumeKeys: ["data", "data"] }),
      copyReq(OP(1), { volumeKeys: ["../etc"] }),
      copyReq(OP(1), { stackId: "../x" }),
      restoreReq(OP(1, "-apply"), { snapshotId: "latest" }),
      { ...copyReq(OP(1)), hostPath: "/etc" },
      { ...forgetReq(OP(1, "-forget")), organizationId: ORG },
      forgetReq(OP(1, "-forget"), { snapshotIds: [] }),
    ];
    for (const req of bad) {
      await expect(env.runner.run(req as BackupsIpcRequest)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(env.requests).toEqual([]);
  });
});

describe("the time the checks before a copy or a restore may take (#434)", () => {
  // The API waits BACKUPS_TIMEOUT_MS for the answer of a start and reads a lost answer as "the job may have started":
  // the executor refuses a start whose checks left less than 5 s of that wait, so a lost answer never hides a job.
  const BUDGET_MS = BACKUPS_TIMEOUT_MS - 5_000;
  const starts: Array<[string, (n: number) => CopyRequest | RestoreRequest]> = [
    ["copy", (n) => copyReq(OP(n))],
    ["restore", (n) => restoreReq(OP(n, "-apply"))],
  ];

  /** A runner on a clock the test moves, and, for a restore, the safety copy it needs. */
  async function slowEnv(kind: string) {
    const clock = { ms: Date.parse("2026-12-01T10:00:00Z") };
    const env = await setup({ steps: upStep, now: () => clock.ms });
    if (kind === "restore") await copied(env, 90);
    return { env, clock };
  }

  /** The request, with its first look at the application's containers taking `usedMs` (the Docker call is slow). */
  async function afterSlowChecks(env: Env, clock: { ms: number }, req: CopyRequest | RestoreRequest, usedMs: number) {
    const slow = env.gate(/^GET \/containers\/json/);
    const answer = env.runner.run(req).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await slow.reached;
    clock.ms += usedMs;
    slow.release();
    return answer;
  }

  it.each(starts)("refuses a %s whose checks used more than the API's wait minus 5 s, and starts nothing", async (kind, make) => {
    const { env, clock } = await slowEnv(kind);
    const answer = await afterSlowChecks(env, clock, make(90), BUDGET_MS + 1);
    expect(answer).toMatchObject({ ok: false, error: { code: "DOCKER_ENGINE_UNAVAILABLE" } });
    expect(env.created).toEqual([]);
    expect(await readdir(env.secretsRootDir)).toEqual([]);
    // No job was recorded: a status read says what a lost answer must always mean, that nothing started.
    await expect(env.runner.run({ action: "status", jobId: make(90).jobId })).resolves.toMatchObject({ state: "unknown" });
    // The lane and the slot are free: two jobs of two applications are both accepted at once (the executor holds two slots).
    const [again, other] = await Promise.all([
      env.runner.run(copyReq(OP(91))),
      env.runner.run(copyReq(OP(92), { stackId: OTHER_STACK, volumeKeys: ["data"] })),
    ]);
    expect(again).toMatchObject({ state: "running" });
    expect(other).toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(91))).resolves.toMatchObject({ state: "succeeded" });
    await expect(settled(env.runner, OP(92))).resolves.toMatchObject({ state: "succeeded" });
  });

  it.each(starts)("starts a %s whose checks used the API's wait minus 5 s, as before", async (kind, make) => {
    const { env, clock } = await slowEnv(kind);
    const answer = await afterSlowChecks(env, clock, make(90), BUDGET_MS);
    expect(answer).toMatchObject({ ok: true, value: { state: "running" } });
    await expect(settled(env.runner, make(90).jobId)).resolves.toMatchObject({ state: "succeeded" });
  });
});

describe("the copy of an application's volumes", () => {
  it("writes one snapshot of every volume to the application's own folder of a local destination", async () => {
    const env = await setup({ steps: upStep });
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toEqual({
      jobId: OP(1),
      state: "running",
      failure: null,
      snapshot: null,
    });
    const done = await settled(env.runner, OP(1));
    expect(done).toMatchObject({
      jobId: OP(1),
      state: "succeeded",
      failure: null,
      snapshot: { snapshotId: SNAPSHOT_ID, bytesAdded: 4096, totalBytes: 65536 },
    });

    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_repo`, `hp_bk_${OP(1)}_up`]);
    for (const c of env.created) {
      expect(c.payload.HostConfig.NetworkMode).toBe("none");
      expect(c.payload.HostConfig.Mounts).toEqual([
        { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: false },
      ]);
      expect(c.payload.HostConfig.GroupAdd).toEqual([String(GID)]);
      expect(Object.keys(c.secrets)).toEqual(["RESTIC_PASSWORD"]);
      expect(c.secrets.RESTIC_PASSWORD).toBe(BACKUP_KEY);
      expect(JSON.stringify(c.payload)).not.toMatch(/AWS_|HP_REGION|s3\./);
      expect(c.payload.Env).toContain(`RESTIC_REPOSITORY=/backup/repository/stacks/${STACK}`);
    }
    const [repo, up] = env.created;
    expect(repo?.payload.Env).toContain("HP_INIT=1");
    expect(repo?.payload.HostConfig.CapAdd).toBeUndefined();
    expect(repo?.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([]);
    expect(up?.payload.HostConfig.CapAdd).toEqual(["DAC_READ_SEARCH"]);
    expect(up?.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([
      `hp_appvol_${STACK}_data:/data/data:ro`,
      `hp_appvol_${STACK}_db:/data/db:ro`,
    ]);
    expect(up?.payload.Cmd).toEqual(["backup", "-q", "--json", "--host", "hosting-panel", "--tag", OP(1), "/data/data", "/data/db"]);

    expect(((await stat(repoDir(env))).mode & 0o7777).toString(8)).toBe("2770");
    expect((await readdir(path.join(env.root, TARGET_ID))).sort()).toEqual([".hp-local-target", "panel", "sites", "stacks"]);
    expect(await readdir(path.join(env.root, TARGET_ID, "sites"))).toEqual([]);
    expect(env.fetchSpy).not.toHaveBeenCalled();
    expect(env.networkSpy).not.toHaveBeenCalled();
    await expectClean(env);
  });

  it("copies only the volumes asked, in the order asked", async () => {
    const env = await setup({ steps: upStep });
    await env.runner.run(copyReq(OP(1), { volumeKeys: ["db"] }));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    expect(env.created[1]?.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([
      `hp_appvol_${STACK}_db:/data/db:ro`,
    ]);
    // Only the asked volume is checked: the other one is not this job's business.
    expect(env.requests.filter((r) => r.path.startsWith("/volumes/")).map((r) => r.path)).toEqual([
      `/volumes/${volumeName("db")}`,
    ]);
  });

  it("goes to an S3 destination on the backup network, under stacks/<stackId>, with the keys as files", async () => {
    const env = await setup({ steps: upStep });
    await env.runner.run(copyReq(OP(1), { target: S3_TARGET }));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({
      state: "succeeded",
      snapshot: { snapshotId: SNAPSHOT_ID },
    });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_repo`, `hp_bk_${OP(1)}_up`]);
    for (const c of env.created) {
      expect(c.payload.HostConfig.NetworkMode).toBe("hp_backup_net");
      expect(c.payload.HostConfig.Mounts).toBeUndefined();
      expect(c.payload.HostConfig.GroupAdd).toBeUndefined();
      expect(Object.keys(c.secrets).sort()).toEqual(["AWS_SHARED_CREDENTIALS", "RESTIC_PASSWORD"]);
      expect(c.payload.Env).toContain(
        `RESTIC_REPOSITORY=s3:https://storage.example.com:9000/panel-backups/prod/stacks/${STACK}`,
      );
    }
    expect(env.created[1]?.payload.HostConfig.CapAdd).toEqual(["DAC_READ_SEARCH"]);
    expect(env.created[1]?.payload.Cmd?.slice(0, 5)).toEqual(["-o", "s3.bucket-lookup=path", "-o", "s3.region=eu-central-1", "backup"]);
    expect(env.networkSpy).toHaveBeenCalledTimes(1);
    expect(env.fetchSpy).toHaveBeenCalled();
    // Nothing local is created for an S3 destination.
    await expect(stat(repoDir(env))).rejects.toMatchObject({ code: "ENOENT" });
    await expectClean(env);
  });

  it("fails with files_unreadable and drops the incomplete snapshot when a file could not be read", async () => {
    const env = await setup({
      steps: (name) => (name.endsWith("_up") ? { exitCode: 3, stdout: summaryLine() } : {}),
    });
    await env.runner.run(copyReq(OP(1)));
    await expect(settled(env.runner, OP(1))).resolves.toEqual({
      jobId: OP(1),
      state: "failed",
      failure: "files_unreadable",
      snapshot: null,
    });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_repo`, `hp_bk_${OP(1)}_up`, `hp_bk_${OP(1)}_drop`]);
    expect(env.created[2]?.payload.Cmd).toEqual(["forget", SNAPSHOT_ID]);
    expect(env.created[2]?.payload.HostConfig.CapAdd).toBeUndefined();
    await expectClean(env);
  });

  it("drops nothing when the unreadable copy left no snapshot", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_up") ? { exitCode: 3 } : {}) });
    await env.runner.run(copyReq(OP(1)));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "files_unreadable" });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_repo`, `hp_bk_${OP(1)}_up`]);
    await expectClean(env);
  });

  it.each<[string, StepBehavior, string, string[]]>([
    ["the key does not open the repository", { exitCode: 12 }, "wrong_key", ["repo"]],
    ["the repository is locked", { exitCode: 11 }, "repository_locked", ["repo"]],
    ["the repository step times out", { exitCode: 124 }, "timeout", ["repo"]],
  ])("copies nothing when %s", async (_label, repoStep, failure, steps) => {
    const env = await setup({ steps: (name) => (name.endsWith("_repo") ? repoStep : upStep(name)) });
    await env.runner.run(copyReq(OP(1)));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure, snapshot: null });
    expect(env.createdNames()).toEqual(steps.map((s) => `hp_bk_${OP(1)}_${s}`));
    await expectClean(env);
  });

  it("fails when the copy ends without a summary or with an error", async () => {
    const quiet = await setup();
    await quiet.runner.run(copyReq(OP(1)));
    await expect(settled(quiet.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "other", snapshot: null });

    const locked = await setup({ steps: (name) => (name.endsWith("_up") ? { exitCode: 11 } : {}) });
    await locked.runner.run(copyReq(OP(1)));
    await expect(settled(locked.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "repository_locked" });
    await expectClean(locked);
  });

  it("fails without a container when the backup key or the destination is missing", async () => {
    const noKey = await setup({ steps: upStep });
    await unlink(noKey.backupKeyFile);
    await noKey.runner.run(copyReq(OP(1)));
    await expect(settled(noKey.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "key_file_missing" });
    expect(noKey.created).toEqual([]);

    const noTarget = await setup({ steps: upStep });
    const elsewhere = { kind: "local", targetId: `bkt_${"cd".repeat(16)}` } as const;
    await noTarget.runner.run(copyReq(OP(1), { target: elsewhere }));
    await expect(settled(noTarget.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "local_target_unmounted" });
    expect(noTarget.created).toEqual([]);
    expect(await readdir(noTarget.root)).toEqual([TARGET_ID]);
  });
});

describe("the restore of an application's volumes (ADR-0038 K5)", () => {
  it("writes each volume back in its own container, reading the repository only", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    await expect(env.runner.run(restoreReq(OP(2, "-apply"), { volumeKeys: ["db", "data"] }))).resolves.toMatchObject({
      state: "running",
    });
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toEqual({
      jobId: OP(2, "-apply"),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });

    expect(env.createdNames()).toEqual([`hp_bk_${OP(2, "-apply")}_rs_db`, `hp_bk_${OP(2, "-apply")}_rs_data`]);
    for (const [i, key] of ["db", "data"].entries()) {
      const c = env.created[i];
      // One volume per container, writable; never the other volume of the application.
      expect(c?.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([
        `hp_appvol_${STACK}_${key}:/data/${key}`,
      ]);
      expect(c?.payload.HostConfig.Mounts).toEqual([
        { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: true },
      ]);
      expect(c?.payload.HostConfig.NetworkMode).toBe("none");
      expect(c?.payload.HostConfig.CapAdd).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"]);
      expect(c?.payload.Cmd).toEqual([
        "restore",
        `${SNAPSHOT_ID}:/data`,
        "--target",
        "/data",
        "--include",
        `/${key}`,
        "--delete",
        "--no-lock",
        "--json",
      ]);
      expect(Object.keys(c?.secrets ?? {})).toEqual(["RESTIC_PASSWORD"]);
    }
    await expectClean(env);
  });

  it("stops at the first volume that fails", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_data") ? { exitCode: 12 } : upStep(name)) });
    await copied(env, 2);
    await env.runner.run(restoreReq(OP(2, "-apply")));
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(2, "-apply")}_rs_data`]);
    await expectClean(env);
  });

  it("reports a later volume's failure after the earlier ones were written", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_db") ? { exitCode: 1, stderr: "Fatal: boom" } : upStep(name)) });
    await copied(env, 2);
    await env.runner.run(restoreReq(OP(2, "-apply")));
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "failed", snapshot: null });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(2, "-apply")}_rs_data`, `hp_bk_${OP(2, "-apply")}_rs_db`]);
  });

  it("never creates the repository folder: an application with no copy on this destination fails untouched", async () => {
    const env = await setup({ steps: upStep });
    // The safety copy went to the other destination.
    await copied(env, 2, { target: S3_TARGET });
    await env.runner.run(restoreReq(OP(2, "-apply")));
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "failed", failure: "other" });
    expect(env.created).toEqual([]);
    expect((await readdir(path.join(env.root, TARGET_ID))).sort()).toEqual([".hp-local-target", "panel", "sites"]);
  });

  it("reads an S3 repository on the backup network", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2, { target: S3_TARGET });
    await env.runner.run(restoreReq(OP(2, "-apply"), { target: S3_TARGET, volumeKeys: ["data"] }));
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "succeeded" });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(2, "-apply")}_rs_data`]);
    const c = env.created[0];
    expect(c?.payload.HostConfig.NetworkMode).toBe("hp_backup_net");
    expect(c?.payload.HostConfig.Mounts).toBeUndefined();
    expect(c?.payload.Cmd).toEqual([
      "-o",
      "s3.bucket-lookup=path",
      "-o",
      "s3.region=eu-central-1",
      "restore",
      `${SNAPSHOT_ID}:/data`,
      "--target",
      "/data",
      "--include",
      "/data",
      "--delete",
      "--no-lock",
      "--json",
    ]);
    expect(Object.keys(c?.secrets ?? {}).sort()).toEqual(["AWS_SHARED_CREDENTIALS", "RESTIC_PASSWORD"]);
    await expectClean(env);
  });
});

describe("the mark of a restore that wrote nothing (ADR-0038 K5)", () => {
  const apply = OP(2, "-apply");

  async function ended(env: Env, extra: Partial<RestoreRequest> = {}) {
    await env.runner.run(restoreReq(apply, extra));
    return settled(env.runner, apply);
  }

  it("is set when the repository could not be opened, before any container", async () => {
    const noKey = await setup({ steps: upStep });
    await copied(noKey, 2);
    await unlink(noKey.backupKeyFile);
    await expect(ended(noKey)).resolves.toEqual({ jobId: apply, state: "failed", failure: "key_file_missing", snapshot: null, wroteNothing: true });
    expect(noKey.created).toEqual([]);

    // The safety copy went to the other destination: this one holds no repository of the application.
    const noRepo = await setup({ steps: upStep });
    await copied(noRepo, 2, { target: S3_TARGET });
    await expect(ended(noRepo)).resolves.toEqual({ jobId: apply, state: "failed", failure: "other", snapshot: null, wroteNothing: true });
    expect(noRepo.created).toEqual([]);

    const silent = await setup({ steps: upStep });
    await copied(silent, 2, { target: S3_TARGET });
    silent.fetchSpy.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await expect(ended(silent, { target: S3_TARGET })).resolves.toMatchObject({ state: "failed", wroteNothing: true });
    expect(silent.created).toEqual([]);
  });

  it.each([
    [12, "wrong_key"],
    [10, "other"],
  ])("is set when restic exits %i on the first volume: it could not open the repository", async (exitCode, failure) => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_data") ? { exitCode } : upStep(name)) });
    await copied(env, 2);
    await expect(ended(env)).resolves.toEqual({ jobId: apply, state: "failed", failure, snapshot: null, wroteNothing: true });
    expect(env.createdNames()).toEqual([`hp_bk_${apply}_rs_data`]);
  });

  it("is set when the engine has no such image for the first volume's container", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    env.docker.createStatus = () => 404;
    await expect(ended(env)).resolves.toEqual({ jobId: apply, state: "failed", failure: "tool_unavailable", snapshot: null, wroteNothing: true });
  });

  it.each<[string, StepBehavior]>([
    ["exits 1", { exitCode: 1, stderr: "Fatal: boom" }],
    ["exits 3", { exitCode: 3 }],
    ["exits 11", { exitCode: 11 }],
    ["runs out of time", { exitCode: 124 }],
  ])("is not set when the first volume %s: restic may have written", async (_label, behavior) => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_data") ? behavior : upStep(name)) });
    await copied(env, 2);
    const status = await ended(env);
    expect(status).toMatchObject({ state: "failed" });
    expect(status).not.toHaveProperty("wroteNothing");
  });

  it("is not set when a later volume fails, whatever the code: the first one is already written", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_db") ? { exitCode: 12 } : upStep(name)) });
    await copied(env, 2);
    const status = await ended(env);
    expect(status).toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(status).not.toHaveProperty("wroteNothing");

    const second = await setup({ steps: upStep });
    await copied(second, 2);
    second.docker.createStatus = (name) => (name.endsWith("_rs_db") ? 404 : 201);
    const refused = await ended(second);
    expect(refused).toMatchObject({ state: "failed", failure: "tool_unavailable" });
    expect(refused).not.toHaveProperty("wroteNothing");
  });

  it("is not set when the engine fails to create the first container: whether it ran is not known", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    env.docker.createStatus = () => 500;
    const status = await ended(env);
    expect(status).toEqual({ jobId: apply, state: "failed", failure: "other", snapshot: null });
  });

  it("is never set for a restore that succeeded, a copy or a removal", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    await expect(ended(env)).resolves.not.toHaveProperty("wroteNothing");
    const dead = { kind: "local", targetId: `bkt_${"cd".repeat(16)}` } as const;
    await env.runner.run(copyReq(OP(3), { target: dead }));
    await expect(settled(env.runner, OP(3))).resolves.toMatchObject({ state: "failed", failure: "local_target_unmounted" });
    await expect(settled(env.runner, OP(3))).resolves.not.toHaveProperty("wroteNothing");
    await env.runner.run(forgetReq(OP(4, "-forget"), { target: dead }));
    await expect(settled(env.runner, OP(4, "-forget"))).resolves.not.toHaveProperty("wroteNothing");
  });

  it("is kept in the note, so a restart does not lose it, and a note of a later failure has none", async () => {
    const notes = (env: Env): string => path.join(env.tmp, "backup-work", "app-restores", `${apply}.json`);
    const marked = await setup({ steps: (name) => (name.endsWith("_rs_data") ? { exitCode: 12 } : upStep(name)) });
    await copied(marked, 2);
    await ended(marked);
    expect(JSON.parse(await readFile(notes(marked), "utf8"))).toMatchObject({ state: "failed", wroteNothing: true });
    await expect(marked.newRunner().run({ action: "status", jobId: apply })).resolves.toEqual({
      jobId: apply,
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
      wroteNothing: true,
    });

    const later = await setup({ steps: (name) => (name.endsWith("_rs_db") ? { exitCode: 12 } : upStep(name)) });
    await copied(later, 2);
    await ended(later);
    expect(JSON.parse(await readFile(notes(later), "utf8"))).not.toHaveProperty("wroteNothing");
    await expect(later.newRunner().run({ action: "status", jobId: apply })).resolves.not.toHaveProperty("wroteNothing");
  });
});

describe("a restore that tries the second copy of the backup (ADR-0038 K5)", () => {
  const apply = OP(2, "-apply");
  const SECOND_SNAPSHOT = "e5f6a7b8".repeat(8);
  const second = { snapshotId: SECOND_SNAPSHOT, target: S3_TARGET } as const;
  /** The successive containers whose name ends with a key, each with its own behaviour; any other is a good copy step. */
  const scripted =
    (script: Record<string, StepBehavior[]>) =>
    (name: string): StepBehavior => {
      const key = Object.keys(script).find((k) => name.endsWith(k));
      return key === undefined ? upStep(name) : (script[key]?.shift() ?? {});
    };
  const refused = (exitCode: number): StepBehavior => ({ exitCode });
  const snapshotOf = (c: Created | undefined): string | undefined => c?.payload.Cmd?.find((a) => a.endsWith(":/data"))?.split(":")[0];
  const notesDir = (env: Env): string => path.join(env.tmp, "backup-work", "app-restores");

  async function ended(env: Env, extra: Partial<RestoreRequest> = {}) {
    await env.runner.run(restoreReq(apply, extra));
    return settled(env.runner, apply);
  }

  it("restores from the second copy when restic refuses the key of the first, and the first source's containers are gone before it starts", async () => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(env, 2);
    await expect(ended(env, { fallback: second })).resolves.toEqual({ jobId: apply, state: "succeeded", failure: null, snapshot: null });

    const rs = (key: string): string => `hp_bk_${apply}_rs_${key}`;
    expect(env.createdNames()).toEqual([rs("data"), rs("data"), rs("db")]);
    expect(env.created.map(snapshotOf)).toEqual([SNAPSHOT_ID, SECOND_SNAPSHOT, SECOND_SNAPSHOT]);
    // The first source reads the local repository; the second only the repository of the second destination.
    expect(env.created[0]?.payload.HostConfig.Mounts).toEqual([
      { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: true },
    ]);
    expect(env.created[0]?.payload.HostConfig.NetworkMode).toBe("none");
    for (const c of env.created.slice(1)) {
      expect(c.payload.HostConfig.NetworkMode).toBe("hp_backup_net");
      expect(c.payload.HostConfig.Mounts).toBeUndefined();
      expect(c.payload.Env?.join(" ")).toContain(`/panel-backups/prod/stacks/${STACK}`);
      expect(Object.keys(c.secrets).sort()).toEqual(["AWS_SHARED_CREDENTIALS", "RESTIC_PASSWORD"]);
    }
    expect(Object.keys(env.created[0]?.secrets ?? {})).toEqual(["RESTIC_PASSWORD"]);
    // Same name for the same volume: Docker would refuse the second create while the first container still exists.
    const steps = env.requests
      .map((r) => /^\/containers\/create\?name=([^&]+)$/.exec(r.path)?.[1] ?? (r.method === "DELETE" ? `delete ${r.path.split("?")[0]?.replace("/containers/id_", "")}` : null))
      .filter((x): x is string => x !== null);
    expect(steps).toEqual([rs("data"), `delete ${rs("data")}`, rs("data"), rs("db"), `delete ${rs("data")}`, `delete ${rs("db")}`]);
    await expectClean(env);
  });

  it("restores from the second copy when the first destination holds no repository of the application", async () => {
    const env = await setup({ steps: upStep });
    // The safety copy and the second copy are on S3: the local destination has no folder of the application.
    await copied(env, 2, { target: S3_TARGET });
    await expect(ended(env, { fallback: second })).resolves.toMatchObject({ state: "succeeded", failure: null });
    expect(env.created.map(snapshotOf)).toEqual([SECOND_SNAPSHOT, SECOND_SNAPSHOT]);
    expect(env.created.every((c) => c.payload.HostConfig.NetworkMode === "hp_backup_net")).toBe(true);
    await expectClean(env);
  });

  it("restores from the second copy when the first destination does not answer the executor's own check", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    env.fetchSpy.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await expect(ended(env, { target: S3_TARGET, fallback: { snapshotId: SECOND_SNAPSHOT, target: LOCAL_TARGET } })).resolves.toEqual({
      jobId: apply,
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    expect(env.created.map(snapshotOf)).toEqual([SECOND_SNAPSHOT, SECOND_SNAPSHOT]);
    expect(env.created[0]?.payload.HostConfig.Mounts).toEqual([
      { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: true },
    ]);
    await expectClean(env);
  });

  it("restores from the second copy when the network of the first destination cannot be set up", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    env.networkSpy.mockRejectedValueOnce(new Error("the engine refused the network"));
    await expect(ended(env, { target: S3_TARGET, fallback: { snapshotId: SECOND_SNAPSHOT, target: LOCAL_TARGET } })).resolves.toEqual({
      jobId: apply,
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    // The first source never got as far as a container: only the second one ran.
    expect(env.created.map(snapshotOf)).toEqual([SECOND_SNAPSHOT, SECOND_SNAPSHOT]);
    expect(env.networkSpy).toHaveBeenCalledTimes(1);
    await expectClean(env);
  });

  it("never touches the second copy when the first restores", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    await expect(ended(env, { fallback: second })).resolves.toMatchObject({ state: "succeeded" });
    expect(env.created.map(snapshotOf)).toEqual([SNAPSHOT_ID, SNAPSHOT_ID]);
    expect(env.fetchSpy).not.toHaveBeenCalled();
    expect(env.networkSpy).not.toHaveBeenCalled();
  });

  it.each<[string, StepBehavior]>([
    ["exits 1", { exitCode: 1, stderr: "Fatal: boom" }],
    ["exits 3", { exitCode: 3 }],
    ["exits 11", { exitCode: 11 }],
    ["runs out of time", { exitCode: 124 }],
  ])("does not try the second copy when restic %s on the first volume: it may have written", async (_label, behavior) => {
    const env = await setup({ steps: scripted({ _rs_data: [behavior] }) });
    await copied(env, 2);
    const status = await ended(env, { fallback: second });
    expect(status).toMatchObject({ state: "failed" });
    expect(status).not.toHaveProperty("wroteNothing");
    expect(env.createdNames()).toEqual([`hp_bk_${apply}_rs_data`]);
    expect(env.fetchSpy).not.toHaveBeenCalled();
    await expectClean(env);
  });

  it("does not try the second copy when a later volume of the first fails, whatever the code", async () => {
    const env = await setup({ steps: scripted({ _rs_db: [refused(12)] }) });
    await copied(env, 2);
    const status = await ended(env, { fallback: second });
    expect(status).toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(status).not.toHaveProperty("wroteNothing");
    expect(env.createdNames()).toEqual([`hp_bk_${apply}_rs_data`, `hp_bk_${apply}_rs_db`]);

    const refusedCreate = await setup({ steps: upStep });
    await copied(refusedCreate, 2);
    refusedCreate.docker.createStatus = (name) => (name.endsWith("_rs_db") ? 404 : 201);
    const notCreated = await ended(refusedCreate, { fallback: second });
    expect(notCreated).toMatchObject({ state: "failed", failure: "tool_unavailable" });
    expect(notCreated).not.toHaveProperty("wroteNothing");
    expect(refusedCreate.createdNames()).toEqual([`hp_bk_${apply}_rs_data`]);
  });

  it("does not try the second copy when the engine fails to create the first container: whether it ran is not known", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    env.docker.createStatus = () => 500;
    await expect(ended(env, { fallback: second })).resolves.toEqual({ jobId: apply, state: "failed", failure: "other", snapshot: null });
    expect(env.fetchSpy).not.toHaveBeenCalled();
  });

  it("fails with the mark, and the class of the last source, when both could not be opened", async () => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12), refused(10)] }) });
    await copied(env, 2);
    await expect(ended(env, { fallback: second })).resolves.toEqual({
      jobId: apply,
      state: "failed",
      failure: "other",
      snapshot: null,
      wroteNothing: true,
    });
    expect(env.created.map(snapshotOf)).toEqual([SNAPSHOT_ID, SECOND_SNAPSHOT]);
    await expectClean(env);

    // The second destination is not there at all: the guard refuses it before any container, and that carries the mark too.
    const absent = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(absent, 2);
    const elsewhere = { kind: "local", targetId: `bkt_${"cd".repeat(16)}` } as const;
    await expect(ended(absent, { fallback: { snapshotId: SECOND_SNAPSHOT, target: elsewhere } })).resolves.toMatchObject({
      state: "failed",
      failure: "local_target_unmounted",
      wroteNothing: true,
    });
    expect(absent.createdNames()).toEqual([`hp_bk_${apply}_rs_data`]);
    await expect(stat(path.join(absent.root, elsewhere.targetId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails without the mark when the second copy fails where restic may have written", async () => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12), refused(11)] }) });
    await copied(env, 2);
    const status = await ended(env, { fallback: second });
    expect(status).toEqual({ jobId: apply, state: "failed", failure: "repository_locked", snapshot: null });
    expect(status).not.toHaveProperty("wroteNothing");

    const later = await setup({ steps: scripted({ _rs_data: [refused(12)], _rs_db: [refused(12)] }) });
    await copied(later, 2);
    const afterFirstVolume = await ended(later, { fallback: second });
    expect(afterFirstVolume).toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(afterFirstVolume).not.toHaveProperty("wroteNothing");
    expect(later.createdNames()).toEqual([`hp_bk_${apply}_rs_data`, `hp_bk_${apply}_rs_data`, `hp_bk_${apply}_rs_db`]);

    const unknown = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(unknown, 2);
    // The engine fails to create the second source's first container: whether it ran is not known.
    unknown.docker.createStatus = (name) => (unknown.created.length >= 1 && name.endsWith("_rs_data") ? 500 : 201);
    const notKnown = await ended(unknown, { fallback: second });
    expect(notKnown).toEqual({ jobId: apply, state: "failed", failure: "other", snapshot: null });
  });

  it.each<[string, Error | number]>([
    ["the request to the engine fails", new Error("engine socket closed")],
    ["the engine answers 500", 500],
  ])("does not try the second copy when the clean-up between the two sources left the first container: %s", async (_label, fault) => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(env, 2);
    env.docker.removalFaults.push(fault);
    // The container keeps its name, so the second source's container of that name would be refused by the engine.
    await expect(ended(env, { fallback: second })).resolves.toEqual({
      jobId: apply,
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
      wroteNothing: true,
    });
    expect(env.createdNames()).toEqual([`hp_bk_${apply}_rs_data`]);
    expect(env.fetchSpy).not.toHaveBeenCalled();
    // The end of the job removes it again.
    const container = `/containers/id_hp_bk_${apply}_rs_data`;
    expect(env.requests.filter((r) => r.method === "DELETE").map((r) => r.path.split("?")[0])).toEqual([container, container]);
    await expectClean(env);
  });

  it("goes on to the second copy when the container of the first is already gone", async () => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(env, 2);
    env.docker.removalFaults.push(404);
    await expect(ended(env, { fallback: second })).resolves.toMatchObject({ state: "succeeded" });
    expect(env.created.map(snapshotOf)).toEqual([SNAPSHOT_ID, SECOND_SNAPSHOT, SECOND_SNAPSHOT]);
    await expectClean(env);
  });

  it("keeps one note and one status for the job, with the mark only when every source tried carries it", async () => {
    const noteOf = async (env: Env): Promise<Record<string, unknown>> => {
      expect(await readdir(notesDir(env))).toEqual([`${apply}.json`]);
      return JSON.parse(await readFile(path.join(notesDir(env), `${apply}.json`), "utf8")) as Record<string, unknown>;
    };
    const good = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(good, 2);
    await ended(good, { fallback: second });
    expect(await noteOf(good)).toMatchObject({ jobId: apply, state: "succeeded", failure: null });
    expect(await noteOf(good)).not.toHaveProperty("wroteNothing");
    await expect(good.newRunner().run({ action: "status", jobId: apply })).resolves.toEqual({ jobId: apply, state: "succeeded", failure: null, snapshot: null });

    const both = await setup({ steps: scripted({ _rs_data: [refused(12), refused(12)] }) });
    await copied(both, 2);
    await ended(both, { fallback: second });
    expect(await noteOf(both)).toMatchObject({ state: "failed", failure: "wrong_key", wroteNothing: true });

    const last = await setup({ steps: scripted({ _rs_data: [refused(12), { exitCode: 1, stderr: "Fatal: boom" }] }) });
    await copied(last, 2);
    await ended(last, { fallback: second });
    expect(await noteOf(last)).toMatchObject({ state: "failed" });
    expect(await noteOf(last)).not.toHaveProperty("wroteNothing");
  });

  it("holds the lane and the safety copy rule for both sources: a request sent twice answers the job it started", async () => {
    const env = await setup({ steps: scripted({ _rs_data: [refused(12)] }) });
    await copied(env, 2);
    await env.runner.run(restoreReq(apply, { fallback: second }));
    await env.runner.run(restoreReq(apply, { fallback: second }));
    await expect(settled(env.runner, apply)).resolves.toMatchObject({ state: "succeeded" });
    expect(env.createdNames()).toEqual([`hp_bk_${apply}_rs_data`, `hp_bk_${apply}_rs_data`, `hp_bk_${apply}_rs_db`]);

    // No safety copy, no restore, whatever the second source.
    const none = await setup({ steps: upStep });
    await expect(none.runner.run(restoreReq(OP(8, "-apply"), { fallback: second }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(none.created).toEqual([]);
  });
});

describe("the safety copy a write-back needs (HARNESS.md, ADR-0038 K5)", () => {
  async function expectNoWriteBack(runner: BackupRunner, env: Env, req: RestoreRequest): Promise<void> {
    await expect(runner.run(req)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(env.created).toEqual([]);
    await expect(runner.run({ action: "status", jobId: req.jobId })).resolves.toMatchObject({ state: "unknown" });
  }

  it("refuses a write-back without a good copy of the same application under the same operation, before any container", async () => {
    const env = await setup({ steps: (name) => (name === `hp_bk_${OP(3)}_up` ? { exitCode: 12 } : upStep(name)) });
    await expectNoWriteBack(env.runner, env, restoreReq(OP(2, "-apply")));
    // A good copy of another operation (the backup being restored, say) is not the safety copy.
    await copied(env, 90);
    await expectNoWriteBack(env.runner, env, restoreReq(OP(2, "-apply")));
    // The copy of the operation failed.
    await env.runner.run(copyReq(OP(3)));
    await expect(settled(env.runner, OP(3))).resolves.toMatchObject({ state: "failed" });
    env.created.length = 0;
    await expectNoWriteBack(env.runner, env, restoreReq(OP(3, "-apply")));
    // The copy under that operation id is another application's.
    await copied(env, 4, { stackId: OTHER_STACK, volumeKeys: ["data"] });
    await expectNoWriteBack(env.runner, env, restoreReq(OP(4, "-apply")));
    // The lane and the job slot are free again.
    await copied(env, 5);
  });

  it("refuses a write-back of a volume its safety copy did not save", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2, { volumeKeys: ["data"] });
    await expectNoWriteBack(env.runner, env, restoreReq(OP(2, "-apply"), { volumeKeys: ["data", "db"] }));
    await expect(env.runner.run(restoreReq(OP(2, "-apply"), { volumeKeys: ["data"] }))).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "succeeded" });
  });

  it("refuses a write-back after an executor restart: the safety copy it saw went with the process", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    await expectNoWriteBack(env.newRunner(), env, restoreReq(OP(2, "-apply")));
  });

  it.each([
    ["the first", ""],
    ["the second", "-t2"],
  ])("writes back when only %s of the two safety copies is good", async (_label, good) => {
    const bad = good === "" ? "-t2" : "";
    const env = await setup({ steps: (name) => (name === `hp_bk_${OP(2, bad)}_up` ? { exitCode: 12 } : upStep(name)) });
    // The backup being restored, on the local destination the write-back reads.
    await copied(env, 90);
    await env.runner.run(copyReq(OP(2, bad), { target: S3_TARGET }));
    await expect(settled(env.runner, OP(2, bad))).resolves.toMatchObject({ state: "failed", failure: "wrong_key" });
    await copied(env, 2, good === "" ? {} : { target: S3_TARGET }, good);
    await expect(env.runner.run(restoreReq(OP(2, "-apply")))).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(2, "-apply"))).resolves.toMatchObject({ state: "succeeded" });
  });

  it("answers a write-back sent twice with the job it started, never with a second run", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const first = await env.runner.run(restoreReq(OP(2, "-apply")));
    await expect(env.runner.run(restoreReq(OP(2, "-apply")))).resolves.toEqual(first);
    const done = await settled(env.runner, OP(2, "-apply"));
    expect(done).toMatchObject({ state: "succeeded" });
    await expect(env.runner.run(restoreReq(OP(2, "-apply")))).resolves.toEqual(done);
    expect(env.createdNames()).toEqual([`hp_bk_${OP(2, "-apply")}_rs_data`, `hp_bk_${OP(2, "-apply")}_rs_db`]);
  });
});

describe("the end of a restore job survives a restart of the executor (ADR-0038 K6)", () => {
  const notesDir = (env: Env): string => path.join(env.tmp, "backup-work", "app-restores");
  const noteFiles = async (env: Env): Promise<string[]> => (await readdir(notesDir(env)).catch(() => [])).sort();
  const HOUR = 3_600_000;
  /** An executor started a day and an hour later than the one that ran the jobs. */
  const nextDay = (env: Env): BackupRunner => new BackupRunner({ ...env.deps, now: () => Date.now() + 25 * HOUR });

  async function restored(env: Env, n = 2): Promise<void> {
    await copied(env, n);
    await env.runner.run(restoreReq(OP(n, "-apply")));
    await settled(env.runner, OP(n, "-apply"));
  }
  const noteOf = async (env: Env, n = 2): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(notesDir(env), `${OP(n, "-apply")}.json`), "utf8")) as Record<string, unknown>;
  const status = (runner: BackupRunner, n = 2) => runner.run({ action: "status", jobId: OP(n, "-apply") });

  it("answers a restore that ended well after the executor is built again", async () => {
    const env = await setup({ steps: upStep });
    await restored(env);
    await expect(status(env.newRunner())).resolves.toEqual({ jobId: OP(2, "-apply"), state: "succeeded", failure: null, snapshot: null });
  });

  it("answers the failure class of a restore that failed", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_rs_data") ? { exitCode: 12 } : upStep(name)) });
    await restored(env);
    // Exit 12 on the first volume: restic could not open the repository, so nothing was written (the mark).
    await expect(status(env.newRunner())).resolves.toEqual({
      jobId: OP(2, "-apply"),
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
      wroteNothing: true,
    });
  });

  it("keeps the job, the application and the end of it, and nothing of the data or the destination", async () => {
    const env = await setup({ steps: upStep });
    await restored(env);
    expect(await noteOf(env)).toEqual({
      v: 1,
      jobId: OP(2, "-apply"),
      stackId: STACK,
      state: "succeeded",
      failure: null,
      endedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    const text = await readFile(path.join(notesDir(env), `${OP(2, "-apply")}.json`), "utf8");
    for (const secret of [SNAPSHOT_ID, TARGET_ID, "hp_appvol_", BACKUP_KEY]) expect(text).not.toContain(secret);
  });

  it("keeps no note for a copy, a removal or a restore that is still running", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    await env.runner.run(forgetReq(OP(4, "-forget")));
    await settled(env.runner, OP(4, "-forget"));
    expect(await noteFiles(env)).toEqual([]);

    const writing = env.gate(/_rs_data\/start/);
    await env.runner.run(restoreReq(OP(2, "-apply")));
    await writing.reached;
    expect(await noteFiles(env)).toEqual([]);
    // A job that was cut off in the middle is not known after a restart: the panel then leaves the application stopped.
    await expect(status(env.newRunner())).resolves.toMatchObject({ state: "unknown" });
    writing.release();
    await settled(env.runner, OP(2, "-apply"));
    expect(await noteFiles(env)).toEqual([`${OP(2, "-apply")}.json`]);
  });

  it("still refuses a write-back after a restart when a note says the restore ended well", async () => {
    const env = await setup({ steps: upStep });
    await restored(env);
    env.created.length = 0;
    const rebuilt = env.newRunner();
    await expect(rebuilt.run(restoreReq(OP(2, "-apply")))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(env.created).toEqual([]);
    // The note answers for the job it records; it never counted as the safety copy.
    await expect(status(rebuilt)).resolves.toMatchObject({ state: "succeeded" });
  });

  it.each<[string, (note: Record<string, unknown>, file: string) => Promise<void>]>([
    ["is not JSON", (_note, file) => writeFile(file, "{ not json")],
    ["names another job", (note, file) => writeFile(file, JSON.stringify({ ...note, jobId: OP(3, "-apply") }))],
    ["says succeeded with a failure class", (note, file) => writeFile(file, JSON.stringify({ ...note, failure: "other" }))],
    ["says succeeded with the mark of a write-back that wrote nothing", (note, file) => writeFile(file, JSON.stringify({ ...note, wroteNothing: true }))],
    ["holds a field that is not its own", (note, file) => writeFile(file, JSON.stringify({ ...note, snapshotId: SNAPSHOT_ID }))],
    [
      "is a link to a good note",
      async (_note, file) => {
        await rename(file, `${file}.real`);
        await symlink(`${file}.real`, file);
      },
    ],
  ])("answers unknown, never succeeded, when a note %s", async (_label, damage) => {
    const env = await setup({ steps: upStep });
    await restored(env);
    const file = path.join(notesDir(env), `${OP(2, "-apply")}.json`);
    await damage(await noteOf(env), file);
    await expect(status(env.newRunner())).resolves.toEqual({ jobId: OP(2, "-apply"), state: "unknown", failure: null, snapshot: null });
  });

  it("answers unknown for a note older than a status is kept", async () => {
    const env = await setup({ steps: upStep });
    await restored(env);
    await expect(status(nextDay(env))).resolves.toMatchObject({ state: "unknown" });
  });

  it("removes at startup the notes that are old and touches nothing else, the notes of sites included", async () => {
    const env = await setup({ steps: upStep });
    await restored(env);
    const recent = OP(7, "-apply");
    const ended = new Date(Date.now() + 24 * HOUR).toISOString();
    await writeFile(
      path.join(notesDir(env), `${recent}.json`),
      JSON.stringify({ v: 1, jobId: recent, stackId: STACK, state: "failed", failure: "other", endedAt: ended }),
    );
    await writeFile(path.join(notesDir(env), "readme.txt"), "not a note");
    await writeFile(path.join(notesDir(env), `${OP(8)}.json`), "a name of a site note");
    const siteNotes = path.join(env.tmp, "backup-work", "restores");
    await writeRestoreNote(siteNotes, {
      v: 1,
      jobId: OP(9),
      siteId: "site_1",
      serviceInstanceId: "svc_1",
      stage: "ended",
      state: "succeeded",
      failure: null,
      endedAt: ended,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await nextDay(env).settleRestores();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }

    expect(await noteFiles(env)).toEqual([`${recent}.json`, "readme.txt", `${OP(8)}.json`].sort());
    expect(await readdir(siteNotes)).toEqual([`${OP(9)}.json`]);
  });
});

describe("the removal of an application's snapshots", () => {
  it("unlocks the repository without creating it, then forgets and prunes the listed snapshots", async () => {
    const env = await setup({ steps: upStep });
    await copied(env);
    const second = "0f".repeat(32);
    await env.runner.run(forgetReq(OP(3, "-forget"), { snapshotIds: [SNAPSHOT_ID, second] }));
    await expect(settled(env.runner, OP(3, "-forget"))).resolves.toEqual({
      jobId: OP(3, "-forget"),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(3, "-forget")}_repo`, `hp_bk_${OP(3, "-forget")}_forget`]);
    const [repo, forget] = env.created;
    expect(repo?.payload.Env).toContain("HP_INIT=0");
    expect(forget?.payload.Cmd).toEqual(["forget", "--prune", SNAPSHOT_ID, second]);
    for (const c of env.created) {
      expect(c.payload.HostConfig.CapAdd).toBeUndefined();
      expect(c.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([]);
      expect(c.payload.HostConfig.Mounts).toEqual([
        { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: false },
      ]);
    }
    await expectClean(env);
  });

  it("has nothing to remove when the repository does not exist", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_repo") ? { exitCode: 10 } : {}) });
    await env.runner.run(forgetReq(OP(3, "-forget")));
    await expect(settled(env.runner, OP(3, "-forget"))).resolves.toMatchObject({ state: "succeeded", failure: null });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(3, "-forget")}_repo`]);
    await expectClean(env);
  });

  it("fails when the repository cannot be opened or the removal fails", async () => {
    const wrongKey = await setup({ steps: (name) => (name.endsWith("_repo") ? { exitCode: 12 } : {}) });
    await wrongKey.runner.run(forgetReq(OP(3, "-forget")));
    await expect(settled(wrongKey.runner, OP(3, "-forget"))).resolves.toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(wrongKey.createdNames()).toEqual([`hp_bk_${OP(3, "-forget")}_repo`]);

    const locked = await setup({ steps: (name) => (name.endsWith("_forget") ? { exitCode: 11 } : {}) });
    await locked.runner.run(forgetReq(OP(3, "-forget")));
    await expect(settled(locked.runner, OP(3, "-forget"))).resolves.toMatchObject({ state: "failed", failure: "repository_locked" });
    await expectClean(locked);
  });

  it("does not look at the application: a deleted or running one can still lose its old snapshots", async () => {
    const env = await setup();
    env.docker.containers = [containerView("running")];
    env.docker.volumes.clear();
    await env.runner.run(forgetReq(OP(3, "-forget")));
    await expect(settled(env.runner, OP(3, "-forget"))).resolves.toMatchObject({ state: "succeeded" });
    expect(env.lists()).toBe(0);
    expect(env.requests.filter((r) => r.path.startsWith("/volumes/"))).toEqual([]);
  });
});

describe("the removal of the snapshots of copies that lost their snapshot id (ADR-0038 K7)", () => {
  const listed = (id: string, tag: string, extra: Record<string, unknown> = {}) => ({
    id,
    short_id: id.slice(0, 8),
    time: "2026-01-01T00:00:00Z",
    paths: ["/data/data"],
    hostname: "hp-backup",
    tags: [tag],
    ...extra,
  });
  const forgetJobs = (jobId: string, jobIds: string[], extra: Record<string, unknown> = {}): ForgetRequest =>
    ({ action: "stackForget", jobId, stackId: STACK, target: LOCAL_TARGET, jobIds, ...extra }) as ForgetRequest;
  /** What `restic snapshots --tag <job> --json` prints for each job: one line, nothing else. */
  const listing =
    (byTag: Record<string, readonly unknown[]>, exitCode = 0) =>
    (name: string): StepBehavior => {
      const at = /_ls_(\d+)$/.exec(name);
      if (at === null) return {};
      const tag = Object.keys(byTag)[Number(at[1])] ?? "";
      return { exitCode, stdout: JSON.stringify(byTag[tag] ?? []) };
    };
  const second = "0f".repeat(32);
  const FORGET = OP(9, "-forget");

  it("finds the snapshots of each job by its tag, one tag a call, and forgets those and only those", async () => {
    const env = await setup({ steps: listing({ [OP(1)]: [listed(SNAPSHOT_ID, OP(1))], [OP(2, "-t2")]: [listed(second, OP(2, "-t2"))] }) });
    await env.runner.run(forgetJobs(FORGET, [OP(1), OP(2, "-t2")]));
    await expect(settled(env.runner, FORGET)).resolves.toEqual({ jobId: FORGET, state: "succeeded", failure: null, snapshot: null });

    expect(env.createdNames()).toEqual([
      `hp_bk_${FORGET}_repo`,
      `hp_bk_${FORGET}_ls_0`,
      `hp_bk_${FORGET}_ls_1`,
      `hp_bk_${FORGET}_forget`,
    ]);
    const [repo, ls0, ls1, forget] = env.created;
    expect(repo?.payload.Env).toContain("HP_INIT=0");
    expect(ls0?.payload.Cmd).toEqual(["snapshots", "-q", "--tag", OP(1), "--json"]);
    expect(ls1?.payload.Cmd).toEqual(["snapshots", "-q", "--tag", OP(2, "-t2"), "--json"]);
    expect(forget?.payload.Cmd).toEqual(["forget", "--prune", SNAPSHOT_ID, second]);
    for (const c of env.created) {
      expect(c.payload.HostConfig.CapAdd).toBeUndefined();
      expect(c.payload.HostConfig.Binds?.filter((b) => b.startsWith("hp_appvol_"))).toEqual([]);
    }
    await expectClean(env);
  });

  it("reads a listing longer than one log line, and adds the snapshot ids it was given", async () => {
    const wide = listed(SNAPSHOT_ID, OP(1), { paths: Array.from({ length: 60 }, (_, i) => `/data/${"v".repeat(40)}${String(i)}`) });
    const env = await setup({ steps: listing({ [OP(1)]: [wide] }) });
    expect(JSON.stringify([wide]).length).toBeGreaterThan(2_000);
    await env.runner.run(forgetJobs(FORGET, [OP(1)], { snapshotIds: [second, SNAPSHOT_ID] }));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "succeeded", failure: null });
    // Each id once, the ones asked by id first.
    expect(env.created.at(-1)?.payload.Cmd).toEqual(["forget", "--prune", second, SNAPSHOT_ID]);
    await expectClean(env);
  });

  it("has nothing to forget when no snapshot carries the tag: the job succeeds and no forget runs", async () => {
    const env = await setup({ steps: listing({ [OP(1)]: [] }) });
    await env.runner.run(forgetJobs(FORGET, [OP(1)]));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "succeeded", failure: null });
    expect(env.createdNames()).toEqual([`hp_bk_${FORGET}_repo`, `hp_bk_${FORGET}_ls_0`]);
    await expectClean(env);
  });

  it("still forgets the snapshot ids it was given when a job's tag finds nothing", async () => {
    const env = await setup({ steps: listing({ [OP(1)]: [] }) });
    await env.runner.run(forgetJobs(FORGET, [OP(1)], { snapshotIds: [SNAPSHOT_ID] }));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "succeeded" });
    expect(env.created.at(-1)?.payload.Cmd).toEqual(["forget", "--prune", SNAPSHOT_ID]);
  });

  it("has nothing to list when the repository does not exist", async () => {
    const env = await setup({ steps: (name) => (name.endsWith("_repo") ? { exitCode: 10 } : {}) });
    await env.runner.run(forgetJobs(FORGET, [OP(1)]));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "succeeded", failure: null });
    expect(env.createdNames()).toEqual([`hp_bk_${FORGET}_repo`]);
  });

  it("forgets nothing it cannot prove carries the tag: a snapshot of another tag, a bad id or a stranger in the answer fails the job", async () => {
    const answers: unknown[][] = [
      [listed(SNAPSHOT_ID, OP(7))],
      [listed(SNAPSHOT_ID, OP(1)), listed(second, OP(1, "-t2"))],
      [listed(SNAPSHOT_ID, OP(1), { tags: [] })],
      [listed(SNAPSHOT_ID, OP(1), { tags: undefined })],
      [listed("latest", OP(1))],
      [listed(SNAPSHOT_ID.toUpperCase(), OP(1))],
      [{ short_id: "a1b2c3d4", tags: [OP(1)] }],
      [null],
      [listed(`${SNAPSHOT_ID}:/etc`, OP(1))],
    ];
    for (const answer of answers) {
      const env = await setup({ steps: listing({ [OP(1)]: answer }) });
      await env.runner.run(forgetJobs(FORGET, [OP(1)]));
      await expect(settled(env.runner, FORGET), JSON.stringify(answer)).resolves.toMatchObject({ state: "failed", failure: "other" });
      expect(env.createdNames().some((n) => n.endsWith("_forget")), JSON.stringify(answer)).toBe(false);
      await expectClean(env);
    }
  });

  it("fails the job, and forgets nothing, when a listing cannot be read", async () => {
    const wrong = { exitCode: 12, stdout: "", stderr: "Fatal: wrong password" };
    const cases: Array<[string, StepBehavior, string]> = [
      ["not json", { stdout: "Fatal: something" }, "other"],
      ["not an array", { stdout: JSON.stringify({ id: SNAPSHOT_ID }) }, "other"],
      ["groups, not snapshots", { stdout: JSON.stringify([{ group_key: {}, snapshots: [listed(SNAPSHOT_ID, OP(1))] }]) }, "other"],
      ["no answer at all", { stdout: "" }, "other"],
      ["a locked repository", { exitCode: 11, stdout: "", stderr: "Fatal: repository is already locked" }, "repository_locked"],
      ["a wrong key", wrong, "wrong_key"],
      ["a timeout", { exitCode: 124, stdout: "" }, "timeout"],
      ["an answer past the ceiling", { stdout: JSON.stringify([listed(SNAPSHOT_ID, OP(1), { paths: ["/".padEnd(400_000, "x")] })]) }, "other"],
    ];
    for (const [label, behavior, failure] of cases) {
      const env = await setup({ steps: (name) => (name.endsWith("_ls_0") ? behavior : {}) });
      await env.runner.run(forgetJobs(FORGET, [OP(1)]));
      await expect(settled(env.runner, FORGET), label).resolves.toMatchObject({ state: "failed", failure });
      expect(env.createdNames().some((n) => n.endsWith("_forget")), label).toBe(false);
      await expectClean(env);
    }
  });

  it("does not forget part of the list when one of its listings fails", async () => {
    const env = await setup({
      steps: (name) =>
        name.endsWith("_ls_0")
          ? { stdout: JSON.stringify([listed(SNAPSHOT_ID, OP(1))]) }
          : name.endsWith("_ls_1")
            ? { exitCode: 1, stdout: "", stderr: "Fatal: boom" }
            : {},
    });
    await env.runner.run(forgetJobs(FORGET, [OP(1), OP(2)]));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "failed" });
    expect(env.createdNames().some((n) => n.endsWith("_forget"))).toBe(false);
  });

  it("fails, rather than forget a part, when the listings find more than one removal can take", async () => {
    const many = Array.from({ length: 101 }, (_, i) => listed(i.toString(16).padStart(64, "0"), OP(1)));
    const env = await setup({ steps: listing({ [OP(1)]: many }) });
    await env.runner.run(forgetJobs(FORGET, [OP(1)]));
    await expect(settled(env.runner, FORGET)).resolves.toMatchObject({ state: "failed", failure: "other" });
    expect(env.createdNames().some((n) => n.endsWith("_forget"))).toBe(false);
  });

  it("refuses, before any container, a request that names neither a snapshot nor a job, or a name that is not a copy's job id", async () => {
    for (const req of [
      forgetJobs(FORGET, [], { snapshotIds: undefined }),
      forgetJobs(FORGET, [`${OP(1)}-apply`]),
      forgetJobs(FORGET, [`${OP(1)}; rm -rf /`]),
      forgetJobs(FORGET, Array.from({ length: 101 }, (_, i) => OP(i + 1))),
    ]) {
      const env = await setup();
      await expect(env.runner.run(req)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(env.created).toEqual([]);
      await expect(env.runner.run({ action: "status", jobId: FORGET })).resolves.toMatchObject({ state: "unknown" });
    }
  });
});

describe("the job lane of an application", () => {
  /** A copy held inside its upload container until `release()` is called. */
  async function held() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const env = await setup({
      steps: (name) => (name === `hp_bk_${OP(1)}_up` ? { stdout: summaryLine(), onStart: () => gate } : upStep(name)),
    });
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    return { env, release };
  }

  it("runs one job at a time for an application", async () => {
    const { env, release } = await held();
    await expect(env.runner.run(copyReq(OP(2)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(env.runner.run(restoreReq(OP(2, "-apply")))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(env.runner.run(forgetReq(OP(2, "-forget")))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    // Another application is another lane.
    await expect(env.runner.run(copyReq(OP(3), { stackId: OTHER_STACK, volumeKeys: ["data"] }))).resolves.toMatchObject({
      state: "running",
    });
    release();
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    await expect(settled(env.runner, OP(3))).resolves.toMatchObject({ state: "succeeded" });
    await expect(env.runner.run(copyReq(OP(2)))).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(2))).resolves.toMatchObject({ state: "succeeded" });
  });

  it("answers a request sent twice with the job it already started, without checking the application again", async () => {
    const { env, release } = await held();
    // One check: the application's containers, then its job containers.
    expect(env.lists()).toBe(2);
    // By now the application could be running again: the job that was accepted is not judged a second time.
    env.docker.containers = [containerView("running")];
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ jobId: OP(1), state: "running" });
    expect(env.lists()).toBe(2);
    release();
    const done = await settled(env.runner, OP(1));
    expect(done).toMatchObject({ state: "succeeded", snapshot: { snapshotId: SNAPSHOT_ID } });
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toEqual(done);
    expect(env.lists()).toBe(2);
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_repo`, `hp_bk_${OP(1)}_up`]);
  });

  it("keeps a site with the same id in a lane of its own", async () => {
    const { env, release } = await held();
    // A site job on the id of the application is not blocked by the application's lane (it fails later for its own reasons).
    await expect(
      env.runner.run({ action: "forget", jobId: OP(4, "-forget"), siteId: STACK, target: LOCAL_TARGET, snapshotIds: [SNAPSHOT_ID] }),
    ).resolves.toMatchObject({ state: "running" });
    release();
    await settled(env.runner, OP(1));
    await settled(env.runner, OP(4, "-forget"));
  });

  it("forgets its jobs with the process: after a restart the answer is unknown", async () => {
    const env = await setup({ steps: upStep });
    await env.runner.run(copyReq(OP(1)));
    await settled(env.runner, OP(1));
    await expect(env.newRunner().run({ action: "status", jobId: OP(1) })).resolves.toMatchObject({
      jobId: OP(1),
      state: "unknown",
    });
  });
});

describe("the stack engine and a job of the same application (ADR-0038 K4)", () => {
  const REF = { stackId: STACK, organizationId: ORG };
  const BACKUP_RUNNING = {
    code: "RESOURCE_LOCKED",
    reason: "STACK_BUSY",
    message: "A backup or a restore of this application is running",
  };

  /**
   * The stack engine of the same executor on a Docker of its own, sharing the runner's lanes as the production adapter
   * does. Its list of the application's job containers reads the runner's Docker, where the jobs run.
   */
  async function stackEngine(env: Env) {
    const fake = createAppStackFakeEngine();
    const plan = appStackTestPlan(REF);
    const request: AppStackDockerRequest = async (method, endpointPath, body, options) =>
      method === "GET" && endpointPath.includes(encodeURIComponent(`io.hostingpanel.app_backup_of=${STACK}`))
        ? { statusCode: 200, body: Buffer.from(JSON.stringify(env.docker.jobs)) }
        : fake.request(method, endpointPath, body, options);
    const engine = new AppStackEngine({
      request,
      secretsRootDir: await mkdtemp(path.join(env.tmp, "app-secrets-")),
      pullMissingImages: false,
      allowlist: TEST_ALLOWLIST,
      routes: { write: async () => ({ changed: false, hostnames: [] }), remove: async () => false, read: async () => [] },
      proxy: { containerName: "hp_ingress_proxy_test", ensure: async () => undefined },
      readLogs: async () => [],
      backupLanes: env.runner,
    });
    for (const { image } of plan.components) fake.images.set(image, { repoDigests: [image] });
    await engine.prepareAppStack({ plan });
    await engine.createAppStackComponents({ plan });
    fake.log.length = 0;
    const web = { plan, componentKey: "web", secretFileContents: [] };
    return {
      engine,
      fake,
      plan,
      /** The calls that would make the application run, or change what it is made of, under a job. */
      guarded: [
        () => engine.startAppStackComponent(web),
        () => engine.restartAppStackComponent(web),
        () => engine.removeAppStackComponents({ plan, componentKeys: ["worker"] }),
        () => engine.createAppStackComponents({ plan }),
        () => engine.removeAppStack({ ...REF, removeVolumes: true }),
      ],
    };
  }
  type StackEngine = Awaited<ReturnType<typeof stackEngine>>;

  async function expectEngineRefused(s: StackEngine): Promise<void> {
    for (const call of s.guarded) await expect(call()).rejects.toMatchObject(BACKUP_RUNNING);
    expect(s.fake.log).toEqual([]);
  }

  async function expectEngineFree(s: StackEngine): Promise<void> {
    for (const call of s.guarded) await expect(call()).resolves.toBeDefined();
  }

  /** Bounded by time, not by turns of the event loop: what it waits for may follow file work, slow on a loaded runner. */
  async function until(done: () => boolean): Promise<void> {
    const deadline = performance.now() + 5_000;
    while (!done() && performance.now() < deadline) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done()).toBe(true);
  }

  it("refuses start, restart, create and remove while a restore writes, before any Engine request; stop passes", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const s = await stackEngine(env);
    const apply = OP(2, "-apply");
    const writing = env.gate(new RegExp(`^POST /containers/id_hp_bk_${apply}_rs_data/start$`));
    await expect(env.runner.run(restoreReq(apply))).resolves.toMatchObject({ state: "running" });
    await writing.reached;
    await expectEngineRefused(s);
    // Stopping never harms a copy or a restore.
    await expect(s.engine.stopAppStack(REF)).resolves.toMatchObject({ components: expect.any(Array) });
    writing.release();
    await expect(settled(env.runner, apply)).resolves.toMatchObject({ state: "succeeded" });
    await expectEngineFree(s);
  });

  it("holds the lane from the acceptance of a job, before its first container, to the end of its clean-up after a kill", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const s = await stackEngine(env);
    const apply = OP(2, "-apply");
    const creating = env.gate(new RegExp(`^POST /containers/create\\?name=hp_bk_${apply}_rs_data$`));
    const hung = env.gate(new RegExp(`^POST /containers/id_hp_bk_${apply}_rs_data/wait$`));
    const removing = env.gate(new RegExp(`^DELETE /containers/id_hp_bk_${apply}_rs_data\\?`));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(async () => vi.useRealTimers());

    await env.runner.run(restoreReq(apply));
    await creating.reached;
    await expectEngineRefused(s);
    creating.release();
    await hung.reached;
    await vi.advanceTimersByTimeAsync(BACKUP_RESTORE_FETCH_TIMEOUT_MS);
    await removing.reached;
    expect(env.requests).toContainEqual(expect.objectContaining({ method: "POST", path: `/containers/id_hp_bk_${apply}_rs_data/kill` }));
    await expectEngineRefused(s);
    removing.release();
    hung.release();
    await expect(settled(env.runner, apply)).resolves.toMatchObject({ state: "failed", failure: "timeout" });
    await expectEngineFree(s);
  });

  it("refuses start, restart, create and remove while a job container whose kill and removal failed still runs, after the lane is free", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const s = await stackEngine(env);
    const apply = OP(2, "-apply");
    const hung = env.gate(new RegExp(`^POST /containers/id_hp_bk_${apply}_rs_data/wait$`));
    env.docker.jobRemovalStatus = 500;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(async () => vi.useRealTimers());

    await env.runner.run(restoreReq(apply));
    await hung.reached;
    await vi.advanceTimersByTimeAsync(BACKUP_RESTORE_FETCH_TIMEOUT_MS);
    hung.release();
    await expect(settled(env.runner, apply)).resolves.toMatchObject({ state: "failed", failure: "timeout" });
    expect(env.requests).toContainEqual(expect.objectContaining({ method: "POST", path: `/containers/id_hp_bk_${apply}_rs_data/kill` }));
    expect(env.requests).toContainEqual(
      expect.objectContaining({ method: "DELETE", path: `/containers/id_hp_bk_${apply}_rs_data?force=true&v=true` }),
    );
    const lane = env.runner.holdAppStackLane(STACK);
    expect(lane).not.toBeNull();
    lane?.();

    // Both answered 500: Docker still runs the job container, which may go on writing the volumes.
    env.docker.jobs = [leftoverJob("running")];
    for (const call of s.guarded) await expect(call()).rejects.toMatchObject({ code: "RESOURCE_LOCKED", reason: "STACK_BUSY" });
    expect(s.fake.log).toEqual([]);
    // Once it reads as exited it writes nothing: the application starts again.
    env.docker.jobs = [leftoverJob("exited")];
    await expectEngineFree(s);
  });

  it("refuses a change of the engine that arrives while a job's check reads Docker", async () => {
    const env = await setup({ steps: upStep });
    const s = await stackEngine(env);
    const checking = env.gate(/^GET \/containers\/json/);
    const accepted = env.runner.run(copyReq(OP(1)));
    await checking.reached;
    await expectEngineRefused(s);
    checking.release();
    await expect(accepted).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    await expectEngineFree(s);
  });

  it("refuses a copy or a restore while the engine starts the application, before the application is looked at", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const s = await stackEngine(env);
    const held = s.fake.hold(/^POST \/containers\/[^/]+\/start$/);
    const starting = s.engine.startAppStackComponent({ plan: s.plan, componentKey: "web", secretFileContents: [] });
    await until(() => s.fake.log.some((line) => line.endsWith("/start")));
    for (const req of [copyReq(OP(3)), restoreReq(OP(2, "-apply"))]) {
      await expect(env.runner.run(req)).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    }
    expect(env.requests).toEqual([]);
    held.release();
    await expect(starting).resolves.toMatchObject({ outcome: "started" });
    await expect(env.runner.run(copyReq(OP(3)))).resolves.toMatchObject({ state: "running" });
    await expect(settled(env.runner, OP(3))).resolves.toMatchObject({ state: "succeeded" });
  });

  it("gives the lane and the job slot back when the check refuses", async () => {
    const env = await setup({ steps: upStep });
    const s = await stackEngine(env);
    env.docker.containers = [containerView("running")];
    for (const n of [1, 2, 3]) await expect(env.runner.run(copyReq(OP(n)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(s.guarded[0]!()).resolves.toMatchObject({ outcome: "started" });
    env.docker.containers = [containerView("exited")];
    await expect(env.runner.run(copyReq(OP(4)))).resolves.toMatchObject({ state: "running" });
    await expect(env.runner.run(copyReq(OP(5), { stackId: OTHER_STACK, volumeKeys: ["data"] }))).resolves.toMatchObject({
      state: "running",
    });
    await settled(env.runner, OP(4));
    await settled(env.runner, OP(5));
  });

  it("is shared by the runner and the engine of the production adapter", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-runner-lane-"));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const adapter = new DockerEngineSocketAdapter({
      // No Docker answers here: a request that reached it would fail with DOCKER_ENGINE_UNAVAILABLE.
      dockerSocketPath: path.join(tmp, "docker.sock"),
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      pullMissingImages: false,
      appImageAllowlist: TEST_ALLOWLIST,
    });
    const runner = (adapter as unknown as { readonly backupRunner: BackupRunner }).backupRunner;
    const web = { plan: appStackTestPlan(REF), componentKey: "web", secretFileContents: [] };
    const release = runner.holdAppStackLane(STACK);
    expect(release).not.toBeNull();
    await expect(adapter.startAppStackComponent(web)).rejects.toMatchObject(BACKUP_RUNNING);
    release?.();
    await expect(adapter.startAppStackComponent(web)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
  });
});

describe("the tar archive of an application backup (#61)", () => {
  type ArchiveRequest = Extract<BackupsIpcRequest, { action: "stackArchive" }>;
  const archiveReq = (jobId: string, extra: Partial<ArchiveRequest> = {}): ArchiveRequest => ({
    action: "stackArchive",
    jobId,
    stackId: STACK,
    target: LOCAL_TARGET,
    snapshotId: SNAPSHOT_ID,
    ...extra,
  });
  const THIRD_STACK = "stk_aaaaaaaaaaaaaaaaaaaaaaaa";
  const TAR = Buffer.from("tar-bytes-".repeat(40_000));
  const archivesOf = (env: Env): string => path.join(env.deps.backupWorkDir ?? "", "archives");
  const jobOf = (name: string): string => name.slice("hp_bk_".length, -"_tar".length);
  /** The tar container writes the archive where /a is bound, as restic would. */
  const tarStep =
    (env: () => Env, over: StepBehavior = {}) =>
    (name: string): StepBehavior =>
      name.endsWith("_tar")
        ? {
            ...over,
            onStart: async () => {
              await over.onStart?.();
              await writeFile(path.join(archivesOf(env()), `${jobOf(name)}.tar`), TAR);
            },
          }
        : upStep(name);
  async function ready(over: StepBehavior = {}) {
    const box = {} as { env: Env };
    const env = await setup({ steps: tarStep(() => box.env, over) });
    box.env = env;
    // The repository of the application exists on the destination once a copy was made.
    await copied(env);
    return env;
  }
  /** Nothing of the job is left behind: no secret file, no container, no secret on the wire, no container of the application touched. */
  async function expectArchiveClean(env: Env): Promise<void> {
    expect(await readdir(env.secretsRootDir)).toEqual([]);
    const wire = JSON.stringify(env.requests);
    expect(wire).not.toContain(BACKUP_KEY);
    expect(wire).not.toContain(S3_TARGET.secretAccessKey);
    for (const { method, path: reqPath } of env.requests) {
      expect(reqPath).not.toMatch(/\/(stop|pause|unpause|restart|exec|rename|update)(\?|$)/);
      expect(reqPath).not.toMatch(/^\/volumes\//);
      if (method !== "GET") expect(reqPath).toMatch(/^\/containers\/(create\?name=hp_bk_|id_hp_bk_)/);
    }
    for (const c of env.created) {
      expect(env.requests).toContainEqual(expect.objectContaining({ method: "DELETE", path: expect.stringContaining(`id_${c.name}`) }));
    }
  }

  it("dumps the snapshot into one tar of the archives folder, without looking at the application or its volumes", async () => {
    const env = await ready();
    env.docker.containers = [containerView("running")];
    await expect(env.runner.run(archiveReq(OP(1)))).resolves.toEqual({
      jobId: OP(1),
      state: "running",
      failure: null,
      snapshot: null,
    });
    const done = await settled(env.runner, OP(1));
    expect(done).toMatchObject({
      jobId: OP(1),
      state: "succeeded",
      failure: null,
      snapshot: null,
      archive: { sizeBytes: TAR.length },
    });
    expect(Date.parse(done.archive?.expiresAt ?? "") - Date.parse(done.archive?.readyAt ?? "")).toBe(3_600_000);

    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_tar`]);
    const c = env.created[0];
    expect(c?.payload.User).toBe(`${UID}:${GID}`);
    expect(c?.payload.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(c?.payload.HostConfig.CapAdd).toBeUndefined();
    expect(c?.payload.HostConfig.NetworkMode).toBe("none");
    expect(c?.payload.HostConfig.Binds).toEqual([
      `${archivesOf(env)}:/a`,
      expect.stringMatching(/RESTIC_PASSWORD:\/run\/secrets\/RESTIC_PASSWORD:ro$/),
    ]);
    expect(c?.payload.HostConfig.Mounts).toEqual([
      { Type: "bind", Source: repoDir(env), Target: `/backup/repository/stacks/${STACK}`, ReadOnly: true },
    ]);
    expect(c?.payload.Env).toContain(`HP_SNAP=${SNAPSHOT_ID}`);
    expect(c?.payload.Env).toContain(`HP_JOB=${OP(1)}`);
    expect(JSON.stringify(c?.payload)).not.toContain("hp_appvol_");
    expect(c?.payload.Labels).toMatchObject({ "io.hostingpanel.app_backup_of": STACK, "io.hostingpanel.role": "site_job" });
    // The application is not looked at: no list of its containers, no volume read, nothing stopped.
    expect(env.lists()).toBe(0);
    expect(await readdir(archivesOf(env))).toEqual([`${OP(1)}.tar`]);
    expect(((await stat(archivesOf(env))).mode & 0o7777).toString(8)).toBe("700");
    await expectArchiveClean(env);
  });

  it("reads the tar in chunks and ends at the last byte", async () => {
    const env = await ready();
    await env.runner.run(archiveReq(OP(1)));
    await settled(env.runner, OP(1));
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const chunk = await env.runner.run({ action: "readArchive", jobId: OP(1), offset, length: 524_288 });
      expect(chunk.size).toBe(TAR.length);
      const data = Buffer.from(chunk.dataBase64, "base64");
      expect(data.length).toBeLessThanOrEqual(524_288);
      parts.push(data);
      offset += data.length;
      if (chunk.eof) break;
    }
    expect(Buffer.concat(parts).equals(TAR)).toBe(true);
  });

  it("answers a request sent twice with the job it started, never with a second container", async () => {
    const env = await ready();
    await env.runner.run(archiveReq(OP(1)));
    const done = await settled(env.runner, OP(1));
    await expect(env.runner.run(archiveReq(OP(1)))).resolves.toEqual(done);
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_tar`]);
  });

  it("keeps one archive an application: a second prepare removes the first", async () => {
    const env = await ready();
    await env.runner.run(archiveReq(OP(1)));
    await settled(env.runner, OP(1));
    await env.runner.run(archiveReq(OP(2)));
    await expect(settled(env.runner, OP(2))).resolves.toMatchObject({ state: "succeeded" });
    await expect(env.runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await readdir(archivesOf(env))).toEqual([`${OP(2)}.tar`]);
    await expect(env.runner.run({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 })).resolves.toMatchObject({
      size: TAR.length,
    });
  });

  it("holds the lane of the application while it prepares, and answers a read of it with archive_preparing", async () => {
    let release!: () => void;
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    const env = await ready({ onStart: () => gateOpen });
    await expect(env.runner.run(archiveReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    await expect(env.runner.run(copyReq(OP(2)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(env.runner.run(forgetReq(OP(2, "-forget")))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(env.runner.run(archiveReq(OP(3)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(env.runner.holdAppStackLane(STACK)).toBeNull();
    await expect(env.runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "RESOURCE_LOCKED",
      message: "archive_preparing",
    });
    release();
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    // The lane and the slot are free again.
    expect(env.runner.holdAppStackLane(STACK)).toBeTypeOf("function");
  });

  it("refuses an application whose lane a copy holds, and counts against the executor's running jobs", async () => {
    let release!: () => void;
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    const box = {} as { env: Env };
    const env = await setup({
      steps: (name) => (name === `hp_bk_${OP(1)}_up` || name === `hp_bk_${OP(2)}_up` ? { stdout: summaryLine(), onStart: () => gateOpen } : tarStep(() => box.env)(name)),
    });
    box.env = env;
    await expect(env.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    await expect(env.runner.run(archiveReq(OP(5)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(env.runner.run(copyReq(OP(2), { stackId: OTHER_STACK, volumeKeys: ["data"] }))).resolves.toMatchObject({
      state: "running",
    });
    // Two jobs run: a third, on a lane of its own, waits.
    await expect(env.runner.run(archiveReq(OP(6), { stackId: THIRD_STACK }))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    release();
    await settled(env.runner, OP(1));
    await settled(env.runner, OP(2));
    expect(env.created.filter((c) => c.name.endsWith("_tar"))).toEqual([]);
  });

  it("runs on an S3 destination on the backup network, with the keys as files and no mount", async () => {
    const env = await ready();
    await copied(env, 91, { target: S3_TARGET });
    env.networkSpy.mockClear();
    await env.runner.run(archiveReq(OP(1), { target: S3_TARGET }));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    expect(env.createdNames()).toEqual([`hp_bk_${OP(1)}_tar`]);
    const c = env.created[0];
    expect(c?.payload.HostConfig.NetworkMode).toBe("hp_backup_net");
    expect(c?.payload.HostConfig.Mounts).toBeUndefined();
    expect(c?.payload.Env).toContain("HP_REGION=eu-central-1");
    expect(Object.keys(c?.secrets ?? {}).sort()).toEqual(["AWS_SHARED_CREDENTIALS", "RESTIC_PASSWORD"]);
    expect(env.networkSpy).toHaveBeenCalledTimes(1);
    await expectArchiveClean(env);
  });

  it("fails with no_space when the folder cannot hold the tar, and leaves nothing in it", async () => {
    const box = {} as { env: Env };
    const env = await setup({
      steps: (name) =>
        name.endsWith("_tar")
          ? {
              exitCode: 75,
              onStart: async () => {
                await writeFile(path.join(archivesOf(box.env), `${jobOf(name)}.part`), "partial");
              },
            }
          : upStep(name),
    });
    box.env = env;
    await copied(env);
    await env.runner.run(archiveReq(OP(1)));
    await expect(settled(env.runner, OP(1))).resolves.toEqual({ jobId: OP(1), state: "failed", failure: "no_space", snapshot: null });
    expect(await readdir(archivesOf(env))).toEqual([]);
    await expect(env.runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expectArchiveClean(env);
  });

  it("fails with the class of restic's exit code, and when no tar was written", async () => {
    const wrongKey = await setup({ steps: (name) => (name.endsWith("_tar") ? { exitCode: 12 } : upStep(name)) });
    await copied(wrongKey);
    await wrongKey.runner.run(archiveReq(OP(1)));
    await expect(settled(wrongKey.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "wrong_key" });

    const nothing = await setup({ steps: upStep });
    await copied(nothing);
    await nothing.runner.run(archiveReq(OP(1)));
    await expect(settled(nothing.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "other" });
    expect(await readdir(archivesOf(nothing))).toEqual([]);
  });

  it("never creates the repository folder: an application with no copy on this destination fails before any container", async () => {
    const env = await setup({ steps: upStep });
    await env.runner.run(archiveReq(OP(1)));
    await expect(settled(env.runner, OP(1))).resolves.toMatchObject({ state: "failed", failure: "other" });
    expect(env.created).toEqual([]);
    await expect(stat(repoDir(env))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is discarded by the API, and a second discard finds nothing", async () => {
    const env = await ready();
    await env.runner.run(archiveReq(OP(1)));
    await settled(env.runner, OP(1));
    await expect(env.runner.run({ action: "discardArchive", jobId: OP(1) })).resolves.toEqual({ discarded: true });
    expect(await readdir(archivesOf(env))).toEqual([]);
    await expect(env.runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(env.runner.run({ action: "discardArchive", jobId: OP(1) })).resolves.toEqual({ discarded: false });
  });

  it("expires after an hour: a read then finds nothing and the file goes", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const box = {} as { env: Env };
    const env = await setup({ steps: tarStep(() => box.env) });
    box.env = env;
    await copied(env);
    const runner = new BackupRunner({ ...env.deps, now: () => clock });
    await runner.run(archiveReq(OP(1)));
    await expect(settled(runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    clock += 3_600_000 - 1;
    await expect(runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).resolves.toMatchObject({ size: TAR.length });
    clock += 1;
    await expect(runner.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await readdir(archivesOf(env))).toEqual([]);
  });

  it("is gone after a restart: the folder is emptied, tar and part files included", async () => {
    const env = await ready();
    await env.runner.run(archiveReq(OP(1)));
    await settled(env.runner, OP(1));
    await writeFile(path.join(archivesOf(env), `${OP(9)}.part`), "left by a crash");
    const restarted = env.newRunner();
    await restarted.emptyArchives();
    expect(await readdir(archivesOf(env))).toEqual([]);
    await expect(restarted.run({ action: "readArchive", jobId: OP(1), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses a request that names no snapshot or a malformed one before it does anything", async () => {
    const env = await ready();
    for (const snapshotId of ["", "latest", SNAPSHOT_ID.slice(1), `${SNAPSHOT_ID}:/etc`]) {
      await expect(env.runner.run(archiveReq(OP(1), { snapshotId }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(env.created).toEqual([]);
    expect(env.requests).toEqual([]);
  });
});

describe("the files of an application and a copy or a restore of it (ADR-0045)", () => {
  /** A runner that knows the file operations of the executor, as the production adapter wires it. */
  function withFiles(env: Env) {
    const ops = new AppStackFileOps();
    const removed: string[] = [];
    const removeIdleHelpers = vi.fn(async (stackId: string) => {
      removed.push(`${stackId} after ${env.requests.length} requests`);
    });
    const runner = new BackupRunner({ ...env.deps, appFiles: { active: (id) => ops.active(id), removeIdleHelpers } });
    return { ops, runner, removed, removeIdleHelpers };
  }
  const FILE_OP = { code: "RESOURCE_LOCKED", message: "A file operation of the application is running" };

  it("refuses a copy and a restore while a file operation of the application runs, before any Engine request", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const f = withFiles(env);
    const end = f.ops.begin(STACK);
    for (const req of [copyReq(OP(3)), restoreReq(OP(4, "-apply"))]) {
      await expect(f.runner.run(req)).rejects.toMatchObject(FILE_OP);
      await expect(f.runner.run({ action: "status", jobId: req.jobId })).resolves.toMatchObject({ state: "unknown" });
    }
    expect(env.requests).toEqual([]);
    expect(env.created).toEqual([]);
    expect(f.removeIdleHelpers).not.toHaveBeenCalled();
    // The lane was given back: the refusal does not leave the application locked.
    end();
    await expect(f.runner.run(copyReq(OP(3)))).resolves.toMatchObject({ state: "running" });
    await expect(settled(f.runner, OP(3))).resolves.toMatchObject({ state: "succeeded" });
  });

  it("is not stopped by the file operation of another application", async () => {
    const env = await setup({ steps: upStep });
    const f = withFiles(env);
    const end = f.ops.begin(OTHER_STACK);
    await expect(f.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    await expect(settled(f.runner, OP(1))).resolves.toMatchObject({ state: "succeeded" });
    end();
  });

  it("removes the idle helpers of the application before it looks at the containers, and not those of another", async () => {
    const env = await setup({ steps: upStep });
    const f = withFiles(env);
    await expect(f.runner.run(copyReq(OP(1)))).resolves.toMatchObject({ state: "running" });
    await settled(f.runner, OP(1));
    expect(f.removeIdleHelpers).toHaveBeenCalledTimes(1);
    expect(f.removeIdleHelpers).toHaveBeenCalledWith(STACK);
    expect(f.removed).toEqual([`${STACK} after 0 requests`]);
  });

  it("gives the lane back when the helpers cannot be removed", async () => {
    const env = await setup({ steps: upStep });
    const ops = new AppStackFileOps();
    const failing = vi.fn(async () => {
      throw new Error("docker is down");
    });
    const runner = new BackupRunner({ ...env.deps, appFiles: { active: (id) => ops.active(id), removeIdleHelpers: failing } });
    await expect(runner.run(copyReq(OP(1)))).rejects.toThrow("docker is down");
    expect(env.created).toEqual([]);
    expect(runner.holdAppStackLane(STACK)).not.toBeNull();
  });

  it("refuses a file operation while a job holds the lane, and counts nothing for it", async () => {
    const env = await setup({ steps: upStep });
    await copied(env, 2);
    const ops = new AppStackFileOps();
    const run = vi.fn(async () => ({}));
    const engine = new AppStackEngine({
      request: async () => ({ statusCode: 200, body: Buffer.from("[]") }),
      secretsRootDir: await mkdtemp(path.join(env.tmp, "app-secrets-")),
      pullMissingImages: false,
      allowlist: TEST_ALLOWLIST,
      routes: { write: async () => ({ changed: false, hostnames: [] }), remove: async () => false, read: async () => [] },
      proxy: { containerName: "hp_ingress_proxy_test", ensure: async () => undefined },
      readLogs: async () => [],
      backupLanes: env.runner,
      appFiles: { ops, run, removeIdleHelpers: async () => undefined },
    });
    const apply = OP(2, "-apply");
    const writing = env.gate(new RegExp(`^POST /containers/id_hp_bk_${apply}_rs_data/start$`));
    await expect(env.runner.run(restoreReq(apply))).resolves.toMatchObject({ state: "running" });
    await writing.reached;
    await expect(
      engine.appStackFiles({ stackId: STACK, organizationId: ORG, volumeKey: "data", op: "list", path: "" }),
    ).rejects.toMatchObject({ code: "RESOURCE_LOCKED", reason: "STACK_BUSY" });
    expect(run).not.toHaveBeenCalled();
    expect(ops.active(STACK)).toBe(0);
    writing.release();
    await expect(settled(env.runner, apply)).resolves.toMatchObject({ state: "succeeded" });
  });
});

describe("live backups (ADR-0038 K15)", () => {
  const component = appStackTestPlan().components[0]!;
  const livePlan = appStackTestPlan({
    stackId: STACK,
    organizationId: ORG,
    components: [
      {
        ...component,
        key: "db",
        image: "docker.io/library/mariadb@sha256:4aaf88b3106382c8c18e49f0cec60267be618fc22f858c4503afb2a2555afed3",
        runAsUser: "999:999",
        volumes: [{ volumeKey: "db", containerPath: "/var/lib/mysql", readOnly: false }],
        environment: [APP_MARIADB_BACKUP_GRANTS],
      },
      {
        ...component,
        image: `nginxinc/nginx-unprivileged@sha256:${"c".repeat(64)}`,
        runAsUser: null,
        volumes: [{ volumeKey: "data", containerPath: "/srv", readOnly: false }],
      },
    ],
    volumes: [{ key: "data", backup: "files" }, { key: "db", backup: "mariadb" }],
  });
  const serving = () => livePlan.components.map((c) => ({
    Names: [`/hp_app_${STACK}_${c.key}`],
    State: "running",
    Labels: appStackComponentLabels(livePlan, c.key),
    Mounts: c.volumes.map((m) => ({ Type: "volume", Name: volumeName(m.volumeKey), Destination: m.containerPath, RW: true })),
  }));

  it("uses only the prepared DB and live files, never counts the live copy as restore safety", async () => {
    const env = await setup({ steps: upStep });
    env.docker.containers = serving();
    await env.runner.run(copyReq(OP(1), { livePlan }));
    expect(await settled(env.runner, OP(1))).toMatchObject({ state: "succeeded" });
    expect(env.createdNames()).toEqual(["repo", "db_backup", "db_prepare", "up"].map((suffix) => `hp_bk_${OP(1)}_${suffix}`));
    const backup = env.created[1]!.payload;
    const prepare = env.created[2]!.payload;
    const upload = env.created[3]!.payload;
    for (const helper of [backup, prepare]) {
      expect(helper).toMatchObject({ User: "999:999", Env: [], HostConfig: { ReadonlyRootfs: true, CapDrop: ["ALL"] } });
      expect(helper.HostConfig.CapAdd).toBeUndefined();
      expect(helper.Labels).not.toHaveProperty("io.hostingpanel.stack_id");
    }
    const stage = backup.HostConfig.Binds![1]!.split(":")[0]!;
    expect(backup.HostConfig).toMatchObject({
      NetworkMode: `container:hp_app_${STACK}_db`,
      Binds: [`${volumeName("db")}:/var/lib/mysql:ro`, `${stage}:/run/mysqld`],
    });
    expect(prepare.HostConfig).toMatchObject({ NetworkMode: "none", Binds: [`${stage}:/var/lib/mysql`] });
    expect(upload.HostConfig.Binds).toEqual(expect.arrayContaining([`${volumeName("data")}:/data/data:ro`, `${stage}:/data/db:ro`]));
    expect(JSON.stringify(upload)).not.toContain(volumeName("db"));
    expect(env.docker.volumes.has(stage)).toBe(false);
    env.docker.containers = [containerView("exited")];
    await expect(env.runner.run(restoreReq(OP(1, "-apply")))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it.each([
    ["backup", 1, "database_dump_failed"],
    ["prepare", 1, "database_dump_failed"],
    ["backup", 75, "no_space"],
    ["prepare", 124, "timeout"],
  ] as const)("drops staging after a failed %s (%i), never snapshots live DB files", async (phase, exitCode, failure) => {
    const env = await setup({ steps: (name) => name.endsWith(`_db_${phase}`) ? { exitCode } : upStep(name) });
    env.docker.containers = serving();
    await env.runner.run(copyReq(OP(2), { livePlan }));
    expect(await settled(env.runner, OP(2))).toMatchObject({ state: "failed", failure, snapshot: null });
    expect(env.createdNames().some((name) => name.endsWith("_up"))).toBe(false);
    expect([...env.docker.volumes.keys()].some((name) => name.startsWith("hp_bk_"))).toBe(false);
    expect(await readdir(env.secretsRootDir)).toEqual([]);
  });

  it("rejects incomplete coverage, a different organization, changed mounts and missing components", async () => {
    const env = await setup({ steps: upStep });
    env.docker.containers = serving();
    await expect(env.runner.run(copyReq(OP(3), { livePlan, volumeKeys: ["db"] }))).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    await expect(env.runner.run(copyReq(OP(4), { livePlan: { ...livePlan, organizationId: "org_b" } }))).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    env.docker.containers = serving().map((c) => ({ ...c, Mounts: [] }));
    await expect(env.runner.run(copyReq(OP(5), { livePlan }))).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    env.docker.containers = serving().slice(1);
    await expect(env.runner.run(copyReq(OP(6), { livePlan }))).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    expect(env.created).toEqual([]);
  });
});
