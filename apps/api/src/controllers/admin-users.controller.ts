import { randomUUID } from "node:crypto";
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import {
  CreateAdministratorInputSchema,
  CreateCustomerAccountInputSchema,
  DeleteCustomerInputSchema,
  PLATFORM_OPS_ORG_ID,
  UpdateOrganizationAppStackLimitInputSchema,
  UpdateOrganizationResourceLimitsInputSchema,
  UpdateOrganizationSiteLimitInputSchema,
  type AdminUserDto,
  type CreateAdministratorResultDto,
  type ErrorCode,
  type OrganizationAppStackLimitDto,
  type OrganizationResourceLimitsDto,
  type OrganizationSiteLimitDto,
} from "@hosting-panel/contracts";
import {
  allocateHostTransactional,
  and,
  asc,
  changeRequests,
  eq,
  hosts,
  hostingAdminScopes,
  isNull,
  membershipRoles,
  memberships,
  organizations,
  passwordResetTokens,
  updateOrganizationAppStackLimitTransactional,
  updateOrganizationResourceLimitsTransactional,
  updateOrganizationSiteLimitTransactional,
  userSessions,
  users,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { OidcService } from "../auth/oidc.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { generateTemporaryPassword, hashPassword } from "../auth/password.js";
import { insertServerAdmin, resetUserPassword, resetUserTotp } from "../cli/accounts.js";
import { ControlPlaneError, requireIdempotencyKey } from "../common/control-plane.error.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { BrandingDomainsService } from "../branding/branding-domains.js";
import { removeCustomerTransactional } from "./customer-removal.js";
import { MailRelayService } from "../mail/mail-relay.service.js";
import { renameOrganization, updateUserProfile } from "./user-profile.js";

const CUSTOMER_OWNER_ROLE_ID = "role_customer_owner";
// An administrator's password and second-factor key are reset only from the CLI: the refusal of a used address is the way to the commands when the answer of a create was lost (it carried both).
const ADMIN_EXISTS =
  "A user with this email already exists. If its temporary password or second-factor key was lost, reset it from the server command line: hp-accounts reset-password or hp-accounts reset-totp.";
const CUSTOMER_EMAIL_EXISTS = "A user with this email already exists.";
const StatusBody = z.object({ status: z.enum(["active", "disabled"]) });

const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

const toDto = (u: typeof users.$inferSelect, organizationId?: string | null): AdminUserDto => ({
  id: u.id,
  email: u.email,
  name: u.name,
  locale: u.locale,
  role: u.platformRole === "infrastructure_admin" ? "server_admin" : "customer",
  status: u.userStatus === "disabled" ? "disabled" : "active",
  totpEnabled: u.totpEnabledAt != null,
  mustChangePassword: u.mustChangePassword,
  lockedUntil: u.lockedUntil ? u.lockedUntil.toISOString() : null,
  createdAt: u.createdAt.toISOString(),
  // Only the list knows it: the answer of a status change leaves it out.
  ...(organizationId === undefined ? {} : { organizationId }),
});

/**
 * The account that already holds the address of a new customer's owner: null when the address is free, the id of the row
 * (locked until the transaction ends) when it is a person of a removed customer, whom the new customer takes over. That
 * person is disabled, holds no server-administrator role and belongs to no customer that is still live. Any other holder
 * of the address (an active person, a disabled member of a live customer, any administrator) refuses it.
 */
async function lockReusableAccount(tx: DatabaseExecutor, email: string): Promise<string | null> {
  const [holder] = await tx
    .select({ id: users.id, userStatus: users.userStatus, platformRole: users.platformRole })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
    .for("update");
  if (!holder) return null;
  if (holder.userStatus !== "disabled" || holder.platformRole !== null) throw new ControlPlaneError("VALIDATION_ERROR", CUSTOMER_EMAIL_EXISTS);
  // Read after the lock: a membership added to this row by an invitation that committed first is seen.
  const [live] = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
    .where(and(eq(memberships.userId, holder.id), isNull(organizations.deletedAt)))
    .limit(1);
  if (live) throw new ControlPlaneError("VALIDATION_ERROR", CUSTOMER_EMAIL_EXISTS);
  return holder.id;
}

/** Nothing of the removed customer comes back with the row: the new password, no second factor, no lock, no session, no reset link. */
async function resetReusedAccount(
  tx: DatabaseExecutor,
  id: string,
  fields: { name: string; passwordHash: string },
): Promise<void> {
  const now = new Date();
  // Reusing a user id must not transfer the former customer's private history.
  await tx.update(changeRequests).set({ detached: true }).where(eq(changeRequests.userId, id));
  await tx
    .update(users)
    .set({
      userStatus: "active",
      name: fields.name,
      passwordHash: fields.passwordHash,
      mustChangePassword: true,
      totpCiphertextBase64: null,
      totpIvBase64: null,
      totpAuthTagBase64: null,
      totpEnabledAt: null,
      totpLastStep: null,
      totpFailedCount: 0,
      failedLoginCount: 0,
      lockedUntil: null,
      updatedAt: now,
    })
    .where(eq(users.id, id));
  await tx.update(userSessions).set({ revokedAt: now }).where(and(eq(userSessions.userId, id), isNull(userSessions.revokedAt)));
  // A link asked for before the removal would otherwise work for the new owner (the account is active again).
  await tx.update(passwordResetTokens).set({ usedAt: now }).where(and(eq(passwordResetTokens.userId, id), isNull(passwordResetTokens.usedAt)));
}

@Controller("v1/admin")
export class AdminUsersController {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(MailRelayService) private readonly mail: MailRelayService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(BrandingDomainsService) private readonly brandingDomains: BrandingDomainsService,
    @Inject(APP_FEATURE_GATE_TOKEN) private readonly gate: AppFeatureGate,
  ) {}

  #guard(req: FastifyRequest, targetId: string | null) {
    return requireServerAdmin(this.authz, req, targetId);
  }

  async #findUser(userId: string) {
    const [user] = await this.dbClient.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new ControlPlaneError("NOT_FOUND", "User not found.");
    return user;
  }

  @Get("users")
  public async listUsers(@Req() req: FastifyRequest): Promise<{ data: AdminUserDto[] }> {
    await this.#guard(req, null);
    const rows = await this.dbClient.db.select().from(users).orderBy(asc(users.createdAt));
    // The customer a person belongs to: null for a server administrator and for a person whose customer was removed.
    const held = await this.dbClient.db
      .select({ userId: memberships.userId, organizationId: memberships.organizationId, organizationName: organizations.name, membershipStatus: memberships.status, organizationStatus: organizations.status })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(isNull(organizations.deletedAt))
      .orderBy(asc(memberships.createdAt));
    const customerOf = new Map<string, string>();
    const operators = new Set((await this.dbClient.db.select({ id: hostingAdminScopes.userId }).from(hostingAdminScopes)).map((r) => r.id));
    const associated = new Map<string, NonNullable<AdminUserDto["organizations"]>>();
    const choices = new Map<string, NonNullable<AdminUserDto["memberships"]>>();
    for (const m of held) {
      if (m.organizationId === PLATFORM_OPS_ORG_ID) continue;
      if (!customerOf.has(m.userId)) customerOf.set(m.userId, m.organizationId);
      const accounts = associated.get(m.userId) ?? [];
      accounts.push({ organizationId: m.organizationId, organizationName: m.organizationName, active: m.organizationStatus === "active" });
      associated.set(m.userId, accounts);
      if (operators.has(m.userId) || m.membershipStatus !== "active" || m.organizationStatus === "archived") continue;
      const list = choices.get(m.userId) ?? [];
      list.push({ organizationId: m.organizationId, organizationName: m.organizationName });
      choices.set(m.userId, list);
    }
    return {
      data: rows.map((u) => u.platformRole === "infrastructure_admin" ? toDto(u, null) : {
        ...toDto(u, customerOf.get(u.id) ?? null),
        memberships: choices.get(u.id) ?? [],
        organizations: associated.get(u.id) ?? [],
      }),
    };
  }

  @Post("customer-account")
  @HttpCode(HttpStatus.CREATED)
  public async createCustomerAccount(
    @Req() req: FastifyRequest,
    @Body() raw: unknown,
  ): Promise<{ data: { organizationId: string; userId: string; temporaryPassword: string } }> {
    const auth = await this.#guard(req, null);
    const body = CreateCustomerAccountInputSchema.parse(raw ?? {});
    const db = this.dbClient.db;

    const [host] = await db.select().from(hosts).limit(1);
    if (!host) throw new ControlPlaneError("NOT_FOUND", "Installation has not been set up.");

    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    const organizationId = `org_${randomUUID()}`;
    const userId = `usr_${randomUUID()}`;
    const membershipId = `mem_${randomUUID()}`;
    // Random suffix keeps the unique slug clear of the internal platform-ops org.
    const slug = `${body.organizationName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "customer"}-${randomUUID().slice(0, 6)}`;

    // The id of the account that owns the new customer: the removed customer's person it takes over, else the new user.
    let accountId: string;
    try {
      accountId = await db.transaction(async (tx) => {
        const reused = await lockReusableAccount(tx, body.ownerEmail);
        await tx.insert(organizations).values({
          id: organizationId,
          platformInstallationId: host.platformInstallationId,
          name: body.organizationName,
          slug,
        });
        // Nested call becomes a savepoint; the dedicated admission is the one-customer rule.
        await allocateHostTransactional(tx as unknown as HostingPanelDatabase, {
          hostId: host.id,
          organizationId,
          hostingMode: "dedicated",
          actorId: auth.user.id,
        });
        if (reused === null) {
          await tx.insert(users).values({
            id: userId,
            email: body.ownerEmail,
            name: body.ownerName,
            passwordHash,
            mustChangePassword: true,
          });
        } else {
          await resetReusedAccount(tx, reused, { name: body.ownerName, passwordHash });
        }
        await tx.insert(memberships).values({ id: membershipId, organizationId, userId: reused ?? userId });
        await tx.insert(membershipRoles).values({
          id: `mrl_${randomUUID()}`,
          membershipId,
          roleId: CUSTOMER_OWNER_ROLE_ID,
        });
        // In the transaction: a take-over whose row cannot be written is not made (ADR-0027 2.1).
        await this.authz.recordAudit(
          auth,
          req,
          {
            organizationId,
            action: "admin.customer_account.create",
            targetType: "user",
            targetId: reused ?? userId,
            // Never a secret: only that the person's account was taken over and not made.
            details: { ownerEmail: body.ownerEmail, ...(reused === null ? {} : { reusedAccount: true }) },
          },
          tx,
        );
        return reused ?? userId;
      });
    } catch (err) {
      const code = (err as { code?: ErrorCode }).code;
      if (err instanceof ControlPlaneError || typeof code !== "string" || !/^[A-Z_]+$/.test(code)) throw err;
      throw new ControlPlaneError(code, (err as Error).message);
    }

    return { data: { organizationId, userId: accountId, temporaryPassword } };
  }

  /**
   * Removes a customer: its way in, its quota and its server slot go, in one transaction with the audit row; the row of the
   * organization stays, marked, with the audit log. Refused while it owns a site, an application, a certificate or has an
   * open operation. A dedicated route is withdrawn after commit.
   */
  @Delete("customer-account/:organizationId")
  public async removeCustomerAccount(
    @Req() req: FastifyRequest,
    @Param("organizationId") organizationId: string,
    @Body() raw: unknown,
  ): Promise<{ data: { organizationId: string } }> {
    const auth = await requireServerAdmin(this.authz, req, organizationId, "organization");
    requireIdempotencyKey(headersOf(req));
    const { confirmName } = DeleteCustomerInputSchema.parse(raw ?? {});
    const removedDomain = await this.dbClient.db.transaction(async (tx) => {
      const removed = await removeCustomerTransactional(tx as unknown as HostingPanelDatabase, { organizationId, confirmName });
      await this.authz.recordAudit(
        auth,
        req,
        {
          organizationId,
          action: "admin.customer.delete",
          targetType: "organization",
          targetId: organizationId,
          details: {
            organizationName: removed.organizationName,
            removedMembers: removed.memberUserIds.length,
            disabledUsers: removed.disabledUserIds.length,
          },
        },
        tx,
      );
      return removed.removedDomain;
    });
    if (removedDomain) this.brandingDomains.withdraw();
    return { data: { organizationId } };
  }

  @Patch("organizations/:orgId/name")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async renameOrganization(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() raw: unknown,
  ): Promise<void> {
    const auth = await requireServerAdmin(this.authz, req, orgId, "organization");
    if (await renameOrganization(this.dbClient.db, this.authz, auth, req, orgId, raw)) void this.mail.notifyOwners(orgId);
  }

  @Patch("organizations/:orgId/site-limit")
  public async updateSiteLimit(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() raw: unknown,
  ): Promise<{ data: OrganizationSiteLimitDto }> {
    const auth = await requireServerAdmin(this.authz, req, orgId, "organization");
    const { maxSites } = UpdateOrganizationSiteLimitInputSchema.parse(raw ?? {});
    if (orgId === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    const changed = await this.dbClient.db.transaction(async (tx) => {
      const result = await updateOrganizationSiteLimitTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgId,
        maxSites,
      });
      if (!result) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
      await this.authz.recordAudit(
        auth,
        req,
        {
          organizationId: orgId,
          action: "admin.customer.site_limit",
          targetType: "organization",
          targetId: orgId,
          details: { from: result.previousMaxSites, to: result.maxSites },
        },
        tx,
      );
      return result;
    });
    return { data: { organizationId: orgId, maxSites: changed.maxSites, usedSites: changed.usedSites } };
  }

  @Patch("organizations/:orgId/app-stack-limit")
  public async updateAppStackLimit(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() raw: unknown,
  ): Promise<{ data: OrganizationAppStackLimitDto }> {
    const auth = await requireServerAdmin(this.authz, req, orgId, "organization");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const { maxAppStacks } = UpdateOrganizationAppStackLimitInputSchema.parse(raw ?? {});
    if (orgId === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    const changed = await this.dbClient.db.transaction(async (tx) => {
      const result = await updateOrganizationAppStackLimitTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgId,
        maxAppStacks,
      });
      if (!result) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
      await this.authz.recordAudit(
        auth,
        req,
        {
          organizationId: orgId,
          action: "admin.customer.app_stack_limit",
          targetType: "organization",
          targetId: orgId,
          details: { from: result.previousMaxAppStacks, to: result.maxAppStacks },
        },
        tx,
      );
      return result;
    });
    return {
      data: { organizationId: orgId, maxAppStacks: changed.maxAppStacks, usedAppStacks: changed.usedAppStacks },
    };
  }

  /**
   * Sets the processor and memory maxima of the customer's quota row; a maximum below the use refuses only new charges.
   * Not behind the application feature check: the quota reservation route and the customer's quota read them too.
   */
  @Patch("organizations/:orgId/resource-limits")
  public async updateResourceLimits(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() raw: unknown,
  ): Promise<{ data: OrganizationResourceLimitsDto }> {
    const auth = await requireServerAdmin(this.authz, req, orgId, "organization");
    const { maxCpuMilli, maxMemoryBytes } = UpdateOrganizationResourceLimitsInputSchema.parse(raw ?? {});
    if (orgId === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    const changed = await this.dbClient.db.transaction(async (tx) => {
      const result = await updateOrganizationResourceLimitsTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgId,
        maxCpuMilli,
        maxMemoryBytes,
      });
      if (!result) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
      await this.authz.recordAudit(
        auth,
        req,
        {
          organizationId: orgId,
          action: "admin.customer.resource_limits",
          targetType: "organization",
          targetId: orgId,
          details: {
            from: { maxCpuMilli: result.previousMaxCpuMilli, maxMemoryBytes: result.previousMaxMemoryBytes },
            to: { maxCpuMilli: result.maxCpuMilli, maxMemoryBytes: result.maxMemoryBytes },
          },
        },
        tx,
      );
      return result;
    });
    return {
      data: {
        organizationId: orgId,
        maxCpuMilli: changed.maxCpuMilli,
        maxMemoryBytes: changed.maxMemoryBytes,
        usedCpuMilli: changed.usedCpuMilli,
        usedMemoryBytes: changed.usedMemoryBytes,
      },
    };
  }

  @Post("administrators")
  @HttpCode(HttpStatus.CREATED)
  public async createAdministrator(
    @Req() req: FastifyRequest,
    @Body() raw: unknown,
  ): Promise<{ data: CreateAdministratorResultDto }> {
    const auth = await this.#guard(req, null);
    const { email, name } = CreateAdministratorInputSchema.parse(raw ?? {});
    const temporaryPassword = generateTemporaryPassword();
    // The account and its audit row stand or fall together.
    const created = await this.dbClient.db.transaction(async (tx) => {
      const account = await insertServerAdmin(
        tx,
        this.config.secretsMasterKey,
        { email, name, password: temporaryPassword, mustChangePassword: true },
        ADMIN_EXISTS,
      );
      await this.authz.recordAudit(
        auth,
        req,
        { action: "admin.administrator.create", targetType: "user", targetId: account.userId, details: { email } },
        tx,
      );
      return account;
    });
    return { data: { ...created, email, temporaryPassword } };
  }

  @Post("users/:userId/reset-password")
  @HttpCode(HttpStatus.OK)
  public async resetPassword(
    @Req() req: FastifyRequest,
    @Param("userId") userId: string,
  ): Promise<{ data: { temporaryPassword: string } }> {
    const auth = await this.#guard(req, userId);
    const user = await this.#findUser(userId);
    if (user.platformRole === "infrastructure_admin") {
      throw new ControlPlaneError("PERMISSION_DENIED", "Server admin passwords can only be reset from the CLI.");
    }
    // The new password, the end of the sessions and both audit rows (the helper's and the administrator's) stand or fall together.
    const { temporaryPassword } = await this.dbClient.db.transaction(async (tx) => {
      const reset = await resetUserPassword(tx, { userId });
      await this.authz.recordAudit(auth, req, { action: "admin.user.reset_password", targetType: "user", targetId: userId }, tx);
      return reset;
    });
    return { data: { temporaryPassword } };
  }

  @Post("users/:userId/reset-totp")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async resetTotp(@Req() req: FastifyRequest, @Param("userId") userId: string): Promise<void> {
    const auth = await this.#guard(req, userId);
    const user = await this.#findUser(userId);
    if (user.platformRole === "infrastructure_admin") {
      throw new ControlPlaneError("PERMISSION_DENIED", "Server admin TOTP can only be reset from the CLI.");
    }
    await this.dbClient.db.transaction(async (tx) => {
      await resetUserTotp(tx, this.config.secretsMasterKey, { userId });
      await this.authz.recordAudit(auth, req, { action: "admin.user.reset_totp", targetType: "user", targetId: userId }, tx);
    });
  }

  @Patch("users/:userId/profile")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async updateUserProfile(
    @Req() req: FastifyRequest,
    @Param("userId") userId: string,
    @Body() raw: unknown,
  ): Promise<void> {
    const auth = await this.#guard(req, userId);
    if (await updateUserProfile(this.dbClient.db, this.authz, auth, req, raw, userId)) void this.mail.notifyAccount(userId);
  }

  @Patch("users/:userId")
  public async updateStatus(
    @Req() req: FastifyRequest,
    @Param("userId") userId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AdminUserDto }> {
    const auth = await this.#guard(req, userId);
    const { status } = StatusBody.parse(raw ?? {});
    if (status === "disabled" && userId === auth.user.id) {
      throw new ControlPlaneError("PERMISSION_DENIED", "You cannot disable your own account.");
    }
    await this.#findUser(userId);
    const updated = await this.dbClient.db.transaction(async (tx) => {
      // Fixed lock order: two admins disabling each other serialize here and the second sees the first.
      // NO KEY UPDATE, not UPDATE: the audit row of a removal, a takeover or a reset takes KEY SHARE on its acting
      // administrator's row through actor_id, after it holds the person's row; UPDATE would deadlock with it (#442).
      const admins = await tx
        .select({ id: users.id, userStatus: users.userStatus })
        .from(users)
        .where(eq(users.platformRole, "infrastructure_admin"))
        .orderBy(asc(users.id))
        .for("no key update");
      if (
        status === "disabled" &&
        admins.some((a) => a.id === userId) &&
        !admins.some((a) => a.id !== userId && a.userStatus === "active")
      ) {
        throw new ControlPlaneError("LAST_ADMINISTRATOR_PROTECTED", "At least one active server administrator must remain.");
      }
      const [row] = await tx
        .update(users)
        .set({ userStatus: status, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      return row;
    });
    if (status === "disabled") await this.oidc.revokeAllSessionsForUser(userId);
    await this.authz.recordAudit(auth, req, {
      action: "admin.user.status",
      targetType: "user",
      targetId: userId,
      details: { status },
    });
    return { data: toDto(updated!) };
  }
}
