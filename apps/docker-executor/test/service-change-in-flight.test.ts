import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { signIpcRequest, type IpcSigningKey, type IpcVerificationKey } from "@hosting-panel/contracts";
import { createApprovedServiceSpec, type SiteJobRequest } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  InMemoryDockerSimulatorAdapter,
  SignedDockerExecutorIpcClient,
} from "../src/index.js";
import { startMockDockerDaemon } from "./mock-docker-daemon.js";

const SVC = "svc_inflight";
const SITE = "site_inflight";

/** A service that has no container yet: its deploy has to pull, then create. */
const FRESH = { serviceInstanceId: "svc_fresh", containerName: "hp-site-fresh", host: "fresh.hosting.example" };

/** A job of a site whose service is `SVC`: the one a lost answer leaves running under a setup (#459). */
const SITE_JOB: SiteJobRequest = {
  jobId: "job_inflight_1",
  kind: "wordpress.set-url",
  siteId: SITE,
  organizationId: "org_inflight",
  serviceInstanceId: SVC,
  params: { phpVersion: "8.4", siteUrl: "https://hotel.it", previousUrl: "http://hotel.it" },
};

const specFor = (revision: number, own: { serviceInstanceId: string; containerName: string; host: string } = {
  serviceInstanceId: SVC,
  containerName: "hp-site-inflight",
  host: "inflight.hosting.example",
}) =>
  createApprovedServiceSpec({
    serviceInstanceId: own.serviceInstanceId,
    siteId: SITE,
    organizationId: "org_inflight",
    image: "wordpress:6-php8.3-apache",
    containerName: own.containerName,
    env: {},
    resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
    pidsLimit: 128,
    revisionNumber: revision,
    specHash: `hash_rev_${String(revision)}`,
    domains: [own.host],
    exposeHttp: true,
    internalPort: 80,
    volumeMounts: [{ volumeSuffix: "html", containerPath: "/var/www/html" }],
  });

