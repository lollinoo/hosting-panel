import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ApprovedStackPlan, IpcSigningKey, IpcVerificationKey } from "@hosting-panel/contracts";
import { Phase1DisabledDockerExecutor, isAppStackFilesExecutor } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { APP_STACK_COMPONENT_ROLE, APP_STACK_LABELS, appStackContainerName } from "../src/app-stacks/index.js";
import {
  APP_STACK_FILES_OF_LABEL,
  APP_STACK_FILES_ROLE,
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
  SignedDockerExecutorIpcClient,
} from "../src/index.js";
import { type MockDockerDaemon, startMockDockerDaemon } from "./mock-docker-daemon.js";
import { TEST_ALLOWLIST, appStackTestPlan } from "./support/app-stack-plans.js";

// ADR-0045: the files of an application's volume through the signed IPC, on the simulator and on the Docker Engine adapter.

const SECRET = "0123456789abcdef0123456789abcdef-app-files-ipc-key";
const SIGNING_KEY: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: SECRET };
const VERIFICATION_KEY: IpcVerificationKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: SECRET };

const plan = appStackTestPlan();
const [web] = plan.components as [ApprovedStackPlan["components"][number]];
const STACK = plan.stackId;
const ORG = plan.organizationId;
const REF = { stackId: STACK, organizationId: ORG, volumeKey: "data" };
const UPLOAD = "upload_0123456789abcdef";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});

async function serve(executor: ConstructorParameters<typeof DockerExecutorIpcServer>[0]["executor"], backend: "local-simulator" | "disabled" = "local-simulator") {
  const socketPath = path.join(os.tmpdir(), `hp-app-files-${randomBytes(6).toString("hex")}.sock`);
  const server = new DockerExecutorIpcServer({
    executor,
    keyring: { "hmac-v1": VERIFICATION_KEY },
    transport: "uds",
    socketPath,
    runtimeBackend: backend,
  });
  cleanup.push(() => server.stop());
  await server.start();
  return new SignedDockerExecutorIpcClient({ signingKey: SIGNING_KEY, transport: "uds", socketPath });
}

async function failure(promise: Promise<unknown>): Promise<ExecutorIpcClientError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ExecutorIpcClientError);
    return err as ExecutorIpcClientError;
  }
  throw new Error("expected a refusal");
}

/** An application whose volume exists and whose components are stopped. */
async function stoppedApplication() {
  const sim = new InMemoryDockerSimulatorAdapter({ appImageAllowlist: TEST_ALLOWLIST });
  await sim.pullAppStackImage({ plan, image: web.image });
  await sim.prepareAppStack({ plan });
  await sim.createAppStackComponents({ plan });
  return { sim, client: await serve(sim) };
}

