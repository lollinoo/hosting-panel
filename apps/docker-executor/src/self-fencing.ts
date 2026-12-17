import { ExecutorCodedError } from "./traefik-config.js";

export const DEFAULT_SELF_FENCING_SWEEP_INTERVAL_MS = 2_000 as const;
export const MIN_SELF_FENCING_LEASE_TTL_MS = 1_000 as const;
export const MAX_SELF_FENCING_LEASE_TTL_MS = 300_000 as const;
export const STALE_FENCING_EPOCH_ERROR = "STALE_FENCING_EPOCH" as const;

export type FencedLeaseStatus = "active" | "fencing" | "fenced";
export type SelfFencingReason = "lease_expired" | "superseded_epoch";

export interface FencedLeaseRecord {
  readonly workloadId: string;
  readonly replicaId: string;
  readonly containerNames: readonly string[];
  readonly fencingEpoch: number;
  readonly leaseExpiresAtMs: number;
  readonly status: FencedLeaseStatus;
}

export interface SelfFencingEvent {
  readonly event: "self_fencing_triggered";
  readonly workloadId: string;
  readonly replicaId: string;
  readonly fencingEpoch: number;
  readonly reason: SelfFencingReason;
}

export type SelfFencingStopFn = (containerName: string) => Promise<void> | void;

export interface SelfFencingWatchdogOptions {
  readonly stopContainer: SelfFencingStopFn;
  readonly now?: () => number;
  readonly nowMs?: () => number;
  readonly onEvent?: (event: SelfFencingEvent) => void;
  readonly logger?: (
    entry: SelfFencingEvent & {
      readonly component: "hp-docker-executor";
      readonly timestamp: string;
    },
  ) => void;
}

export interface RegisterLeaseInput {
  readonly workloadId: string;
  readonly replicaId: string;
  readonly containerNames: readonly string[];
  readonly fencingEpoch: number;
  readonly leaseTtlMs: number;
}

export interface RenewLeaseInput {
  readonly workloadId: string;
  readonly fencingEpoch: number;
  readonly leaseTtlMs: number;
}

export type RenewLeaseResult =
  | { readonly fenced: false; readonly leaseExpiresAtMs: number }
  | { readonly fenced: true; readonly reason: SelfFencingReason };

export class StaleFencingEpochError extends Error {
  public readonly code = STALE_FENCING_EPOCH_ERROR;

  public constructor(message: string = STALE_FENCING_EPOCH_ERROR) {
    super(message);
    this.name = "StaleFencingEpochError";
  }
}

interface MutableLeaseRecord {
  workloadId: string;
  replicaId: string;
  containerNames: readonly string[];
  fencingEpoch: number;
  leaseExpiresAtMs: number;
  status: FencedLeaseStatus;
  fencedReason?: SelfFencingReason;
  fencingPromise?: Promise<void>;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertNonEmptyIdentifier(value: string, fieldName: string): string {
  if (typeof value !== "string") {
    throw new ExecutorCodedError(`${fieldName} must be a non-empty string`, "VALIDATION_ERROR");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || hasControlCharacter(trimmed)) {
    throw new ExecutorCodedError(`${fieldName} must be a valid non-empty identifier`, "VALIDATION_ERROR");
  }
  return trimmed;
}

function normalizeContainerNames(containerNames: readonly string[]): readonly string[] {
  if (!Array.isArray(containerNames)) {
    throw new ExecutorCodedError("containerNames must be an array", "VALIDATION_ERROR");
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const rawName of containerNames) {
    if (typeof rawName !== "string") {
      throw new ExecutorCodedError("Each containerName must be a string", "VALIDATION_ERROR");
    }
    const name = rawName.trim();
    if (name.length === 0 || name.length > 256 || /\s/.test(name) || hasControlCharacter(name)) {
      throw new ExecutorCodedError("containerNames contains an invalid container name", "VALIDATION_ERROR");
    }
    if (!seen.has(name)) {
      seen.add(name);
      normalized.push(name);
    }
  }
  return normalized;
}

function assertValidFencingEpoch(fencingEpoch: number): void {
  if (typeof fencingEpoch !== "number" || !Number.isSafeInteger(fencingEpoch) || fencingEpoch < 1) {
    throw new ExecutorCodedError("fencingEpoch must be a safe integer >= 1", "VALIDATION_ERROR");
  }
}

function assertValidLeaseTtlMs(leaseTtlMs: number): void {
  if (
    typeof leaseTtlMs !== "number" ||
    !Number.isFinite(leaseTtlMs) ||
    leaseTtlMs < MIN_SELF_FENCING_LEASE_TTL_MS ||
    leaseTtlMs > MAX_SELF_FENCING_LEASE_TTL_MS
  ) {
    throw new ExecutorCodedError(
      `leaseTtlMs must be between ${String(MIN_SELF_FENCING_LEASE_TTL_MS)} and ${String(MAX_SELF_FENCING_LEASE_TTL_MS)} ms`,
      "VALIDATION_ERROR",
    );
  }
}

function toSnapshot(record: MutableLeaseRecord): FencedLeaseRecord {
  return {
    workloadId: record.workloadId,
    replicaId: record.replicaId,
    containerNames: [...record.containerNames],
    fencingEpoch: record.fencingEpoch,
    leaseExpiresAtMs: record.leaseExpiresAtMs,
    status: record.status,
  };
}

/**
 * Local anti-split-brain lease watchdog for stateful and `warm-failover` singleton workloads.
 * Stops stale workload containers locally if the Control Plane lease expires or is superseded
 * by a higher monotonic `fencingEpoch`.
 */
export class SelfFencingWatchdog {
  readonly #stopContainer: SelfFencingStopFn;
  readonly #now: () => number;
  readonly #onEvent?: (event: SelfFencingEvent) => void;
  readonly #logger: (
    entry: SelfFencingEvent & {
      readonly component: "hp-docker-executor";
      readonly timestamp: string;
    },
  ) => void;
  readonly #leases = new Map<string, MutableLeaseRecord>();
  readonly #activeSweeps = new Set<Promise<readonly FencedLeaseRecord[]>>();
  readonly #pendingSupersededFences = new Set<Promise<void>>();
  #timer: ReturnType<typeof setInterval> | null = null;

