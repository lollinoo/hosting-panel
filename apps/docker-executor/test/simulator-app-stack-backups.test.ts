import { BACKUPS_RESULT_SCHEMAS, type BackupsIpcRequest } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedBackups,
  type SimulatedAppStackReadiness,
} from "../src/index.js";
import { TEST_ALLOWLIST, appStackTestPlan } from "./support/app-stack-plans.js";

const OP = (n: number, suffix = ""): string => `op_${n.toString(16).padStart(32, "0")}${suffix}`;
const STACK = "stk_0123456789abcdef01234567";
const OTHER_STACK = "stk_fedcba9876543210fedcba98";
const ORG = "org_1";
const S3 = {
  endpoint: "https://s3.example.com:9000",
  region: "eu-south-1",
  bucket: "hosting-backups",
  prefix: "prod/panel",
  accessKeyId: "AKIAEXAMPLE123",
  secretAccessKey: "sentinel-sim-secret-value",
} as const;
const LOCAL = { kind: "local", targetId: `bkt_${"a".repeat(32)}` } as const;
const DEAD_LOCAL = { kind: "local", targetId: `bkt_${"a".repeat(28)}dead` } as const;

type CopyRequest = Extract<BackupsIpcRequest, { action: "stackStart" }>;
type RestoreRequest = Extract<BackupsIpcRequest, { action: "stackRestore" }>;

const copyReq = (jobId: string, extra: Partial<CopyRequest> = {}): CopyRequest => ({
  action: "stackStart",
  jobId,
  stackId: STACK,
  organizationId: ORG,
  volumeKeys: ["data", "db"],
  target: S3,
  ...extra,
});
const restoreReq = (jobId: string, snapshotId: string, extra: Partial<RestoreRequest> = {}): RestoreRequest => ({
  action: "stackRestore",
  jobId,
  stackId: STACK,
  organizationId: ORG,
  volumeKeys: ["data", "db"],
  target: S3,
  snapshotId,
  ...extra,
});
const status = (sim: SimulatedBackups, jobId: string) => sim.handle({ action: "status", jobId });

/** A copy that succeeded: its snapshot id. */
async function copied(sim: SimulatedBackups, jobId: string, extra: Partial<CopyRequest> = {}): Promise<string> {
  await sim.handle(copyReq(jobId, extra));
  const done = await status(sim, jobId);
  expect(done.state).toBe("succeeded");
  return done.snapshot?.snapshotId ?? "";
}