/** A promise the test settles by hand, and a way to know the call under test reached its wait. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let reachedNow!: () => void;
  const reached = new Promise<void>((resolve) => (reachedNow = resolve));
  return { opened, open, reached, reachedNow };
}

/** What recovery needs from the executor to leave a deploy, a restart or a stop alone while it still runs (#331). */
describe("a deploy, restart or stop that still runs in the executor is reported as changing", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) await cleanupTasks.pop()?.();
  });

  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-inflight-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      ingressHttpPort: 18080,
      sitePhpDir: path.join(tmp, "site-php"),
      pullMissingImages: false,
      backupWorkDir: path.join(tmp, "backups"),
    });
    await adapter.deployService(specFor(1));
    return { adapter, mockDaemon };
  }

  /** Holds the next deploy at the wait for the shared proxy, as an apply of its pinned image does. */
  function holdProxyEnsure(adapter: DockerEngineSocketAdapter) {
    const held = gate();
    const original = adapter.ensureIngressProxy.bind(adapter);
    adapter.ensureIngressProxy = async () => {
      held.reachedNow();
      await held.opened;
      return original();
    };
    return held;
  }

  /** Holds the next request whose path matches, before the daemon sees it. */
  function holdRequest(adapter: DockerEngineSocketAdapter, pattern: RegExp) {
    const held = gate();
    const client = adapter["dockerClient"];
    const original = client.request.bind(client);
    client.request = (async (method: string, requestPath: string, ...rest: unknown[]) => {
      if (method === "POST" && pattern.test(requestPath)) {
        held.reachedNow();
        await held.opened;
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(method, requestPath, ...rest);
    }) as typeof client.request;
    return held;
  }

  it("a service nobody is changing is not changing", async () => {
    const { adapter } = await setup();
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a deploy held at the wait for the proxy reports the service as changing until it ends", async () => {
    const { adapter } = await setup();
    const held = holdProxyEnsure(adapter);

    const deploy = adapter.deployService(specFor(2));
    await held.reached;
    // The new container already runs, as in the case behind this: only the route step is left.
    expect(await adapter.getObservedState(SVC)).toMatchObject({
      observedStatus: "running",
      observedRevisionHash: "hash_rev_2",
      changing: true,
    });

    held.open();
    await deploy;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_2", changing: false });
  });

  it("a deploy that throws is not changing any more", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failStarts.remaining = 1;
    await expect(adapter.deployService(specFor(2))).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a deploy that throws after the wait for the proxy is not changing any more", async () => {
    const { adapter } = await setup();
    const held = holdProxyEnsure(adapter);
    adapter["ingressManager"].upsertServiceRoute = () => Promise.reject(new Error("route file cannot be written"));

    const deploy = adapter.deployService(specFor(2));
    const refused = expect(deploy).rejects.toThrow("route file cannot be written");
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a spec that is refused before anything starts never marks the service", async () => {
    const { adapter } = await setup();
    await expect(adapter.deployService({ ...specFor(2), image: "" })).rejects.toThrow();
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a restart held at the daemon reports the service as changing until it ends", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/[^/]+\/restart/);

    const restart = adapter.restartService(SVC);
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedStatus: "running", changing: true });

    held.open();
    await restart;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a restart that throws is not changing any more", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failRestarts.remaining = 1;
    await expect(adapter.restartService(SVC)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("a stop held at the daemon reports the service as changing until it ends", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/[^/]+\/stop/);

    const stop = adapter.stopService(SVC);
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedStatus: "running", changing: true });

    held.open();
    await stop;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedStatus: "stopped", changing: false });
  });

  it("a stop of a service that is not there is not changing any more", async () => {
    const { adapter } = await setup();
    await adapter.deleteService(SVC);
    await expect(adapter.stopService(SVC)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await adapter.getObservedState(SVC)).toBeNull();
    // With no container the answer cannot show a mark left behind; the next deploy shows it.
    await adapter.deployService(specFor(2));
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_2", changing: false });
  });

  it("a delete held at the daemon reports the service as changing until it ends (#438)", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/[^/]+\/stop/);

    // The delete of a site's service is not an instant: a site delete whose answer is lost is read while it runs.
    const removal = adapter.deleteService(SVC);
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedStatus: "running", changing: true });

    held.open();
    await removal;
    expect(await adapter.getObservedState(SVC)).toBeNull();
  });

  it("a delete that throws is not changing any more (#438)", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/[^/]+\/stop/);
    adapter["ingressManager"].removeServiceRoute = () => Promise.reject(new Error("route file cannot be written"));

    const removal = adapter.deleteService(SVC);
    const refused = expect(removal).rejects.toThrow("route file cannot be written");
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await adapter.getObservedState(SVC)).not.toMatchObject({ changing: true });
  });

  // #459: a site job and the purge of a site are not a service's own calls, so the service's mark does not show them.
  // The read that names the site does: the executor cannot tell a site's services in those calls (a purge has none left).
  it("a site job held at the daemon reports the site's services as changing until it ends (#459)", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/create/);

    const job = adapter.runSiteJob(SITE_JOB);
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ observedStatus: "running", changing: true });
    // Only a read that names the site sees it, and only its own site's.
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
    expect(await adapter.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });

    held.open();
    await job;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a site job that throws is not changing any more (#459)", async () => {
    const { adapter } = await setup();
    const held = gate();
    adapter["ensureImageAvailable"] = async () => {
      held.reachedNow();
      await held.opened;
      throw new Error("the image cannot be made available");
    };

    const job = adapter.runSiteJob(SITE_JOB);
    const refused = expect(job).rejects.toThrow("the image cannot be made available");
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a second job of the site that is refused leaves the first one marked (#459)", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/create/);
    const job = adapter.runSiteJob(SITE_JOB);
    await held.reached;

    await expect(adapter.runSiteJob({ ...SITE_JOB, jobId: "job_inflight_2" })).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: true });

    held.open();
    await job;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  /** Holds the next purge before it removes anything, as a slow engine does. */
  function holdPurge(adapter: DockerEngineSocketAdapter, after: () => void = () => undefined) {
    const held = gate();
    const runner = adapter["backupRunner"];
    const original = runner.forgetSite.bind(runner);
    runner.forgetSite = async (siteId: string) => {
      held.reachedNow();
      await held.opened;
      after();
      return original(siteId);
    };
    return held;
  }

  it("a purge held before it removes anything reports the site's services as changing until it ends (#459)", async () => {
    const { adapter } = await setup();
    // The API deletes the site's services first: nothing of the site is left to read but the purge.
    await adapter.deleteService(SVC);
    expect(await adapter.getObservedState(SVC, SITE)).toBeNull();
    const held = holdPurge(adapter);

    const purge = adapter.purgeSite(SITE);
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ observedStatus: "missing", changing: true });
    expect(await adapter.getObservedState(SVC)).toBeNull();
    expect(await adapter.getObservedState(SVC, "site_other")).toBeNull();

    held.open();
    await purge;
    expect(await adapter.getObservedState(SVC, SITE)).toBeNull();
  });

  it("a purge that throws is not changing any more (#459)", async () => {
    const { adapter } = await setup();
    await adapter.deleteService(SVC);
    const held = holdPurge(adapter, () => {
      throw new Error("the restore note cannot be read");
    });

    const purge = adapter.purgeSite(SITE);
    const refused = expect(purge).rejects.toThrow("the restore note cannot be read");
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await adapter.getObservedState(SVC, SITE)).toBeNull();
  });

  /**
   * Holds the next call of the site databases runner, as a slow database server does. The delete's last call, `dropAll`,
   * is the one a lost answer leaves running: the API's services are still there to read, and nothing else marks it (#480).
   */
  function holdDatabases(adapter: DockerEngineSocketAdapter) {
    const held = gate();
    const runner = adapter["databases"];
    const outcome = { failWith: null as Error | null };
    runner.run = (async () => {
      held.reachedNow();
      await held.opened;
      if (outcome.failWith !== null) throw outcome.failWith;
      return {};
    }) as typeof runner.run;
    return { held, outcome };
  }

  it("a drop of the site's databases held at the runner reports the site's services as changing until it ends (#480)", async () => {
    const { adapter } = await setup();
    const { held } = holdDatabases(adapter);

    const drop = adapter.siteDatabases({ siteId: SITE, op: "dropAll" });
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ observedStatus: "running", changing: true });
    // Only a read that names the site sees it, and only its own site's.
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
    expect(await adapter.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });

    held.open();
    await drop;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a drop of the site's databases that throws is not changing any more (#480)", async () => {
    const { adapter } = await setup();
    const { held, outcome } = holdDatabases(adapter);
    outcome.failWith = new Error("the database server cannot be reached");

    const drop = adapter.siteDatabases({ siteId: SITE, op: "dropAll" });
    const refused = expect(drop).rejects.toThrow("the database server cannot be reached");
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a drop of another site's databases does not mark this site (#480)", async () => {
    const { adapter } = await setup();
    const { held } = holdDatabases(adapter);

    const drop = adapter.siteDatabases({ siteId: "site_other", op: "dropAll" });
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
    expect(await adapter.getObservedState(SVC, "site_other")).toMatchObject({ changing: true });

    held.open();
    await drop;
    expect(await adapter.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });
  });

  it("another operation on the site's databases does not mark the site (#480)", async () => {
    const { adapter } = await setup();
    const { held } = holdDatabases(adapter);

    const list = adapter.siteDatabases({ siteId: SITE, op: "list" });
    await held.reached;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });

    held.open();
    await list;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("the site stays changing until the last of its calls ends: a drop beside a purge (#480)", async () => {
    const { adapter } = await setup();
    await adapter.deleteService(SVC);
    const { held: dropHeld } = holdDatabases(adapter);
    const purgeHeld = holdPurge(adapter);

    const drop = adapter.siteDatabases({ siteId: SITE, op: "dropAll" });
    await dropHeld.reached;
    const purge = adapter.purgeSite(SITE);
    await purgeHeld.reached;

    // The purge ends first: the drop is still the site's call.
    purgeHeld.open();
    await purge;
    expect(await adapter.getObservedState(SVC, SITE)).toMatchObject({ observedStatus: "missing", changing: true });

    dropHeld.open();
    await drop;
    expect(await adapter.getObservedState(SVC, SITE)).toBeNull();
  });

  it("a service without a container that nobody is changing is not there", async () => {
    const { adapter } = await setup();
    expect(await adapter.getObservedState("svc_never_deployed")).toBeNull();
    await adapter.deleteService(SVC);
    expect(await adapter.getObservedState(SVC)).toBeNull();
  });

  it("a deploy of a service with no container, held before its create, reports it missing and changing until it ends", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/create/);

    const deploy = adapter.deployService(specFor(1, FRESH));
    await held.reached;
    // Recovery reads this while the deploy runs: null would let it fail a deploy that still goes on.
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).toEqual({
      serviceInstanceId: FRESH.serviceInstanceId,
      observedStatus: "missing",
      observedRevisionHash: null,
      outOfBandModified: false,
      observedAt: expect.any(String),
      restartCount: 0,
      changing: true,
    });

    held.open();
    await deploy;
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).toMatchObject({ observedStatus: "running", changing: false });
  });

  it("a deploy held while its image is made available (a pull) reports the service missing and changing", async () => {
    const { adapter } = await setup();
    const held = gate();
    const original = adapter["ensureImageAvailable"].bind(adapter);
    adapter["ensureImageAvailable"] = async (image: string) => {
      held.reachedNow();
      await held.opened;
      return original(image);
    };

    const deploy = adapter.deployService(specFor(1, FRESH));
    await held.reached;
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).toMatchObject({
      observedStatus: "missing",
      observedRevisionHash: null,
      changing: true,
    });

    held.open();
    await deploy;
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).toMatchObject({ observedStatus: "running", changing: false });
  });

  it("a deploy that replaces a container is missing and changing between the removal of the old one and the create of the new one", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/create/);

    const deploy = adapter.deployService(specFor(2));
    await held.reached;
    expect(await adapter.getObservedState(SVC)).toMatchObject({
      observedStatus: "missing",
      observedRevisionHash: null,
      changing: true,
    });

    held.open();
    await deploy;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_2", changing: false });
  });

  it("a deploy of a service with no container that fails leaves it not there and not changing", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.failStarts.remaining = 1;
    await expect(adapter.deployService(specFor(1, FRESH))).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    // A container created and then removed by the failed start is not there; a mark left behind would answer "missing".
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).not.toMatchObject({ changing: true });
  });

  it("a read that began while a deploy ran says changing though the deploy ended before the read did", async () => {
    const { adapter } = await setup();
    const held = holdRequest(adapter, /\/containers\/create/);
    const deploy = adapter.deployService(specFor(1, FRESH));
    await held.reached;

    // The lookup saw no container; by the time its answer is used, the deploy has created one and ended.
    const lookup = adapter["findContainerSummaryByServiceId"].bind(adapter);
    adapter["findContainerSummaryByServiceId"] = async (id: string) => {
      const seen = await lookup(id);
      held.open();
      await deploy;
      return seen;
    };
    expect(await adapter.getObservedState(FRESH.serviceInstanceId)).toMatchObject({ observedStatus: "missing", changing: true });
  });

  it("the service stays changing until the last call on it ends", async () => {
    const { adapter } = await setup();
    const held = holdProxyEnsure(adapter);
    const deploy = adapter.deployService(specFor(2));
    await held.reached;

    // A restart that comes and goes beside the deploy does not clear its mark.
    await adapter.restartService(SVC);
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: true });

    held.open();
    await deploy;
    expect(await adapter.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it("the mark is the service's own: another service is not changing", async () => {
    const { adapter } = await setup();
    await adapter.deployService(
      specFor(1, { serviceInstanceId: "svc_other", containerName: "hp-site-other", host: "other.hosting.example" }),
    );
    const held = holdProxyEnsure(adapter);
    const deploy = adapter.deployService(specFor(2));
    await held.reached;
    expect(await adapter.getObservedState("svc_other")).toMatchObject({ changing: false });
    held.open();
    await deploy;
  });
});

