import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { EMAIL_CHANGE_EXPIRY_MINUTES, type PendingEmailChangeDto } from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, changeRequests, emailChanges, eq, gt, inArray, isNull, lt, or, passwordResetTokens,
  recordAuthRateLimitHit, sql, userSessions, users, type DatabaseClient, type DatabaseExecutor,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { isEmailTaken } from "../cli/accounts.js";
import { ControlPlaneError, extractClientIp, resolveRequestId } from "../common/control-plane.error.js";
import { hasCurrentCustomer, standaloneOperator } from "../controllers/user-profile.js";
import { MailRelayService } from "../mail/mail-relay.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { reservePasswordAttempt, reserveTotpAttempt, rightCodeFields } from "./attempt-limits.js";
import { AuthzContextService, type AuthenticatedRequestContext as Actor } from "./authz-context.service.js";
import { recordCorrection, requestDenied, reviewDeadline } from "./change-request-records.js";
import { assertPasswordGateOpen, oneCheckPerAccount, verifyPassword } from "./password.js";
import { checkUserTotp, saveTotpStep } from "./totp-secret.js";

type User = typeof users.$inferSelect;
type Proof = { password?: string; code?: string };
type Delivery = {
  id: string;
  user: User;
  email: string;
  current: string | null;
  next: string | null;
};
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const invalid = (reason: string) => new ControlPlaneError("VALIDATION_ERROR", "Cannot change the email address.", {
  details: [{ reason, message: "Check the email change request." }],
});
const expired = () => invalid("email_expired");
const unavailable = () => new ControlPlaneError("MAIL_RELAY_UNAVAILABLE", "Outgoing mail is unavailable.", { retryable: true });
const locked = () => new ControlPlaneError("ACCOUNT_LOCKED", "Too many attempts. Try again later.");
const inactive = () => new ControlPlaneError("UNAUTHENTICATED", "Sign in again.");

/** Check at both request and commit. The unique constraint also covers concurrent claims. */
export async function checkAddress(tx: DatabaseExecutor, user: User, email: string) {
  if (user.email === email) throw invalid("email_unchanged");
  // Older invitations stored the submitted casing.
  const [taken] = await tx.select({ id: users.id }).from(users)
    .where(sql`lower(${users.email}) = ${email} and ${users.id} <> ${user.id}`).limit(1);
  if (taken) throw invalid("email_taken");
}

/** Lock users before requests, sessions or reset links, in the same order as password recovery. */
export async function lockAccounts(tx: DatabaseExecutor, auth: Actor, id: string, proof?: User) {
  // Concurrent audits take KEY SHARE on the administrator through actor_id (#442).
  const rows = await tx.select().from(users).where(inArray(users.id, [auth.user.id, id])).orderBy(users.id).for("no key update");
  const actor = rows.find((u) => u.id === auth.user.id);
  const target = rows.find((u) => u.id === id);
  const [session] = await tx.select({ id: userSessions.id }).from(userSessions).where(and(
    eq(userSessions.userId, auth.user.id), eq(userSessions.id, auth.claims.jti),
    isNull(userSessions.revokedAt), gt(userSessions.expiresAt, new Date()),
  ));
  if (!actor || !session || actor.userStatus !== "active" || actor.mustChangePassword ||
      (proof && (proof.passwordHash !== actor.passwordHash || proof.totpCiphertextBase64 !== actor.totpCiphertextBase64 ||
        Boolean(proof.totpEnabledAt) !== Boolean(actor.totpEnabledAt)))) throw inactive();
  if (id !== actor.id && actor.platformRole !== "infrastructure_admin") {
    throw new ControlPlaneError("PERMISSION_DENIED", "Only a server administrator can edit another account.");
  }
  if (!target || (!target.platformRole && !(actor.id === id && auth.principal.globalRoles?.includes("hosting_admin")) &&
      !(await hasCurrentCustomer(tx, id)))) throw new ControlPlaneError("NOT_FOUND", "Account not found.");
  return target;
}

