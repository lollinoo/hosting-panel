import type { FastifyRequest } from "fastify";

const RAW_JSON_BODY = new WeakMap<FastifyRequest, string>();

export function setRawJsonBody(req: FastifyRequest, raw: string): void {
  RAW_JSON_BODY.set(req, raw);
}

export function getRawJsonBody(req: FastifyRequest): string | undefined {
  return RAW_JSON_BODY.get(req);
}