describe("the simulator marks a service the same way", () => {
  /** A deploy held by the simulator's own hook, until the test lets it go. */
  async function deployHeld(sim: InMemoryDockerSimulatorAdapter, release: Promise<void>) {
    await sim.deployService(specFor(1));
    const held = gate();
    sim.onDeploy = async () => {
      held.reachedNow();
      await release;
    };
    return held;
  }

  it("a deploy held in flight reports the service as changing until it ends", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const release = gate();
    const held = await deployHeld(sim, release.opened);
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });

    const deploy = sim.deployService(specFor(2));
    await held.reached;
    expect(await sim.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_1", changing: true });

    release.open();
    await deploy;
    expect(await sim.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_2", changing: false });
  });

  it("a deploy of a service with no container, held in flight, reports it missing and changing until it ends", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    expect(await sim.getObservedState(FRESH.serviceInstanceId)).toBeNull();
    const release = gate();
    const held = gate();
    sim.onDeploy = async () => {
      held.reachedNow();
      await release.opened;
    };

    const deploy = sim.deployService(specFor(1, FRESH));
    await held.reached;
    expect(await sim.getObservedState(FRESH.serviceInstanceId)).toMatchObject({
      observedStatus: "missing",
      observedRevisionHash: null,
      changing: true,
    });

    release.open();
    await deploy;
    expect(await sim.getObservedState(FRESH.serviceInstanceId)).toMatchObject({ observedStatus: "running", changing: false });
  });

  it("a site job held in flight reports the site's services as changing until it ends (#459)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const release = gate();
    const held = gate();
    sim.onJob = async () => {
      held.reachedNow();
      await release.opened;
    };

    const job = sim.runSiteJob(SITE_JOB);
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: true });
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });
    expect(await sim.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });

    release.open();
    await job;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a site job that throws is not changing any more (#459)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    sim.onJob = () => Promise.reject(new Error("the hook failed"));
    await expect(sim.runSiteJob(SITE_JOB)).rejects.toThrow("the hook failed");
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a purge held in flight reports the site's services as changing until it ends (#459)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const release = gate();
    const held = gate();
    // The purge removes what is left of the site's services: that is where a test can hold it.
    const removeService = sim.deleteService.bind(sim);
    sim.deleteService = async (id: string) => {
      held.reachedNow();
      await release.opened;
      return removeService(id);
    };

    const purge = sim.purgeSite(SITE);
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: true });
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });

    release.open();
    await purge;
    expect(await sim.getObservedState(SVC, SITE)).toBeNull();
  });

  /** Holds the next call of the simulated site databases, until the test lets it go (#480). */
  function holdDatabases(sim: InMemoryDockerSimulatorAdapter) {
    const held = gate();
    const handle = sim.databases.handle.bind(sim.databases);
    const outcome = { failWith: null as Error | null };
    sim.databases.handle = (async (req: Parameters<typeof handle>[0]) => {
      held.reachedNow();
      await held.opened;
      if (outcome.failWith !== null) throw outcome.failWith;
      return handle(req);
    }) as typeof handle;
    return { held, outcome };
  }

  it("a drop of the site's databases held in flight reports the site's services as changing until it ends (#480)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const { held } = holdDatabases(sim);

    const drop = sim.siteDatabases({ siteId: SITE, op: "dropAll" });
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: true });
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });
    expect(await sim.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });

    held.open();
    await drop;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a drop of the site's databases that throws is not changing any more (#480)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const { held, outcome } = holdDatabases(sim);
    outcome.failWith = new Error("the database server cannot be reached");

    const drop = sim.siteDatabases({ siteId: SITE, op: "dropAll" });
    const refused = expect(drop).rejects.toThrow("the database server cannot be reached");
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: true });

    held.open();
    await refused;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a drop of another site's databases does not mark this site (#480)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const { held } = holdDatabases(sim);

    const drop = sim.siteDatabases({ siteId: "site_other", op: "dropAll" });
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
    expect(await sim.getObservedState(SVC, "site_other")).toMatchObject({ changing: true });

    held.open();
    await drop;
    expect(await sim.getObservedState(SVC, "site_other")).toMatchObject({ changing: false });
  });

  it("another operation on the site's databases does not mark the site (#480)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    const { held } = holdDatabases(sim);

    const list = sim.siteDatabases({ siteId: SITE, op: "list" });
    await held.reached;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });

    held.open();
    await list;
    expect(await sim.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a deploy of a service with no container that throws leaves it not there", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    sim.onDeploy = () => Promise.reject(new Error("the hook failed"));
    await expect(sim.deployService(specFor(1, FRESH))).rejects.toThrow("the hook failed");
    expect(await sim.getObservedState(FRESH.serviceInstanceId)).toBeNull();
  });

  it("a deploy that throws is not changing any more", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    sim.onDeploy = () => Promise.reject(new Error("the hook failed"));
    await expect(sim.deployService(specFor(2))).rejects.toThrow("the hook failed");
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });
  });

  it.each(["restartService", "stopService"] as const)("%s marks the service while it runs and clears it after", async (call) => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(specFor(1));
    // The read is built on the spot: asked from inside the call, it sees the call in flight.
    const seen: Array<boolean | undefined> = [];
    const endService = sim["terminals"].endService.bind(sim["terminals"]);
    sim["terminals"].endService = ((...args: Parameters<typeof endService>) => {
      void sim.getObservedState(SVC).then((state) => seen.push(state?.changing));
      return endService(...args);
    }) as typeof endService;

    await sim[call](SVC);

    expect(seen).toEqual([true]);
    expect(await sim.getObservedState(SVC)).toMatchObject({ changing: false });
  });
});

