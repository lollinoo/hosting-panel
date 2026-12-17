import { Controller, Get, Inject, Param, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { AcmeBrokerService } from "../certificates/acme-broker.service.js";

/**
 * Public RFC 8555 ACME HTTP-01 challenge responder.
 * Requires no user session and serves strictly non-expired tokens stored in `acme_challenges`.
 */
@Controller(".well-known/acme-challenge")
export class AcmeChallengeController {
  public constructor(
    @Inject(AcmeBrokerService) private readonly acmeBroker: AcmeBrokerService,
  ) {}

  @Get(":token")
  public async getChallenge(
    @Param("token") token: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const keyAuthorization = await this.acmeBroker.resolveHttp01Challenge(token);
    if (keyAuthorization === null) {
      await reply.code(404).header("content-type", "text/plain").send("");
      return;
    }
    await reply.code(200).header("content-type", "text/plain").send(keyAuthorization);
  }
}
