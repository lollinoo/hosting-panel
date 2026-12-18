import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";

const SAFE_SEGMENT = "[A-Za-z0-9._:-]{1,128}";
const TUNNEL_STREAM_PATTERN = new RegExp(`^/v1/internal/node-tunnel/${SAFE_SEGMENT}/stream$`);
const TUNNEL_REPLY_PATTERN = new RegExp(
  `^/v1/internal/node-tunnel/${SAFE_SEGMENT}/reply/${SAFE_SEGMENT}$`,
);
export const ACME_HTTP01_CHALLENGE_PATH_PATTERN =
  /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{16,128})$/;

function extractSafePathname(rawUrl: string | undefined): string | null {
  if (!rawUrl || rawUrl.includes("\0") || rawUrl.includes("\\")) {
    return null;
  }
  const qIndex = rawUrl.indexOf("?");
  const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  if (
    !pathname.startsWith("/") ||
    pathname.includes("//") ||
    pathname.includes("..") ||
    /%2e|%2f|%5c/i.test(pathname)
  ) {
    return null;
  }
  return pathname;
}

/**
 * Strict path+method allowlist for public ACME HTTP-01 challenge responses.
 * Permits only `GET /.well-known/acme-challenge/<token>` with a safe base64url token.
 */
export function isAllowedAcmeChallengeRequest(
  method: string | undefined,
  rawUrl: string | undefined,
): boolean {
  if (!method || method.toUpperCase() !== "GET") {
    return false;
  }
  const pathname = extractSafePathname(rawUrl);
  if (pathname === null) {
    return false;
  }
  return ACME_HTTP01_CHALLENGE_PATH_PATTERN.test(pathname);
}

/**
 * Strict path+method allowlist enforced on the Docker-bridge internal listener
 * (`HP_API_INTERNAL_BIND_ADDRESS`, ADR-0054). Even if Traefik or a local bridge peer
 * forwards another path to port 4000, all admin/customer/auth APIs remain unreachable.
 */
export function isAllowedNodeBridgeRequest(
  method: string | undefined,
  rawUrl: string | undefined,
): boolean {
  if (!method) {
    return false;
  }
  const pathname = extractSafePathname(rawUrl);
  if (pathname === null) {
    return false;
  }

  const upperMethod = method.toUpperCase();
  if (upperMethod === "POST" && pathname === "/v1/nodes/enroll") {
    return true;
  }
  if (upperMethod === "GET" && pathname === "/v1/nodes/bootstrap-script") {
    return true;
  }
  if (upperMethod === "GET" && TUNNEL_STREAM_PATTERN.test(pathname)) {
    return true;
  }
  if (upperMethod === "POST" && TUNNEL_REPLY_PATTERN.test(pathname)) {
    return true;
  }
  return isAllowedAcmeChallengeRequest(method, rawUrl);
}

export interface NodeBridgeListenerHandle {
  readonly server: Server;
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

async function startScopedListener(
  fastify: FastifyInstance,
  bindHost: string,
  port: number,
  isAllowed: (method: string | undefined, rawUrl: string | undefined) => boolean,
): Promise<NodeBridgeListenerHandle> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isAllowed(req.method, req.url)) {
      const payload = JSON.stringify({
        error: {
          code: "NOT_FOUND",
          message: "Not found",
        },
      });
      res.writeHead(404, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }
    fastify.routing(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr && typeof addr === "object" ? addr.port : port;
  const baseUrl = `http://${bindHost}:${String(boundPort)}`;

  return {
    server,
    baseUrl,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Starts a secondary HTTP listener bound strictly to the Docker bridge address
 * (e.g. `172.17.0.1:4000`) that only dispatches the 4 machine-to-machine node routes
 * and ACME HTTP-01 challenge reads into Fastify, returning 404 for every other route.
 */
export async function startNodeBridgeListener(
  fastify: FastifyInstance,
  bindHost: string,
  port: number,
): Promise<NodeBridgeListenerHandle> {
  return startScopedListener(fastify, bindHost, port, isAllowedNodeBridgeRequest);
}

/**
 * Starts a secondary HTTP listener bound strictly to `bindHost:port` (e.g. WireGuard hub IP)
 * that dispatches only `GET /.well-known/acme-challenge/<token>` into Fastify and returns 404
 * for every other route, keeping node enrollment, internal tunnels, and admin APIs unreachable.
 */
export async function startAcmeChallengeListener(
  fastify: FastifyInstance,
  bindHost: string,
  port: number,
): Promise<NodeBridgeListenerHandle> {
  return startScopedListener(fastify, bindHost, port, isAllowedAcmeChallengeRequest);
}