describe("the executor's answer carries the mark to the API", () => {
  const SECRET = "0123456789abcdef0123456789abcdef-phase2-ipc-key";
  const signingKey: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: SECRET };
  const verificationKey: IpcVerificationKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: SECRET };
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (stops.length > 0) await stops.pop()?.();
  });

  it("a signed read of a service whose deploy is held says changing, and says it no more once the deploy ends", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const socketPath = `/tmp/hp-inflight-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: sim,
      keyring: { "hmac-v1": verificationKey },
      transport: "uds",
      socketPath,
      runtimeBackend: "local-simulator",
    });
    stops.push(() => server.stop());
    await server.start();
    const client = new SignedDockerExecutorIpcClient({ signingKey, transport: "uds", socketPath });
    await sim.deployService(specFor(1));
    expect(await client.getObservedState(SVC)).toMatchObject({ changing: false });

    const release = gate();
    const held = gate();
    sim.onDeploy = async () => {
      held.reachedNow();
      await release.opened;
    };
    const deploy = sim.deployService(specFor(2));
    await held.reached;
    expect(await client.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_1", changing: true });

    release.open();
    await deploy;
    expect(await client.getObservedState(SVC)).toMatchObject({ observedRevisionHash: "hash_rev_2", changing: false });
  });

  it("a signed read of a service with no container whose deploy is held answers missing and changing, not null", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const socketPath = `/tmp/hp-inflight-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: sim,
      keyring: { "hmac-v1": verificationKey },
      transport: "uds",
      socketPath,
      runtimeBackend: "local-simulator",
    });
    stops.push(() => server.stop());
    await server.start();
    const client = new SignedDockerExecutorIpcClient({ signingKey, transport: "uds", socketPath });
    expect(await client.getObservedState(FRESH.serviceInstanceId)).toBeNull();

    const release = gate();
    const held = gate();
    sim.onDeploy = async () => {
      held.reachedNow();
      await release.opened;
    };
    const deploy = sim.deployService(specFor(1, FRESH));
    await held.reached;
    expect(await client.getObservedState(FRESH.serviceInstanceId)).toMatchObject({
      observedStatus: "missing",
      observedRevisionHash: null,
      changing: true,
    });

    release.open();
    await deploy;
    expect(await client.getObservedState(FRESH.serviceInstanceId)).toMatchObject({ observedStatus: "running", changing: false });
  });

  it("a signed read that names the site says changing while a job of the site is held, and not once it ends (#459)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const socketPath = `/tmp/hp-inflight-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: sim,
      keyring: { "hmac-v1": verificationKey },
      transport: "uds",
      socketPath,
      runtimeBackend: "local-simulator",
    });
    stops.push(() => server.stop());
    await server.start();
    const client = new SignedDockerExecutorIpcClient({ signingKey, transport: "uds", socketPath });
    await sim.deployService(specFor(1));

    const release = gate();
    const held = gate();
    sim.onJob = async () => {
      held.reachedNow();
      await release.opened;
    };
    const job = sim.runSiteJob(SITE_JOB);
    await held.reached;
    expect(await client.getObservedState(SVC, SITE)).toMatchObject({ changing: true });
    expect(await client.getObservedState(SVC)).toMatchObject({ changing: false });
    await expect(client.getObservedState(SVC, "bad site id")).rejects.toThrow();

    release.open();
    await job;
    expect(await client.getObservedState(SVC, SITE)).toMatchObject({ changing: false });
  });

  it("a signed read that names an unsafe site is refused by the executor before the adapter is asked (#459)", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    const read = vi.spyOn(sim, "getObservedState");
    const server = new DockerExecutorIpcServer({
      executor: sim,
      keyring: { "hmac-v1": verificationKey },
      transport: "loopback-test",
      runtimeBackend: "local-simulator",
    });
    stops.push(() => server.stop());
    const bound = await server.start();
    // Signed by hand: the client's own check refuses a bad id before it sends anything, so this is the only way to reach the executor's.
    const get = async (query: string) => {
      const pathWithQuery = `/v1/services/${SVC}/observed-state${query}`;
      const headers = signIpcRequest({ method: "GET", pathWithQuery, key: signingKey, nonce: randomBytes(8).toString("hex") });
      const res = await fetch(`http://127.0.0.1:${String(bound.port)}${pathWithQuery}`, { method: "GET", headers: { ...headers } });
      return { status: res.status, body: (await res.json()) as { error?: { code?: string } } };
    };
    await sim.deployService(specFor(1));

    const bad = await get("?siteId=bad%20id");
    expect([bad.status, bad.body.error?.code]).toEqual([403, "HOST_POLICY_DENIED"]);
    expect(read).not.toHaveBeenCalled();
    expect((await get(`?siteId=${SITE}`)).status).toBe(200);
    expect(read).toHaveBeenCalledWith(SVC, SITE);
  });
});
