import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  type ErrorCode,
  ERROR_CODES,
  isIpcNonceRefusal,
  isSftpAvailable,
  SFTP_USERNAME_PATTERN,
  SITE_SFTP_MAX_USERS,
  SITE_TYPE_KEYS,
  siteTypeKeyOf,
  type SiteSftpDto,
  type SiteSftpPasswordResetDto,
  type SiteSftpUserCreatedDto,
  type SiteSftpUserDto,
} from "@hosting-panel/contracts";
import {
  and,
  type DatabaseClient,
  type DatabaseExecutor,
  deleteSiteSftpUser,
  deleteSiteSftpUsersForSite,
  eq,
  getSiteSftpUser,
  hostAllocations,
  hosts,
  inArray,
  insertSiteSftpUser,
  listSftpDesiredState,
  listSiteHostsBySiteIds,
  listSiteSftpUsers,
  sites,
  type SftpDesiredUser,
  type SiteSftpUserRow,
  updateSiteSftpUserPassword,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
} from "../runtime/control-plane-leader.service.js";
import { ControlPlaneError, IPC_NONCE_REFUSED_MESSAGE } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  type ControlPlaneRuntimeConfig,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
} from "../tokens.js";
import { sha512Crypt } from "./sha512-crypt.js";
import { siteFileReasonError } from "./site-files.service.js";

/** Minimal site reference required for site-scoped SFTP operations. */
export interface SiteRef {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
}

/**
 * Writes one audit row on `tx`, the transaction of the account change it records (the controller adds the actor, the
 * request context and the organisation). The row and the change are saved together or not at all.
 */
export type SftpAuditFn = (
  tx: DatabaseExecutor,
  event: {
    readonly action: string;
    readonly targetType: string;
    readonly targetId: string;
    readonly details: Record<string, unknown>;
  },
) => Promise<void>;

type SftpAuditAction = "site.sftp.user.create" | "site.sftp.user.password_reset" | "site.sftp.user.delete";

/** The row of a change in force; `failed` is the row of the change taken back because the host did not apply it. */
function sftpAuditEvent(site: SiteRef, action: SftpAuditAction, user: { id: string; username: string }, failed = false) {
  return {
    action,
    targetType: "site",
    targetId: site.id,
    details: failed
      ? { outcome: "failed", reason: "host_apply_failed", userId: user.id, username: user.username }
      : { userId: user.id, username: user.username },
  };
}

const FORCED_APPLY_EVERY_TICKS = 10;
const GENERATED_PASSWORD_BYTES = 18;
const SFTP_MUTATION_QUEUE_WAIT_MS = 8_000;
const SAFE_ERROR_CODES = new Set<string>(ERROR_CODES);
const LOCAL_HOST_KEY = "__local__";
const TUNNEL_OFFLINE_MESSAGE =
  "The server hosting this site is temporarily unavailable. Try again in a moment.";
// Each such change stops and starts the shared SFTP server for every customer (ADR 0020).
const SFTP_RESTARTS_PER_HOUR = 12;
const HOUR_MS = 3_600_000;

