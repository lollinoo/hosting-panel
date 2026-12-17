import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  type ErrorCode,
  ERROR_CODES,
  isIpcNonceRefusal,
  isSftpAvailable,
  SFTP_USERNAME_PATTERN,
  SITE_SFTP_MAX_USERS,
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
  #dirty = false;
  #appliedFingerprint: string | null = null;
  // shortcut: in memory of one API process, emptied by a restart of the API; enough while one process runs.
  private readonly restarts = new Map<string, number[]>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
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

    const [host, rows, status] = await Promise.all([
      this.#hostIpv4(site),
      listSiteSftpUsers(this.dbClient.db, {
        organizationId: site.organizationId,
        siteId: site.id,
      }),
      this.#readSftpStatusSafely(),
    ]);

    return {
      available: true,
      host,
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

      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        await this.#applyAndRecord(desired);
      } catch {
        this.#dirty = true;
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
        throw sftpApplyUnavailableError();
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

      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        await this.#applyAndRecord(desired);
      } catch {
        this.#dirty = true;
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
        throw sftpApplyUnavailableError();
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

      try {
        const desired = await listSftpDesiredState(this.dbClient.db);
        await this.#applyAndRecord(desired);
      } catch {
        this.#dirty = true;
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
        throw sftpApplyUnavailableError();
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

      const desired = await listSftpDesiredState(this.dbClient.db, { excludeSiteId: siteId });
      try {
        await this.#applyAndRecord(desired);
      } catch {
        this.#dirty = true;
        throw sftpApplyUnavailableError();
      }

      await deleteSiteSftpUsersForSite(this.dbClient.db, { organizationId, siteId });
    });
  }

  /** Applies the current database SFTP desired state if dirty, changed, or forced. */
  public async ensureApplied(force = false): Promise<void> {
    if (!this.isAvailable()) {
      return;
    }

    await this.#queue(async () => {
      const desired = await listSftpDesiredState(this.dbClient.db);
      const fingerprint = fingerprintDesiredState(desired);
      if (!force && !this.#dirty && fingerprint === this.#appliedFingerprint) {
        return;
      }
      try {
        await this.#applyAndRecord(desired, fingerprint);
      } catch (err) {
        this.#dirty = true;
        const code = extractSafeErrorCode(err);
        const message = isIpcNonceRefusal(err) ? IPC_NONCE_REFUSED_MESSAGE : "SFTP configuration could not be applied on the host.";
        throw new ControlPlaneError(code, message, { retryable: true });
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

  async #applyAndRecord(
    desired: readonly SftpDesiredUser[],
    precomputedFingerprint?: string,
  ): Promise<void> {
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
    const result = await this.dockerExecutor.applySftpAccess({ users });
    if (!result || typeof result.applied !== "number" || !Number.isInteger(result.applied)) {
      throw sftpApplyUnavailableError();
    }
    this.#appliedFingerprint = precomputedFingerprint ?? fingerprintDesiredState(desired);
    this.#dirty = false;
  }

  async #hostIpv4(site: SiteRef): Promise<string | null> {
    const rows = await this.dbClient.db
      .select({ ipv4: hosts.ipv4Address })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(and(eq(sites.id, site.id), eq(sites.organizationId, site.organizationId)))
      .limit(1);
    return rows[0]?.ipv4 ?? null;
  }

  async #readSftpStatusSafely(): Promise<{
    readonly port: number | null;
    readonly hostKeyFingerprint: string | null;
  }> {
    try {
      const status = await this.dockerExecutor.getSftpStatus();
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
