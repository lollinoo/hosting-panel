import { randomUUID } from "node:crypto";
import os from "node:os";
import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  acquireOrRenewControlPlaneLease,
  releaseControlPlaneLease,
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
  fn: () => Promise<unknown> | unknown,
): Promise<void> {
  if (leader?.isEnabled()) {
    return leader.runIfLeader(leaseKey, ttlMs, () => fn()).then(() => undefined);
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
    this.heldLeases.delete(leaseKey);
    return releaseControlPlaneLease(this.dbClient.db, leaseKey, this.holderId);
  }

  public async runIfLeader<T>(
    leaseKey: string,
    ttlMs: number,
    fn: (fencingToken: number) => Promise<T> | T,
  ): Promise<ControlPlaneLeaderRunResult<T>> {
    const attempt = await this.tryAcquire(leaseKey, ttlMs);
    if (!attempt.acquired) {
      return {
        executed: false,
        fencingToken: attempt.fencingToken,
      };
    }
    const result = await fn(attempt.fencingToken);
    return {
      executed: true,
      result,
      fencingToken: attempt.fencingToken,
    };
  }

  public async releaseAll(): Promise<void> {
    const keys = [...this.heldLeases];
    this.heldLeases.clear();
    for (const leaseKey of keys) {
      await releaseControlPlaneLease(this.dbClient.db, leaseKey, this.holderId).catch(() => false);
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.releaseAll();
  }
}