  public constructor(options: SelfFencingWatchdogOptions) {
    if (typeof options?.stopContainer !== "function") {
      throw new ExecutorCodedError("stopContainer callback is required", "VALIDATION_ERROR");
    }
    this.#stopContainer = options.stopContainer;
    this.#now = options.now ?? options.nowMs ?? Date.now;
    this.#onEvent = options.onEvent;
    this.#logger =
      options.logger ??
      ((entry) => {
        console.error(JSON.stringify(entry));
      });
  }

  /** Registers or advances a workload's active lease while enforcing monotonic fencing epochs. */
  public registerLease(input: RegisterLeaseInput): FencedLeaseRecord {
    const workloadId = assertNonEmptyIdentifier(input.workloadId, "workloadId");
    const replicaId = assertNonEmptyIdentifier(input.replicaId, "replicaId");
    const containerNames = normalizeContainerNames(input.containerNames);
    assertValidFencingEpoch(input.fencingEpoch);
    assertValidLeaseTtlMs(input.leaseTtlMs);

    const existing = this.#leases.get(workloadId);
    if (existing !== undefined) {
      if (input.fencingEpoch < existing.fencingEpoch) {
        throw new StaleFencingEpochError();
      }
      if (input.fencingEpoch === existing.fencingEpoch) {
        if (existing.status !== "active" || existing.replicaId !== replicaId) {
          throw new StaleFencingEpochError();
        }
        existing.containerNames = containerNames;
        existing.leaseExpiresAtMs = this.#now() + input.leaseTtlMs;
        return toSnapshot(existing);
      }
      if (existing.status === "active") {
        const fencePromise = this.#fenceLease(existing, "superseded_epoch").catch(() => undefined);
        this.#pendingSupersededFences.add(fencePromise);
        void fencePromise.finally(() => {
          this.#pendingSupersededFences.delete(fencePromise);
        });
      }
    }

    const record: MutableLeaseRecord = {
      workloadId,
      replicaId,
      containerNames,
      fencingEpoch: input.fencingEpoch,
      leaseExpiresAtMs: this.#now() + input.leaseTtlMs,
      status: "active",
    };
    this.#leases.set(workloadId, record);
    return toSnapshot(record);
  }