describe("the files of an application through the signed IPC, on the simulator", () => {
  it("is an optional port the simulator and the Docker Engine adapter both have", () => {
    expect(isAppStackFilesExecutor(new InMemoryDockerSimulatorAdapter())).toBe(true);
    expect(isAppStackFilesExecutor(DockerEngineSocketAdapter.prototype)).toBe(true);
    expect(isAppStackFilesExecutor(new Phase1DisabledDockerExecutor())).toBe(false);
  });

  it("round-trips list, mkdir, write, read, move and delete on a volume of a stopped application", async () => {
    const { client } = await stoppedApplication();
    await expect(client.appStackFiles({ ...REF, op: "list", path: "" })).resolves.toEqual({ entries: [], truncated: false });
    await expect(client.appStackFiles({ ...REF, op: "mkdir", path: "conf" })).resolves.toEqual({});
    const content = Buffer.from("hello\n", "utf8");
    await expect(
      client.appStackFiles({ ...REF, op: "write", path: "conf/a.txt", uploadId: UPLOAD, offset: 0, dataBase64: content.toString("base64"), final: true, overwrite: false }),
    ).resolves.toEqual({ received: 6 });
    const read = await client.appStackFiles({ ...REF, op: "read", path: "conf/a.txt", offset: 0, length: 100 });
    expect(Buffer.from(read.dataBase64, "base64").toString("utf8")).toBe("hello\n");
    await expect(client.appStackFiles({ ...REF, op: "move", from: "conf/a.txt", to: "conf/b.txt" })).resolves.toEqual({});
    const listed = await client.appStackFiles({ ...REF, op: "list", path: "conf" });
    expect(listed.entries.map((e) => e.name)).toEqual(["b.txt"]);
    await expect(client.appStackFiles({ ...REF, op: "delete", paths: ["conf/b.txt"] })).resolves.toEqual({});
    expect((await client.appStackFiles({ ...REF, op: "list", path: "conf" })).entries).toEqual([]);
  });

  it("protects no path of a site: the tree is the volume's own", async () => {
    const { sim, client } = await stoppedApplication();
    sim.appStacks.seedAppStackFiles(STACK, "data", [{ path: "wp-content/mu-plugins/hp-mail.php", kind: "file", data: "x" }]);
    await expect(client.appStackFiles({ ...REF, op: "delete", paths: ["wp-content/mu-plugins/hp-mail.php"] })).resolves.toEqual({});
    expect((await client.appStackFiles({ ...REF, op: "list", path: "wp-content/mu-plugins" })).entries).toEqual([]);
  });

  it("keeps each volume of each application a tree of its own", async () => {
    const { sim, client } = await stoppedApplication();
    sim.appStacks.seedAppStackFiles(STACK, "data", [{ path: "mine.txt", kind: "file", data: "x" }]);
    expect((await client.appStackFiles({ ...REF, op: "list", path: "" })).entries.map((e) => e.name)).toEqual(["mine.txt"]);
    // A volume the application does not have is not found, and nothing is made for it.
    expect(await failure(client.appStackFiles({ ...REF, volumeKey: "other", op: "list", path: "" }))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("answers NOT_FOUND for an application the executor does not have, and refuses another customer's", async () => {
    const { client } = await stoppedApplication();
    expect(await failure(client.appStackFiles({ ...REF, stackId: "stk_fedcba9876543210", op: "list", path: "" }))).toMatchObject({ code: "NOT_FOUND" });
    const foreign = await failure(client.appStackFiles({ ...REF, organizationId: "org_other", op: "list", path: "" }));
    expect([foreign.code, foreign.reason]).toEqual(["HOST_POLICY_DENIED", "STACK_NAMESPACE_CONFLICT"]);
  });

  it("refuses while a component runs, with STACK_BUSY, and again once it is stopped it answers", async () => {
    const { sim, client } = await stoppedApplication();
    await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    const refused = await failure(client.appStackFiles({ ...REF, op: "list", path: "" }));
    expect([refused.statusCode, refused.code, refused.reason]).toEqual([409, "RESOURCE_LOCKED", "STACK_BUSY"]);
    await sim.stopAppStack({ stackId: STACK, organizationId: ORG });
    await expect(client.appStackFiles({ ...REF, op: "list", path: "" })).resolves.toMatchObject({ truncated: false });
  });

  it("refuses to start the application while an operation of its files runs", async () => {
    const { sim } = await stoppedApplication();
    const end = (sim.appStacks as unknown as { fileOps: { begin(id: string): () => void } }).fileOps.begin(STACK);
    expect(sim.appStacks.isChanging(STACK)).toBe(true);
    await expect(sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).rejects.toMatchObject({
      reason: "STACK_BUSY",
      message: "A file operation of this application is running",
    });
    end();
    expect(sim.appStacks.isChanging(STACK)).toBe(false);
    await expect(sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).resolves.toBeDefined();
  });

  it("drops the tree of a volume with the volume", async () => {
    const { sim, client } = await stoppedApplication();
    sim.appStacks.seedAppStackFiles(STACK, "data", [{ path: "mine.txt", kind: "file", data: "x" }]);
    await sim.removeAppStack({ stackId: STACK, organizationId: ORG, removeVolumes: true });
    expect(await failure(client.appStackFiles({ ...REF, op: "list", path: "" }))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a request that names more than the schema allows, before the executor sees it", async () => {
    const { client } = await stoppedApplication();
    const signedPost = (body: unknown) => client.appStackFiles(body as never);
    for (const bad of [
      { ...REF, op: "list", path: "", siteType: "wordpress" },
      { ...REF, op: "list", path: "", serviceInstanceId: "svc_1" },
      { ...REF, op: "archive", paths: ["a"], to: "a.zip" },
      { ...REF, volumeKey: "../data", op: "list", path: "" },
      { ...REF, op: "list", path: "../x" },
    ]) {
      expect(await failure(signedPost(bad)), JSON.stringify(bad)).toBeInstanceOf(ExecutorIpcClientError);
    }
  });
});

describe("the files of an application on an executor without the port", () => {
  it("answers NOT_SUPPORTED over the signed IPC", async () => {
    const client = await serve(new Phase1DisabledDockerExecutor(), "disabled");
    const refused = await failure(client.appStackFiles({ ...REF, op: "list", path: "" }));
    expect([refused.code, refused.statusCode]).toEqual(["NOT_SUPPORTED", 422]);
  });
});

describe("the files of an application on the Docker Engine adapter", () => {
  const STARTED = "2026-12-04T01:00:00.000000001Z";

  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-app-files-adapter-"));
    cleanup.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon();
    cleanup.push(() => daemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: daemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      backupWorkDir: path.join(tmp, "backups"),
    });
    return { adapter, daemon };
  }
  const paths = (d: MockDockerDaemon) => d.requestedPaths.map((p) => decodeURIComponent(p.replace(/^\/v1\.\d+/, "")));

  function component(d: MockDockerDaemon, key: string, running: boolean): void {
    const name = appStackContainerName(STACK, key);
    d.containers.set(`${name}_id`, {
      id: `${name}_id`, name, image: web.image, env: [], running, status: running ? "running" : "exited", restartCount: 0,
      startedAt: STARTED, hostConfig: {}, networks: {},
      labels: {
        [APP_STACK_LABELS.managed]: "true",
        [APP_STACK_LABELS.role]: APP_STACK_COMPONENT_ROLE,
        [APP_STACK_LABELS.stackId]: STACK,
        [APP_STACK_LABELS.organizationId]: ORG,
        [APP_STACK_LABELS.component]: key,
      },
    });
  }

  it("refuses while a component of the application is not at rest, before any helper is made", async () => {
    const { adapter, daemon } = await setup();
    component(daemon, "web", true);
    await expect(adapter.appStackFiles({ ...REF, op: "list", path: "" })).rejects.toMatchObject({ code: "RESOURCE_LOCKED", reason: "STACK_BUSY" });
    expect(paths(daemon).some((p) => p.startsWith("/containers/create"))).toBe(false);
    expect(paths(daemon).some((p) => p.startsWith("/images/create"))).toBe(false);
  });

  it("removes every helper of an application's volume at the executor's start, and no component", async () => {
    const { adapter, daemon } = await setup();
    component(daemon, "web", false);
    const helper = (stackId: string) => ({
      id: `helper_${stackId}_id`, name: `hp_appfiles_${stackId}_data`, image: "registry.test/files:1", env: [], running: true, status: "running", restartCount: 0,
      startedAt: STARTED, hostConfig: {}, networks: {},
      labels: {
        "io.hostingpanel.managed": "true",
        "io.hostingpanel.role": APP_STACK_FILES_ROLE,
        [APP_STACK_FILES_OF_LABEL]: stackId,
      },
    });
    for (const id of [STACK, "stk_fedcba9876543210"]) daemon.containers.set(`helper_${id}_id`, helper(id));
    await adapter.cleanupOrphanJobs();
    expect([...daemon.containers.keys()]).toEqual([`${appStackContainerName(STACK, "web")}_id`]);
  });
});
