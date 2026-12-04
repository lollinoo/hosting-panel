import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Put, Req } from "@nestjs/common";
import {
  RegistryLoginCreateInputSchema,
  RegistryLoginReplaceInputSchema,
  RegistryLoginTestInputSchema,
  type RegistryLoginDto,
  type RegistryLoginRemovedDto,
  type RegistryLoginTestResultDto,
  type RegistryLoginsDto,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { RegistryLoginsService, type RegistryLoginActor } from "../app-stacks/registry-logins.service.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { requireIdempotencyKey } from "../common/control-plane.error.js";

const TARGET = "registry_login";
const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

/**
 * Server administrator routes for registry logins (ADR-0036 §8.12): the credentials the executor presents to a registry
 * that asks for a login, one per registry host. `requireServerAdmin` runs first, then the application feature check
 * (no image is pulled on a server without applications), both before the key and before any body is parsed, so a
 * customer sending a malformed body still gets 403. The token is write-only: no route answers it, no schema echoes it
 * and no audit row holds it. Each write is audited in its own transaction with the id and the host only.
 */
@Controller("v1/admin/registry-logins")
export class AdminRegistryLoginsController {
  public constructor(
    @Inject(RegistryLoginsService) private readonly logins: RegistryLoginsService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(APP_FEATURE_GATE_TOKEN) private readonly gate: AppFeatureGate,
  ) {}

  @Get()
  public async list(@Req() req: FastifyRequest): Promise<{ data: RegistryLoginsDto }> {
    await requireServerAdmin(this.authz, req, null, TARGET);
    requireAppFeature(this.gate, "applicationTemplatesAvailable");
    return { data: await this.logins.list() };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async add(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<{ data: RegistryLoginDto }> {
    const actor = await this.#writer(req, null);
    return { data: await this.logins.add(RegistryLoginCreateInputSchema.parse(raw ?? {}), actor) };
  }

  /** Replaces the username and the token of the login; its host never changes. */
  @Put(":loginId")
  public async replace(
    @Req() req: FastifyRequest,
    @Param("loginId") loginId: string,
    @Body() raw: unknown,
  ): Promise<{ data: RegistryLoginDto }> {
    const actor = await this.#writer(req, loginId);
    return { data: await this.logins.replace(loginId, RegistryLoginReplaceInputSchema.parse(raw ?? {}), actor) };
  }

  /** Removes the login even when published templates still name its host; the answer says how many versions that is. */
  @Delete(":loginId")
  public async remove(@Req() req: FastifyRequest, @Param("loginId") loginId: string): Promise<{ data: RegistryLoginRemovedDto }> {
    const actor = await this.#writer(req, loginId);
    return { data: await this.logins.remove(loginId, actor) };
  }

  /** One digest lookup of an image of the login's host, under that login. Nothing is pulled. */
  @Post(":loginId/test")
  @HttpCode(HttpStatus.OK)
  public async test(
    @Req() req: FastifyRequest,
    @Param("loginId") loginId: string,
    @Body() raw: unknown,
  ): Promise<{ data: RegistryLoginTestResultDto }> {
    const actor = await this.#writer(req, loginId);
    return { data: await this.logins.test(loginId, RegistryLoginTestInputSchema.parse(raw ?? {}), actor) };
  }

  async #writer(req: FastifyRequest, loginId: string | null): Promise<RegistryLoginActor> {
    const auth = await requireServerAdmin(this.authz, req, loginId, TARGET);
    requireAppFeature(this.gate, "applicationTemplatesAvailable");
    requireIdempotencyKey(headersOf(req));
    return {
      userId: auth.user.id,
      audit: (tx, event) => this.authz.recordAudit(auth, req, { organizationId: null, ...event }, tx),
    };
  }
}
