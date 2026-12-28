import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import {
  AdminEmailChangeInputSchema,
  EmailChangeApprovalSchema,
  EmailChangeConfirmSchema,
  EmailChangeIdSchema,
  EmailChangeInputSchema,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireSelfEditor } from "./user-profile.js";
import { EmailChangeService } from "../auth/email-change.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";

@Controller("v1")
export class EmailChangeController {
  constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(EmailChangeService) private readonly changes: EmailChangeService,
  ) {}

  @Get("me/email-change")
  async pending(@Req() req: FastifyRequest) {
    const auth = await this.authz.authenticateRequest(req);
    return { data: await this.changes.pending(auth.user.id) };
  }

  @Post("me/email-change")
  @HttpCode(204)
  async request(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await requireSelfEditor(this.authz, req);
    await this.changes.request(auth, req, EmailChangeInputSchema.parse(raw));
  }

  @Post("admin/users/:userId/email-change")
  @HttpCode(204)
  async administer(@Req() req: FastifyRequest, @Param("userId") id: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, id);
    await this.changes.request(auth, req, AdminEmailChangeInputSchema.parse(raw), id);
  }

  @Post("me/email-change/approve")
  @HttpCode(204)
  async approve(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    const { id, code } = EmailChangeApprovalSchema.parse(raw);
    await this.changes.reissue(auth, req, id, code);
  }

  @Post("me/email-change/resend")
  @HttpCode(204)
  async resend(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    await this.changes.reissue(auth, req, EmailChangeIdSchema.parse(raw).id);
  }

  @Post("me/email-change/cancel")
  @HttpCode(204)
  async cancel(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    await this.changes.cancel(auth, req, EmailChangeIdSchema.parse(raw).id);
  }

  @Post("auth/email-change/confirm")
  @HttpCode(200)
  async confirm(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const { token } = EmailChangeConfirmSchema.parse(raw);
    return { data: await this.changes.confirm(req, token) };
  }
}
