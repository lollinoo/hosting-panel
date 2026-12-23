import { randomUUID } from "node:crypto";
import os from "node:os";
import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  acquireOrRenewControlPlaneLease,
  releaseControlPlaneLease,
  renewControlPlaneLease,
  withDatabaseGuard,
  type DatabaseClient,
} from "@hosting-panel/database";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

export const CONTROL_PLANE_LEADER_OPTIONS_TOKEN = Symbol.for(
  "hosting-panel.api.controlPlaneLeaderOptions",
);

export const DEFAULT_CONTROL_PLANE_LEASE_TTL_MS = 30_000;

export function loopLeaseTtlMs(intervalMs: number): number {
  return Math.max(DEFAULT_CONTROL_PLANE_LEASE_TTL_MS, intervalMs * 2);
}

export function runWithLeaderIfEnabled(
  leader: ControlPlaneLeaderService | undefined,
  leaseKey: string,
  ttlMs: number,
  fn: (signal?: AbortSignal, fencingToken?: number) => Promise<unknown> | unknown,
): Promise<void> {
  if (leader?.isEnabled()) {
    return leader.runIfLeader(leaseKey, ttlMs, (token, signal) => fn(signal, token)).then(() => undefined);
  }
  const result = fn();
  return result instanceof Promise ? (result as Promise<void>) : Promise.resolve();
}

export interface ControlPlaneLeaderOptions {
  readonly enabled?: boolean;
  readonly holderId?: string;
}

export interface ControlPlaneLeaseAcquisition {
  readonly acquired: boolean;
  readonly fencingToken: number;
  readonly holderId: string;
  readonly expiresAt?: Date;
}

export type ControlPlaneLeaderRunResult<T> =
  | { readonly executed: true; readonly result: T; readonly fencingToken: number }
  | { readonly executed: false; readonly fencingToken: number };

@Injectable()
export class ControlPlaneLeaderService implements OnModuleDestroy {
  public readonly enabled: boolean;
  public readonly holderId: string;
  private readonly heldLeases = new Set<string>();
  private readonly active = new Map<AbortController, string>();
  private stopped = false;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Optional() @Inject(CONTROL_PLANE_LEADER_OPTIONS_TOKEN) options?: ControlPlaneLeaderOptions,
  ) {
    this.enabled = options?.enabled ?? process.env["HP_CONTROL_PLANE_HA"] === "true";
    this.holderId =
      options?.holderId ??
      `cp-${os.hostname()}-${String(process.pid)}-${randomUUID().slice(0, 8)}`;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public async tryAcquire(
    leaseKey: string,
    ttlMs: number = DEFAULT_CONTROL_PLANE_LEASE_TTL_MS,
    now?: Date,
  ): Promise<ControlPlaneLeaseAcquisition> {
    if (this.stopped) return { acquired: false, fencingToken: 0, holderId: this.holderId };
    if (!this.enabled) {
      return {
        acquired: true,
        fencingToken: 1,
        holderId: this.holderId,
      };
    }
    return this.acquireLease(leaseKey, ttlMs, now);
  }

  public async acquireLease(
    leaseKey: string,
    ttlMs: number = DEFAULT_CONTROL_PLANE_LEASE_TTL_MS,
    now?: Date,
  ): Promise<ControlPlaneLeaseAcquisition> {
    const res = await acquireOrRenewControlPlaneLease(this.dbClient.db, {
      leaseKey,
      holderId: this.holderId,
      ttlMs,
      ...(now !== undefined ? { now } : {}),
    });

    if (res.acquired && this.stopped) {
      await this.releaseLease(leaseKey);
      return { acquired: false, fencingToken: res.lease.fencingToken, holderId: this.holderId };
    }
    if (res.acquired) {
      this.heldLeases.add(leaseKey);
    } else {
      this.heldLeases.delete(leaseKey);
    }

    return {
      acquired: res.acquired,
      fencingToken: res.lease.fencingToken,
      holderId: res.lease.holderId,
      expiresAt: res.lease.expiresAt,
    };
  }

  public async releaseLease(leaseKey: string): Promise<boolean> {
    for (const [run, key] of this.active) {
      if (key === leaseKey) run.abort();
    }
    this.heldLeases.delete(leaseKey);
    return releaseControlPlaneLease(this.dbClient.db, leaseKey, this.holderId);
  }

  public async runIfLeader<T>(
    leaseKey: string,
    ttlMs: number,
    fn: (fencingToken: number, signal: AbortSignal) => Promise<T> | T,
  ): Promise<ControlPlaneLeaderRunResult<T>> {
    let deadline = performance.now() + ttlMs;
    const attempt = await this.tryAcquire(leaseKey, ttlMs);
    if (!attempt.acquired) {
      return {
        executed: false,
        fencingToken: attempt.fencingToken,
      };
    }
    const { fencingToken } = attempt;
    const run = new AbortController();
    if (!this.enabled) {
      return { executed: true, result: await fn(fencingToken, run.signal), fencingToken };
    }
    const check = () => {
      if (this.stopped || run.signal.aborted || performance.now() >= deadline) {
        run.abort();
        throw new Error("Control plane lease lost");
      }
    };
    let pending: Promise<void> | undefined;
    const renew = async () => {
      check();
      const next = performance.now() + ttlMs;
      const until = await renewControlPlaneLease(this.dbClient.db, {
        leaseKey, holderId: this.holderId, fencingToken, ttlMs,
      });
      if (!until) run.abort();
      else deadline = next;
    };
    this.active.set(run, leaseKey);
    const timer = setInterval(() => {
      if (pending) return;
      pending = renew().catch(() => run.abort()).finally(() => { pending = undefined; });
    }, Math.max(1, Math.floor(ttlMs / 3)));
    timer.unref();
    run.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    try {
      check();
      const result = await withDatabaseGuard(
        { leaseKey, holderId: this.holderId, fencingToken, run },
        async () => fn(fencingToken, run.signal),
      );
      clearInterval(timer);
      await pending;
      check();
      return { executed: true, result, fencingToken };
    } catch (error) {
      check();
      throw error;
    } finally {
      run.abort();
      this.active.delete(run);
      await pending;
    }
  }

  public async releaseAll(): Promise<void> {
    for (const run of this.active.keys()) run.abort();
    const keys = [...this.heldLeases];
    this.heldLeases.clear();
    for (const leaseKey of keys) {
      await releaseControlPlaneLease(this.dbClient.db, leaseKey, this.holderId).catch(() => false);
    }
  }

  public async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    await this.releaseAll();
  }
}
