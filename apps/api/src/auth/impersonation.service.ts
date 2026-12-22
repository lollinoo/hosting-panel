import { Inject, Injectable } from "@nestjs/common";
import {
  PLATFORM_OPS_ORG_ID,
  redactAuditDetails,
  type ImpersonationDto,
  type StartImpersonation,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  customerImpersonations as visits,
  eq,
  gt,
  hostingAdminScopes,
  isNotNull,
  isNull,
  lte,
  memberships,
  not,
  or,
  organizations,
  sql,
  users,
  userSessions,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { ControlPlaneError, extractClientIp, resolveRequestId } from "../common/control-plane.error.js";
import { ControlPlaneLeaderService, loopLeaseTtlMs, runWithLeaderIfEnabled } from "../runtime/control-plane-leader.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { reserveTotpAttempt, rightCodeFields } from "./attempt-limits.js";
import type { AuthenticatedRequestContext } from "./authz-context.service.js";
import { OidcService, type VerifiedJwtClaims } from "./oidc.service.js";
import { checkUserTotp, saveTotpStep } from "./totp-secret.js";

const SWEEP_MS = 60_000;
type Visit = typeof visits.$inferSelect;
type End = "close" | "expire" | "revoke";

function activeUser(now: Date) {
  return and(eq(users.userStatus, "active"), or(isNull(users.lockedUntil), lte(users.lockedUntil, now)));
}

/** A temporary password belongs to the customer and does not prevent setup by an operator. */
function customers(db: DatabaseExecutor, now: Date) {
  return db.select({
    userId: memberships.userId,
    membershipId: memberships.id,
    organizationId: memberships.organizationId,
    organizationName: sql<string>`${organizations.name}`.as("organization_name"),
    name: users.name,
    email: users.email,
  }).from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
    .leftJoin(hostingAdminScopes, eq(hostingAdminScopes.userId, users.id))
    .where(and(
      activeUser(now), isNull(users.platformRole), isNull(hostingAdminScopes.id),
      eq(memberships.status, "active"), isNull(organizations.deletedAt),
      not(eq(organizations.status, "archived")), not(eq(organizations.id, PLATFORM_OPS_ORG_ID)),
    )).as("customer");
}

function operators(db: DatabaseExecutor, now: Date, filter?: ReturnType<typeof and>) {
  return db.select({ id: userSessions.id, userId: userSessions.userId, expiresAt: userSessions.expiresAt })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(and(
      filter, activeUser(now), eq(users.platformRole, "infrastructure_admin"), eq(users.mustChangePassword, false),
      isNotNull(users.totpEnabledAt), isNull(userSessions.revokedAt), gt(userSessions.expiresAt, now),
    ));
}

/** Check both sessions and the exact membership at a single database snapshot. */
function lookup(db: DatabaseExecutor, now: Date, filter?: ReturnType<typeof and>) {
  const operator = operators(db, now).as("operator_session");
  const customer = customers(db, now);
  return db.select({
    visit: visits,
    operator: operator.id,
    session: userSessions.id,
    customer: { name: customer.name, email: customer.email, organizationName: customer.organizationName },
  }).from(visits)
    .leftJoin(operator, and(eq(operator.id, visits.operatorSessionId), eq(operator.userId, visits.operatorId)))
    .leftJoin(userSessions, and(
      eq(userSessions.id, visits.sessionId), eq(userSessions.userId, visits.userId),
      isNull(userSessions.revokedAt), gt(userSessions.expiresAt, now),
    ))
    .leftJoin(customer, and(
      eq(customer.userId, visits.userId), eq(customer.membershipId, visits.membershipId),
      eq(customer.organizationId, visits.organizationId),
    ))
    .where(filter);
}

async function audit(
  db: DatabaseExecutor,
  visit: Visit,
  event: "open" | End,
  req?: FastifyRequest,
  note?: string,
): Promise<void> {
  await appendAuditEvent(db, {
    actorId: visit.operatorId,
    actorType: "user",
    organizationId: visit.organizationId,
    action: `admin.impersonation.${event}`,
    targetType: "user",
    targetId: visit.userId,
    ipAddress: req ? extractClientIp(req) : null,
    userAgent: req?.headers["user-agent"],
    details: {
      outcome: "succeeded",
      impersonationId: visit.id,
      impersonatedUserId: visit.userId,
      reason: visit.reason,
      expiresAt: visit.expiresAt.toISOString(),
      ...(req && { requestId: resolveRequestId(req) }),
      ...(note && redactAuditDetails({ note: /(?:password|passwd|pwd|token|secret|api[_-]?key|totp|otp)["']?\s*[:=]/i.test(note) ? "[REDACTED]" : note })),
    },
  });
}

/** Only the process that freed this slot may revoke its token and record the end. */
async function end(tx: DatabaseExecutor, filter: ReturnType<typeof and>, event: End, req?: FastifyRequest): Promise<void> {
  if (!filter) return;
  const [visit] = await tx.delete(visits).where(filter).returning();
  if (!visit) return;
  await tx.update(userSessions).set({ revokedAt: new Date() })
    .where(and(eq(userSessions.id, visit.sessionId), isNull(userSessions.revokedAt)));
  await audit(tx, visit, visit.expiresAt <= new Date() ? "expire" : event, req);
}

type VisitRow = Awaited<ReturnType<typeof lookup>>[number];

async function live(db: DatabaseExecutor, row: VisitRow, now: Date) {
  const { visit, customer } = row;
  const expired = visit.expiresAt <= now;
  if (!expired && customer && row.operator && row.session) return customer;
  await db.transaction((tx) => end(tx, eq(visits.id, visit.id), expired ? "expire" : "revoke"));
  return null;
}

/** Never fall back to normal customer authorization when a delegated grant disappears. */
export async function readImpersonation(db: DatabaseClient["db"], claims: VerifiedJwtClaims) {
  const now = new Date();
  const id = claims.rawPayload["impersonationId"];
  if (typeof id === "string") {
    const [row] = await lookup(db, now, and(eq(visits.id, id), eq(visits.sessionId, claims.jti), eq(visits.userId, claims.subject)));
    if (row && await live(db, row, now)) {
      const { operatorId, userId, organizationId, membershipId } = row.visit;
      return { id, operatorId, userId, organizationId, membershipId };
    }
  }
  throw new ControlPlaneError("UNAUTHENTICATED", "This customer session has ended.");
}

@Injectable()
export class ImpersonationService {
  #timer?: NodeJS.Timeout;
  #running?: Promise<void>;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(ControlPlaneLeaderService) private readonly leader: ControlPlaneLeaderService,
  ) {}

  public async current(operatorId: string, db: DatabaseExecutor = this.client.db): Promise<ImpersonationDto | null> {
    const now = new Date();
    const [row] = await lookup(db, now, eq(visits.operatorId, operatorId));
    if (!row) return null;
    const customer = await live(db, row, now);
    const { id, userId, organizationId, expiresAt } = row.visit;
    return customer ? { id, userId, organizationId, ...customer, expiresAt: expiresAt.toISOString() } : null;
  }

  public async open(auth: AuthenticatedRequestContext, req: FastifyRequest, id: string, input: StartImpersonation) {
    const { userId, organizationId, reason, note, code } = input;
    const operatorId = auth.user.id;
    const operatorSessionId = auth.claims.jti;
    // Return denials so the counter and any lock survive the transaction.
    return this.client.db.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, operatorId)).for("no key update");
      if (!user?.totpEnabledAt) return new ControlPlaneError("ACCOUNT_SETUP_INCOMPLETE", "Set up two-factor authentication first.");
      const now = new Date();
      if (user.lockedUntil && user.lockedUntil > now) return new ControlPlaneError("ACCOUNT_LOCKED", "The administrator account is locked.");
      const parent = and(eq(userSessions.userId, operatorId), eq(userSessions.id, operatorSessionId));
      const [session] = await operators(tx, now, parent).for("no key update");
      if (!session) return new ControlPlaneError("UNAUTHENTICATED", "An active administrator session is required.");
      if (await this.current(operatorId, tx)) return new ControlPlaneError("RESOURCE_LOCKED", "End the current customer session first.");

      const eligible = customers(tx, now);
      const [customer] = await tx.select().from(eligible).where(and(eq(eligible.userId, userId), eq(eligible.organizationId, organizationId)));
      if (!customer) return new ControlPlaneError("NOT_FOUND", "No eligible customer membership found.");

      const reserved = await reserveTotpAttempt(tx, operatorId);
      if (!reserved) return new ControlPlaneError("ACCOUNT_LOCKED", "Too many wrong codes. Try again later.");
      const checked = checkUserTotp(user, code, Date.now(), this.config.secretsMasterKey);
      if (!checked.ok || !(await saveTotpStep(tx, operatorId, checked.step, rightCodeFields(reserved)))) {
        return new ControlPlaneError("TOTP_INVALID", "The code is wrong or was already used. Wait for the next code and try again.");
      }

      const token = await this.oidc.issueToken({
        subject: userId,
        impersonationId: id,
        email: customer.email,
        displayName: customer.name,
        expiresInSeconds: Math.min(3600, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000)),
        ip: extractClientIp(req),
      }, tx);
      const { membershipId, ...identity } = customer;
      const visit = { id, operatorId, operatorSessionId, sessionId: token.jti, userId, organizationId, membershipId, reason, expiresAt: new Date(token.expiresAt) };
      await tx.insert(visits).values(visit);
      await audit(tx, visit, "open", req, note?.replaceAll(code, "[REDACTED]"));
      return { accessToken: token.accessToken, visit: { id, ...identity, expiresAt: token.expiresAt } };
    });
  }

  public async close(operatorId: string, id: string, req: FastifyRequest): Promise<void> {
    await this.client.db.transaction((tx) => end(tx, and(eq(visits.operatorId, operatorId), eq(visits.id, id)), "close", req));
  }

  public async logout(auth: AuthenticatedRequestContext, req: FastifyRequest): Promise<void> {
    if (auth.impersonation) return this.close(auth.impersonation.operatorUserId, auth.impersonation.id, req);
    const jti = auth.claims.jti;
    await this.client.db.transaction(async (tx) => {
      await this.oidc.revokeSession(jti, tx);
      await end(tx, eq(visits.operatorSessionId, jti), "revoke", req);
    });
  }

  public async sweepOnce(now = new Date()): Promise<void> {
    for (const row of await lookup(this.client.db, now)) await live(this.client.db, row, now);
  }

  public startBackgroundLoop(): void {
    this.#timer = setInterval(() => {
      if (this.#running) return;
      this.#running = runWithLeaderIfEnabled(this.leader, "loop:impersonation", loopLeaseTtlMs(SWEEP_MS), () => this.sweepOnce())
        .catch(() => console.warn(JSON.stringify({ event: "impersonation_sweep_failed" })))
        .finally(() => { this.#running = undefined; });
    }, SWEEP_MS);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#running;
  }
}