  /**
   * Renews an active lease at the matching epoch, rejects stale epochs, and immediately
   * self-fences containers when notified of a higher fencing epoch.
   */
  public async renewLease(input: RenewLeaseInput): Promise<RenewLeaseResult> {
    const workloadId = assertNonEmptyIdentifier(input.workloadId, "workloadId");
    assertValidFencingEpoch(input.fencingEpoch);
    assertValidLeaseTtlMs(input.leaseTtlMs);

    const current = this.#leases.get(workloadId);
    if (current === undefined) {
      throw new ExecutorCodedError("Workload lease not found", "NOT_FOUND");
    }

    if (input.fencingEpoch < current.fencingEpoch) {
      throw new StaleFencingEpochError();
    }

    if (input.fencingEpoch > current.fencingEpoch) {
      await this.#fenceLease(current, "superseded_epoch");
      return { fenced: true, reason: "superseded_epoch" };
    }

    if (current.status === "active") {
      const leaseExpiresAtMs = this.#now() + input.leaseTtlMs;
      current.leaseExpiresAtMs = leaseExpiresAtMs;
      return { fenced: false, leaseExpiresAtMs };
    }

    if (current.fencingPromise) {
      await current.fencingPromise;
    }
    return { fenced: true, reason: current.fencedReason ?? "lease_expired" };
  }

  /** Removes a workload lease cleanly when the workload is stopped or removed intentionally. */
  public releaseLease(workloadId: string): boolean {
    const normalizedId = assertNonEmptyIdentifier(workloadId, "workloadId");
    return this.#leases.delete(normalizedId);
  }

  /** Sweeps all active leases whose expiry has passed and fences their containers. */
  public async sweepExpiredLeases(): Promise<readonly FencedLeaseRecord[]> {
    const sweepPromise = this.#runSweep();
    this.#activeSweeps.add(sweepPromise);
    try {
      return await sweepPromise;
    } finally {
      this.#activeSweeps.delete(sweepPromise);
    }
  }

  /** Starts the background lease sweep timer (`.unref()` so graceful shutdown is never blocked). */
  public start(intervalMs: number = DEFAULT_SELF_FENCING_SWEEP_INTERVAL_MS): void {
    if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new ExecutorCodedError("intervalMs must be a positive finite number", "VALIDATION_ERROR");
    }
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const handle = setInterval(() => {
      void this.sweepExpiredLeases().catch(() => undefined);
    }, intervalMs);
    handle.unref?.();
    this.#timer = handle;
  }

  /** Stops the background lease sweep timer and waits for any in-flight sweep or fencing task to settle. */
  public async stop(): Promise<void> {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const pending = [...this.#activeSweeps, ...this.#pendingSupersededFences];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  /** Returns a read-only snapshot of tracked workload leases for diagnostics and testing. */
  public listLeases(): readonly FencedLeaseRecord[] {
    return [...this.#leases.values()].map(toSnapshot);
  }

  async #runSweep(): Promise<readonly FencedLeaseRecord[]> {
    const nowMs = this.#now();
    const expired: MutableLeaseRecord[] = [];
    for (const lease of this.#leases.values()) {
      if (lease.status === "active" && nowMs >= lease.leaseExpiresAtMs) {
        expired.push(lease);
      }
    }

    const fencedRecords: FencedLeaseRecord[] = [];
    for (const lease of expired) {
      if (lease.status !== "active" || this.#leases.get(lease.workloadId) !== lease) {
        continue;
      }
      await this.#fenceLease(lease, "lease_expired");
      fencedRecords.push(toSnapshot(lease));
    }
    return fencedRecords;
  }

  async #fenceLease(lease: MutableLeaseRecord, reason: SelfFencingReason): Promise<void> {
    if (lease.status === "fenced") {
      return;
    }
    if (lease.status === "fencing" && lease.fencingPromise) {
      await lease.fencingPromise;
      return;
    }

    lease.status = "fencing";
    lease.fencedReason = reason;

    const task = (async (): Promise<void> => {
      try {
        for (const containerName of lease.containerNames) {
          try {
            await this.#stopContainer(containerName);
          } catch {
            // Continue stopping remaining containers even if one stop attempt fails.
          }
        }
      } finally {
        lease.status = "fenced";
        lease.fencingPromise = undefined;
      }

      const event: SelfFencingEvent = {
        event: "self_fencing_triggered",
        workloadId: lease.workloadId,
        replicaId: lease.replicaId,
        fencingEpoch: lease.fencingEpoch,
        reason,
      };
      this.#emitEvent(event);
    })();

    lease.fencingPromise = task;
    await task;
  }

  #emitEvent(event: SelfFencingEvent): void {
    try {
      this.#logger({
        component: "hp-docker-executor",
        ...event,
        timestamp: new Date(this.#now()).toISOString(),
      });
    } catch {
      // Never let diagnostic logging fail self-fencing completion.
    }
    try {
      this.#onEvent?.(event);
    } catch {
      // Never let observer callbacks fail self-fencing completion.
    }
  }
}
