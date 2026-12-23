import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  NOTIFICATION_GIVE_UP_AFTER_MS,
  NOTIFICATION_GROUP_OF,
  NOTIFICATION_KEEP_DELIVERIES_MS,
  NOTIFICATION_MAX_EVENTS,
  NOTIFICATION_RETRY_AFTER_MS,
  NOTIFICATION_SENDS_PER_PASS,
  audienceHearsKind,
  closedNotificationEvent,
  notificationAlertKey,
  notificationEventFromAlert,
  type AdminAlertDto,
  type NotificationEvent,
  type NotificationLocale,
} from "@hosting-panel/contracts";
import {
  createNotificationDelivery,
  deleteNotificationChannelAlerts,
  expireNotificationDeliveries,
  getWaitingNotificationDelivery,
  inArray,
  listDueNotificationDeliveries,
  listEnabledNotificationChannels,
  listNotificationChannelAlerts,
  listNotificationOwners,
  lockNotificationChannel,
  pruneNotificationDeliveries,
  putNotificationChannelAlert,
  recordNotificationDelivery,
  backupTargets,
  appStacks,
  sites,
  tlsCertificates,
  type DatabaseClient,
  type DatabaseExecutor,
  type NotificationChannelRecord,
} from "@hosting-panel/database";
import { AdminHealthService, type AlertObservation } from "../health/admin-health.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { NotificationSenderService, notificationAudienceOf } from "./notification-sender.service.js";

/** Most owners of one customer a mail goes to. */
export const NOTIFICATION_MAX_OWNERS = 20;

/** Stable for one alert while it stays open, and the same in the event that closes it. */
export const notificationEventId = (alertKey: string): string => createHash("sha256").update(alertKey).digest("hex").slice(0, 24);

/** Who the mail of a channel goes to now, each with the language of their messages. */
export async function notificationMailRecipients(
  db: DatabaseExecutor,
  channel: NotificationChannelRecord,
): Promise<Array<{ email: string; locale: NotificationLocale }>> {
  if (channel.organizationId === null) return (channel.recipients ?? []).map((email) => ({ email, locale: channel.locale }));
  return listNotificationOwners(db, channel.organizationId, NOTIFICATION_MAX_OWNERS);
}

/**
 * The pass of the notifications (ADR-0040 N4, N8): compares the open alerts with what every channel that is on was
 * already told, writes one message per channel for what changed, and sends the messages that are due.
 */
@Injectable()
export class NotificationDispatchService {
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(AdminHealthService) private readonly health: AdminHealthService,
    @Inject(NotificationSenderService) private readonly sender: NotificationSenderService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {}