describe("simulated jobs of application backups", () => {
  it("copies the volumes of an application into a snapshot of its own repository", async () => {
    const sim = new SimulatedBackups();
    const started = await sim.handle(copyReq(OP(1)));
    expect(started).toEqual({ jobId: OP(1), state: "running", failure: null, snapshot: null });
    expect(() => BACKUPS_RESULT_SCHEMAS.stackStart.parse(started)).not.toThrow();

    const done = await status(sim, OP(1));
    expect(done).toMatchObject({ jobId: OP(1), state: "succeeded", failure: null });
    expect(done.snapshot?.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(sim.appStackSnapshots(STACK)).toEqual([done.snapshot?.snapshotId]);
    expect(sim.appStackSnapshots(STACK, S3)).toEqual([done.snapshot?.snapshotId]);
    // One repository per application and per destination; a site with the same id is another repository.
    expect(sim.appStackSnapshots(STACK, LOCAL)).toEqual([]);
    expect(sim.appStackSnapshots(OTHER_STACK)).toEqual([]);
    expect(sim.snapshots(STACK)).toEqual([]);

    expect(sim.appStackJobs()).toEqual([
      { action: "stackStart", jobId: OP(1), stackId: STACK, organizationId: ORG, volumeKeys: ["data", "db"], snapshotId: null },
    ]);
  });

  it("writes a known snapshot back and fails on one the repository does not hold", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    // The safety copy of the restore operation comes first, as the panel sends it.
    const safety = await copied(sim, OP(2));

    const started = await sim.handle(restoreReq(OP(2, "-apply"), snapshotId, { volumeKeys: ["db"] }));
    expect(started).toEqual({ jobId: OP(2, "-apply"), state: "running", failure: null, snapshot: null });
    expect(() => BACKUPS_RESULT_SCHEMAS.stackRestore.parse(started)).not.toThrow();
    expect(await status(sim, OP(2, "-apply"))).toEqual({
      jobId: OP(2, "-apply"),
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    // A restore neither adds nor removes a snapshot.
    expect(sim.appStackSnapshots(STACK)).toEqual([snapshotId, safety]);

    // The same snapshot id on another destination, or in another application's repository, is not there.
    for (const [n, extra] of [
      [3, { target: LOCAL }],
      [4, { stackId: OTHER_STACK }],
    ] as const) {
      await copied(sim, OP(n), "stackId" in extra ? extra : {});
      await sim.handle(restoreReq(OP(n, "-apply"), snapshotId, extra));
      expect(await status(sim, OP(n, "-apply"))).toMatchObject({ state: "failed", failure: "other" });
    }
    await copied(sim, OP(5));
    await sim.handle(restoreReq(OP(5, "-apply"), "f".repeat(64)));
    expect(await status(sim, OP(5, "-apply"))).toMatchObject({ state: "failed", failure: "other" });

    expect(
      sim.appStackJobs().filter((job) => job.action === "stackRestore").map((job) => [job.jobId, job.volumeKeys, job.snapshotId]),
    ).toEqual([
      [OP(2, "-apply"), ["db"], snapshotId],
      [OP(3, "-apply"), ["data", "db"], snapshotId],
      [OP(4, "-apply"), ["data", "db"], snapshotId],
      [OP(5, "-apply"), ["data", "db"], "f".repeat(64)],
    ]);
  });

  it("forgets the listed snapshots of one application on one destination", async () => {
    const sim = new SimulatedBackups();
    const first = await copied(sim, OP(1));
    const second = await copied(sim, OP(2));
    const onLocal = await copied(sim, OP(3), { target: LOCAL });
    const other = await copied(sim, OP(4), { stackId: OTHER_STACK });

    const started = await sim.handle({
      action: "stackForget",
      jobId: OP(5, "-forget"),
      stackId: STACK,
      target: S3,
      snapshotIds: [first, "e".repeat(64)],
    });
    expect(started).toEqual({ jobId: OP(5, "-forget"), state: "running", failure: null, snapshot: null });
    expect(() => BACKUPS_RESULT_SCHEMAS.stackForget.parse(started)).not.toThrow();
    expect(await status(sim, OP(5, "-forget"))).toMatchObject({ state: "succeeded", failure: null });

    expect(sim.appStackSnapshots(STACK, S3)).toEqual([second]);
    expect(sim.appStackSnapshots(STACK, LOCAL)).toEqual([onLocal]);
    expect(sim.appStackSnapshots(OTHER_STACK)).toEqual([other]);
    // A forget is not a copy or a restore: it is not in that log.
    expect(sim.appStackJobs().map((job) => job.jobId)).toEqual([OP(1), OP(2), OP(3), OP(4)]);

    // A repository that does not exist has nothing to remove.
    await sim.handle({ action: "stackForget", jobId: OP(6, "-forget"), stackId: "stk_nothing", target: S3, snapshotIds: [first] });
    expect(await status(sim, OP(6, "-forget"))).toMatchObject({ state: "succeeded" });
  });

  it("forgets the snapshots a job made by the job id, as the tag of the real repository does, even after a restart", async () => {
    const sim = new SimulatedBackups();
    const first = await copied(sim, OP(1));
    const second = await copied(sim, OP(2));
    const onLocal = await copied(sim, OP(1, "-t2"), { target: LOCAL });
    const other = await copied(sim, OP(4), { stackId: OTHER_STACK });
    // The executor forgot the copies it made (a restart): the repository still holds their snapshots.
    sim.simulateRestart();
    expect(await status(sim, OP(1))).toMatchObject({ state: "unknown" });

    const forget = (jobId: string, jobIds: string[], extra: Record<string, unknown> = {}) =>
      sim.handle({ action: "stackForget", jobId, stackId: STACK, target: S3, jobIds, ...extra } as BackupsIpcRequest);
    await forget(OP(5, "-forget"), [OP(1)]);
    expect(await status(sim, OP(5, "-forget"))).toMatchObject({ state: "succeeded", failure: null });
    expect(sim.appStackSnapshots(STACK, S3)).toEqual([second]);
    // The job id selects its own tag in its own repository: another target, another application and another copy stay.
    expect(sim.appStackSnapshots(STACK, LOCAL)).toEqual([onLocal]);
    expect(sim.appStackSnapshots(OTHER_STACK)).toEqual([other]);

    // Asked together, the ids and the jobs both go; a job that made nothing is not an error.
    await forget(OP(6, "-forget"), [OP(2), OP(3)], { snapshotIds: [first] });
    expect(await status(sim, OP(6, "-forget"))).toMatchObject({ state: "succeeded" });
    expect(sim.appStackSnapshots(STACK, S3)).toEqual([]);
  });

  it("keeps the snapshots of a forget by job id that failed", async () => {
    const sim = new SimulatedBackups();
    const first = await copied(sim, OP(1));
    sim.failNext("unreachable");
    await sim.handle({ action: "stackForget", jobId: OP(5, "-forget"), stackId: STACK, target: S3, jobIds: [OP(1)] } as BackupsIpcRequest);
    expect(await status(sim, OP(5, "-forget"))).toMatchObject({ state: "failed", failure: "unreachable" });
    expect(sim.appStackSnapshots(STACK, S3)).toEqual([first]);
  });

  it("fails the next job with failNext(problem) and every job on an unmounted local destination", async () => {
    const sim = new SimulatedBackups();
    sim.failNext("no_space");
    await sim.handle(copyReq(OP(1)));
    expect(await status(sim, OP(1))).toMatchObject({ state: "failed", failure: "no_space", snapshot: null });
    expect(sim.appStackSnapshots(STACK)).toEqual([]);

    const snapshotId = await copied(sim, OP(2));
    await copied(sim, OP(3));
    sim.failNext("wrong_key");
    await sim.handle(restoreReq(OP(3, "-apply"), snapshotId));
    expect(await status(sim, OP(3, "-apply"))).toMatchObject({ state: "failed", failure: "wrong_key" });

    await sim.handle(copyReq(OP(4), { target: DEAD_LOCAL }));
    expect(await status(sim, OP(4))).toMatchObject({ state: "failed", failure: "local_target_unmounted" });
    expect(sim.appStackSnapshots(STACK, DEAD_LOCAL)).toEqual([]);
  });

  it("marks a write-back that wrote nothing: when the test says so and on an unmounted local destination, never a copy or a missing snapshot", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(2));
    await copied(sim, OP(3));
    await copied(sim, OP(4));
    await copied(sim, OP(5));

    sim.failNext("wrong_key", { wroteNothing: true });
    await sim.handle(restoreReq(OP(2, "-apply"), snapshotId));
    const marked = await status(sim, OP(2, "-apply"));
    expect(marked).toEqual({ jobId: OP(2, "-apply"), state: "failed", failure: "wrong_key", snapshot: null, wroteNothing: true });
    expect(() => BACKUPS_RESULT_SCHEMAS.status.parse(marked)).not.toThrow();

    // Only what the test queued with the mark has it: the same class without it is a failure that may have written.
    sim.failNext("wrong_key");
    await sim.handle(restoreReq(OP(3, "-apply"), snapshotId));
    await expect(status(sim, OP(3, "-apply"))).resolves.not.toHaveProperty("wroteNothing");

    // The destination is checked before restic runs, as the real runner does before its first container.
    await sim.handle(restoreReq(OP(4, "-apply"), snapshotId, { target: DEAD_LOCAL }));
    await expect(status(sim, OP(4, "-apply"))).resolves.toMatchObject({ state: "failed", failure: "local_target_unmounted", wroteNothing: true });

    // A snapshot the repository does not hold fails inside restic, after it opened the repository: not proof of anything.
    await sim.handle(restoreReq(OP(5, "-apply"), "f".repeat(64)));
    const missing = await status(sim, OP(5, "-apply"));
    expect(missing).toMatchObject({ state: "failed", failure: "other" });
    expect(missing).not.toHaveProperty("wroteNothing");

    // The mark belongs to a write-back: a copy or a removal queued with it never carries it.
    sim.failNext("no_space", { wroteNothing: true });
    await sim.handle(copyReq(OP(6)));
    const copy = await status(sim, OP(6));
    expect(copy).toMatchObject({ state: "failed", failure: "no_space" });
    expect(copy).not.toHaveProperty("wroteNothing");
    await sim.handle(copyReq(OP(7), { target: DEAD_LOCAL }));
    await expect(status(sim, OP(7))).resolves.not.toHaveProperty("wroteNothing");
  });

  it("goes on to the second source of a write-back only when the first failed with the mark, inside the same job", async () => {
    const sim = new SimulatedBackups();
    // The same backup on two destinations: two snapshots, one on each repository.
    const onS3 = await copied(sim, OP(1));
    const onLocal = await copied(sim, OP(2), { target: LOCAL });
    await copied(sim, OP(3));
    const second = { snapshotId: onLocal, target: LOCAL } as const;
    const restores = () => sim.appStackJobs().filter((job) => job.action === "stackRestore");

    // failNext keeps its meaning for a job without a second source: the failure ends it.
    sim.failNext("wrong_key", { wroteNothing: true });
    await sim.handle(restoreReq(OP(3, "-apply"), onS3));
    await expect(status(sim, OP(3, "-apply"))).resolves.toEqual({
      jobId: OP(3, "-apply"),
      state: "failed",
      failure: "wrong_key",
      snapshot: null,
      wroteNothing: true,
    });

    // The first source fails with the mark: the second one restores, and the job is the same job.
    await copied(sim, OP(4));
    sim.failNext("wrong_key", { wroteNothing: true });
    const started = await sim.handle(restoreReq(OP(4, "-apply"), onS3, { fallback: second }));
    expect(started).toEqual({ jobId: OP(4, "-apply"), state: "running", failure: null, snapshot: null });
    await expect(status(sim, OP(4, "-apply"))).resolves.toEqual({ jobId: OP(4, "-apply"), state: "succeeded", failure: null, snapshot: null });

    // The first source is an unmounted destination: it is refused before restic, with the mark, and the second one restores.
    await copied(sim, OP(5));
    await sim.handle(restoreReq(OP(5, "-apply"), onLocal, { target: DEAD_LOCAL, fallback: { snapshotId: onS3, target: S3 } }));
    await expect(status(sim, OP(5, "-apply"))).resolves.toMatchObject({ state: "succeeded", failure: null });

    // Without the mark the first failure may have written: no second source, the failure is the job's end.
    await copied(sim, OP(6));
    sim.failNext("wrong_key");
    await sim.handle(restoreReq(OP(6, "-apply"), onS3, { fallback: second }));
    const unmarked = await status(sim, OP(6, "-apply"));
    expect(unmarked).toMatchObject({ state: "failed", failure: "wrong_key" });
    expect(unmarked).not.toHaveProperty("wroteNothing");

    // A snapshot the first repository does not hold fails inside restic, unmarked: the second source is not tried either.
    await copied(sim, OP(7));
    await sim.handle(restoreReq(OP(7, "-apply"), "f".repeat(64), { fallback: second }));
    const missing = await status(sim, OP(7, "-apply"));
    expect(missing).toMatchObject({ state: "failed", failure: "other" });
    expect(missing).not.toHaveProperty("wroteNothing");

    // Both sources fail with the mark: the job ends failed with the mark and the class of the second one.
    await copied(sim, OP(8));
    sim.failNext("wrong_key", { wroteNothing: true });
    sim.failNext("unreachable", { wroteNothing: true });
    await sim.handle(restoreReq(OP(8, "-apply"), onS3, { fallback: second }));
    await expect(status(sim, OP(8, "-apply"))).resolves.toEqual({
      jobId: OP(8, "-apply"),
      state: "failed",
      failure: "unreachable",
      snapshot: null,
      wroteNothing: true,
    });

    // The second source fails without the mark, or does not hold its snapshot: the job ends failed, without the mark.
    await copied(sim, OP(9));
    sim.failNext("wrong_key", { wroteNothing: true });
    sim.failNext("no_space");
    await sim.handle(restoreReq(OP(9, "-apply"), onS3, { fallback: second }));
    const lateUnmarked = await status(sim, OP(9, "-apply"));
    expect(lateUnmarked).toMatchObject({ state: "failed", failure: "no_space" });
    expect(lateUnmarked).not.toHaveProperty("wroteNothing");
    await copied(sim, OP(10));
    sim.failNext("wrong_key", { wroteNothing: true });
    await sim.handle(restoreReq(OP(10, "-apply"), onS3, { fallback: { snapshotId: "f".repeat(64), target: LOCAL } }));
    const noSnapshot = await status(sim, OP(10, "-apply"));
    expect(noSnapshot).toMatchObject({ state: "failed", failure: "other" });
    expect(noSnapshot).not.toHaveProperty("wroteNothing");

    // A restore that never failed leaves the queue alone and never reads its second source.
    await copied(sim, OP(11));
    await sim.handle(restoreReq(OP(11, "-apply"), onS3, { fallback: second }));
    await expect(status(sim, OP(11, "-apply"))).resolves.toMatchObject({ state: "succeeded" });

    // One entry per job: it says which source the job ended on, and a job without a second source says nothing more.
    expect(restores().map((job) => [job.jobId, job.snapshotId, job.fallbackSnapshotId ?? null, job.usedFallback ?? false])).toEqual([
      [OP(3, "-apply"), onS3, null, false],
      [OP(4, "-apply"), onS3, onLocal, true],
      [OP(5, "-apply"), onLocal, onS3, true],
      [OP(6, "-apply"), onS3, onLocal, false],
      [OP(7, "-apply"), "f".repeat(64), onLocal, false],
      [OP(8, "-apply"), onS3, onLocal, true],
      [OP(9, "-apply"), onS3, onLocal, true],
      [OP(10, "-apply"), onS3, "f".repeat(64), true],
      [OP(11, "-apply"), onS3, onLocal, false],
    ]);
    expect(restores()[0]).not.toHaveProperty("fallbackSnapshotId");
    expect(restores()[0]).not.toHaveProperty("usedFallback");
    // A request sent twice is the same job, with no second entry.
    await sim.handle(restoreReq(OP(4, "-apply"), onS3, { fallback: second }));
    expect(restores()).toHaveLength(9);
  });

  it("runs one job at a time for an application and answers a request sent twice with the same job", async () => {
    const sim = new SimulatedBackups();
    sim.holdJobs();
    const first = await sim.handle(copyReq(OP(1)));
    expect(await sim.handle(copyReq(OP(1)))).toEqual(first);
    await expect(sim.handle(copyReq(OP(2)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(sim.handle(restoreReq(OP(2, "-apply"), "f".repeat(64)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(
      sim.handle({ action: "stackForget", jobId: OP(2, "-forget"), stackId: STACK, target: S3, snapshotIds: ["f".repeat(64)] }),
    ).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    // Another application has its own lane, and so has a site whose id equals the application's.
    await sim.handle(copyReq(OP(3), { stackId: OTHER_STACK }));
    expect(await status(sim, OP(1))).toMatchObject({ state: "running" });

    sim.finishHeld();
    expect(await status(sim, OP(1))).toMatchObject({ state: "succeeded" });
    expect(await status(sim, OP(3))).toMatchObject({ state: "succeeded" });
    expect(await sim.handle(copyReq(OP(1)))).toMatchObject({ state: "succeeded" });
    // Refused requests left no trace; the accepted ones are logged once each.
    expect(sim.appStackJobs().map((job) => job.jobId)).toEqual([OP(1), OP(3)]);
    await expect(status(sim, OP(2))).resolves.toMatchObject({ state: "unknown" });
  });

  it("refuses a write-back without a good safety copy of the same application under the same operation", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    const refused = async (jobId: string): Promise<void> => {
      await expect(sim.handle(restoreReq(jobId, snapshotId))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(await status(sim, jobId)).toMatchObject({ state: "unknown" });
    };
    await refused(OP(2, "-apply"));
    sim.failNext("no_space");
    await sim.handle(copyReq(OP(3)));
    expect(await status(sim, OP(3))).toMatchObject({ state: "failed" });
    await refused(OP(3, "-apply"));
    await copied(sim, OP(4), { stackId: OTHER_STACK });
    await refused(OP(4, "-apply"));
    // The real runner keeps the copies it saw in memory only.
    await copied(sim, OP(5));
    sim.simulateRestart();
    await refused(OP(5, "-apply"));
    // A volume the safety copy did not save is never written back.
    await copied(sim, OP(7), { volumeKeys: ["data"] });
    await refused(OP(7, "-apply"));
    expect(sim.appStackJobs().filter((job) => job.action === "stackRestore")).toEqual([]);

    // One good copy of the two is enough.
    sim.failNext("unreachable");
    await sim.handle(copyReq(OP(6)));
    expect(await status(sim, OP(6))).toMatchObject({ state: "failed" });
    await copied(sim, OP(6, "-t2"), { target: LOCAL });
    await expect(sim.handle(restoreReq(OP(6, "-apply"), snapshotId))).resolves.toMatchObject({ state: "running" });
    expect(await status(sim, OP(6, "-apply"))).toMatchObject({ state: "succeeded" });
  });

  it("lets the stack engine hold the lane of an application, as the real runner does", async () => {
    const sim = new SimulatedBackups();
    const release = sim.holdAppStackLane(STACK);
    expect(release).not.toBeNull();
    expect(sim.holdAppStackLane(STACK)).toBeNull();
    await expect(sim.handle(copyReq(OP(1)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(
      sim.handle({ action: "stackForget", jobId: OP(1, "-forget"), stackId: STACK, target: S3, snapshotIds: ["f".repeat(64)] }),
    ).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(sim.appStackJobs()).toEqual([]);
    // Another application is another lane.
    await expect(sim.handle(copyReq(OP(2), { stackId: OTHER_STACK }))).resolves.toMatchObject({ state: "running" });
    release?.();

    sim.holdJobs();
    await expect(sim.handle(copyReq(OP(3)))).resolves.toMatchObject({ state: "running" });
    expect(sim.holdAppStackLane(STACK)).toBeNull();
    sim.finishHeld();
    expect(sim.holdAppStackLane(STACK)).not.toBeNull();
  });

  it("forgets every job of an application at a restart, a restore included", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    const safety = await copied(sim, OP(2));
    sim.holdJobs();
    await sim.handle(restoreReq(OP(2, "-apply"), snapshotId));
    sim.simulateRestart();
    sim.holdJobs(false);
    // The real runner keeps these jobs in memory only: the panel reads `unknown` and never sends the job again.
    expect(await status(sim, OP(1))).toMatchObject({ state: "unknown" });
    expect(await status(sim, OP(2, "-apply"))).toMatchObject({ state: "unknown" });
    // The repository is on the destination: it outlives the process.
    expect(sim.appStackSnapshots(STACK)).toEqual([snapshotId, safety]);
  });
});

describe("the simulated check before a copy or a restore", () => {
  const refusals: Array<[SimulatedAppStackReadiness, string]> = [
    ["running", "RESOURCE_LOCKED"],
    ["volume_missing", "NOT_FOUND"],
    ["foreign", "HOST_POLICY_DENIED"],
  ];

  it.each(refusals)("refuses an application that is %s with %s, before anything is recorded", async (readiness, code) => {
    const asked: unknown[] = [];
    const sim = new SimulatedBackups({
      appStackReadiness: (...args) => {
        asked.push(args);
        return readiness;
      },
    });
    await expect(sim.handle(copyReq(OP(1)))).rejects.toMatchObject({ code });
    await expect(sim.handle(restoreReq(OP(2, "-apply"), "f".repeat(64)))).rejects.toMatchObject({ code });
    expect(asked).toEqual([
      [STACK, ORG, ["data", "db"]],
      [STACK, ORG, ["data", "db"]],
    ]);
    expect(sim.appStackJobs()).toEqual([]);
    expect(await status(sim, OP(1))).toMatchObject({ state: "unknown" });
    expect(await status(sim, OP(2, "-apply"))).toMatchObject({ state: "unknown" });
    // A refusal does not use up a queued failure.
    sim.failNext("no_space");
    await expect(sim.handle(copyReq(OP(3)))).rejects.toMatchObject({ code });
    const free = new SimulatedBackups();
    free.failNext("no_space");
    await free.handle(copyReq(OP(3)));
    expect(await status(free, OP(3))).toMatchObject({ failure: "no_space" });
  });

  it("checks a new job only: a request sent twice and a forget are not judged", async () => {
    let readiness: SimulatedAppStackReadiness = "ready";
    let calls = 0;
    const sim = new SimulatedBackups({
      appStackReadiness: () => {
        calls += 1;
        return readiness;
      },
    });
    sim.holdJobs();
    await sim.handle(copyReq(OP(1)));
    expect(calls).toBe(1);
    readiness = "running";
    await expect(sim.handle(copyReq(OP(1)))).resolves.toMatchObject({ jobId: OP(1), state: "running" });
    expect(calls).toBe(1);
    sim.finishHeld();
    const snapshotId = (await status(sim, OP(1))).snapshot?.snapshotId ?? "";

    await sim.handle({ action: "stackForget", jobId: OP(2, "-forget"), stackId: STACK, target: S3, snapshotIds: [snapshotId] });
    expect(await status(sim, OP(2, "-forget"))).toMatchObject({ state: "succeeded" });
    expect(calls).toBe(1);
    expect(sim.appStackSnapshots(STACK)).toEqual([]);
  });
});

describe("the simulated executor: backups of a simulated application", () => {
  const plan = appStackTestPlan();
  const [web] = plan.components;
  const ref = { stackId: plan.stackId, organizationId: plan.organizationId };
  const SECRET = { parameterKey: "shared_key", version: 1, content: "s3cr3t-content" };

  async function deployed(): Promise<InMemoryDockerSimulatorAdapter> {
    const sim = new InMemoryDockerSimulatorAdapter({ appImageAllowlist: TEST_ALLOWLIST });
    await sim.pullAppStackImage({ plan, image: web?.image ?? "" });
    await sim.prepareAppStack({ plan });
    await sim.createAppStackComponents({ plan });
    await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    await sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] });
    return sim;
  }
  const copy = (jobId: string, extra: Partial<CopyRequest> = {}): CopyRequest =>
    copyReq(jobId, { ...ref, volumeKeys: ["data"], ...extra });

  it("says what a job would find", async () => {
    const sim = await deployed();
    expect(sim.appStacks.backupReadiness(ref.stackId, ref.organizationId, ["data"])).toBe("running");
    await sim.stopAppStack(ref);
    expect(sim.appStacks.backupReadiness(ref.stackId, ref.organizationId, ["data"])).toBe("ready");
    expect(sim.appStacks.backupReadiness(ref.stackId, ref.organizationId, ["data", "uploads"])).toBe("volume_missing");
    expect(sim.appStacks.backupReadiness(ref.stackId, "org_other", ["data"])).toBe("foreign");
    expect(sim.appStacks.backupReadiness("stk_unknown", ref.organizationId, ["data"])).toBe("volume_missing");
  });

  it("refuses the copy of a running application and accepts it once stopped", async () => {
    const sim = await deployed();
    await expect(sim.backups(copy(OP(1)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(sim.backupState.appStackJobs()).toEqual([]);

    await sim.stopAppStack(ref);
    await expect(sim.backups(copy(OP(1)))).resolves.toMatchObject({ jobId: OP(1), state: "running" });
    const done = await sim.backups({ action: "status", jobId: OP(1) });
    expect(done).toMatchObject({ state: "succeeded" });
    const snapshotId = done.snapshot?.snapshotId ?? "";
    expect(sim.backupState.appStackSnapshots(ref.stackId)).toEqual([snapshotId]);

    // The job never touched the application: it is still stopped, with its volume.
    const snapshot = sim.appStacks.getAppStackSnapshot(ref.stackId);
    expect(Object.keys(snapshot?.containers ?? {}).sort()).toEqual(["web", "worker"]);
    expect(Object.values(snapshot?.containers ?? {}).map((c) => c.state)).toEqual(["exited", "exited"]);
    expect(Object.keys(snapshot?.volumes ?? {})).toEqual(["data"]);
    expect(sim.appStacks.backupReadiness(ref.stackId, ref.organizationId, ["data"])).toBe("ready");

    await sim.backups(copy(OP(2)));
    await expect(sim.backups({ action: "status", jobId: OP(2) })).resolves.toMatchObject({ state: "succeeded" });
    await expect(sim.backups(restoreReq(OP(2, "-apply"), snapshotId, { ...ref, volumeKeys: ["data"] }))).resolves.toMatchObject({
      state: "running",
    });
    await expect(sim.backups({ action: "status", jobId: OP(2, "-apply") })).resolves.toMatchObject({ state: "succeeded" });
  });

  it("refuses start, restart, create and remove while a job of the application runs; stop passes", async () => {
    const sim = await deployed();
    await sim.stopAppStack(ref);
    sim.backupState.holdJobs();
    await expect(sim.backups(copy(OP(1)))).resolves.toMatchObject({ state: "running" });
    const mutations = sim.appStacks.appStackMutations.length;
    const webCall = { plan, componentKey: "web", secretFileContents: [] };
    const guarded = [
      () => sim.startAppStackComponent(webCall),
      () => sim.restartAppStackComponent(webCall),
      () => sim.removeAppStackComponents({ plan, componentKeys: ["worker"] }),
      () => sim.createAppStackComponents({ plan }),
      () => sim.removeAppStack({ ...ref, removeVolumes: true }),
    ];
    for (const call of guarded) {
      await expect(call()).rejects.toMatchObject({
        code: "RESOURCE_LOCKED",
        reason: "STACK_BUSY",
        message: "A backup or a restore of this application is running",
      });
    }
    expect(sim.appStacks.appStackMutations).toHaveLength(mutations);
    await expect(sim.stopAppStack(ref)).resolves.toBeDefined();

    sim.backupState.finishHeld();
    for (const call of guarded) await expect(call()).resolves.toBeDefined();
  });

  it("refuses another customer's application, a volume the application does not have and an unknown application", async () => {
    const sim = await deployed();
    await sim.stopAppStack(ref);
    await expect(sim.backups(copy(OP(1), { organizationId: "org_other" }))).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    await expect(sim.backups(copy(OP(1), { volumeKeys: ["data", "uploads"] }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(sim.backups(copy(OP(1), { stackId: "stk_unknown" }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      sim.backups(restoreReq(OP(1, "-apply"), "f".repeat(64), { ...ref, organizationId: "org_other", volumeKeys: ["data"] })),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    expect(sim.backupState.appStackJobs()).toEqual([]);
  });

  it("refuses a malformed request like the real executor", async () => {
    const sim = await deployed();
    await sim.stopAppStack(ref);
    const bad: unknown[] = [
      copy(OP(1, "-apply")),
      copy(OP(1), { volumeKeys: [] }),
      copy(OP(1), { volumeKeys: ["data", "data"] }),
      { ...copy(OP(1)), hostPath: "/etc" },
      restoreReq(OP(1), "f".repeat(64), ref),
      restoreReq(OP(1, "-apply"), "latest", ref),
    ];
    for (const req of bad) {
      await expect(sim.backups(req as BackupsIpcRequest)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(sim.backupState.appStackJobs()).toEqual([]);
  });
});

type ArchiveRequest = Extract<BackupsIpcRequest, { action: "stackArchive" }>;
const archiveReq = (jobId: string, snapshotId: string, extra: Partial<ArchiveRequest> = {}): ArchiveRequest => ({
  action: "stackArchive",
  jobId,
  stackId: STACK,
  target: S3,
  snapshotId,
  ...extra,
});

describe("the simulated tar archive of an application backup (#61)", () => {
  it("prepares an archive of a snapshot of the application, reads it in chunks and drops it", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    const started = await sim.handle(archiveReq(OP(2), snapshotId));
    expect(started).toEqual({ jobId: OP(2), state: "running", failure: null, snapshot: null });
    expect(() => BACKUPS_RESULT_SCHEMAS.stackArchive.parse(started)).not.toThrow();
    // The application is never looked at: no readiness question, no volume, only the snapshot id in the archive log.
    expect(sim.appStackArchives()).toEqual([{ jobId: OP(2), stackId: STACK, snapshotId }]);
    expect(sim.appStackJobs().map((job) => job.jobId)).toEqual([OP(1)]);

    await expect(sim.handle({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "RESOURCE_LOCKED",
      message: "archive_preparing",
    });
    const done = await status(sim, OP(2));
    expect(done).toMatchObject({ jobId: OP(2), state: "succeeded", failure: null, snapshot: null });
    expect(done.archive?.sizeBytes).toBeGreaterThan(0);
    const chunk = await sim.handle({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 });
    expect(Buffer.from(chunk.dataBase64, "base64")).toHaveLength(16);

    expect(await sim.handle({ action: "discardArchive", jobId: OP(2) })).toEqual({ discarded: true });
    await expect(sim.handle({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "archive_gone",
    });
    expect(await sim.handle({ action: "discardArchive", jobId: OP(2) })).toEqual({ discarded: false });
  });

  it("answers a request sent twice with the same job and keeps one archive an application", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    await sim.handle(archiveReq(OP(2), snapshotId));
    expect(await sim.handle(archiveReq(OP(2), snapshotId))).toMatchObject({ jobId: OP(2), state: "running" });
    expect(sim.appStackArchives()).toHaveLength(1);
    await status(sim, OP(2));

    await sim.handle(archiveReq(OP(3), snapshotId));
    await status(sim, OP(3));
    await expect(sim.handle({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(sim.handle({ action: "readArchive", jobId: OP(3), offset: 0, length: 16 })).resolves.toMatchObject({ eof: false });
  });

  it("holds the lane of the application while it prepares, and fails on a snapshot the repository does not hold", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    await sim.handle(archiveReq(OP(2), snapshotId));
    await expect(sim.handle(copyReq(OP(3)))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    await expect(sim.handle(archiveReq(OP(4), snapshotId))).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    // Another application is not held by it.
    await expect(sim.handle(archiveReq(OP(5), snapshotId, { stackId: OTHER_STACK }))).resolves.toMatchObject({ state: "running" });
    await status(sim, OP(2));
    await status(sim, OP(5));

    await sim.handle(archiveReq(OP(6), "f".repeat(64)));
    expect(await status(sim, OP(6))).toMatchObject({ state: "failed", failure: "other" });
    await expect(sim.handle({ action: "readArchive", jobId: OP(6), offset: 0, length: 16 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("loses its archive when the executor restarts, and refuses a malformed request", async () => {
    const sim = new SimulatedBackups();
    const snapshotId = await copied(sim, OP(1));
    await sim.handle(archiveReq(OP(2), snapshotId));
    await status(sim, OP(2));
    sim.simulateRestart();
    await expect(sim.handle({ action: "readArchive", jobId: OP(2), offset: 0, length: 16 })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const bad: unknown[] = [
      archiveReq(OP(3), "latest"),
      archiveReq(OP(3, "-apply"), snapshotId),
      { ...archiveReq(OP(3), snapshotId), volumeKeys: ["data"] },
      { ...archiveReq(OP(3), snapshotId), hostPath: "/etc" },
    ];
    for (const req of bad) {
      await expect(sim.handle(req as BackupsIpcRequest)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });
});
