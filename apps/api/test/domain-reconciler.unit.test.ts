import { createDatabaseClient, type DatabaseClient } from "@hosting-panel/database";
import type { CertificateStatusReport, DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { DomainReconcilerService } from "../src/sites/domain-reconciler.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

// Issue #297: the loop that checks site addresses runs one pass at a time. A pass that outlasts the interval is followed
// by one more pass, not by one per tick, and a shutdown does not run a pass that never started. A pass with no site
// still asks the proxy's store for the certificate state, and that call is what these tests count.
describe("DomainReconcilerService passes", () => {
  let client: DatabaseClient;
  /** The `failuresSince` of every certificate read, in the order the reads started. */
  let reads: string[];
  /** A promise it returns holds the read until it settles. */
  let hold: Promise<void> | null;
  const report: CertificateStatusReport = { acmeEnabled: true, trusted: true, readable: true, certificates: [], failures: [] };

  const executor = {
    getCertificateStatus: (req: { failuresSince: string }) => {
      reads.push(req.failuresSince);
      return hold ? hold.then(() => report) : Promise.resolve(report);
    },
  } as unknown as DockerExecutorPort;
  const dns: DnsLookup = { lookup: () => Promise.resolve({ a: [], aaaa: [] }) };

  const reconciler = () =>
    new DomainReconcilerService(
      client,
      executor,
      dns,
      { runtimeBackend: "local-simulator", domainReconcileIntervalMs: null } as ControlPlaneRuntimeConfig,
      { triggerAsync: vi.fn() } as unknown as OutboxWorkerService,
    );
  /** Holds the next certificate read until `release` runs; later reads are not held. */
  const holdFirstRead = () => {
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = () => {
        hold = null;
        resolve();
      };
    });
    return release;
  };

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
  }, 120_000);

  beforeEach(() => {
    reads = [];
    hold = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await client.close();
  });

  it("a pass that runs long is followed by one pass, not one per tick", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const ticks = [r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce()];
    release();
    await Promise.all([running, ...ticks]);

    expect(reads).toHaveLength(2);
  });

  it("a request for one site waits for the running pass and one waiting pass, not for every tick", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const ticks = [r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce(), r.reconcileOnce()];
    let readsWhenDone = 0;
    const request = r.reconcileSite("site_none", new Date()).then(() => {
      readsWhenDone = reads.length;
    });
    release();
    await Promise.all([running, ...ticks, request]);

    // The running pass, the one that waited, then the request.
    expect(readsWhenDone).toBe(3);
    expect(reads).toHaveLength(3);
  });

  it("a stop while a pass waits does not run the waiting pass", async () => {
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const waiting = r.reconcileOnce();
    const stopping = r.stop();
    release();
    await Promise.all([running, waiting, stopping]);

    expect(reads).toHaveLength(1);
  });

  it("a pass takes the time it starts at, not the time it was queued at", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const queuedAt = new Date("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(queuedAt);
    const release = holdFirstRead();
    const r = reconciler();
    const running = r.reconcileOnce();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    const waiting = r.reconcileOnce();

    const startsAt = new Date(queuedAt.getTime() + 5 * 60_000);
    vi.setSystemTime(startsAt);
    release();
    await Promise.all([running, waiting]);

    // With no certificate order open, the read looks back over the failure window: ten minutes before the pass's clock.
    const windowStart = (at: Date) => new Date(at.getTime() - 10 * 60_000);
    // `vi.waitFor` moves the faked clock a few milliseconds while it polls.
    expect(Date.parse(reads[0]!) - windowStart(queuedAt).getTime()).toBeLessThan(1000);
    expect(reads[1]).toBe(windowStart(startsAt).toISOString());
  });

  it("a pass given a time keeps it", async () => {
    const at = new Date("2026-12-01T10:00:00.000Z");

    await reconciler().reconcileOnce(at);

    expect(reads).toEqual([new Date(at.getTime() - 10 * 60_000).toISOString()]);
  });
});
