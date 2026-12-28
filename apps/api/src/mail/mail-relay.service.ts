import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  accountNoticePath,
  mailSenderAddress,
  PLATFORM_OPS_ORG_ID,
  type AccountNoticeMailRequest,
  type BrandingTestEmailInput,
  type MailRelaySettingsDto,
  type MailRelaySettingsInput,
  type MailTestResult,
  type PanelMailBranding,
} from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, eq, isNull, membershipRoles, memberships, not, organizations, sql, users,
  deleteMailRelaySettings,
  getMailRelaySettings,
  getMailRelaySettingsPublic,
  hosts,
  upsertMailRelaySettings,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort, PanelMailRequest } from "@hosting-panel/executor-contracts";
import { activeBrandingDomain } from "../branding/branding-domains.js";
import { BrandingService } from "../branding/branding.service.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { upgradeSitesToSiteMail } from "./site-mail-upgrade.js";

const FORCED_EVERY_TICKS = 10;
const STATUS_WINDOW_MS = 24 * 3600_000;
const UNAVAILABLE_CODES: ReadonlySet<unknown> = new Set(["MAIL_RELAY_UNAVAILABLE", "DOCKER_ENGINE_UNAVAILABLE", "NOT_SUPPORTED"]);

type PublicRow = Awaited<ReturnType<typeof getMailRelaySettingsPublic>>;
const mailbox = { to: users.email, locale: users.locale };

const fingerprint = (row: PublicRow): string =>
  row === null
    ? "none"
    : createHash("sha256")
        .update([row.host, row.port, row.username, row.senderDomain, row.ciphertextBase64, row.updatedAt.toISOString()].join("|"))
        .digest("hex");

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/**
 * The outgoing mail relay: settings, an asynchronous apply, and a test email. Applies and test sends share
 * one promise chain; reads never wait on it, because an apply can take minutes (an image pull).
 */
/** The relay adds the sender address. */
export type PanelMailWithoutSender = PanelMailRequest extends infer M ? (M extends unknown ? Omit<M, "from"> : never) : never;

