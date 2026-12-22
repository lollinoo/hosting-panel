import { randomUUID } from "node:crypto";
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Req } from "@nestjs/common";
import { ImpersonationDtoSchema, StartImpersonationSchema, type ImpersonationDto } from "@hosting-panel/contracts";
import { eq, organizations, type DatabaseClient } from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { ImpersonationService } from "../auth/impersonation.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

// Even an invalid code can identify the intended customer. Never copy a raw field into the audit.
const Attempt = z.object({
  userId: StartImpersonationSchema.shape.userId,
  organizationId: StartImpersonationSchema.shape.organizationId,
  reason: StartImpersonationSchema.shape.reason.optional(),
});

@Controller("v1/admin/impersonation")
export class AdminImpersonationController {
  public constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(ImpersonationService) private readonly service: ImpersonationService,
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
  ) {}

  @Get()
  public async current(@Req() req: FastifyRequest): Promise<{ data: ImpersonationDto | null }> {
    const auth = await requireServerAdmin(this.authz, req, null, "impersonation");
    return { data: await this.service.current(auth.user.id) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async open(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<{ data: { accessToken: string; visit: ImpersonationDto } }> {
    const auth = await requireServerAdmin(this.authz, req, null, "impersonation");
    const id = `imp_${randomUUID().replace(/-/g, "")}`;
    const parsed = StartImpersonationSchema.safeParse(raw);
    const result = parsed.success ? await this.service.open(auth, req, id, parsed.data)
      : new ControlPlaneError("VALIDATION_ERROR", "Select a customer membership, a reason and a fresh six-digit code.");
    if (result instanceof ControlPlaneError) {
      const input = Attempt.safeParse(raw).data;
      // Only a known organization can be referenced by an audit row.
      const [org] = input ? await this.client.db.select({ id: organizations.id }).from(organizations)
        .where(eq(organizations.id, input.organizationId)) : [];
      await this.authz.recordDeniedAudit(auth, req, {
        action: "admin.impersonation.denied",
        organizationId: org?.id ?? null,
        targetType: "user",
        targetId: input?.userId ?? null,
        reason: result.code,
        details: { impersonationId: id, impersonatedUserId: input?.userId, reason: input?.reason, denial: result.code },
      });
      throw result;
    }
    return { data: result };
  }

  @Delete(":id")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async close(@Req() req: FastifyRequest, @Param("id") id: string): Promise<void> {
    const auth = await requireServerAdmin(this.authz, req, null, "impersonation");
    if (ImpersonationDtoSchema.shape.id.safeParse(id).success) await this.service.close(auth.user.id, id, req);
  }
}
