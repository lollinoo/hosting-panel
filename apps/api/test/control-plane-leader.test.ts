import { setTimeout as sleep } from "node:timers/promises";
import {
  createDatabaseClient,
  platformInstallations,
  releaseControlPlaneLease,
  type DatabaseClient,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";

describe("long-running control plane leases", () => {
  let db: DatabaseClient;
  let a: ControlPlaneLeaderService;
  let b: ControlPlaneLeaderService;
  const key = "test:slow";

  beforeEach(async () => {
    db = createDatabaseClient({ mode: "pglite" });
    await db.migrate();
    a = new ControlPlaneLeaderService(db, { enabled: true, holderId: "a" });
    b = new ControlPlaneLeaderService(db, { enabled: true, holderId: "b" });
  });

  afterEach(async () => {
    await a.onModuleDestroy();
    await b.onModuleDestroy();
    await db.close();
  });

  it("renews across several lease periods and stops renewing on completion", async () => {
    const run = await a.runIfLeader(key, 600, async () => {
      await sleep(1450);
      return b.tryAcquire(key, 600);
    });
    expect(run).toMatchObject({ executed: true, result: { acquired: false, fencingToken: 1 } });
    await sleep(700);
    expect(await b.tryAcquire(key, 600)).toMatchObject({ acquired: true, fencingToken: 2 });
  });

  it("allows writes while the original lease is current", async () => {
    const handle = db.db;
    await a.runIfLeader(key, 5000, async () => {
      await handle.insert(platformInstallations).values({ id: "pin_a", name: "One" });
      const rows = await handle.transaction((tx) => tx.select().from(platformInstallations), {
        isolationLevel: "repeatable read", accessMode: "read only",
      });
      expect(rows).toHaveLength(1);
      await handle.transaction(async (tx) => {
        await tx.insert(platformInstallations).values({ id: "pin_b", name: "Two" });
      });
    });
    expect(await handle.select().from(platformInstallations)).toHaveLength(2);
  });

  it.each(["lost", "transaction", "shutdown"])("blocks stale writes after ownership is %s", async (reason) => {
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const pause = new Promise<void>((resolve) => { finish = resolve; });
    const work = a.runIfLeader(key, 600, async (_token, signal) => {
      start();
      await pause;
      if (reason === "shutdown") expect(signal.aborted).toBe(true);
      if (reason === "transaction") {
        return db.db.transaction(async (tx) => {
          await tx.insert(platformInstallations).values({ id: "pin_old", name: "Old" });
        });
      }
      await db.db.insert(platformInstallations).values({ id: "pin_old", name: "Old" });
    });
    await started;
    if (reason !== "shutdown") {
      await releaseControlPlaneLease(db.db, key, a.holderId);
    } else {
      await a.onModuleDestroy();
    }
    expect((await b.tryAcquire(key, 5000)).acquired).toBe(true);
    // Resume before the next heartbeat can notice the takeover.
    finish();
    await expect(work).rejects.toThrow(/lease lost/i);
    expect(await db.db.select().from(platformInstallations)).toEqual([]);
  });
});