  public startBackgroundLoop(intervalMs: number | null): void {
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) return;
    const ttlMs = loopLeaseTtlMs(intervalMs);
    this.#timer = setInterval(() => {
      if (this.#stopped) return;
      void runWithLeaderIfEnabled(
        this.leader,
        "loop:notifications",
        ttlMs,
        () => (this.#stopped ? undefined : this.tick()),
      ).catch(() => undefined);
    }, intervalMs);
    this.#timer.unref();
  }

  /** One pass. A pass that is still running is joined, not doubled. Never rejects. */
  public tick(now: Date = new Date()): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#running ??= this.#pass(now)
      .catch(() => {
        // The next pass starts from what is stored; of the failure only that it happened is logged.
        console.warn(JSON.stringify({ event: "notification_pass_failed" }));
      })
      .finally(() => (this.#running = null));
    return this.#running;
  }

  /** Resolves when the running pass, if any, has finished. */
  public async idle(): Promise<void> {
    await this.#running;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#running;
  }

  async #pass(now: Date): Promise<void> {
    const db = this.dbClient.db;
    // With no channel on, this one read is all a pass does.
    const channels = await listEnabledNotificationChannels(db);
    if (channels.length === 0) return;

    let seen: AlertObservation | null = null;
    try {
      seen = await this.health.observe(now);
    } catch {
      // No look, no change: nothing opens and nothing closes. The messages that wait still go.
      console.warn(JSON.stringify({ event: "notification_observe_failed" }));
    }
    if (seen !== null) {
      const owners = await this.#owners(seen.alerts);
      for (const channel of channels) {
        // One channel that cannot be compared costs the others neither their messages nor the sends below.
        await this.#compare(channel.id, seen, owners, now).catch(() => {
          console.warn(JSON.stringify({ event: "notification_channel_failed" }));
        });
      }
    }

    await expireNotificationDeliveries(db, new Date(now.getTime() - NOTIFICATION_GIVE_UP_AFTER_MS), now);
    for (const due of await listDueNotificationDeliveries(db, now, NOTIFICATION_SENDS_PER_PASS)) {
      if (this.#stopped) return;
      // Read again right before the send, outside any transaction: the sends before it may have taken seconds. A message
      // a save has settled meanwhile, or whose channel is gone, is left as it is.
      const current = await getWaitingNotificationDelivery(db, due.delivery.id);
      if (current === null) continue;
      const { delivery, channel } = current;
      // The channel as it is now: a message never goes where its channel no longer points, nor for groups turned off.
      const groups = new Set(channel.groups);
      const stillWanted =
        channel.enabled &&
        delivery.events.some((event) => groups.has(NOTIFICATION_GROUP_OF[event.kind])) &&
        (channel.kind !== "email" || (await notificationMailRecipients(db, channel)).some((r) => r.email === delivery.recipient));
      if (!stillWanted) {
        await recordNotificationDelivery(db, delivery.id, { status: "dropped", problem: "channel_changed" }, now);
        continue;
      }
      const result = await this.sender.send(channel, delivery);
      if (result.problem === null) {
        await recordNotificationDelivery(db, delivery.id, { status: "sent", httpStatus: result.httpStatus }, now);
        continue;
      }
      // A message stamped later than now (the clock ran ahead, then was set right) counts its retries from now.
      const bornAt = Math.min(delivery.createdAt.getTime(), now.getTime());
      const nextAttemptAt = NOTIFICATION_RETRY_AFTER_MS.map((ms) => new Date(bornAt + ms)).find((at) => at > now);
      await recordNotificationDelivery(
        db,
        delivery.id,
        nextAttemptAt
          ? { status: "retry", problem: result.problem, httpStatus: result.httpStatus, nextAttemptAt }
          : { status: "failed", problem: result.problem, httpStatus: result.httpStatus },
        now,
      );
    }
    await pruneNotificationDeliveries(db, new Date(now.getTime() - NOTIFICATION_KEEP_DELIVERIES_MS));
  }

  /** The customer of every alert that names a site, an application, or a certificate the panel keeps. */
  async #owners(alerts: readonly AdminAlertDto[]): Promise<Map<AdminAlertDto, string>> {
    const db = this.dbClient.db;
    const ids = (of: (alert: AdminAlertDto) => string | null) => [...new Set(alerts.map(of).filter((id): id is string => id !== null))];
    const targetIds = ids((a) => "targetId" in a.details ? a.details.targetId : null);
    const targets = targetIds.length === 0 ? [] : await db.select({ id: backupTargets.id, org: backupTargets.organizationId })
      .from(backupTargets).where(inArray(backupTargets.id, targetIds));
    const ofTarget = new Map(targets.map((target) => [target.id, target.org]));
    const siteIds = ids(siteOf);
    const certificateIds = ids(certificateOf);
    const stackIds = ids(stackOf);
    const siteRows =
      siteIds.length === 0 ? [] : await db.select({ id: sites.id, organizationId: sites.organizationId }).from(sites).where(inArray(sites.id, siteIds));
    const certificateRows =
      certificateIds.length === 0
        ? []
        : await db
            .select({ id: tlsCertificates.id, organizationId: tlsCertificates.organizationId })
            .from(tlsCertificates)
            .where(inArray(tlsCertificates.id, certificateIds));
    const stackRows =
      stackIds.length === 0
        ? []
        : await db.select({ id: appStacks.id, organizationId: appStacks.organizationId }).from(appStacks).where(inArray(appStacks.id, stackIds));
    const ofSite = new Map(siteRows.map((row) => [row.id, row.organizationId]));
    const ofStack = new Map(stackRows.map((row) => [row.id, row.organizationId]));
    const ofCertificate = new Map(certificateRows.map((row) => [row.id, row.organizationId]));
    const owners = new Map<AdminAlertDto, string>();
    for (const alert of alerts) {
      if ("targetId" in alert.details) {
        const owner = ofTarget.get(alert.details.targetId);
        if (owner) owners.set(alert, owner);
        continue;
      }
      const site = siteOf(alert);
      const stack = stackOf(alert);
      const certificate = certificateOf(alert);
      // A certificate shared by several sites names none of them, but it is of one customer, and so is every site it is on.
      const owner =
        site !== null ? ofSite.get(site) : stack !== null ? ofStack.get(stack) : certificate !== null ? ofCertificate.get(certificate) : undefined;
      if (owner !== undefined) owners.set(alert, owner);
    }
    return owners;
  }

  /** What one channel is told by this pass, written together with the message that tells it. */
  async #compare(channelId: string, seen: AlertObservation, owners: ReadonlyMap<AdminAlertDto, string>, now: Date): Promise<void> {
    await this.dbClient.db.transaction(async (tx) => {
      // Read again and held: the look took time, and a save or a removal of the channel waits for what this writes.
      const channel = await lockNotificationChannel(tx, channelId);
      if (channel === null || !channel.enabled) return;
      const audience = notificationAudienceOf(channel);
      const groups = new Set(channel.groups);
      const hears = (kind: AdminAlertDto["kind"]): boolean => audienceHearsKind(audience, kind) && groups.has(NOTIFICATION_GROUP_OF[kind]);
      const open = new Map<string, AdminAlertDto>();
      for (const alert of seen.alerts) {
        if (!hears(alert.kind)) continue;
        // A customer hears of their own sites and certificates only.
        if (channel.organizationId !== null && owners.get(alert) !== channel.organizationId) continue;
        open.set(notificationAlertKey(alert), alert);
      }

      const told = await listNotificationChannelAlerts(tx, channel.id);
      const known = new Map(told.map((row) => [row.alertKey, row]));
      const opened: NotificationEvent[] = [];
      const closed: NotificationEvent[] = [];
      const forgotten: string[] = [];

      for (const [alertKey, alert] of open) {
        const row = known.get(alertKey);
        const event = notificationEventFromAlert(alert, notificationEventId(alertKey), "opened");
        const fresh = { alertKey, kind: alert.kind, severity: alert.severity, event };
        if (!row) {
          // Seen for the first time: told by the next pass, if it is still there.
          await putNotificationChannelAlert(tx, channel.id, { ...fresh, firstSeenAt: now, announcedAt: null });
        } else if (row.announcedAt === null || (row.severity === "warning" && alert.severity === "critical")) {
          opened.push(event);
          await putNotificationChannelAlert(tx, channel.id, { ...fresh, firstSeenAt: row.firstSeenAt, announcedAt: now });
        } else if (row.severity !== alert.severity) {
          // Less serious than it was told: noted, so that a later rise is told again.
          await putNotificationChannelAlert(tx, channel.id, { ...row, severity: alert.severity });
        }
      }
      // Every alert this pass saw, whoever it is for: a customer's row that is among them but not in `open` did not end.
      const present = new Set(seen.alerts.map(notificationAlertKey));
      for (const row of told) {
        if (open.has(row.alertKey)) continue;
        if (!hears(row.kind)) {
          // Its group was turned off: nothing is said.
          forgotten.push(row.alertKey);
        } else if (channel.organizationId !== null && present.has(row.alertKey)) {
          // Still open, but no longer this customer's (its site moved to another one): it is not over, so nothing is said.
          forgotten.push(row.alertKey);
        } else if (seen.unseen.has(row.alertKey) || seen.unseen.has(row.kind)) {
          // Whoever reports it did not answer: it is not there, and it is not over.
        } else {
          forgotten.push(row.alertKey);
          if (row.announcedAt !== null) closed.push(closedNotificationEvent(row.event));
        }
      }
      await deleteNotificationChannelAlerts(tx, channel.id, forgotten);

      const events = [...opened, ...closed];
      if (events.length === 0) return;
      const carried = events.slice(0, NOTIFICATION_MAX_EVENTS);
      const message = { channelId: channel.id, events: carried, omitted: events.length - carried.length, test: false, now };
      if (channel.kind !== "email") {
        await createNotificationDelivery(tx, { ...message, recipient: null, locale: channel.locale });
        return;
      }
      // One mail per address: each has its own outcome and its own language.
      for (const to of await notificationMailRecipients(tx, channel)) {
        await createNotificationDelivery(tx, { ...message, recipient: to.email, locale: to.locale });
      }
    });
  }
}

function siteOf(alert: AdminAlertDto): string | null {
  const details = alert.details as { siteId?: unknown };
  return typeof details.siteId === "string" ? details.siteId : null;
}

/** The application an alert names (`app_stack_down`, and the certificate alerts of an application's addresses), issue #356. */
function stackOf(alert: AdminAlertDto): string | null {
  const details = alert.details as { stackId?: unknown };
  return typeof details.stackId === "string" ? details.stackId : null;
}

/** Only the alert of an imported certificate names a row of `tls_certificates`. */
function certificateOf(alert: AdminAlertDto): string | null {
  const details = alert.details as { certificateId?: unknown };
  return alert.kind === "manual_certificate_expiring" && typeof details.certificateId === "string" ? details.certificateId : null;
}