/** Deterministic per-site OS username prefix surviving organization reassignment. */
export function sftpUsernamePrefix(siteId: string): string {
  return `s${createHash("sha256").update(siteId).digest("hex").slice(0, 8)}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fingerprintDesiredState(users: readonly SftpDesiredUser[]): string {
  const canonical = [...users]
    .sort(
      (a, b) =>
        compareText(a.username, b.username) ||
        compareText(a.siteId, b.siteId) ||
        compareText(a.serviceInstanceId, b.serviceInstanceId),
    )
    .map((u) => [u.username, u.passwordHash, u.siteId, u.serviceInstanceId]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toUserDto(row: SiteSftpUserRow): SiteSftpUserDto {
  return {
    id: row.id,
    username: row.username,
    createdAt: toIsoString(row.createdAt),
    passwordChangedAt: toIsoString(row.passwordChangedAt),
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const rec = err as { code?: unknown; cause?: unknown };
  if (rec.code === "23505") {
    return true;
  }
  if (typeof rec.cause === "object" && rec.cause !== null) {
    return (rec.cause as { code?: unknown }).code === "23505";
  }
  return false;
}

function extractSafeErrorCode(err: unknown): ErrorCode {
  if (err instanceof ControlPlaneError) {
    return err.code;
  }
  // A nonce the executor refused is its answer to the API's own call, not a key used twice.
  if (isIpcNonceRefusal(err)) {
    return "DOCKER_ENGINE_UNAVAILABLE";
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && SAFE_ERROR_CODES.has(code)) {
      return code as ErrorCode;
    }
  }
  return "DOCKER_ENGINE_UNAVAILABLE";
}

function sftpApplyUnavailableError(): ControlPlaneError {
  return new ControlPlaneError(
    "DOCKER_ENGINE_UNAVAILABLE",
    "SFTP configuration could not be applied on the host.",
    { retryable: true },
  );
}

function mapSftpMutationApplyError(err: unknown): ControlPlaneError {
  if (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "NODE_TUNNEL_OFFLINE" &&
    (err as { ambiguousOutcome?: unknown }).ambiguousOutcome !== true
  ) {
    return new ControlPlaneError("NODE_TUNNEL_OFFLINE", TUNNEL_OFFLINE_MESSAGE, { retryable: true });
  }
  return sftpApplyUnavailableError();
}

/**
 * Manages per-site SFTP accounts, desired-state synchronization to the host agent,
 * compensating DB rollback on apply failures, and background retry reconciliation.
 */
@Injectable()
export class SiteSftpService {
  #serial: Promise<void> = Promise.resolve();
  #running: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticks = 0;
  #stopped = false;
  readonly #dirtyHosts = new Set<string>();
  readonly #appliedFingerprints = new Map<string, string>();
  // shortcut: in memory of one API process, emptied by a restart of the API; enough while one process runs.
  private readonly restarts = new Map<string, number[]>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  /** Returns true when the configured runtime backend supports SFTP management. */
  public isAvailable(): boolean {
    return isSftpAvailable(this.config.runtimeBackend);
  }

  /** Returns site SFTP endpoint status and non-secret user accounts for a managed site. */
  public async get(site: SiteRef): Promise<SiteSftpDto> {
    if (!this.isAvailable()) {
      return {
        available: false,
        host: null,
        port: null,
        hostKeyFingerprint: null,
        users: [],
      };
    }

    const hostInfo = await this.#hostInfo(site);
    const [rows, status] = await Promise.all([
      listSiteSftpUsers(this.dbClient.db, {
        organizationId: site.organizationId,
        siteId: site.id,
      }),
      this.#readSftpStatusSafely(hostInfo.hostId),
    ]);

    return {
      available: true,
      host: hostInfo.ipv4,
      port: status.port,
      hostKeyFingerprint: status.hostKeyFingerprint,
      users: rows.map(toUserDto),
    };
  }

  /**
   * Creates an SFTP user for a site, returning the generated password once while storing
   * only its SHA-512 crypt hash. The account row and its audit row are saved in one transaction before the host
   * apply; if the apply fails, the row is taken back and a `failed` row is written in one transaction.
   */
  public async createUser(site: SiteRef, name: string, audit: SftpAuditFn): Promise<SiteSftpUserCreatedDto> {
    this.#assertAvailable();
    const username = `${sftpUsernamePrefix(site.id)}_${name}`;
    if (!/^[a-z0-9]{1,16}$/.test(name) || !SFTP_USERNAME_PATTERN.test(username)) {
      throw new ControlPlaneError("VALIDATION_ERROR", "SFTP username suffix is invalid.", {
        details: [
          {
            field: "name",
            reason: "invalid_format",
            message: "Must be 1-16 lowercase alphanumeric characters.",
          },
        ],
      });
    }

    // Only the site's first account restarts the server (a new mount).
    const first =
      (await listSiteSftpUsers(this.dbClient.db, { organizationId: site.organizationId, siteId: site.id })).length === 0;
    return this.#limitRestart(site.organizationId, first, () => this.#queue(async () => {
      await this.#assertSiteReady(site);

      const existingUsers = await listSiteSftpUsers(this.dbClient.db, {
        organizationId: site.organizationId,
        siteId: site.id,
      });
      if (existingUsers.length >= SITE_SFTP_MAX_USERS) {
        throw new ControlPlaneError(
          "QUOTA_EXCEEDED",
          `Maximum of ${SITE_SFTP_MAX_USERS} SFTP users per site reached.`,
          {
            details: [
              {
                reason: "sftp_user_limit",
                message: `Maximum of ${SITE_SFTP_MAX_USERS} SFTP users per site reached.`,
              },
            ],
          },
        );
      }

      const temporaryPassword = randomBytes(GENERATED_PASSWORD_BYTES).toString("base64url");
      const passwordHash = sha512Crypt(temporaryPassword);
      const now = new Date();
      const userId = randomUUID();

      let created: SiteSftpUserRow;
      try {
        created = await this.dbClient.db.transaction(async (tx) => {
          const row = await insertSiteSftpUser(tx, {
            id: userId,
            organizationId: site.organizationId,
            siteId: site.id,
            username,
            passwordHash,
            createdAt: now,
            passwordChangedAt: now,
          });
          await audit(tx, sftpAuditEvent(site, "site.sftp.user.create", row));
          return row;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ControlPlaneError(
            "ALREADY_EXISTS",
            "An SFTP user with that name already exists.",
            {
              details: [
                {
                  field: "name",
                  reason: "exists",
                  message: "An SFTP user with that name already exists.",
                },
              ],
            },
          );
        }
        throw new ControlPlaneError("INTERNAL_ERROR", "Failed to save SFTP user.");
      }

      const siteBucketKey = await this.#resolveSiteBucketKey(site.id);
      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        const hostDesired = await this.#filterDesiredForBucket(desired, siteBucketKey);
        await this.#applyAndRecordForBucket(siteBucketKey, hostDesired);
      } catch (err) {
        this.#dirtyHosts.add(siteBucketKey);
        try {
          await this.dbClient.db.transaction(async (tx) => {
            await deleteSiteSftpUser(tx, {
              organizationId: site.organizationId,
              siteId: site.id,
              userId: created.id,
            });
            await audit(tx, sftpAuditEvent(site, "site.sftp.user.create", created, true));
          });
        } catch {
          console.warn(JSON.stringify({ event: "sftp_compensation_failed", action: "create" }));
        }
        throw mapSftpMutationApplyError(err);
      }

      return {
        user: toUserDto(created),
        temporaryPassword,
      };
    }, SFTP_MUTATION_QUEUE_WAIT_MS));
  }

  /**
   * Generates a new password for an SFTP user. The new hash and its audit row are saved in one transaction before
   * the host apply; if the apply fails or its outcome is ambiguous, the previous hash and timestamp come back
   * together with a `failed` row.
   */
  public async resetPassword(
    site: SiteRef,
    userId: string,
    audit: SftpAuditFn,
  ): Promise<SiteSftpPasswordResetDto & { username: string }> {
    this.#assertAvailable();

    return this.#limitRestart(site.organizationId, true, () => this.#queue(async () => {
      await this.#assertSiteReady(site);

      const existing = await getSiteSftpUser(this.dbClient.db, {
        organizationId: site.organizationId,
        siteId: site.id,
        userId,
      });
      if (!existing) {
        throw new ControlPlaneError("NOT_FOUND", "SFTP user not found.");
      }

      const temporaryPassword = randomBytes(GENERATED_PASSWORD_BYTES).toString("base64url");
      const passwordHash = sha512Crypt(temporaryPassword);
      const passwordChangedAt = new Date();

      let updated: boolean;
      try {
        updated = await this.dbClient.db.transaction(async (tx) => {
          const done = await updateSiteSftpUserPassword(tx, {
            organizationId: site.organizationId,
            siteId: site.id,
            userId,
            passwordHash,
            passwordChangedAt,
          });
          if (done) await audit(tx, sftpAuditEvent(site, "site.sftp.user.password_reset", existing));
          return done;
        });
      } catch {
        throw new ControlPlaneError("INTERNAL_ERROR", "Failed to update SFTP password.");
      }
      if (!updated) {
        throw new ControlPlaneError("NOT_FOUND", "SFTP user not found.");
      }

      const siteBucketKey = await this.#resolveSiteBucketKey(site.id);
      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        const hostDesired = await this.#filterDesiredForBucket(desired, siteBucketKey);
        await this.#applyAndRecordForBucket(siteBucketKey, hostDesired);
      } catch (err) {
        this.#dirtyHosts.add(siteBucketKey);
        try {
          await this.dbClient.db.transaction(async (tx) => {
            await updateSiteSftpUserPassword(tx, {
              organizationId: existing.organizationId,
              siteId: existing.siteId,
              userId: existing.id,
              passwordHash: existing.passwordHash,
              passwordChangedAt: existing.passwordChangedAt,
            });
            await audit(tx, sftpAuditEvent(site, "site.sftp.user.password_reset", existing, true));
          });
        } catch {
          console.warn(
            JSON.stringify({ event: "sftp_compensation_failed", action: "password_reset" }),
          );
        }
        throw mapSftpMutationApplyError(err);
      }

      return {
        temporaryPassword,
        username: existing.username,
      };
    }, SFTP_MUTATION_QUEUE_WAIT_MS));
  }

  /**
   * Deletes an SFTP user from a site. The removal and its audit row are saved in one transaction before the host
   * apply; if the apply fails, the prior record is inserted again together with a `failed` row.
   */
  public async deleteUser(site: SiteRef, userId: string, audit: SftpAuditFn): Promise<{ username: string }> {
    this.#assertAvailable();

    // A removal is never refused by the budget: a leaked account can always be taken away.
    return this.#limitRestart(site.organizationId, true, () => this.#queue(async () => {
      const existing = await getSiteSftpUser(this.dbClient.db, {
        organizationId: site.organizationId,
        siteId: site.id,
        userId,
      });
      if (!existing) {
        throw new ControlPlaneError("NOT_FOUND", "SFTP user not found.");
      }

      const deleted = await this.dbClient.db.transaction(async (tx) => {
        const done = await deleteSiteSftpUser(tx, {
          organizationId: site.organizationId,
          siteId: site.id,
          userId,
        });
        if (done) await audit(tx, sftpAuditEvent(site, "site.sftp.user.delete", existing));
        return done;
      });
      if (!deleted) {
        throw new ControlPlaneError("NOT_FOUND", "SFTP user not found.");
      }

      const siteBucketKey = await this.#resolveSiteBucketKey(site.id);
      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        const hostDesired = await this.#filterDesiredForBucket(desired, siteBucketKey);
        await this.#applyAndRecordForBucket(siteBucketKey, hostDesired);
      } catch (err) {
        this.#dirtyHosts.add(siteBucketKey);
        try {
          await this.dbClient.db.transaction(async (tx) => {
            await insertSiteSftpUser(tx, {
              id: existing.id,
              organizationId: existing.organizationId,
              siteId: existing.siteId,
              username: existing.username,
              passwordHash: existing.passwordHash,
              createdAt: existing.createdAt,
              passwordChangedAt: existing.passwordChangedAt,
            });
            await audit(tx, sftpAuditEvent(site, "site.sftp.user.delete", existing, true));
          });
        } catch {
          console.warn(JSON.stringify({ event: "sftp_compensation_failed", action: "delete" }));
        }
        throw mapSftpMutationApplyError(err);
      }

      return { username: existing.username };
    }, SFTP_MUTATION_QUEUE_WAIT_MS), true);
  }

  /**
   * Removes SFTP configuration for a site before deleting its database rows so failed host
   * updates fail site deletion instead of orphaning OS/SSHD access.
   */
  public async removeSite(organizationId: string, siteId: string): Promise<void> {
    return this.#queue(async () => {
      if (!this.isAvailable()) {
        await deleteSiteSftpUsersForSite(this.dbClient.db, { organizationId, siteId });
        return;
      }

      const existingUsers = await listSiteSftpUsers(this.dbClient.db, { organizationId, siteId });
      if (existingUsers.length === 0) {
        return;
      }

      const siteBucketKey = await this.#resolveSiteBucketKey(siteId);
      const desired = await listSftpDesiredState(this.dbClient.db, { excludeSiteId: siteId });
      const hostDesired = await this.#filterDesiredForBucket(desired, siteBucketKey);
      try {
        await this.#applyAndRecordForBucket(siteBucketKey, hostDesired);
      } catch (err) {
        this.#dirtyHosts.add(siteBucketKey);
        throw mapSftpMutationApplyError(err);
      }

      await deleteSiteSftpUsersForSite(this.dbClient.db, { organizationId, siteId });
    });
  }

  /**
   * Applies the current database SFTP desired state per canonical host bucket if dirty, changed, or forced.
   * When `targetHostId` is provided (non-null), strictly reconciles ONLY that host's canonical bucket so
   * unrelated offline workers never block single-site restores or reassignments.
   */
  public async ensureApplied(force = false, targetHostId?: string | null): Promise<void> {
    if (!this.isAvailable()) {
      return;
    }

    await this.#queue(async () => {
      const desired = await listSftpDesiredState(this.dbClient.db);
      if (!this.nodeRouter) {
        const key = LOCAL_HOST_KEY;
        const fingerprint = fingerprintDesiredState(desired);
        if (!force && !this.#dirtyHosts.has(key) && fingerprint === this.#appliedFingerprints.get(key)) {
          return;
        }
        try {
          await this.#applyAndRecordForBucket(key, desired, fingerprint);
        } catch (err) {
          this.#dirtyHosts.add(key);
          const code = extractSafeErrorCode(err);
          const message = isIpcNonceRefusal(err) ? IPC_NONCE_REFUSED_MESSAGE : "SFTP configuration could not be applied on the host.";
          throw new ControlPlaneError(code, message, { retryable: true });
        }
        return;
      }

      const bucketBySite = await this.#resolveSiteBuckets(desired.map((u) => u.siteId));
      const usersByBucket = new Map<string, SftpDesiredUser[]>();
      for (const user of desired) {
        const key = bucketBySite.get(user.siteId);
        if (!key) {
          continue;
        }
        const list = usersByBucket.get(key);
        if (list) list.push(user);
        else usersByBucket.set(key, [user]);
      }

      let targetBucketKeys: Set<string>;
      if (targetHostId !== undefined && targetHostId !== null) {
        const targetBucketKey = await this.#bucketKeyForHost(targetHostId);
        targetBucketKeys = new Set<string>([targetBucketKey]);
      } else {
        targetBucketKeys = new Set<string>([
          ...usersByBucket.keys(),
          ...this.#dirtyHosts,
          ...this.#appliedFingerprints.keys(),
        ]);
        if (force) {
          const managedHosts = await this.dbClient.db
            .selectDistinct({ hostId: hosts.id, transportMode: hosts.transportMode })
            .from(sites)
            .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
            .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
            .where(inArray(sites.siteType, [...SITE_TYPE_KEYS]));
          for (const row of managedHosts) {
            targetBucketKeys.add(row.transportMode === "remote-outbound" ? row.hostId : LOCAL_HOST_KEY);
          }
          if (targetBucketKeys.size === 0) {
            targetBucketKeys.add(LOCAL_HOST_KEY);
          }
        }
      }

      let firstError: ControlPlaneError | null = null;
      for (const key of targetBucketKeys) {
        const hostDesired = usersByBucket.get(key) ?? [];
        const fingerprint = fingerprintDesiredState(hostDesired);
        if (!force && !this.#dirtyHosts.has(key) && fingerprint === this.#appliedFingerprints.get(key)) {
          continue;
        }
        try {
          await this.#applyAndRecordForBucket(key, hostDesired, fingerprint);
        } catch (err) {
          this.#dirtyHosts.add(key);
          if (!firstError) {
            const code = extractSafeErrorCode(err);
            const message = isIpcNonceRefusal(err)
              ? IPC_NONCE_REFUSED_MESSAGE
              : code === "NODE_TUNNEL_OFFLINE"
                ? TUNNEL_OFFLINE_MESSAGE
                : "SFTP configuration could not be applied on the host.";
            firstError = new ControlPlaneError(code, message, { retryable: true });
          }
        }
      }
      if (firstError) {
        throw firstError;
      }
    });
  }

  /** Starts the periodic background reconciliation loop when an interval is configured. */
  public startBackgroundLoop(): void {
    if (!this.isAvailable() || this.#stopped || this.#timer) {
      return;
    }
    const intervalMs = this.config.sftpRetryIntervalMs;
    if (intervalMs === null || intervalMs === undefined || intervalMs <= 0) {
      return;
    }
    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = () => {
      if (this.#stopped) {
        return;
      }
      if (this.leader?.isEnabled()) {
        const queued = (this.#running ?? Promise.resolve())
          .then(() =>
            this.#stopped
              ? undefined
              : this.leader!.runIfLeader("loop:site-sftp", ttlMs, () => this.tick()),
          )
          .then(
            () => undefined,
            () => undefined,
          );
        this.#running = queued;
      } else {
        void this.tick();
      }
    };
    run();
    this.#timer = setInterval(run, intervalMs);
    this.#timer.unref();
  }

  /** Runs a single reconciliation tick, forcing an apply on every tenth tick. */
  public tick(): Promise<void> {
    if (this.#stopped) {
      return Promise.resolve();
    }
    const run = (this.#running ?? Promise.resolve()).then(async () => {
      if (this.#stopped) {
        return;
      }
      this.#ticks += 1;
      const force = this.#ticks % FORCED_APPLY_EVERY_TICKS === 0;
      try {
        await this.ensureApplied(force);
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: "sftp_apply_failed",
            code: extractSafeErrorCode(err),
          }),
        );
      }
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#running = settled;
    return settled;
  }

  /** Resolves when any in-flight tick and queued operations have completed. */
  public async idle(): Promise<void> {
    while (this.#running) {
      const current = this.#running;
      await current;
      if (this.#running === current) {
        this.#running = null;
      }
    }
    await this.#serial;
  }

  /** Stops the background loop and waits for queued work to finish. */
  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.idle();
  }

  #assertAvailable(): void {
    if (!this.isAvailable()) {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Site SFTP management requires the linux-systemd runtime backend.",
      );
    }
  }

  /**
   * Runs a route's change that restarts the shared SFTP server, at most 12 per organisation in any hour;
   * the 13th is refused before the queue. A change that fails is not counted. While the 12 are spent every
   * new account is refused too, and a removal (`always`) still runs and is counted, so the restarts of an
   * hour stay bounded by 12 plus the accounts that exist (R207 a.5). The times come from a clock that never goes back
   * (`performance.now()`): a wall clock that ran ahead and was set right would hold the count for hours.
   */
  async #limitRestart<T>(organizationId: string, restartsServer: boolean, change: () => Promise<T>, always = false): Promise<T> {
    const now = performance.now();
    // Drop what is older than an hour, so the map only holds organisations of the last hour.
    for (const [org, times] of this.restarts) {
      const recent = times.filter((t) => now - t < HOUR_MS);
      if (recent.length === 0) this.restarts.delete(org);
      else this.restarts.set(org, recent);
    }
    const times = this.restarts.get(organizationId) ?? [];
    if (!always && times.length >= SFTP_RESTARTS_PER_HOUR) {
      throw new ControlPlaneError(
        "RATE_LIMITED",
        "Too many SFTP account changes for this organization in the last hour. Try again later.",
      );
    }
    if (!restartsServer) return change();
    this.restarts.set(organizationId, [...times, now]);
    try {
      return await change();
    } catch (err) {
      const current = this.restarts.get(organizationId);
      const i = current?.indexOf(now) ?? -1;
      if (i >= 0) current!.splice(i, 1);
      throw err;
    }
  }

  async #assertSiteReady(site: SiteRef): Promise<void> {
    const [current] = await this.dbClient.db
      .select({ status: sites.status, siteType: sites.siteType })
      .from(sites)
      .where(and(eq(sites.id, site.id), eq(sites.organizationId, site.organizationId)))
      .limit(1);
    if (!current || !siteTypeKeyOf(current.siteType)) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        "Requested organization or resource was not found.",
      );
    }
    if (current.status === "deploying" || current.status === "maintenance") {
      throw siteFileReasonError("not_ready");
    }
  }

  /**
   * Maps any host ID onto its canonical SFTP apply bucket:
   * - Every `remote-outbound` host maps to its own `hostId`.
   * - All `local-uds` hosts and `null` collapse into `LOCAL_HOST_KEY` so the local executor is never invoked twice.
   */
  async #bucketKeyForHost(
    hostId: string | null,
    transportByHost?: ReadonlyMap<string, string>,
  ): Promise<string> {
    if (hostId === null || hostId === LOCAL_HOST_KEY || !this.nodeRouter) {
      return LOCAL_HOST_KEY;
    }
    const cached = transportByHost?.get(hostId);
    if (cached !== undefined) {
      return cached === "remote-outbound" ? hostId : LOCAL_HOST_KEY;
    }
    const [row] = await this.dbClient.db
      .select({ transportMode: hosts.transportMode })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    return row?.transportMode === "remote-outbound" ? hostId : LOCAL_HOST_KEY;
  }

  async #resolveSiteBucketKey(siteId: string): Promise<string> {
    if (!this.nodeRouter) {
      return LOCAL_HOST_KEY;
    }
    const info = await this.nodeRouter.resolveSiteHost(siteId);
    return info?.transportMode === "remote-outbound" ? info.hostId : LOCAL_HOST_KEY;
  }

  async #resolveSiteBuckets(siteIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const unique = [...new Set(siteIds)];
    if (unique.length === 0) {
      return result;
    }
    const batch = await listSiteHostsBySiteIds(this.dbClient.db, unique);
    for (const id of unique) {
      const info = batch.get(id) ?? (this.nodeRouter ? await this.nodeRouter.resolveSiteHost(id) : null);
      if (!info) {
        continue;
      }
      result.set(id, info.transportMode === "remote-outbound" ? info.hostId : LOCAL_HOST_KEY);
    }
    return result;
  }

  async #filterDesiredForBucket(
    desired: readonly SftpDesiredUser[],
    targetBucketKey: string,
  ): Promise<SftpDesiredUser[]> {
    if (!this.nodeRouter) {
      return [...desired];
    }
    const siteIds = [...new Set(desired.map((u) => u.siteId))];
    if (siteIds.length === 0) {
      return [];
    }
    const bucketBySite = await this.#resolveSiteBuckets(siteIds);
    return desired.filter((u) => bucketBySite.get(u.siteId) === targetBucketKey);
  }

  async #applyAndRecordForBucket(
    bucketKey: string,
    desired: readonly SftpDesiredUser[],
    precomputedFingerprint?: string,
  ): Promise<void> {
    const resolved =
      this.nodeRouter && bucketKey !== LOCAL_HOST_KEY
        ? await this.nodeRouter.resolveHostExecutor(bucketKey, { requireAvailable: false })
        : { hostId: null, isRemote: false, executor: this.dockerExecutor };
    if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
      throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", TUNNEL_OFFLINE_MESSAGE, { retryable: true });
    }
    const executor = resolved.executor;
    const siteIds = [...new Set(desired.map((u) => u.siteId))];
    const rows = siteIds.length === 0
      ? []
      : await this.dbClient.db
          .select({ id: sites.id, siteType: sites.siteType })
          .from(sites)
          .where(inArray(sites.id, siteIds));
    const typeOf = new Map(rows.map((r) => [r.id, siteTypeKeyOf(r.siteType)]));
    // A site of no known type is not managed: its accounts are left out.
    const users = desired.flatMap((u) => {
      const siteType = typeOf.get(u.siteId);
      return siteType
        ? [{
            username: u.username,
            passwordHash: u.passwordHash,
            siteId: u.siteId,
            serviceInstanceId: u.serviceInstanceId,
            siteType,
          }]
        : [];
    });
    const result = await executor.applySftpAccess({ users });
    if (!result || typeof result.applied !== "number" || !Number.isInteger(result.applied)) {
      throw sftpApplyUnavailableError();
    }
    this.#appliedFingerprints.set(bucketKey, precomputedFingerprint ?? fingerprintDesiredState(desired));
    this.#dirtyHosts.delete(bucketKey);
  }

  async #hostInfo(site: SiteRef): Promise<{ readonly hostId: string | null; readonly ipv4: string | null }> {
    const rows = await this.dbClient.db
      .select({ hostId: hosts.id, ipv4: hosts.ipv4Address, publicIpv4: hosts.publicIpv4 })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(and(eq(sites.id, site.id), eq(sites.organizationId, site.organizationId)))
      .limit(1);
    const row = rows[0];
    return {
      hostId: row?.hostId ?? null,
      ipv4: row ? (row.publicIpv4?.trim() || row.ipv4 || null) : null,
    };
  }

  async #readSftpStatusSafely(hostId: string | null): Promise<{
    readonly port: number | null;
    readonly hostKeyFingerprint: string | null;
  }> {
    try {
      const executor = this.nodeRouter
        ? (await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false })).executor
        : this.dockerExecutor;
      if (executor.isRuntimeAvailable === false) {
        return { port: null, hostKeyFingerprint: null };
      }
      const status = await executor.getSftpStatus();
      return {
        port: typeof status?.port === "number" ? status.port : null,
        hostKeyFingerprint:
          typeof status?.hostKeyFingerprint === "string" ? status.hostKeyFingerprint : null,
      };
    } catch {
      return { port: null, hostKeyFingerprint: null };
    }
  }

  async #queue<T>(fn: () => Promise<T>, maxWaitMs?: number): Promise<T> {
    const queuedAt = Date.now();
    const run = () => {
      if (maxWaitMs !== undefined && Date.now() - queuedAt > maxWaitMs) {
        throw sftpApplyUnavailableError();
      }
      return fn();
    };
    const next = this.#serial.then(run, run);
    this.#serial = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