@Injectable()
export class MailRelayService {
  /** In memory on purpose: a restarted API applies once at boot, which also repairs a lost relay. */
  #appliedFingerprint: string | null = null;
  #serial: Promise<unknown> = Promise.resolve();
  #notices = Promise.resolve();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #ticks = 0;
  #running: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(BrandingService) private readonly branding?: BrandingService,
  ) {}

  public get(): Promise<MailRelaySettingsDto> {
    return this.#read(true);
  }

  /** `withStatus: false` answers without the executor, so a save never waits on a wedged one. */
  async #read(withStatus: boolean): Promise<MailRelaySettingsDto> {
    const row = await getMailRelaySettingsPublic(this.dbClient.db);
    const dto: MailRelaySettingsDto = {
      configured: row !== null,
      host: row?.host ?? null,
      port: row?.port ?? null,
      username: row?.username ?? null,
      senderDomain: row?.senderDomain ?? null,
      passwordSet: row !== null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      applied: fingerprint(row) === this.#appliedFingerprint,
      relayRunning: null,
      sentLast24h: null,
      failures: [],
    };
    if (row === null || !withStatus) return dto;
    try {
      const status = await this.executor.getMailRelayStatus({ since: new Date(Date.now() - STATUS_WINDOW_MS).toISOString() });
      return { ...dto, relayRunning: status.running, sentLast24h: status.sentCount, failures: status.failures };
    } catch {
      return dto; // Unknown, not "not running": the executor did not answer.
    }
  }

  public async save(input: MailRelaySettingsInput, actorId: string): Promise<MailRelaySettingsDto> {
    const { password, ...fields } = input;
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      if (password === undefined && (await getMailRelaySettingsPublic(t)) === null) {
        throw new ControlPlaneError("VALIDATION_ERROR", "password_required", {
          details: [{ field: "password", message: "password_required" }],
        });
      }
      await upsertMailRelaySettings(t, this.#masterKey(), { ...fields, password: password ?? null, actorId });
      await this.#audit(t, actorId, "admin.mail_relay.update", { ...fields, passwordChanged: password !== undefined });
    });
    // The DTO is read before the apply starts, so it says applied: false until the apply lands.
    const dto = await this.#read(false);
    void this.ensureApplied();
    return dto;
  }

  public async clear(actorId: string): Promise<MailRelaySettingsDto> {
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await deleteMailRelaySettings(t);
      await this.#audit(t, actorId, "admin.mail_relay.clear", {});
    });
    const dto = await this.#read(false);
    void this.ensureApplied();
    return dto;
  }

  public async sendTest(to: string, actorId: string): Promise<MailTestResult> {
    return this.#sendTestInternal({ to, kind: "test", locale: "it" }, actorId, "admin.mail_relay.test", "mail_relay");
  }

  /** Sends a branded test email of the requested template kind & locale using the saved branding config. */
  public async sendBrandedTest(input: BrandingTestEmailInput, actorId: string, orgId?: string): Promise<MailTestResult> {
    return this.#sendTestInternal(input, actorId, "admin.branding.test_email", "panel_branding", orgId);
  }

  async #sendTestInternal(
    input: BrandingTestEmailInput,
    actorId: string,
    auditAction: string,
    targetType: "mail_relay" | "panel_branding",
    orgId?: string,
  ): Promise<MailTestResult> {
    const row = await getMailRelaySettingsPublic(this.dbClient.db);
    if (row === null) {
      throw new ControlPlaneError("VALIDATION_ERROR", "not_configured", { details: [{ message: "not_configured" }] });
    }
    const unavailable = () =>
      new ControlPlaneError("MAIL_RELAY_UNAVAILABLE", "Email sending is not running on this server yet.", { retryable: true });
    if (fingerprint(row) !== this.#appliedFingerprint) throw unavailable();
    const [branding, panelUrl] = await Promise.all([
      this.#readBrandingSnapshot(orgId), this.panelUrl(input.kind === "notification" ? orgId : null),
    ]);
    let result: MailTestResult;
    try {
      result = await this.#queue(() =>
        this.executor.sendTestMail({
          to: input.to,
          from: mailSenderAddress(row.senderDomain),
          kind: input.kind,
          locale: input.locale,
          ...(orgId && input.kind === "notification" ? { audience: "customer" as const } : {}),
          panelUrl,
          ...(branding ? { branding } : {}),
        }),
      );
    } catch (err) {
      if (UNAVAILABLE_CODES.has(codeOf(err))) throw unavailable();
      if (codeOf(err) === "OPERATION_AMBIGUOUS") {
        // The executor timed out after the request was written: the email may have been sent.
        await appendAuditEvent(this.dbClient.db, {
          actorId,
          actorType: "user",
          action: auditAction,
          targetType,
          targetId: orgId ?? null, organizationId: orgId ?? null,
          details:
            targetType === "panel_branding"
              ? { to: input.to, kind: input.kind, locale: input.locale, outcome: "unknown", problem: null }
              : { to: input.to, outcome: "unknown", problem: null },
        });
        throw new ControlPlaneError("OPERATION_AMBIGUOUS", "The test email may have been sent. Check the inbox.");
      }
      throw err;
    }
    await appendAuditEvent(this.dbClient.db, {
      actorId,
      actorType: "user",
      action: auditAction,
      targetType,
      targetId: orgId ?? null, organizationId: orgId ?? null,
      details:
        targetType === "panel_branding"
          ? { to: input.to, kind: input.kind, locale: input.locale, outcome: result.outcome, problem: result.problem }
          : { to: input.to, outcome: result.outcome, problem: result.problem },
    });
    return result;
  }

  async #panelSender(): Promise<string | null> {
    const row = await getMailRelaySettingsPublic(this.dbClient.db);
    if (row === null || fingerprint(row) !== this.#appliedFingerprint) return null;
    return mailSenderAddress(row.senderDomain);
  }

  /** Checks the applied configuration without sending mail. */
  public async panelMailReady(): Promise<boolean> {
    return (await this.#panelSender()) !== null;
  }

  public notifyReviewers(): Promise<void> {
    return this.#notify("review", () => this.dbClient.db.select(mailbox).from(users).where(and(
      eq(users.platformRole, "infrastructure_admin"), eq(users.userStatus, "active"),
    )));
  }

  public notifyOwners(organizationId: string): Promise<void> {
    return this.#notify("organization", () => this.dbClient.db.selectDistinct(mailbox).from(users)
      .innerJoin(memberships, eq(memberships.userId, users.id))
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .innerJoin(membershipRoles, eq(membershipRoles.membershipId, memberships.id))
      .where(and(
        eq(organizations.id, organizationId), not(eq(organizations.id, PLATFORM_OPS_ORG_ID)),
        eq(organizations.status, "active"), isNull(organizations.deletedAt),
        eq(users.userStatus, "active"), eq(memberships.status, "active"),
        eq(membershipRoles.roleId, "role_customer_owner"), eq(membershipRoles.scopeType, "organization"),
      )), organizationId);
  }

  public notifyAccount(userId: string, previousEmail?: string): Promise<void> {
    const notice = previousEmail ? "emailChanged" : "account";
    return this.#notify(notice, () => this.dbClient.db.select(mailbox).from(users)
      .innerJoin(memberships, eq(memberships.userId, users.id))
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(and(eq(users.id, userId), isNull(users.platformRole),
        isNull(organizations.deletedAt), not(eq(organizations.id, PLATFORM_OPS_ORG_ID)))).limit(1), () => this.accountOrganization(userId).catch(() => null), previousEmail);
  }

  #notify(
    notice: AccountNoticeMailRequest["notice"],
    recipients: () => Promise<Pick<AccountNoticeMailRequest, "to" | "locale">[]>,
    scope?: string | (() => Promise<string | null>),
    previousEmail?: string,
  ): Promise<void> {
    // Keep best-effort delivery out of the committed request's response time.
    this.#notices = this.#notices.then(async () => {
      if (this.#stopped) return;
      if (!(await this.panelMailReady())) return;
      const orgId = typeof scope === "function" ? await scope() : scope;
      const base = await this.panelUrl(notice === "organization" ? orgId : null);
      if (!base) return;
      const link = base + accountNoticePath(notice);
      const branding = await this.#readBrandingSnapshot(orgId);
      for (const { to, locale } of await recipients()) {
        const mail = { kind: "account_notice" as const, notice, to, locale, link, branding };
        await this.sendPanelMail(mail, orgId);
        if (!previousEmail || previousEmail.toLowerCase() === to.toLowerCase()) continue;
        // Another account may have claimed the old mailbox during the first delivery.
        const [claimed] = await this.dbClient.db.select({ id: users.id }).from(users)
          .where(sql`lower(${users.email}) = ${previousEmail.toLowerCase()}`).limit(1);
        if (!claimed) await this.sendPanelMail({ ...mail, to: previousEmail }, orgId);
      }
    }).catch(() => undefined);
    return this.#notices;
  }

  /** Hands one panel mail to the relay; never throws and writes no audit row of its own. */
  public async sendPanelMail(req: PanelMailWithoutSender, orgId?: string | null): Promise<"queued" | "failed" | "not_sent"> {
    try {
      const from = await this.#panelSender();
      if (from === null) return "not_sent";
      const branding = req.branding ?? (await this.#readBrandingSnapshot(orgId));
      return (
        await this.#queue(() =>
          this.executor.sendPanelMail({ ...req, from, ...(branding ? { branding } : {}) }),
        )
      ).outcome;
    } catch {
      return "failed";
    }
  }

  async #readBrandingSnapshot(orgId?: string | null): Promise<PanelMailBranding | undefined> {
    if (!this.branding) return undefined;
    try {
      return await this.branding.getMailBranding(orgId);
    } catch {
      return undefined;
    }
  }

  /** A shared account has no preferred customer on the central domain. */
  public async accountOrganization(userId: string, required?: string | null): Promise<string | null> {
    const rows = await this.dbClient.db.select({ id: organizations.id }).from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(and(eq(memberships.userId, userId), eq(memberships.status, "active"), isNull(organizations.deletedAt),
        not(eq(organizations.status, "archived")), not(eq(organizations.id, PLATFORM_OPS_ORG_ID)),
        required ? eq(organizations.id, required) : undefined)).limit(2);
    return rows.length === 1 ? rows[0]!.id : null;
  }

  public async panelUrl(orgId?: string | null): Promise<string | null> {
    return (await this.panelAddress(orgId))?.url ?? null;
  }

  /** A central notification needs an explicit company, unlike a dedicated hostname. */
  public async panelAddress(orgId?: string | null) {
    if (orgId) {
      const domain = await activeBrandingDomain(this.dbClient.db, orgId);
      if (domain) return { url: `https://${domain}`, dedicated: true };
    }
    const [host] = await this.dbClient.db.select({ hostname: hosts.hostname }).from(hosts)
      .where(eq(hosts.transportMode, "local-uds")).limit(1);
    return host ? { url: `https://${host.hostname}`, dedicated: false } : null;
  }

  public async customerView(): Promise<{ configured: boolean; fromAddress: string | null }> {
    const row = await getMailRelaySettingsPublic(this.dbClient.db);
    return { configured: row !== null, fromAddress: row ? mailSenderAddress(row.senderDomain) : null };
  }

  /** Never rejects: a failure is logged by code only and retried by the next tick. */
  public ensureApplied(force = false): Promise<void> {
    return this.#queue(async () => {
      const db = this.dbClient.db;
      const target = fingerprint(await getMailRelaySettingsPublic(db));
      if (target === this.#appliedFingerprint && !force) return;
      const settings = target === "none" ? null : await getMailRelaySettings(db, this.#masterKey());
      await this.executor.applyMailRelay(
        settings === null
          ? null
          : {
              host: settings.host,
              port: settings.port as 25 | 465 | 587 | 2525,
              username: settings.username,
              password: settings.password,
              senderDomain: settings.senderDomain,
            },
      );
      // A save between the two reads leaves the old fingerprint here, so the next tick applies again.
      this.#appliedFingerprint = target;
    }).catch((err: unknown) => {
      if (this.#stopped) return;
      console.warn(JSON.stringify({ event: "mail_relay_apply_failed", code: codeOf(err) ?? "INTERNAL_ERROR" }));
    });
  }

  /** At once, then every `mailRelayRetryIntervalMs`; every 10th tick re-applies even when nothing changed. */
  public startBackgroundLoop(): void {
    const intervalMs = this.config.mailRelayRetryIntervalMs;
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) return;
    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = () => {
      // A tick still waiting on a slow apply is not stacked with another.
      if (this.#stopped || this.#running) return;
      this.#running = runWithLeaderIfEnabled(
        this.leader,
        "loop:mail-relay",
        ttlMs,
        () => (this.#stopped ? undefined : this.tick()),
      )
        .catch(() => undefined)
        .finally(() => (this.#running = null));
    };
    run();
    this.#timer = setInterval(run, intervalMs);
    this.#timer.unref();
  }

  public async tick(): Promise<void> {
    this.#ticks += 1;
    await this.ensureApplied(this.#ticks % FORCED_EVERY_TICKS === 0);
    if (this.#stopped) return;
    try {
      if ((await upgradeSitesToSiteMail(this.dbClient.db)) > 0) this.outboxWorker.triggerAsync();
    } catch (err) {
      console.warn(JSON.stringify({ event: "site_mail_upgrade_failed", code: codeOf(err) ?? null }));
    }
  }

  /** Wait for background work, including account notices. */
  public async idle(): Promise<void> {
    await this.#running;
    await this.#notices;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    // Queued work skips once stopped, so this waits only for the call in flight.
    await this.idle();
    await this.#serial;
  }

  #queue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(() =>
      this.#stopped
        ? Promise.reject(new ControlPlaneError("MAIL_RELAY_UNAVAILABLE", "Email sending is stopping.", { retryable: true }))
        : work(),
    );
    this.#serial = run.catch(() => undefined);
    return run;
  }

  #masterKey(): string {
    return this.config.secretsMasterKey.toString("hex");
  }

  #audit(db: HostingPanelDatabase, actorId: string, action: string, details: Record<string, unknown>) {
    return appendAuditEvent(db, { actorId, actorType: "user", action, targetType: "mail_relay", targetId: null, details });
  }
}
