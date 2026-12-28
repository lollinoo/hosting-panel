import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { ChangeDecisionInputSchema, ChangeRequestInputSchema, ChangeRequestDtoSchema } from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { ChangeRequestsService } from "../auth/change-requests.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { raiseDeferredBodyError } from "../common/deferred-body-error.js";

@Controller("v1")
export class ChangeRequestsController {
  constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(ChangeRequestsService) private readonly requests: ChangeRequestsService,
  ) {}

  @Get("me/change-requests")
  async mine(@Req() req: FastifyRequest) {
    const auth = await this.authz.authenticateRequest(req);
    return { data: await this.requests.list(auth) };
  }

  @Post("me/change-requests")
  @HttpCode(204)
  async submit(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    raiseDeferredBodyError(req);
    await this.requests.submit(auth, req, ChangeRequestInputSchema.parse(raw));
  }

  @Post("me/change-requests/:id/cancel")
  @HttpCode(204)
  async cancel(@Req() req: FastifyRequest, @Param("id") id: string) {
    const auth = await this.authz.authenticateRequest(req);
    raiseDeferredBodyError(req);
    await this.requests.cancel(auth, req, ChangeRequestDtoSchema.shape.id.parse(id));
  }

  @Get("admin/change-requests")
  async queue(@Req() req: FastifyRequest) {
    await requireServerAdmin(this.authz, req, null, "change_request");
    return { data: await this.requests.list() };
  }

  @Get("admin/change-requests/count")
  async count(@Req() req: FastifyRequest) {
    await requireServerAdmin(this.authz, req, null, "change_request");
    return { data: { count: await this.requests.count() } };
  }

  @Post("admin/change-requests/:id/decision")
  @HttpCode(204)
  async decide(@Req() req: FastifyRequest, @Param("id") id: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, id, "change_request");
    await this.requests.decide(auth, req, ChangeRequestDtoSchema.shape.id.parse(id), ChangeDecisionInputSchema.parse(raw));
  }
}