/** Replace the old proof with one request and keep only hashes of the links. */
export async function issueEmailLinks(tx: DatabaseExecutor, user: User, email: string,
  { needsApproval, needsCurrent, needsNew }: Pick<PendingEmailChangeDto, "needsApproval" | "needsCurrent" | "needsNew">,
  requestId?: string | null,
) {
  const now = new Date();
  for (const [bucketKey, maxHits] of [[`email-change:user:${user.id}`, 3], ["email-change:total", 20]] as const) {
    const limit = await recordAuthRateLimitHit(tx, { bucketKey, maxHits, windowMs: 3600_000, now });
    if (!limit.allowed) throw new ControlPlaneError("RATE_LIMITED", "Too many email change requests.");
  }
  const delivery = { id: randomUUID(), user, email, current: needsCurrent ? token() : null, next: needsNew ? token() : null };
  await tx.delete(emailChanges).where(or(eq(emailChanges.userId, user.id), lt(emailChanges.expiresAt, now)));
  const expiresAt = new Date(now.getTime() + EMAIL_CHANGE_EXPIRY_MINUTES * 60_000);
  if (requestId) {
    const [linked] = await tx.update(changeRequests).set({ expiresAt }).where(and(
      eq(changeRequests.id, requestId), eq(changeRequests.userId, user.id), eq(changeRequests.status, "verifying"),
      eq(changeRequests.value, email), gt(changeRequests.expiresAt, now),
    )).returning({ id: changeRequests.id });
    if (!linked) throw expired();
  }
  await tx.insert(emailChanges).values({
    id: delivery.id, userId: user.id, email, needsApproval,
    currentHash: delivery.current && hash(delivery.current), newHash: delivery.next && hash(delivery.next),
    expiresAt, requestId,
  });
  return delivery;
}

/** The account update trigger also discards any outstanding email change. */
export async function applyEmail(tx: DatabaseExecutor, req: FastifyRequest, user: User, email: string, actorId: string) {
  const now = new Date();
  try {
    await tx.update(users).set({ email, updatedAt: now }).where(eq(users.id, user.id));
  } catch (error) {
    if (isEmailTaken(error)) throw invalid("email_taken");
    throw error;
  }
  await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, user.id), isNull(userSessions.revokedAt)));
  await tx.update(passwordResetTokens).set({ usedAt: now }).where(and(
    eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt),
  ));
  await appendAuditEvent(tx, {
    actorId, actorType: "user", targetType: "user", targetId: user.id,
    action: actorId === user.id ? "account.email.change" : "admin.user.email.change",
    ipAddress: extractClientIp(req),
    details: { outcome: "succeeded", requestId: resolveRequestId(req), changedFields: ["email"] },
  });
}

