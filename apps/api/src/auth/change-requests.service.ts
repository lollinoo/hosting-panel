import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { ChangeDecisionInput, ChangeRequestDto, ChangeRequestInput } from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, changeRequests as requests, desc, emailChanges, eq, gt, inArray, isNotNull, isNull,
  lte, not, or, organizations, sql, users, type DatabaseClient,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { MailRelayService } from "../mail/mail-relay.service.js";
import { ControlPlaneLeaderService, loopLeaseTtlMs, runWithLeaderIfEnabled } from "../runtime/control-plane-leader.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { AuthzContextService, type AuthenticatedRequestContext as Actor } from "./authz-context.service.js";
import { lockRequestScope, requestConflict, requestDenied, reviewDeadline } from "./change-request-records.js";
import { applyEmail, checkAddress, EmailChangeService, issueEmailLinks, lockAccounts } from "./email-change.service.js";

const sweepMs = 60_000;
const missing = () => new ControlPlaneError("NOT_FOUND", "Change request not found.");

function ownRequests(auth: Actor) {
  const orgIds = auth.activeMembershipSummaries.map((m) => m.organization.id);
  return and(eq(requests.userId, auth.user.id), eq(requests.detached, false),
    or(isNull(requests.organizationId), inArray(requests.organizationId, orgIds)));
}

@Injectable()
export class ChangeRequestsService {
  #timer?: NodeJS.Timeout;
  #running?: Promise<void>;

  constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(EmailChangeService) private readonly emails: EmailChangeService,
    @Inject(MailRelayService) private readonly mail: MailRelayService,
    @Inject(ControlPlaneLeaderService) private readonly leader: ControlPlaneLeaderService,
  ) {}

  async count() {
    const [row] = await this.client.db.select({ count: sql<number>`count(*)::int` }).from(requests)
      .where(and(eq(requests.status, "pending"), gt(requests.expiresAt, new Date())));
    return row!.count;
  }

  async list(customer?: Actor): Promise<ChangeRequestDto[]> {
    await this.sweep();
    const rows = await this.client.db.select({
      request: requests, userName: users.name, organizationName: organizations.name,
      reviewerName: sql<string | null>`(SELECT name FROM users reviewer WHERE reviewer.id = ${requests.reviewerId})`,
    }).from(requests)
      .innerJoin(users, eq(users.id, requests.userId))
      .leftJoin(organizations, eq(organizations.id, requests.organizationId))
      .where(customer ? ownRequests(customer) : not(eq(requests.status, "verifying")))
      .orderBy(desc(requests.createdAt), desc(requests.id));
    return rows.map(({ request: { detached, ...row }, userName, organizationName, reviewerName }) => ({
      ...row, userName: detached ? null : userName, organizationName, reviewerName: customer ? null : reviewerName,
      createdAt: row.createdAt.toISOString(), verifiedAt: row.verifiedAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null, closedAt: row.closedAt?.toISOString() ?? null,
    }));
  }

  async submit(auth: Actor, req: FastifyRequest, input: ChangeRequestInput) {
    const { field, value, reason } = input;
    const userId = auth.user.id;
    const organizationId = field === "organization" ? input.organizationId : null;
    if (auth.principal.globalRoles?.includes("infrastructure_admin")) throw requestDenied();
    if (organizationId && !this.authz.allowsOrgPermission(auth, organizationId, "organization.members.manage")) {
      throw requestDenied();
    }
    if (field === "email" && !(await this.mail.panelMailReady())) {
      throw new ControlPlaneError("MAIL_RELAY_UNAVAILABLE", "Outgoing mail is unavailable.", { retryable: true });
    }
    const action = "account.change.request";
    const proof = await this.emails.verify(auth, req, input, action, userId);
    await this.sweep();
    const delivery = await this.client.db.transaction(async (tx) => {
      const company = await lockRequestScope(tx, userId, organizationId);
      const user = await lockAccounts(tx, auth, userId, proof);
      if (user.platformRole) throw requestDenied();
      const previousValue = company ?? (field === "email" ? user.email : user.name);
      if (field === "email") await checkAddress(tx, user, value);
      if (previousValue === value) throw new ControlPlaneError("VALIDATION_ERROR", "Choose a different value.");
      const id = randomUUID();
      const createdAt = new Date();
      const [created] = await tx.insert(requests).values({
        id, field, userId, organizationId, previousValue, value, reason, createdAt, expiresAt: reviewDeadline(createdAt),
        status: field === "email" ? "verifying" : "pending",
      }).onConflictDoNothing().returning({ id: requests.id });
      if (!created) throw requestConflict();
      await this.authz.recordAudit(auth, req, {
        action, organizationId, targetType: "change_request", targetId: id, details: { field },
      }, tx);
      if (field === "email") return issueEmailLinks(tx, user, value, {
        needsApproval: false, needsCurrent: !user.totpEnabledAt, needsNew: true,
      }, id);
    });
    if (delivery) await this.emails.deliver(delivery);
    else void this.mail.notifyReviewers();
  }

  async cancel(auth: Actor, req: FastifyRequest, id: string) {
    await this.client.db.transaction(async (tx) => {
      const [row] = await tx.select().from(requests).where(and(eq(requests.id, id), ownRequests(auth)));
      if (!row) throw missing();
      if (row.closedAt) throw requestConflict();
      if (row.organizationId) await lockRequestScope(tx, row.userId, row.organizationId);
      await lockAccounts(tx, auth, auth.user.id);
      if (row.status === "verifying") await tx.delete(emailChanges).where(eq(emailChanges.requestId, id));
      const now = new Date();
      const [changed] = await tx.update(requests).set({ status: "cancelled", closedAt: now })
        .where(and(eq(requests.id, id), isNull(requests.closedAt), gt(requests.expiresAt, now)))
        .returning({ id: requests.id });
      if (!changed) throw requestConflict();
      await this.authz.recordAudit(auth, req, {
        action: "account.change.cancel", targetType: "change_request", targetId: id, organizationId: row.organizationId,
      }, tx);
    });
  }

  async decide(auth: Actor, req: FastifyRequest, id: string, input: ChangeDecisionInput) {
    const [candidate] = await this.client.db.select().from(requests).where(eq(requests.id, id));
    if (!candidate) throw missing();
    const { field, userId, organizationId } = candidate;
    if (candidate.status !== "pending" || !candidate.expiresAt || candidate.expiresAt <= new Date()) throw requestConflict();
    if (userId === auth.user.id) throw requestDenied();
    const approve = input.decision === "approve";
    const action = approve ? "admin.change.approve" : "admin.change.reject";
    const proof = approve && field === "email" ? await this.emails.verify(auth, req, input, action, userId) : undefined;
    const previous = await this.client.db.transaction(async (tx) => {
      const company = await lockRequestScope(tx, userId, organizationId);
      const user = await lockAccounts(tx, auth, userId, proof);
      const [row] = await tx.select().from(requests).where(eq(requests.id, id)).for("update");
      const now = new Date();
      if (!row || row.status !== "pending" || row.detached || !row.value || !row.expiresAt || row.expiresAt <= now ||
          user.platformRole || user.userStatus !== "active" || (field === "email" && (!row.verifiedAt || user.mustChangePassword)) ||
          row.previousValue !== (company ?? (field === "email" ? user.email : user.name))) throw requestConflict();

      // Close first so the same transaction's identity update cannot supersede its own approval.
      await tx.update(requests).set({
        status: approve ? "approved" : "rejected", closedAt: now, reviewerId: auth.user.id,
        rejectionReason: approve ? null : input.reason,
      }).where(eq(requests.id, id));
      if (approve) {
        if (field === "email") {
          await checkAddress(tx, user, row.value);
          await applyEmail(tx, req, user, row.value, auth.user.id);
        } else if (organizationId) {
          await tx.update(organizations).set({ name: row.value, updatedAt: now }).where(eq(organizations.id, organizationId));
        } else {
          await tx.update(users).set({ name: row.value, updatedAt: now }).where(eq(users.id, userId));
        }
      }
      await this.authz.recordAudit(auth, req, {
        action, organizationId, targetType: "change_request", targetId: id, details: { field, userId },
      }, tx);
      return user.email;
    });
    if (approve && organizationId) void this.mail.notifyOwners(organizationId);
    else void this.mail.notifyAccount(userId, approve && field === "email" ? previous : undefined);
  }

  async sweep() {
    const now = new Date();
    const cutoff = new Date(now.getTime() - 90 * 86_400_000);
    const expired = await this.client.db.transaction(async (tx) => {
      await tx.delete(emailChanges).where(and(isNotNull(emailChanges.requestId), lte(emailChanges.expiresAt, now)));
      const closed = await tx.update(requests).set({ status: "expired", closedAt: now })
        .where(and(isNull(requests.closedAt), lte(requests.expiresAt, now)))
        .returning({ id: requests.id, userId: requests.userId });
      for (const { id } of closed) {
        await appendAuditEvent(tx, { actorType: "system", action: "account.change.expire", targetType: "change_request", targetId: id });
      }
      await tx.update(requests).set({ value: null, previousValue: null, reason: null, rejectionReason: null })
        .where(and(isNotNull(requests.value), lte(requests.closedAt, cutoff)));
      return closed;
    });
    for (const row of expired) void this.mail.notifyAccount(row.userId);
  }

  startBackgroundLoop() {
    this.#timer = setInterval(() => {
      if (this.#running) return;
      this.#running = runWithLeaderIfEnabled(this.leader, "loop:change-requests", loopLeaseTtlMs(sweepMs), () => this.sweep())
        .catch(() => console.warn(JSON.stringify({ event: "change_request_sweep_failed" })))
        .finally(() => { this.#running = undefined; });
    }, sweepMs);
    this.#timer.unref();
  }

  async stop() {
    clearInterval(this.#timer);
    await this.#running;
  }
}