@Injectable()
export class EmailChangeService {
  constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(MailRelayService) private readonly mail: MailRelayService,
  ) {}

  async pending(userId: string): Promise<PendingEmailChangeDto | null> {
    const [row] = await this.client.db.select().from(emailChanges).where(and(
      eq(emailChanges.userId, userId), gt(emailChanges.expiresAt, new Date()),
    ));
    return row ? {
      id: row.id, email: row.email, expiresAt: row.expiresAt.toISOString(), needsApproval: row.needsApproval,
      needsCurrent: !!row.currentHash, needsNew: !!row.newHash,
    } : null;
  }

  async request(auth: Actor, req: FastifyRequest, input: Proof & { email: string; confirmEmail?: string }, targetId?: string) {
    const id = targetId ?? auth.user.id;
    if (targetId === auth.user.id) throw new ControlPlaneError("PERMISSION_DENIED", "Use your own account settings.");
    const ready = await this.mail.panelMailReady();
    if (!targetId && !ready) throw unavailable();
    const action = targetId ? "admin.user.email.request" : "account.email.request";
    const proof = await this.verify(auth, req, input, action, id);
    const result = await this.client.db.transaction(async (tx) => {
      const user = await lockAccounts(tx, auth, id, proof);
      await checkAddress(tx, user, input.email);
      if (targetId && !user.platformRole) {
        if (input.confirmEmail !== input.email) throw invalid("email_mismatch");
        await applyEmail(tx, req, user, input.email, auth.user.id);
        await recordCorrection(tx, auth.user.id, "email", id, user.email, input.email);
        return { changed: user };
      }
      if (!user.platformRole && !(await standaloneOperator(tx, id))) throw requestDenied();
      if (user.userStatus !== "active") throw invalid("email_disabled");
      if (!ready) throw unavailable();
      const approval = targetId !== undefined;
      const delivery = await issueEmailLinks(tx, user, input.email, {
        needsApproval: approval, needsCurrent: !approval && !user.totpEnabledAt, needsNew: !approval,
      });
      await this.authz.recordAudit(auth, req, {
        action, targetType: "user", targetId: id,
      }, tx);
      return { delivery };
    });
    if (result.changed) void this.mail.notifyAccount(id, result.changed.email);
    else await this.deliver(result.delivery);
  }

  async reissue(auth: Actor, req: FastifyRequest, id: string, code?: string) {
    if (!(await this.mail.panelMailReady())) throw unavailable();
    const approve = code !== undefined;
    const proof = approve ? await this.verify(auth, req, { code }, "account.email.approve", auth.user.id) : undefined;
    const delivery = await this.client.db.transaction(async (tx) => {
      const user = await lockAccounts(tx, auth, auth.user.id, proof);
      const [row] = await tx.select().from(emailChanges).where(and(
        eq(emailChanges.userId, user.id), eq(emailChanges.id, id), gt(emailChanges.expiresAt, new Date()),
      )).for("update");
      if (!row || row.needsApproval !== approve || (approve && !user.platformRole)) throw expired();
      await checkAddress(tx, user, row.email);
      const mail = await issueEmailLinks(tx, user, row.email, {
        needsApproval: false, needsCurrent: !!row.currentHash, needsNew: approve || !!row.newHash,
      }, row.requestId);
      await this.authz.recordAudit(auth, req, {
        action: approve ? "account.email.approve" : "account.email.resend", targetType: "user", targetId: user.id,
      }, tx);
      return mail;
    });
    await this.deliver(delivery);
  }

  async cancel(auth: Actor, req: FastifyRequest, id: string) {
    await this.client.db.transaction(async (tx) => {
      await lockAccounts(tx, auth, auth.user.id);
      const [removed] = await tx.delete(emailChanges).where(and(
        eq(emailChanges.id, id), eq(emailChanges.userId, auth.user.id),
      )).returning({ requestId: emailChanges.requestId });
      if (!removed) throw expired();
      if (removed.requestId) {
        await tx.update(changeRequests).set({ status: "cancelled", closedAt: new Date() })
          .where(and(eq(changeRequests.id, removed.requestId), eq(changeRequests.status, "verifying")));
      }
      await this.authz.recordAudit(auth, req, { action: "account.email.cancel", targetType: "user", targetId: auth.user.id }, tx);
    });
  }

  async confirm(req: FastifyRequest, value: string) {
    const digest = hash(value);
    const matches = or(eq(emailChanges.newHash, digest), eq(emailChanges.currentHash, digest));
    const [candidate] = await this.client.db.select({ userId: emailChanges.userId }).from(emailChanges).where(matches);
    if (!candidate) throw expired();
    const previous = await this.client.db.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for("update");
      const [row] = await tx.select().from(emailChanges).where(and(
        eq(emailChanges.userId, candidate.userId), matches, gt(emailChanges.expiresAt, new Date()),
      )).for("update");
      if (!row || row.needsApproval || !user || user.userStatus !== "active" || user.mustChangePassword) throw expired();
      if (row.currentHash && row.newHash) {
        await tx.update(emailChanges).set(row.currentHash === digest ? { currentHash: null } : { newHash: null })
          .where(eq(emailChanges.id, row.id));
        return null;
      }
      await checkAddress(tx, user, row.email);
      if (!user.platformRole && !(await standaloneOperator(tx, user.id))) {
        if (!row.requestId || !(await hasCurrentCustomer(tx, user.id))) throw expired();
        const verifiedAt = new Date();
        const [request] = await tx.update(changeRequests).set({
          status: "pending", verifiedAt, expiresAt: reviewDeadline(verifiedAt),
        }).where(and(
          eq(changeRequests.id, row.requestId), eq(changeRequests.userId, user.id),
          eq(changeRequests.status, "verifying"), eq(changeRequests.previousValue, user.email),
          eq(changeRequests.value, row.email), gt(changeRequests.expiresAt, verifiedAt),
        )).returning({ id: changeRequests.id });
        if (!request) throw expired();
        await tx.delete(emailChanges).where(eq(emailChanges.id, row.id));
        await appendAuditEvent(tx, {
          actorId: user.id, targetType: "change_request", targetId: request.id, action: "account.change.verified",
          ipAddress: extractClientIp(req), details: { requestId: resolveRequestId(req) },
        });
        return "review";
      }
      if (row.requestId) throw expired();
      await applyEmail(tx, req, user, row.email, user.id);
      return user;
    });
    if (previous === "review") {
      void this.mail.notifyReviewers();
      return { completed: false, awaitingReview: true };
    }
    if (previous) await this.notifyPrevious(previous);
    return { completed: previous !== null };
  }

  /** Count guesses outside the change transaction so a refusal cannot undo the limits. */
  async verify(auth: Actor, req: FastifyRequest, proof: Proof, action: string, targetId: string) {
    const db = this.client.db;
    const [user] = await db.select().from(users).where(eq(users.id, auth.user.id));
    if (!user || user.userStatus !== "active") throw inactive();
    try {
      if (user.totpEnabledAt || user.platformRole) {
        if (!user.totpEnabledAt || !proof.code) throw new ControlPlaneError("TOTP_INVALID", "Enter a fresh code.");
        const reserved = await reserveTotpAttempt(db, user.id);
        if (!reserved) throw locked();
        const result = checkUserTotp(user, proof.code, Date.now(), this.config.secretsMasterKey);
        if (!result.ok || !(await saveTotpStep(db, user.id, result.step, rightCodeFields(reserved),
          eq(users.totpCiphertextBase64, user.totpCiphertextBase64 ?? "")))) {
          throw new ControlPlaneError("TOTP_INVALID", "Enter a fresh code.");
        }
      } else {
        await oneCheckPerAccount(user.email, async () => {
          assertPasswordGateOpen();
          if (!(await reservePasswordAttempt(db, user.id))) throw locked();
          if (!proof.password || !user.passwordHash || !(await verifyPassword(proof.password, user.passwordHash, true))) {
            throw new ControlPlaneError("INVALID_CREDENTIALS", "Incorrect password.");
          }
          await db.update(users).set({ failedLoginCount: 0 }).where(eq(users.id, user.id));
        });
      }
    } catch (error) {
      if (error instanceof ControlPlaneError) await this.authz.recordDeniedAudit(auth, req, {
        action, targetType: "user", targetId, organizationId: null, reason: error.code,
      });
      throw error;
    }
    return user;
  }

  /** No relay call while holding the account lock. A failed send retires only this issuance. */
  async deliver({ id, user, email, current, next }: Delivery) {
    const base = await this.mail.panelUrl().catch(() => null);
    const orgId = user.platformRole ? null : await this.mail.accountOrganization(user.id).catch(() => null);
    const locale = user.locale;
    const confirm = (to: string, value: string) => this.mail.sendPanelMail({
      kind: "email_confirmation", to, locale, link: `${base}/confirm-email#${value}`,
    }, orgId);
    const queued = base && (current || next
      ? (!current || await confirm(user.email, current) === "queued") && (!next || await confirm(email, next) === "queued")
      : await this.mail.sendPanelMail({ kind: "email_approval", to: user.email, locale, link: `${base}/account` }, orgId) === "queued");
    if (!queued) {
      await this.client.db.transaction(async (tx) => {
        const [failed] = await tx.delete(emailChanges).where(eq(emailChanges.id, id)).returning({ requestId: emailChanges.requestId });
        if (failed?.requestId) await tx.update(changeRequests).set({ status: "superseded", closedAt: new Date() })
          .where(and(eq(changeRequests.id, failed.requestId), eq(changeRequests.status, "verifying")));
      });
      throw unavailable();
    }
  }

  private async notifyPrevious(user: User) {
    const base = await this.mail.panelUrl().catch(() => null);
    const orgId = user.platformRole ? null : await this.mail.accountOrganization(user.id).catch(() => null);
    if (base) await this.mail.sendPanelMail({ kind: "email_changed", to: user.email, locale: user.locale, link: `${base}/login` }, orgId);
  }
}
