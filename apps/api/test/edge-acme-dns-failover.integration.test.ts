import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AcmeIssueResultDtoSchema,
  DnsFailoverRecordDtoSchema,
  EdgeDnsFailoverStatusDtoSchema,
  EdgeDnsVerifyResultDtoSchema,
  EdgeTlsFleetStatusDtoSchema,
  IpcNonceReplayCache,
  ManualDnsResultSchema,
  ManualTlsIpcRequestSchema,
  NodeTunnelRpcRequestFrameSchema,
  findForbiddenPublicDtoKeys,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  verifyIpcRequest,
  type AcmeIssueResultDto,
  type DnsFailoverRecordDto,
  type EdgeDnsFailoverStatusDto,
  type EdgeDnsVerifyResultDto,
  type EdgeTlsFleetStatusDto,
  type IpcSigningKey,
  type NodeEnrollmentCreatedDto,
  type NodeTunnelRpcRequestFrame,
  type NodeTunnelRpcResponseFrame,
} from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  acmeAccounts,
  acmeChallenges,
  appStackComponents,
  appStackDomains,
  appStacks,
  appTemplateVersions,
  appTemplates,
  auditEvents,
  createDatabaseClient,
  decryptAcmeAccountKey,
  dnsFailoverRecords,
  domains as domainsTable,
  edgeTlsPublishState,
  eq,
  hostAllocations,
  hosts,
  manualDnsOrders,
  not,
  putAcmeChallenge,
  readTlsVersionKey,
  sites,
  tlsCertificateVersions,
  tlsCertificates,
  upsertDnsProviderSettings,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcmeBrokerService,
  assertSafeAcmeUrl,
  buildEcP256CsrDer,
  computeJwkThumbprint,
  derEcdsaToP1363,
} from "../src/certificates/acme-broker.service.js";
import { TlsCertificateValidator } from "../src/certificates/tls-certificate-validator.js";
import { TlsPublishService } from "../src/certificates/tls-publish.service.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import {
  EdgeDnsFailoverService,
  evaluateEdgeFailoverPlan,
  renderAuthoritativeZoneFile,
  type DnsRecordSyncPort,
} from "../src/dns/edge-dns-failover.service.js";
import { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { issueCert, issuePki } from "./fixtures/tls-certgen.js";

const MASTER_KEY = Buffer.alloc(32, 11);
const SAMPLE_WG_PUB_EDGE_2 = Buffer.alloc(32, 22).toString("base64");
const PEM_LEAK = /BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY|BEGIN CERTIFICATE/;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// -- Minimal ASN.1 DER reader for verifying CSRs in the mock RFC 8555 ACME server -----------------------------------

interface DerNode {
  readonly tag: number;
  readonly raw: Buffer;
  readonly content: Buffer;
  readonly children: DerNode[];
}

function readDerNode(buf: Buffer, offset = 0): { node: DerNode; nextOffset: number } {
  const tag = buf[offset]!;
  let pos = offset + 1;
  const firstLen = buf[pos++]!;
  let len: number;
  if ((firstLen & 0x80) === 0) {
    len = firstLen;
  } else {
    const count = firstLen & 0x7f;
    len = 0;
    for (let i = 0; i < count; i += 1) {
      len = (len << 8) | buf[pos++]!;
    }
  }
  const content = buf.subarray(pos, pos + len);
  const raw = buf.subarray(offset, pos + len);
  const constructed = (tag & 0x20) !== 0;
  const children: DerNode[] = [];
  if (constructed) {
    let childPos = 0;
    while (childPos < content.length) {
      const child = readDerNode(content, childPos);
      children.push(child.node);
      childPos = child.nextOffset;
    }
  }
  return { node: { tag, raw, content, children }, nextOffset: pos + len };
}

function decodeDerOid(content: Buffer): string {
  const first = content[0]!;
  const parts = [Math.floor(first / 40), first % 40];
  let acc = 0;
  for (let i = 1; i < content.length; i += 1) {
    const b = content[i]!;
    acc = (acc << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) {
      parts.push(acc);
      acc = 0;
    }
  }
  return parts.join(".");
}

function parseAndVerifyPkcs10Csr(csrDer: Buffer): {
  readonly publicKey: KeyObject;
  readonly sanDns: string[];
} {
  const root = readDerNode(csrDer).node;
  expect(root.tag).toBe(0x30);
  expect(root.children).toHaveLength(3);

  const certReqInfo = root.children[0]!;
  const sigAlg = root.children[1]!;
  const sigBitString = root.children[2]!;
  expect(certReqInfo.tag).toBe(0x30);
  expect(sigAlg.tag).toBe(0x30);
  expect(sigBitString.tag).toBe(0x03);

  // subjectPKInfo is the 3rd child of CertificationRequestInfo
  const spkiNode = certReqInfo.children[2]!;
  const publicKey = createPublicKey({ key: spkiNode.raw, format: "der", type: "spki" });

  // Strip unused-bits prefix byte from BIT STRING
  const sigDer = sigBitString.content.subarray(1);
  expect(verify("sha256", certReqInfo.raw, publicKey, sigDer)).toBe(true);

  const attrsNode = certReqInfo.children[3]!;
  expect(attrsNode.tag).toBe(0xa0);
  const sanDns: string[] = [];
  for (const attr of attrsNode.children) {
    const attrOid = decodeDerOid(attr.children[0]!.content);
    if (attrOid !== "1.2.840.113549.1.9.14") continue;
    const extSet = attr.children[1]!;
    const extSeq = extSet.children[0]!;
    for (const ext of extSeq.children) {
      const extOid = decodeDerOid(ext.children[0]!.content);
      if (extOid !== "2.5.29.17") continue;
      const octet = ext.children[ext.children.length - 1]!;
      const generalNames = readDerNode(octet.content).node;
      for (const gn of generalNames.children) {
        if (gn.tag === 0x82) {
          sanDns.push(gn.content.toString("ascii"));
        }
      }
    }
  }
  return { publicKey, sanDns };
}

// -- In-process Mock RFC 8555 ACME v2 Server --------------------------------------------------------------------------

interface MockAcmeServer {
  readonly baseUrl: string;
  readonly directoryUrl: string;
  readonly challengedUrls: string[];
  readonly issuedSans: string[][];
  close(): Promise<void>;
}

async function startMockAcmeServer(options: {
  readonly pki: ReturnType<typeof issuePki>;
  readonly resolveChallengeBaseUrl: () => string;
  readonly forceBadNonceOnce?: boolean;
  readonly txt?: Map<string, string>;
}): Promise<MockAcmeServer> {
  const issuedNonces = new Set<string>();
  const accounts = new Map<string, { jwk: Json; key: KeyObject; thumbprint: string }>();
  const authzs = new Map<
    string,
    { id: string; domain: string; token: string; status: string; accountId: string }
  >();
  const orders = new Map<
    string,
    {
      id: string;
      accountId: string;
      domains: string[];
      authzIds: string[];
      status: string;
      certPem?: string;
    }
  >();

  let badNonceTriggered = !(options.forceBadNonceOnce ?? false);
  const challengedUrls: string[] = [];
  const issuedSans: string[][] = [];

  function mintNonce(): string {
    const nonce = randomBytes(16).toString("base64url");
    issuedNonces.add(nonce);
    return nonce;
  }

  function jwkThumbprintFromJson(jwk: Json): string {
    const canonical = JSON.stringify({
      crv: jwk.crv,
      kty: jwk.kty,
      x: jwk.x,
      y: jwk.y,
    });
    return createHash("sha256").update(canonical, "utf8").digest("base64url");
  }

  function sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Replay-Nonce": mintNonce(),
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  const server = http.createServer((req, res) => {
    void (async () => {
    const urlPath = (req.url ?? "/").split("?")[0]!;
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    if (req.method === "GET" && urlPath === "/directory") {
      sendJson(res, 200, {
        newNonce: `${baseUrl}/new-nonce`,
        newAccount: `${baseUrl}/new-account`,
        newOrder: `${baseUrl}/new-order`,
      });
      return;
    }

    if ((req.method === "HEAD" || req.method === "GET") && urlPath === "/new-nonce") {
      res.writeHead(req.method === "HEAD" ? 204 : 200, {
        "Replay-Nonce": mintNonce(),
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { type: "urn:ietf:params:acme:error:malformed", detail: "Method not allowed" });
      return;
    }

    expect(req.headers["content-type"]).toContain("application/jose+json");
    const rawBody = await readBody(req);
    const jws = JSON.parse(rawBody) as { protected: string; payload: string; signature: string };
    const protectedJson = JSON.parse(
      Buffer.from(jws.protected, "base64url").toString("utf8"),
    ) as { alg: string; nonce: string; url: string; jwk?: Json; kid?: string };

    expect(protectedJson.alg).toBe("ES256");
    expect(protectedJson.url).toBe(`${baseUrl}${urlPath}`);

    if (!badNonceTriggered && urlPath === "/new-order") {
      badNonceTriggered = true;
      sendJson(res, 400, {
        type: "urn:ietf:params:acme:error:badNonce",
        detail: "Forced badNonce test retry",
      });
      return;
    }

    if (!issuedNonces.delete(protectedJson.nonce)) {
      sendJson(res, 400, {
        type: "urn:ietf:params:acme:error:badNonce",
        detail: "Invalid or replayed Replay-Nonce",
      });
      return;
    }

    let accountKey: KeyObject;
    let accountId = "";

    if (urlPath === "/new-account") {
      expect(protectedJson.jwk).toBeDefined();
      expect(protectedJson.kid).toBeUndefined();
      accountKey = createPublicKey({ key: protectedJson.jwk!, format: "jwk" });
    } else {
      expect(protectedJson.kid).toBeDefined();
      accountId = protectedJson.kid!.split("/").pop()!;
      const acct = accounts.get(accountId);
      if (!acct) {
        sendJson(res, 400, {
          type: "urn:ietf:params:acme:error:accountDoesNotExist",
          detail: "Unknown account",
        });
        return;
      }
      accountKey = acct.key;
    }

    const signingInput = Buffer.from(`${jws.protected}.${jws.payload}`, "ascii");
    const sigRaw = Buffer.from(jws.signature, "base64url");
    expect(sigRaw).toHaveLength(64);
    const sigOk = verify(
      "sha256",
      signingInput,
      { key: accountKey, dsaEncoding: "ieee-p1363" },
      sigRaw,
    );
    expect(sigOk).toBe(true);

    const payloadObj =
      jws.payload === ""
        ? null
        : (JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) as Json);

    if (urlPath === "/new-account") {
      const id = `acct_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const thumbprint = jwkThumbprintFromJson(protectedJson.jwk!);
      accounts.set(id, { jwk: protectedJson.jwk!, key: accountKey, thumbprint });
      sendJson(
        res,
        201,
        { status: "valid", contact: payloadObj?.contact ?? [] },
        { Location: `${baseUrl}/acct/${id}` },
      );
      return;
    }

    if (urlPath === "/new-order") {
      const identifiers = (payloadObj?.identifiers ?? []) as Array<{ type: string; value: string }>;
      const orderId = `ord_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const authzIds: string[] = [];
      for (const ident of identifiers) {
        const authzId = `az_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const token = randomBytes(24).toString("base64url");
        authzs.set(authzId, {
          id: authzId,
          domain: ident.value,
          token,
          status: "pending",
          accountId,
        });
        authzIds.push(authzId);
      }
      orders.set(orderId, {
        id: orderId,
        accountId,
        domains: identifiers.map((i) => i.value),
        authzIds,
        status: "pending",
      });
      sendJson(
        res,
        201,
        {
          status: "pending",
          identifiers,
          authorizations: authzIds.map((id) => `${baseUrl}/authz/${id}`),
          finalize: `${baseUrl}/finalize/${orderId}`,
        },
        { Location: `${baseUrl}/order/${orderId}` },
      );
      return;
    }

    if (urlPath.startsWith("/authz/")) {
      const authzId = urlPath.slice("/authz/".length);
      const az = authzs.get(authzId);
      if (!az) {
        sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Authz not found" });
        return;
      }
      sendJson(res, 200, {
        identifier: { type: "dns", value: az.domain.replace(/^\*\./, "") },
        status: az.status,
        challenges: [
          { type: "dns-01", url: `${baseUrl}/dns-chall/${authzId}`, token: az.token, status: az.status },
          {
            type: "http-01",
            url: `${baseUrl}/chall/${authzId}`,
            token: az.token,
            status: az.status,
          },
        ],
      });
      return;
    }

    if (urlPath.startsWith("/chall/") || urlPath.startsWith("/dns-chall/")) {
      const authzId = urlPath.split("/")[2]!;
      const az = authzs.get(authzId);
      if (!az) {
        sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Challenge not found" });
        return;
      }
      const acct = accounts.get(az.accountId)!;
      const authorization = `${az.token}.${acct.thumbprint}`;
      const dns = urlPath.startsWith("/dns-chall/");
      let valid: boolean;
      if (dns) {
        const name = "_acme-challenge." + az.domain.replace(/^\*\./, "");
        valid = options.txt?.get(name) === createHash("sha256").update(authorization).digest("base64url");
      } else {
        const challengeUrl = `${options.resolveChallengeBaseUrl()}/.well-known/acme-challenge/${az.token}`;
        challengedUrls.push(challengeUrl);
        const challengeRes = await fetch(challengeUrl);
        valid = challengeRes.status === 200 &&
          challengeRes.headers.get("content-type")?.startsWith("text/plain") === true &&
          await challengeRes.text() === authorization;
      }
      if (!valid) {
        az.status = "invalid";
        for (const ord of orders.values()) {
          if (ord.authzIds.includes(authzId)) ord.status = "invalid";
        }
        sendJson(res, 400, {
          type: "urn:ietf:params:acme:error:unauthorized",
          detail: "Challenge response mismatch",
        });
        return;
      }

      az.status = "valid";
      for (const ord of orders.values()) {
        if (
          ord.authzIds.includes(authzId) &&
          ord.authzIds.every((id) => authzs.get(id)?.status === "valid")
        ) {
          ord.status = "ready";
        }
      }
      sendJson(res, 200, {
        type: dns ? "dns-01" : "http-01",
        url: `${baseUrl}${urlPath}`,
        token: az.token,
        status: "valid",
      });
      return;
    }

    if (urlPath.startsWith("/order/")) {
      const orderId = urlPath.slice("/order/".length);
      const ord = orders.get(orderId);
      if (!ord) {
        sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Order not found" });
        return;
      }
      sendJson(res, 200, {
        status: ord.status,
        identifiers: ord.domains.map((d) => ({ type: "dns", value: d })),
        authorizations: ord.authzIds.map((id) => `${baseUrl}/authz/${id}`),
        finalize: `${baseUrl}/finalize/${orderId}`,
        ...(ord.certPem ? { certificate: `${baseUrl}/cert/${orderId}` } : {}),
      });
      return;
    }

    if (urlPath.startsWith("/finalize/")) {
      const orderId = urlPath.slice("/finalize/".length);
      const ord = orders.get(orderId);
      if (!ord) {
        sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Order not found" });
        return;
      }
      const csrDer = Buffer.from(String(payloadObj?.csr ?? ""), "base64url");
      const parsedCsr = parseAndVerifyPkcs10Csr(csrDer);
      issuedSans.push([...parsedCsr.sanDns]);

      const leafCert = issueCert({
        dns: parsedCsr.sanDns,
        issuer: options.pki.intermediate,
        key: {
          publicKey: parsedCsr.publicKey,
          privateKey: options.pki.intermediate.key.privateKey,
        },
      });

      ord.certPem = `${leafCert.pem}${options.pki.intermediate.pem}`;
      ord.status = "valid";
      sendJson(res, 200, {
        status: "valid",
        identifiers: ord.domains.map((d) => ({ type: "dns", value: d })),
        authorizations: ord.authzIds.map((id) => `${baseUrl}/authz/${id}`),
        finalize: `${baseUrl}/finalize/${orderId}`,
        certificate: `${baseUrl}/cert/${orderId}`,
      });
      return;
    }

    if (urlPath.startsWith("/cert/")) {
      expect(jws.payload).toBe("");
      const orderId = urlPath.slice("/cert/".length);
      const ord = orders.get(orderId);
      if (!ord?.certPem) {
        sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Cert not found" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/pem-certificate-chain",
        "Replay-Nonce": mintNonce(),
      });
      res.end(ord.certPem);
      return;
    }

    sendJson(res, 404, { type: "urn:ietf:params:acme:error:malformed", detail: "Unknown endpoint" });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain" });
      }
      res.end(err instanceof Error ? err.message : String(err));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    baseUrl,
    directoryUrl: `${baseUrl}/directory`,
    challengedUrls,
    issuedSans,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// -- Helper: SSE Tunnel client for remote Edge Node 2 ------------------------------------------------------------------

interface SseParsedEvent {
  readonly event: string;
  readonly data: string;
}

function parseSseChunks(buffer: string): { events: SseParsedEvent[]; rest: string } {
  const events: SseParsedEvent[] = [];
  let working = buffer;
  while (true) {
    const boundary = working.indexOf("\n\n");
    if (boundary === -1) break;
    const block = working.slice(0, boundary);
    working = working.slice(boundary + 2);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice("event:".length).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
    }
    events.push({ event: eventName, data: dataLines.join("\n") });
  }
  return { events, rest: working };
}

async function connectEdgeDockerTunnel(params: {
  readonly baseUrl: string;
  readonly nodeId: string;
  readonly nodeSigningKey: IpcSigningKey;
  readonly cpKeyId: string;
  readonly cpPubPem: string;
  readonly executorSim: InMemoryDockerSimulatorAdapter;
}): Promise<{ close: () => void; receivedManualTlsActions: string[] }> {
  const cpNonceCache = new IpcNonceReplayCache();
  const cpKeyring = {
    [params.cpKeyId]: {
      keyId: params.cpKeyId,
      algorithm: "ed25519" as const,
      publicKey: params.cpPubPem,
    },
  };
  const receivedManualTlsActions: string[] = [];
  const streamPath = `/v1/internal/node-tunnel/${params.nodeId}/stream?component=docker-executor`;
  const headers = signIpcRequest({
    method: "GET",
    pathWithQuery: streamPath,
    key: params.nodeSigningKey,
  });

  const parsedBase = new URL(params.baseUrl);
  let sseBuffer = "";

  return new Promise((resolveReady, rejectReady) => {
    const sseReq = http.request(
      {
        hostname: parsedBase.hostname,
        port: Number(parsedBase.port),
        path: streamPath,
        method: "GET",
        headers,
      },
      (res) => {
        if (res.statusCode !== 200) {
          rejectReady(new Error(`Unexpected SSE status: ${String(res.statusCode)}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          sseBuffer += chunk;
          const parsed = parseSseChunks(sseBuffer);
          sseBuffer = parsed.rest;
          for (const ev of parsed.events) {
            if (ev.event === "ready") {
              resolveReady({
                receivedManualTlsActions,
                close: () => {
                  res.destroy();
                  sseReq.destroy();
                },
              });
            } else if (ev.event === "rpc") {
              const rpcFrame: NodeTunnelRpcRequestFrame = NodeTunnelRpcRequestFrameSchema.parse(
                JSON.parse(ev.data),
              );
              const rawBody = Buffer.from(rpcFrame.bodyBase64, "base64");
              const verified = verifyIpcRequest({
                method: rpcFrame.method,
                pathWithQuery: rpcFrame.pathWithQuery,
                headers: rpcFrame.headers,
                body: rawBody,
                keyring: cpKeyring,
                nonceCache: cpNonceCache,
              });
              expect(verified.ok).toBe(true);

              void (async () => {
                let responseStatus = 200;
                let responseBody: unknown;
                try {
                  if (rpcFrame.method === "POST" && rpcFrame.pathWithQuery === "/v1/ingress/manual-tls") {
                    const reqPayload = ManualTlsIpcRequestSchema.parse(
                      JSON.parse(rawBody.toString("utf8")),
                    );
                    receivedManualTlsActions.push(reqPayload.action);
                    responseBody = { data: await params.executorSim.manualTls(reqPayload) };
                  } else {
                    responseStatus = 404;
                    responseBody = {
                      error: {
                        code: "NOT_FOUND",
                        message: "Not found",
                        requestId: "r",
                        retryable: false,
                        details: [],
                      },
                    };
                  }
                } catch (err) {
                  responseStatus = 422;
                  responseBody = {
                    error: {
                      code: (err as { code?: string }).code ?? "INTERNAL_ERROR",
                      message: err instanceof Error ? err.message : "Executor error",
                      requestId: "r",
                      retryable: false,
                      details: [],
                    },
                  };
                }

                const replyFrame: NodeTunnelRpcResponseFrame = {
                  type: "rpc_response",
                  requestId: rpcFrame.requestId,
                  statusCode: responseStatus,
                  headers: { "content-type": "application/json" },
                  bodyBase64: Buffer.from(JSON.stringify(responseBody), "utf8").toString("base64"),
                };
                const replyBodyStr = JSON.stringify(replyFrame);
                const replyPath = `/v1/internal/node-tunnel/${params.nodeId}/reply/${rpcFrame.requestId}`;
                const replyHeaders = signIpcRequest({
                  method: "POST",
                  pathWithQuery: replyPath,
                  body: replyBodyStr,
                  key: params.nodeSigningKey,
                });
                await fetch(`${params.baseUrl}${replyPath}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", ...replyHeaders },
                  body: replyBodyStr,
                });
              })();
            }
          }
        });
      },
    );
    sseReq.on("error", rejectReady);
    sseReq.end();
  });
}

// -- Pure unit checks for crypto/ASN.1 & two-tier failover ------------------------------------------------------------

describe("Wave 3.3 Unit — ES256 P1363, DER CSR & Two-Tier DNS Failover Planners", () => {
  it("converts ASN.1 DER ECDSA signatures to fixed 64-byte IEEE P1363 format and builds verifiable DER CSRs", () => {
    const keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const message = Buffer.from("acme-jws-signing-input", "utf8");
    const derSig = sign("sha256", message, keyPair.privateKey);
    const p1363Sig = derEcdsaToP1363(derSig, 32);

    expect(p1363Sig).toHaveLength(64);
    expect(
      verify("sha256", message, { key: keyPair.publicKey, dsaEncoding: "ieee-p1363" }, p1363Sig),
    ).toBe(true);

    const { jwk, thumbprint } = computeJwkThumbprint(keyPair.publicKey);
    expect(jwk.kty).toBe("EC");
    expect(jwk.crv).toBe("P-256");
    expect(thumbprint.length).toBeGreaterThan(20);

    const csrDer = buildEcP256CsrDer(["app.example.test", "www.example.test"], keyPair);
    const parsed = parseAndVerifyPkcs10Csr(csrDer);
    expect(parsed.sanDns).toEqual(["app.example.test", "www.example.test"]);
  });

  it("evaluates managed-multi-a vs static-single-a plans and renders valid BIND/CoreDNS zone files", () => {
    const edgeA = {
      id: "hst_edge_a",
      hostname: "edge-a.internal",
      ipv4Address: "198.51.100.10",
      status: "ready" as const,
      enrollmentStatus: "enrolled" as const,
      transportMode: "local-uds" as const,
      faultDomainId: "fd_hetzner",
    };
    const edgeB = {
      id: "hst_edge_b",
      hostname: "edge-b.internal",
      ipv4Address: "203.0.113.20",
      status: "ready" as const,
      enrollmentStatus: "enrolled" as const,
      transportMode: "remote-outbound" as const,
      faultDomainId: "fd_ovh",
      tunnelConnected: true,
    };

    const multi = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: [edgeA, edgeB],
    });
    expect(multi.activeIps).toEqual(["198.51.100.10", "203.0.113.20"]);
    expect(multi.healthyEdgeCount).toBe(2);
    expect(multi.distinctFaultDomains).toBe(2);
    expect(multi.healthStatus).toBe("healthy");
    expect(multi.slaLevel).toBe("full-cross-provider-ha");

    const single = evaluateEdgeFailoverPlan({
      mode: "static-single-a",
      ttlSeconds: 60,
      edgeNodes: [edgeA, edgeB],
    });
    expect(single.activeIps).toEqual(["198.51.100.10"]);
    expect(single.slaLevel).toBe("worker-failover-only");
    expect(single.slaNotice).toContain("Worker failover (<5s)");
    expect(single.slaNotice).toContain("ALIAS/CNAME");

    const degraded = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: [edgeA, { ...edgeB, tunnelConnected: false }],
    });
    expect(degraded.activeIps).toEqual(["198.51.100.10"]);
    expect(degraded.healthStatus).toBe("degraded");

    const down = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: [{ ...edgeA, status: "offline" }, { ...edgeB, tunnelConnected: false }],
    });
    expect(down.activeIps).toEqual([]);
    expect(down.healthStatus).toBe("down");

    const singleNodeMultiA = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: [edgeA],
    });
    expect(singleNodeMultiA.healthyEdgeCount).toBe(1);
    expect(singleNodeMultiA.totalEdgeCount).toBe(1);
    expect(singleNodeMultiA.healthStatus).toBe("degraded");
    expect(singleNodeMultiA.slaNotice).toContain("Degraded Multi-A Edge DNS");

    const zone = renderAuthoritativeZoneFile({
      zoneOrigin: "example.test",
      nsHostnames: [
        { hostname: "ns1.example.test", ipv4Address: "198.51.100.10" },
        { hostname: "ns2.example.test", ipv4Address: "203.0.113.20" },
      ],
      records: [
        {
          hostname: "app.example.test",
          ttlSeconds: 30,
          activeIps: ["198.51.100.10", "203.0.113.20"],
        },
      ],
      serial: 2026121701,
    });
    expect(zone).toContain("$ORIGIN example.test.");
    expect(zone).toContain("$TTL 30");
    expect(zone).toContain("IN SOA ns1.example.test. hostmaster.example.test. 2026121701");
    expect(zone).toContain("IN NS ns1.example.test.");
    expect(zone).toContain("IN NS ns2.example.test.");
    expect(zone).toContain("app.example.test. 30 IN A 198.51.100.10");
    expect(zone).toContain("app.example.test. 30 IN A 203.0.113.20");
  });

  it("enforces HTTPS-only SSRF rules on ACME URLs unless allowLoopbackForTest is true", () => {
    expect(assertSafeAcmeUrl("https://acme-v02.api.letsencrypt.org/directory").hostname).toBe(
      "acme-v02.api.letsencrypt.org",
    );

    const rejectedByDefault = [
      "http://acme-v02.api.letsencrypt.org/directory",
      "http://127.0.0.1:8080/directory",
      "https://127.0.0.1:8080/directory",
      "https://[::1]:8080/directory",
      "https://localhost/directory",
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/directory",
      "https://[fd00:ec2::254]/directory",
      "https://[fe80::1]/directory",
      "https://[fc00::1]/directory",
      "https://10.0.0.1/directory",
      "https://172.16.0.1/directory",
      "https://192.168.1.1/directory",
      "https://100.64.0.1/directory",
      "https://[::ffff:169.254.169.254]/directory",
      "https://acme.local/directory",
      "https://acme.internal/directory",
      "https://user:pass@acme-v02.api.letsencrypt.org/directory",
    ];
    for (const url of rejectedByDefault) {
      expect(() => assertSafeAcmeUrl(url, false), url).toThrow(ControlPlaneError);
    }

    expect(assertSafeAcmeUrl("http://127.0.0.1:4000/directory", true).hostname).toBe("127.0.0.1");
    expect(assertSafeAcmeUrl("http://[::1]:4000/directory", true).hostname).toBe("[::1]");
    expect(assertSafeAcmeUrl("http://localhost:4000/directory", true).hostname).toBe("localhost");
    expect(() => assertSafeAcmeUrl("http://169.254.169.254/latest/meta-data", true)).toThrow(ControlPlaneError);
    expect(() => assertSafeAcmeUrl("http://acme.example.test/directory", true)).toThrow(ControlPlaneError);
    expect(() => assertSafeAcmeUrl("https://10.0.0.1/directory", true)).toThrow(ControlPlaneError);
  });
});

// -- Full End-to-End Integration Suite --------------------------------------------------------------------------------

describe("Wave 3.3 Integration — Centralized ACME Broker, Multi-Edge TLS Fan-Out & Two-Tier DNS Failover", () => {
  const pki = issuePki();
  let dbClient: DatabaseClient;
  let localExecutorSim: InMemoryDockerSimulatorAdapter;
  let remoteEdgeExecutorSim: InMemoryDockerSimulatorAdapter;
  let acmeServer: MockAcmeServer;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let customerToken: string;
  const txt = new Map<string, string>();
  let dnsSyncCalls: Array<{ hostname: string; ips: string[]; ttlSeconds: number }>;

  async function devToken(userId: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/dev/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
  }

  async function apiCall<T = Json>(
    method: string,
    urlPath: string,
    options?: { readonly token?: string; readonly body?: unknown; readonly key?: string },
  ): Promise<{ status: number; raw: string; body: T }> {
    const headers: Record<string, string> = {};
    if (options?.key) headers["Idempotency-Key"] = options.key;
    if (options?.token) headers["Authorization"] = `Bearer ${options.token}`;
    if (options?.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${app.baseUrl!}${urlPath}`, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const raw = await res.text();
    return {
      status: res.status,
      raw,
      body: (raw ? JSON.parse(raw) : {}) as T,
    };
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();

    localExecutorSim = new InMemoryDockerSimulatorAdapter();
    remoteEdgeExecutorSim = new InMemoryDockerSimulatorAdapter();
    dnsSyncCalls = [];

    const dnsSyncPort: DnsRecordSyncPort = {
      async syncARecords(hostname, ips, ttlSeconds) {
        dnsSyncCalls.push({ hostname, ips: [...ips], ttlSeconds });
        return {
          providerRecordIds: Object.fromEntries(ips.map((ip, i) => [ip, `rec_${String(i + 1)}`])),
        };
      },
    };

    txt.clear();
    acmeServer = await startMockAcmeServer({
      txt,
      pki,
      resolveChallengeBaseUrl: () => app.baseUrl!,
      forceBadNonceOnce: true,
    });

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      seedPhase1: true,
      enableDevOidc: true,
      runtimeBackend: "local-simulator",
      dockerExecutor: localExecutorSim,
      hostAgent: new InMemoryHostSimulatorAdapter(),
      tlsValidatorOptions: { trustAnchors: [pki.root.pem] },
      acmeBrokerOptions: {
        directoryUrl: acmeServer.directoryUrl,
        contactEmail: "tls@example.test",
        pollIntervalMs: 25,
        maxPollAttempts: 20,
        allowLoopbackForTest: true,
      },
      dnsLookup: {
        async lookup() { return { a: [], aaaa: [] }; },
        async lookupTxt(name) { return ["unrelated", txt.get(name) ?? ""]; },
      },
      dnsRecordSyncPort: dnsSyncPort,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    // Update seeded local host to have explicit public IPv4 & ready edge role,
    // and ensure non-primary Phase 1 demo hosts act as workers rather than extra edges.
    const primaryEdgeId = DEMO_IDS.hosts.acme;
    await dbClient.db
      .update(hosts)
      .set({
        nodeRoles: ["worker"],
      })
      .where(not(eq(hosts.id, primaryEdgeId)));
    await dbClient.db
      .update(hosts)
      .set({
        ipv4Address: "198.51.100.10",
        status: "ready",
        nodeRoles: ["control-plane", "edge", "worker", "data"],
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
      })
      .where(eq(hosts.id, primaryEdgeId));

    adminToken = await devToken("usr_infra");
    customerToken = await devToken("usr_elena");
  });

  afterEach(async () => {
    await app.close();
    await acmeServer.close();
    await dbClient.close();
  });

  it("resumes a manual DNS-01 order, waits for the exact TXT and saves one unassigned certificate", async () => {
    await dbClient.db.update(sites).set({ siteType: "wordpress" }).where(eq(sites.organizationId, "org_acme"));
    const path = "/v1/admin/sites/site_acme_shop/domains/dom_acme_shop/manual-dns";
    const start = { token: adminToken, body: { action: "start" }, key: randomUUID() };
    expect((await apiCall("POST", path, { ...start, token: customerToken })).status).toBe(403);
    expect((await apiCall("POST", path, { ...start, body: { action: "start", hostname: "other.example" } })).status).toBe(400);
    expect((await apiCall("POST", path.replace("site_acme_shop", "site_acme_blog"), start)).status).toBe(404);

    const opened = await apiCall("POST", path, start);
    expect(opened.status, opened.raw).toBe(200);
    const pending = ManualDnsResultSchema.parse(opened.body.data);
    if (pending.status !== "pending" || !pending.record) throw new Error("Missing TXT");
    expect(pending.record.name).toBe("_acme-challenge.negozio.acme.it");
    expect(opened.raw).not.toMatch(/PRIVATE KEY|keyAuthorization|http:|token/i);
    expect((await apiCall("POST", path, { ...start, key: randomUUID() })).body).toEqual(opened.body);
    const verify = { ...start, key: randomUUID(), body: { action: "verify", orderId: pending.orderId } };
    expect((await apiCall("POST", path.replaceAll("acme_shop", "acme_blog"), verify)).status).toBe(404);
    txt.set(pending.record.name, "wrong");
    expect((await apiCall("POST", path, verify)).body).toEqual(opened.body);
    expect(acmeServer.issuedSans).toEqual([]);
    txt.set(pending.record.name, pending.record.value);
    const results = await Promise.all([verify, { ...verify, key: randomUUID() }].map(async (request) => ({
      request, response: await apiCall("POST", path, request),
    })));
    expect(results.map((r) => r.response.status).sort()).toEqual([200, 404]);
    const { request: accepted, response: done } = results.find((r) => r.response.status === 200)!;
    expect(done.status, done.raw).toBe(200);
    const issued = ManualDnsResultSchema.parse(done.body.data);
    if (issued.status !== "issued") throw new Error("Missing certificate");
    expect(issued.certificate).toMatchObject({
      source: "manual", activeVersionId: null, assignedDomains: [],
      versions: [{ status: "pending", sanDns: ["negozio.acme.it"] }],
    });
    expect(findForbiddenPublicDtoKeys(issued)).toEqual([]);
    expect(done.raw).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE/);
    expect((await apiCall("POST", path, accepted)).body).toEqual(done.body);
    expect((await apiCall("POST", path, { ...verify, key: randomUUID() })).status).toBe(404);
    expect(acmeServer.issuedSans).toEqual([["negozio.acme.it"]]);
    expect(acmeServer.challengedUrls).toEqual([]);
    expect(await dbClient.db.select().from(tlsCertificates)).toMatchObject([{ autoRenew: false }]);
    expect(await dbClient.db.select().from(manualDnsOrders)).toEqual([]);
    expect(JSON.stringify(await dbClient.db.select().from(auditEvents))).not.toContain(pending.record.value);
    const apply = await apiCall("POST", path.replace("manual-dns", "tls"), {
      token: adminToken, key: randomUUID(), body: { mode: "manual", versionId: issued.certificate.versions[0]!.id },
    });
    expect(apply.status, apply.raw).toBe(202);
  });

  it("rejects expired or cancelled manual DNS-01 challenges without submitting them", async () => {
    await dbClient.db.update(sites).set({ siteType: "wordpress" }).where(eq(sites.id, "site_acme_shop"));
    const path = "/v1/admin/sites/site_acme_shop/domains/dom_acme_shop/manual-dns";
    const send = (body: unknown) => apiCall("POST", path, { token: adminToken, key: randomUUID(), body });
    const first = (await send({ action: "start" })).body.data;
    await dbClient.db.update(manualDnsOrders).set({ expiresAt: new Date(0) });
    expect((await send({ action: "verify", orderId: first.orderId })).status).toBe(404);
    const second = (await send({ action: "start" })).body.data;
    expect(second.orderId).not.toBe(first.orderId);
    // A start still in flight under a previous owner cannot replace the current order.
    await expect(app.acmeBroker.manualDns({
      siteId: "site_acme_shop", domainId: "dom_acme_shop", hostname: "negozio.acme.it", organizationId: "org_beta",
    }, { action: "start" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await send({ action: "start" })).body.data).toEqual(second);
    expect((await send({ action: "cancel", orderId: first.orderId })).status).toBe(404);
    expect((await send({ action: "cancel", orderId: second.orderId })).body.data).toEqual({ status: "cancelled" });
    expect((await send({ action: "verify", orderId: second.orderId })).status).toBe(404);
    expect(acmeServer.issuedSans).toEqual([]);
  });

  it("only starts a renewal pass on the current leader and drains it on shutdown", async () => {
    const active = new ControlPlaneLeaderService(dbClient, { enabled: true, holderId: "active" });
    const standby = new ControlPlaneLeaderService(dbClient, { enabled: true, holderId: "standby" });
    const make = (leader: ControlPlaneLeaderService) => new AcmeBrokerService(
      dbClient, { secretsMasterKey: MASTER_KEY } as never, new TlsCertificateValidator({ trustAnchors: [pki.root.pem] }),
      app.tlsPublish, {}, undefined, undefined, leader,
    );
    const first = make(active);
    const second = make(standby);
    const ran = vi.spyOn(first, "renewDueCertificates");
    const skipped = vi.spyOn(second, "renewDueCertificates");
    try {
      first.startRenewalLoop();
      first.startRenewalLoop();
      await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1));
      second.startRenewalLoop();
      await second.stop();
      expect(skipped).not.toHaveBeenCalled();
    } finally {
      await first.stop();
      await second.stop();
      await active.releaseAll();
      await standby.releaseAll();
    }
  });

  it("cleans up an unpropagated TXT record and leaves the existing version active", async () => {
    const domain = "propagation.example.test";
    const issued = await app.acmeBroker.issueCertificate({ organizationId: "org_acme", domains: [domain], challengeKind: "http-01" });
    await upsertDnsProviderSettings(dbClient.db, MASTER_KEY.toString("hex"), {
      actorId: null, provider: "cloudflare", credentials: { CLOUDFLARE_DNS_API_TOKEN: "private-token" },
    });
    const removed: string[] = [];
    const broker = new AcmeBrokerService(
      dbClient, { secretsMasterKey: MASTER_KEY } as never,
      new TlsCertificateValidator({ trustAnchors: [pki.root.pem] }), app.tlsPublish,
      {
        directoryUrl: acmeServer.directoryUrl, pollIntervalMs: 1, maxPollAttempts: 2, allowLoopbackForTest: true,
        fetchImpl: async (url, init) => {
          if (!String(url).startsWith("https://api.cloudflare.com/")) return fetch(url, init);
          if (init?.method === "GET") return Response.json({ success: true, result: [{ name: "example.test", id: "zone" }] });
          if (init?.method === "DELETE") removed.push(String(url));
          return Response.json({ success: true, result: { id: "temporary" } });
        },
      },
      undefined, { lookup: async () => ({ a: [], aaaa: [] }), lookupTxt: async () => ["unrelated"] },
    );
    await expect(broker.issueCertificate({ organizationId: "org_acme", domains: [domain], challengeKind: "dns-01" }))
      .rejects.toThrow("DNS-01 challenge did not propagate");
    expect(removed).toEqual(["https://api.cloudflare.com/client/v4/zones/zone/dns_records/temporary"]);
    const [existing] = await dbClient.db.select().from(tlsCertificates).where(eq(tlsCertificates.id, issued.certificateId));
    expect(existing?.activeVersionId).toBe(issued.versionId);
  });

  it.each(["dns-01", "http-01"] as const)("renews an active %s certificate in place and republishes", async (challengeKind) => {
    const domain = challengeKind === "dns-01" ? "*.example.test" : "http.example.test";
    const publish = vi.spyOn(app.tlsPublish, "publishToEdgeFleet");
    const txtCalls: string[] = [];
    const broker = new AcmeBrokerService(
      dbClient, { secretsMasterKey: MASTER_KEY } as never,
      new TlsCertificateValidator({ trustAnchors: [pki.root.pem] }), app.tlsPublish,
      {
        directoryUrl: acmeServer.directoryUrl, pollIntervalMs: 10, maxPollAttempts: 5, allowLoopbackForTest: true,
        fetchImpl: async (url, init) => {
          if (!String(url).startsWith("https://api.cloudflare.com/")) return fetch(url, init);
          if (init?.method === "GET") return Response.json({ success: true, result: [{ name: "example.test", id: "zone" }] });
          if (init?.method === "POST") {
            const record = JSON.parse(String(init.body)) as { name: string; type: string; content: string };
            expect(record.type).toBe("TXT");
            txt.set(record.name, record.content);
          } else {
            expect(init?.method).toBe("DELETE");
            expect(String(url)).toMatch(/dns_records\/proof$/);
            txt.clear();
          }
          txtCalls.push(init?.method ?? "");
          return Response.json({ success: true, result: { id: "proof" } });
        },
      },
      undefined,
      { lookup: async () => ({ a: [], aaaa: [] }), lookupTxt: async (name) => txt.has(name) ? [txt.get(name)!] : [] },
      app.controlPlaneLeader,
    );
    if (challengeKind === "dns-01") {
      await upsertDnsProviderSettings(dbClient.db, MASTER_KEY.toString("hex"), {
        actorId: null, provider: "cloudflare", credentials: { CLOUDFLARE_DNS_API_TOKEN: "private-token" },
      });
    }
    const issued = await broker.issueCertificate({ organizationId: "org_acme", domains: [domain], challengeKind });
    expect(txt.size).toBe(0);
    const beforeExpiry = new Date(Date.parse(issued.notAfter) - 60_000);
    const id = eq(tlsCertificates.id, issued.certificateId);
    expect(await broker.renewDueCertificates()).toBe(0);
    await dbClient.db.update(tlsCertificates).set({ autoRenew: false }).where(id);
    expect(await broker.renewDueCertificates(beforeExpiry)).toBe(0);
    await dbClient.db.update(tlsCertificates).set({ autoRenew: true }).where(id);
    expect(await broker.renewDueCertificates(beforeExpiry)).toBe(1);
    expect(publish).toHaveBeenCalledTimes(2);
    const [cert] = await dbClient.db.select().from(tlsCertificates).where(id);
    expect(cert?.activeVersionId).not.toBe(issued.versionId);
    expect(cert?.acmeChallenge).toBe(challengeKind);
    const versions = await dbClient.db.select().from(tlsCertificateVersions)
      .where(eq(tlsCertificateVersions.certificateId, issued.certificateId)).orderBy(tlsCertificateVersions.versionNumber);
    expect(versions.map((v) => v.status)).toEqual(["inactive", "active"]);
    expect(txtCalls).toEqual(challengeKind === "dns-01" ? ["POST", "DELETE", "POST", "DELETE"] : []);
    expect(txt.size).toBe(0);
  });

  it("issues an ACME cert end-to-end via RFC 8555 HTTP-01, serves /.well-known/acme-challenge/:token, encrypts keys at rest, fans out to 2 Edge Nodes (and isolates partial failure), and runs Two-Tier DNS Failover", async () => {
    // 1. Public HTTP-01 endpoint rejects unknown, invalid, and expired tokens with 404
    const missingChall = await fetch(`${app.baseUrl!}/.well-known/acme-challenge/nonexistent_token_123456`);
    expect(missingChall.status).toBe(404);

    const invalidChall = await fetch(`${app.baseUrl!}/.well-known/acme-challenge/short`);
    expect(invalidChall.status).toBe(404);

    await putAcmeChallenge(dbClient.db, {
      token: "expired_token_1234567890",
      domain: "expired.example.test",
      keyAuthorization: "expired_token_1234567890.thumb",
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expiredChall = await fetch(`${app.baseUrl!}/.well-known/acme-challenge/expired_token_1234567890`);
    expect(expiredChall.status).toBe(404);

    // 2. Non-admin customer and anonymous callers are denied on Edge TLS & DNS routes
    expect((await apiCall("GET", "/v1/edge/tls-status")).status).toBe(401);
    expect((await apiCall("GET", "/v1/edge/tls-status", { token: customerToken })).status).toBe(403);
    expect((await apiCall("POST", "/v1/edge/tls-sync", { token: customerToken, body: {} })).status).toBe(403);
    expect(
      (
        await apiCall("POST", "/v1/certificates/acme/issue", {
          token: customerToken,
          body: { organizationId: "org_acme", domains: ["denied.example.test"] },
        })
      ).status,
    ).toBe(403);

    // 3. Create second Fault Domain (fd_ovh) and enroll remote Edge Node 2
    const fdRes = await apiCall<{ data: { id: string } }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "OVH GRA",
        slug: "ovh-gra",
        providerLabel: "ovh",
      },
    });
    expect(fdRes.status).toBe(201);
    const fdOvhId = fdRes.body.data.id;

    const enrRes = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: fdOvhId,
        label: "edge-ovh-2",
        intendedRoles: ["edge"],
      },
    });
    expect(enrRes.status).toBe(201);

    const edge2Keys = generateEd25519IpcKeyPair("edge-ovh-2");
    const enrolled2 = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: enrRes.body.data.enrollmentToken,
        hostname: "edge2.example.test",
        ipv4Address: "203.0.113.20",
        wireguardPublicKey: SAMPLE_WG_PUB_EDGE_2,
        ipcEd25519PublicKey: edge2Keys.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
    });
    expect(enrolled2.status, enrolled2.raw).toBe(201);
    const edge2Id = enrolled2.body.data.nodeId as string;
    const cpPubPem = enrolled2.body.data.controlPlaneEd25519PublicKey as string;
    const cpKeyId = enrolled2.body.data.controlPlaneKeyId as string;

    // Connect remote Edge 2 docker-executor SSE tunnel
    const edge2Tunnel = await connectEdgeDockerTunnel({
      baseUrl: app.baseUrl!,
      nodeId: edge2Id,
      nodeSigningKey: edge2Keys.signingKey,
      cpKeyId,
      cpPubPem,
      executorSim: remoteEdgeExecutorSim,
    });

    try {
      // 4. Issue real ACME certificate centrally -> real HTTP-01 challenge fetched by ACME server,
      //    real DER CSR verified, encrypted keys persisted, and TLS pushed to BOTH Edge Nodes!
      const issueRes = await apiCall<{ data: AcmeIssueResultDto }>(
        "POST",
        "/v1/certificates/acme/issue",
        {
          token: adminToken,
          body: {
            organizationId: "org_acme",
            domains: ["edge-acme.example.test", "www.edge-acme.example.test"],
            challengeKind: "http-01",
            name: "Edge ACME Cert",
          },
        },
      );
      expect(issueRes.status, issueRes.raw).toBe(201);
      expect(issueRes.raw).not.toMatch(PEM_LEAK);
      expect(findForbiddenPublicDtoKeys(issueRes.body.data)).toEqual([]);

      const issued = AcmeIssueResultDtoSchema.parse(issueRes.body.data);
      expect(issued.source).toBe("acme");
      expect(issued.domains).toEqual(["edge-acme.example.test", "www.edge-acme.example.test"]);
      expect(issued.edgeSyncTriggered).toBe(true);

      // Verify mock ACME server actually hit Fastify's /.well-known/acme-challenge/:token and verified the CSR SANs
      expect(acmeServer.challengedUrls).toHaveLength(2);
      expect(acmeServer.issuedSans).toEqual([
        ["edge-acme.example.test", "www.edge-acme.example.test"],
      ]);

      // Verify challenge rows were cleaned up in finally
      const remainingChallenges = await dbClient.db.select().from(acmeChallenges);
      expect(remainingChallenges.filter((c) => c.domain.includes("edge-acme"))).toHaveLength(0);

      // Verify encrypted ACME account persisted in acme_accounts and decryptable with MASTER_KEY
      const acctRows = await dbClient.db.select().from(acmeAccounts);
      expect(acctRows).toHaveLength(1);
      expect(acctRows[0]!.keyCiphertextBase64).not.toContain("PRIVATE KEY");
      expect(decryptAcmeAccountKey(acctRows[0]!, MASTER_KEY)).toContain("PRIVATE KEY");

      // Verify encrypted leaf key + PEM chain in tls_certificates / tls_certificate_versions
      const [certRow] = await dbClient.db
        .select()
        .from(tlsCertificates)
        .where(eq(tlsCertificates.id, issued.certificateId));
      expect(certRow?.source).toBe("acme");
      expect(certRow?.autoRenew).toBe(true);
      expect(certRow?.activeVersionId).toBe(issued.versionId);

      const [verRow] = await dbClient.db
        .select()
        .from(tlsCertificateVersions)
        .where(eq(tlsCertificateVersions.id, issued.versionId));
      expect(verRow?.status).toBe("active");
      expect(verRow?.keyCiphertextBase64).not.toContain("PRIVATE KEY");

      const decryptedMaterial = await readTlsVersionKey(dbClient.db, {
        versionId: issued.versionId,
        masterKey: MASTER_KEY,
      });
      expect(decryptedMaterial.privateKeyPem).toContain("PRIVATE KEY");
      expect(decryptedMaterial.fullchainPem).toContain("BEGIN CERTIFICATE");

      // Verify audit rows never contain PEMs or private keys
      const audits = await dbClient.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, "certificate.acme.issue"));
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits[0])).not.toMatch(PEM_LEAK);

      // 5. Verify BOTH Edge 1 (local) and Edge 2 (remote tunnel) converged with the new ACME cert
      const fleetStatusRes = await apiCall<{ data: EdgeTlsFleetStatusDto }>(
        "GET",
        "/v1/edge/tls-status",
        { token: adminToken },
      );
      expect(fleetStatusRes.status).toBe(200);
      const fleetStatus = EdgeTlsFleetStatusDtoSchema.parse(fleetStatusRes.body.data);
      expect(fleetStatus.totalEdges).toBe(2);
      expect(fleetStatus.convergedEdges).toBe(2);
      expect(fleetStatus.allConverged).toBe(true);
      expect(fleetStatus.edges.every((e) => e.converged && e.lastError === null)).toBe(true);

      const invLocal = await localExecutorSim.manualTls({ action: "inventory" });
      const invRemote = await remoteEdgeExecutorSim.manualTls({ action: "inventory" });
      expect(invLocal.entries).toEqual([
        {
          versionId: issued.versionId,
          assignedHosts: ["edge-acme.example.test", "www.edge-acme.example.test"],
        },
      ]);
      expect(invRemote.entries).toEqual(invLocal.entries);
      expect(edge2Tunnel.receivedManualTlsActions).toContain("putVersion");
      expect(edge2Tunnel.receivedManualTlsActions).toContain("publish");
      expect(edge2Tunnel.receivedManualTlsActions).toContain("gc");

      // 6. Two-Tier DNS Failover while BOTH Edges are online
      const upsertMulti = await apiCall<{ data: DnsFailoverRecordDto }>(
        "PUT",
        "/v1/edge/dns-failover",
        {
          token: adminToken,
          body: {
            clusterId: "cluster_default",
            organizationId: "org_acme",
            hostname: "edge-acme.example.test",
            mode: "managed-multi-a",
            ttlSeconds: 30,
          },
        },
      );
      expect(upsertMulti.status, upsertMulti.raw).toBe(200);
      const multiRecord = DnsFailoverRecordDtoSchema.parse(upsertMulti.body.data);
      expect(multiRecord.activeIps).toEqual(["198.51.100.10", "203.0.113.20"]);
      expect(multiRecord.healthyEdgeCount).toBe(2);
      expect(multiRecord.distinctFaultDomains).toBe(2);
      expect(multiRecord.healthStatus).toBe("healthy");
      expect(multiRecord.slaLevel).toBe("full-cross-provider-ha");
      expect(dnsSyncCalls.at(-1)).toEqual({
        hostname: "edge-acme.example.test",
        ips: ["198.51.100.10", "203.0.113.20"],
        ttlSeconds: 30,
      });

      // 7. Disconnect Edge 2 tunnel -> verify Edge 1 TLS sync succeeds while Edge 2 records lastError
      edge2Tunnel.close();
      const waitDisconnectStart = Date.now();
      while (
        app.nodeRouter.isTunnelConnected(edge2Id, "docker-executor") &&
        Date.now() - waitDisconnectStart < 2_000
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(app.nodeRouter.isTunnelConnected(edge2Id, "docker-executor")).toBe(false);

      // Issue a 2nd cert (or trigger tls-sync) while Edge 2 is disconnected
      const issueRes2 = await apiCall<{ data: AcmeIssueResultDto }>(
        "POST",
        "/v1/certificates/acme/issue",
        {
          token: adminToken,
          body: {
            organizationId: "org_acme",
            domains: ["second.example.test"],
            challengeKind: "http-01",
          },
        },
      );
      expect(issueRes2.status, issueRes2.raw).toBe(201);

      const partialStatusRes = await apiCall<{ data: EdgeTlsFleetStatusDto }>(
        "GET",
        "/v1/edge/tls-status",
        { token: adminToken },
      );
      expect(partialStatusRes.status).toBe(200);
      const partialStatus = partialStatusRes.body.data;
      expect(partialStatus.totalEdges).toBe(2);
      expect(partialStatus.convergedEdges).toBe(1);
      expect(partialStatus.allConverged).toBe(false);

      const edge1State = partialStatus.edges.find((e) => e.hostId === DEMO_IDS.hosts.acme)!;
      const edge2State = partialStatus.edges.find((e) => e.hostId === edge2Id)!;
      expect(edge1State.converged).toBe(true);
      expect(edge1State.lastError).toBeNull();
      expect(edge2State.converged).toBe(false);
      expect(edge2State.lastError).toBeTruthy();

      const [edge2StateDb] = await dbClient.db
        .select()
        .from(edgeTlsPublishState)
        .where(eq(edgeTlsPublishState.hostId, edge2Id));
      expect(edge2StateDb?.lastError).toBeTruthy();
      expect(edge2StateDb?.confirmedGeneration).toBeLessThan(partialStatus.desiredGeneration);

      // 8. Re-sync DNS failover record with Edge 2 offline -> removes Edge 2 IP & marks degraded
      const degradedSyncRes = await apiCall<{ data: DnsFailoverRecordDto }>(
        "POST",
        `/v1/edge/dns-failover/${multiRecord.id}/sync`,
        { token: adminToken },
      );
      expect(degradedSyncRes.status).toBe(200);
      expect(degradedSyncRes.body.data.activeIps).toEqual(["198.51.100.10"]);
      expect(degradedSyncRes.body.data.healthStatus).toBe("degraded");
      expect(degradedSyncRes.body.data.healthyEdgeCount).toBe(1);

      // 9. Switch to static-single-a and render authoritative zone file
      const staticRes = await apiCall<{ data: DnsFailoverRecordDto }>(
        "PUT",
        "/v1/edge/dns-failover",
        {
          token: adminToken,
          body: {
            clusterId: "cluster_default",
            organizationId: "org_acme",
            hostname: "edge-acme.example.test",
            mode: "static-single-a",
            ttlSeconds: 30,
          },
        },
      );
      expect(staticRes.status).toBe(200);
      expect(staticRes.body.data.activeIps).toEqual(["198.51.100.10"]);
      expect(staticRes.body.data.slaLevel).toBe("worker-failover-only");
      expect(staticRes.body.data.slaNotice).toContain("Worker failover (<5s)");

      const zoneRes = await apiCall<{ data: { clusterId: string; zoneText: string } }>(
        "GET",
        "/v1/edge/dns-failover/zone/cluster_default",
        { token: adminToken },
      );
      expect(zoneRes.status).toBe(200);
      expect(zoneRes.body.data.clusterId).toBe("cluster_default");
      expect(zoneRes.body.data.zoneText).toContain("IN SOA");
      expect(zoneRes.body.data.zoneText).toContain("IN NS");
      expect(zoneRes.body.data.zoneText).toContain("edge-acme.example.test. 30 IN A 198.51.100.10");

      const listDnsRes = await apiCall<{ data: DnsFailoverRecordDto[] }>(
        "GET",
        "/v1/edge/dns-failover?clusterId=cluster_default",
        { token: adminToken },
      );
      expect(listDnsRes.status).toBe(200);
      expect(listDnsRes.body.data).toHaveLength(1);

      // 10. Delete DNS failover record -> 204
      const deleteRes = await apiCall(
        "DELETE",
        `/v1/edge/dns-failover/${multiRecord.id}`,
        { token: adminToken },
      );
      expect(deleteRes.status).toBe(204);
      expect(
        await dbClient.db
          .select()
          .from(dnsFailoverRecords)
          .where(eq(dnsFailoverRecords.id, multiRecord.id)),
      ).toHaveLength(0);

      // 11. Reconnect Edge 2 and run POST /v1/edge/tls-sync -> all edges converge again
      const edge2TunnelReconnected = await connectEdgeDockerTunnel({
        baseUrl: app.baseUrl!,
        nodeId: edge2Id,
        nodeSigningKey: edge2Keys.signingKey,
        cpKeyId,
        cpPubPem,
        executorSim: remoteEdgeExecutorSim,
      });
      try {
        const resyncRes = await apiCall<{ data: EdgeTlsFleetStatusDto }>(
          "POST",
          "/v1/edge/tls-sync",
          { token: adminToken, body: { clusterId: "cluster_default" } },
        );
        expect(resyncRes.status).toBe(200);
        expect(resyncRes.body.data.convergedEdges).toBe(2);
        expect(resyncRes.body.data.allConverged).toBe(true);
      } finally {
        edge2TunnelReconnected.close();
      }

      // 12. Verify ACME broker certificates are labeled source="acme" in admin inventory,
      //     excluded from filter=manual and customer manual endpoints, and superseded on renewal.
      const manualInv = await apiCall<{ data: Array<{ source: string; certificateId: string | null }> }>(
        "GET",
        "/v1/admin/tls-certificates?filter=manual",
        { token: adminToken },
      );
      expect(manualInv.status).toBe(200);
      expect(manualInv.body.data.every((item) => item.source === "manual")).toBe(true);
      expect(manualInv.body.data.some((item) => item.certificateId === issued.certificateId)).toBe(false);

      const autoInv = await apiCall<{ data: Array<{ source: string; certificateId: string | null }> }>(
        "GET",
        "/v1/admin/tls-certificates?filter=automatic",
        { token: adminToken },
      );
      expect(autoInv.status).toBe(200);
      expect(autoInv.body.data.some((item) => item.certificateId === issued.certificateId && item.source === "acme")).toBe(
        true,
      );

      const [acmeSite] = await dbClient.db
        .select({ id: sites.id })
        .from(sites)
        .where(eq(sites.organizationId, "org_acme"))
        .limit(1);
      if (acmeSite) {
        const custManualList = await apiCall<{ data: Array<{ id: string; source: string }> }>(
          "GET",
          `/v1/organizations/org_acme/managed-sites/${acmeSite.id}/tls-certificates`,
          { token: customerToken },
        );
        expect(custManualList.status).toBe(200);
        expect(custManualList.body.data.some((c) => c.id === issued.certificateId)).toBe(false);

        const custManualGet = await apiCall(
          "GET",
          `/v1/organizations/org_acme/managed-sites/${acmeSite.id}/tls-certificates/${issued.certificateId}`,
          { token: customerToken },
        );
        expect(custManualGet.status).toBe(404);
      }

      // Renewing for the exact same sorted domain set retires the previous ACME version to "inactive"
      const renewRes = await apiCall<{ data: AcmeIssueResultDto }>(
        "POST",
        "/v1/certificates/acme/issue",
        {
          token: adminToken,
          body: {
            organizationId: "org_acme",
            domains: ["www.edge-acme.example.test", "edge-acme.example.test"],
            challengeKind: "http-01",
          },
        },
      );
      expect(renewRes.status, renewRes.raw).toBe(201);
      const renewed = AcmeIssueResultDtoSchema.parse(renewRes.body.data);
      const [oldVer] = await dbClient.db
        .select()
        .from(tlsCertificateVersions)
        .where(eq(tlsCertificateVersions.id, issued.versionId));
      const [oldCert] = await dbClient.db
        .select()
        .from(tlsCertificates)
        .where(eq(tlsCertificates.id, issued.certificateId));
      const [newVer] = await dbClient.db
        .select()
        .from(tlsCertificateVersions)
        .where(eq(tlsCertificateVersions.id, renewed.versionId));
      const secondCertId = (issueRes2.body as { data: AcmeIssueResultDto }).data.certificateId;
      const [secondCert] = await dbClient.db
        .select()
        .from(tlsCertificates)
        .where(eq(tlsCertificates.id, secondCertId));

      expect(oldVer?.status).toBe("inactive");
      expect(oldCert?.activeVersionId).toBeNull();
      expect(newVer?.status).toBe("active");
      // Unrelated ACME certificate for another domain stays active
      expect(secondCert?.activeVersionId).toBeTruthy();
    } finally {
      edge2Tunnel.close();
    }
  });

  it("rejects private/metadata ACME URLs when allowLoopbackForTest is false and turns non-JSON responses into CERTIFICATE_APPLY_FAILED", async () => {
    const validator = new TlsCertificateValidator({ trustAnchors: [pki.root.pem] });
    const tlsPublish = new TlsPublishService(dbClient, localExecutorSim, {
      secretsMasterKey: MASTER_KEY,
    } as never);

    const lockedBroker = new AcmeBrokerService(
      dbClient,
      { secretsMasterKey: MASTER_KEY } as never,
      validator,
      tlsPublish,
      {
        allowLoopbackForTest: false,
        fetchImpl: (async () => {
          throw new Error("Should not fetch disallowed SSRF target");
        }) as typeof fetch,
      },
    );

    await expect(
      lockedBroker.issueCertificate({
        organizationId: "org_acme",
        domains: ["ssrf.example.test"],
        challengeKind: "http-01",
        directoryUrl: "http://169.254.169.254/latest/meta-data",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      lockedBroker.issueCertificate({
        organizationId: "org_acme",
        domains: ["ssrf.example.test"],
        challengeKind: "http-01",
        directoryUrl: "https://10.0.0.1/directory",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const htmlBroker = new AcmeBrokerService(
      dbClient,
      { secretsMasterKey: MASTER_KEY } as never,
      validator,
      tlsPublish,
      {
        allowLoopbackForTest: false,
        directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
        fetchImpl: (async () =>
          new Response("<html>502 Bad Gateway</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          })) as typeof fetch,
      },
    );

    await expect(
      htmlBroker.issueCertificate({
        organizationId: "org_acme",
        domains: ["badjson.example.test"],
        challengeKind: "http-01",
      }),
    ).rejects.toMatchObject({
      name: "ControlPlaneError",
      code: "CERTIFICATE_APPLY_FAILED",
    });

    const oversizedBroker = new AcmeBrokerService(
      dbClient,
      { secretsMasterKey: MASTER_KEY } as never,
      validator,
      tlsPublish,
      {
        allowLoopbackForTest: false,
        directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
        fetchImpl: (async () =>
          new Response("x".repeat(300 * 1024), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch,
      },
    );

    await expect(
      oversizedBroker.issueCertificate({
        organizationId: "org_acme",
        domains: ["oversized.example.test"],
        challengeKind: "http-01",
      }),
    ).rejects.toMatchObject({
      name: "ControlPlaneError",
      code: "CERTIFICATE_APPLY_FAILED",
    });
  });

  it("preserves previous activeIps and healthStatus when dnsSyncPort throws, and excludes out-of-zone records in renderClusterZone", async () => {
    let failSync = false;
    const flakyPort: DnsRecordSyncPort = {
      async syncARecords(_hostname, ips) {
        if (failSync) {
          throw new Error("DNS provider upstream timeout");
        }
        return {
          providerRecordIds: Object.fromEntries(ips.map((ip, idx) => [ip, `prov_${String(idx + 1)}`])),
        };
      },
    };
    const failoverService = new EdgeDnsFailoverService(dbClient, undefined, flakyPort);

    const first = await failoverService.upsertRecord({
      clusterId: "cluster_default",
      organizationId: "org_acme",
      hostname: "app.zone-a.example.test",
      mode: "static-single-a",
      ttlSeconds: 30,
    });
    expect(first.activeIps).toEqual(["198.51.100.10"]);
    expect(first.healthStatus).toBe("healthy");
    expect(first.lastError).toBeNull();
    expect(first.lastSyncedAt).toBeTruthy();

    // Update Edge IP and make provider throw on next sync -> previous activeIps, providerRecordIds & healthStatus remain intact
    await dbClient.db
      .update(hosts)
      .set({ ipv4Address: "203.0.113.99" })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));
    failSync = true;

    const failedSync = await failoverService.syncRecord(first.id);
    expect(failedSync.activeIps).toEqual(["198.51.100.10"]);
    expect(failedSync.healthStatus).toBe("healthy");
    expect(failedSync.lastSyncedAt).toBe(first.lastSyncedAt);
    expect(failedSync.lastError).toContain("DNS provider upstream timeout");

    const [persisted] = await dbClient.db
      .select()
      .from(dnsFailoverRecords)
      .where(eq(dnsFailoverRecords.id, first.id));
    expect(persisted?.activeIps).toEqual(["198.51.100.10"]);
    expect(persisted?.providerRecordIds).toEqual({ "198.51.100.10": "prov_1" });
    expect(persisted?.healthStatus).toBe("healthy");

    // Add an out-of-zone record on the same cluster and verify renderClusterZone excludes it
    failSync = false;
    await failoverService.upsertRecord({
      clusterId: "cluster_default",
      organizationId: "org_acme",
      hostname: "unrelated.other-domain.net",
      mode: "static-single-a",
      ttlSeconds: 30,
    });
    const rendered = await failoverService.renderClusterZone("cluster_default");
    expect(rendered.zoneText).toContain("$ORIGIN zone-a.example.test.");
    expect(rendered.zoneText).toContain("app.zone-a.example.test.");
    expect(rendered.zoneText).not.toContain("unrelated.other-domain.net");
  });

  it("fans out publishToEdgeFleet concurrently so a slow/offline Edge Node does not block healthy Edge Nodes", async () => {
    // Enroll a second Edge Node without connecting its tunnel so it will reject/fail,
    // while using a controlled NodeRouter mock that stalls Edge 2 until Edge 1 finishes.
    const fdRes = await apiCall<{ data: { id: string } }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Slow Edge FD",
        slug: "slow-edge-fd",
        providerLabel: "hetzner",
      },
    });
    expect(fdRes.status).toBe(201);

    const enrRes = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: fdRes.body.data.id,
        label: "edge-slow",
        intendedRoles: ["edge"],
      },
    });
    expect(enrRes.status).toBe(201);

    const slowKeys = generateEd25519IpcKeyPair("edge-slow");
    const enrolled = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: enrRes.body.data.enrollmentToken,
        hostname: "aaa-slow-edge.example.test",
        ipv4Address: "203.0.113.55",
        wireguardPublicKey: Buffer.alloc(32, 33).toString("base64"),
        ipcEd25519PublicKey: slowKeys.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
    });
    expect(enrolled.status).toBe(201);
    const slowEdgeId = enrolled.body.data.nodeId as string;

    // Notice "aaa-slow-edge.example.test" sorts BEFORE "acme-primary" alphabetically.
    // A sequential loop would deadlock waiting on Edge 2 before ever contacting Edge 1!
    let releaseSlowEdge!: () => void;
    const slowEdgeGate = new Promise<void>((resolve) => {
      releaseSlowEdge = resolve;
    });
    let healthyFinished = false;

    const fakeRouter = {
      async getExecutorForHost(hostId: string) {
        if (hostId === slowEdgeId) {
          await slowEdgeGate;
          throw new Error("Simulated slow edge timeout");
        }
        return {
          async manualTls(req: Parameters<typeof localExecutorSim.manualTls>[0]) {
            const res = await localExecutorSim.manualTls(req);
            if (req.action === "publish") {
              healthyFinished = true;
              releaseSlowEdge();
            }
            return res;
          },
        };
      },
    };

    const concurrentPublish = new TlsPublishService(
      dbClient,
      localExecutorSim,
      { secretsMasterKey: MASTER_KEY } as never,
      undefined,
      fakeRouter as never,
    );

    const status = await concurrentPublish.publishToEdgeFleet("cluster_default");
    expect(healthyFinished).toBe(true);
    expect(status.totalEdges).toBe(2);
    expect(status.convergedEdges).toBe(1);
    expect(status.edges.find((e) => e.hostId === DEMO_IDS.hosts.acme)?.converged).toBe(true);
    expect(status.edges.find((e) => e.hostId === slowEdgeId)?.lastError).toContain("Simulated slow edge timeout");
  });

  it("clears certProblem, certRetryAt, and certAttempts on domains and app_stack_domains and skips reconcileAllClusters when zero edges converge", async () => {
    const db = dbClient.db;
    const [siteRow] = await db
      .select()
      .from(sites)
      .where(eq(sites.organizationId, "org_acme"))
      .limit(1);
    const [allocRow] = await db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.organizationId, "org_acme"))
      .limit(1);
    expect(siteRow).toBeDefined();
    expect(allocRow).toBeDefined();

    const retryAt = new Date(Date.now() + 3_600_000);
    await db.insert(domainsTable).values({
      id: "dom_acme_clear",
      siteId: siteRow!.id,
      organizationId: "org_acme",
      hostname: "clear-state.example.test",
      isPrimary: false,
      status: "active",
      certMode: "acme",
      certStatus: "failed",
      certProblem: "rate_limited",
      certRetryAt: retryAt,
      certAttempts: 3,
    });
    await db.insert(appTemplates).values({
      id: "tpl_acme_clear",
      slug: "acme-clear-tpl",
      name: "ACME Clear App",
      category: "web",
    });
    await db.insert(appTemplateVersions).values({
      id: "tpv_acme_clear",
      templateId: "tpl_acme_clear",
      versionNumber: 1,
      source: "specVersion: 1",
      specVersion: 1,
      compiledSchema: {},
      specHash: "0".repeat(64),
    });
    await db.insert(appStacks).values({
      id: "stk_acme_clear",
      organizationId: "org_acme",
      hostAllocationId: allocRow!.id,
      templateId: "tpl_acme_clear",
      templateVersionId: "tpv_acme_clear",
      name: "ACME Clear Stack",
      status: "running",
    });
    await db.insert(appStackComponents).values({
      stackId: "stk_acme_clear",
      organizationId: "org_acme",
      componentKey: "web",
    });
    await db.insert(appStackDomains).values({
      id: "asd_acme_clear",
      stackId: "stk_acme_clear",
      organizationId: "org_acme",
      componentKey: "web",
      internalPort: 80,
      hostname: "clear-app.example.test",
      status: "active",
      certStatus: "failed",
      certProblem: "rate_limited",
      certRetryAt: retryAt,
      certAttempts: 4,
    });

    const validator = new TlsCertificateValidator({ trustAnchors: [pki.root.pem] });
    const reconcileAllSpy = vi.fn(async () => []);
    const publishStub = {
      publishToEdgeFleet: vi.fn(async () => ({
        desiredGeneration: 1,
        totalEdges: 2,
        convergedEdges: 0,
        allConverged: false,
        edges: [],
      })),
    } as unknown as TlsPublishService;
    const broker = new AcmeBrokerService(
      dbClient,
      { secretsMasterKey: MASTER_KEY } as never,
      validator,
      publishStub,
      {
        directoryUrl: acmeServer.directoryUrl,
        contactEmail: "tls@example.test",
        pollIntervalMs: 25,
        maxPollAttempts: 20,
        allowLoopbackForTest: true,
      },
      { reconcileAllClusters: reconcileAllSpy } as never,
    );

    await broker.issueCertificate({
      organizationId: "org_acme",
      domains: ["clear-state.example.test", "clear-app.example.test"],
      challengeKind: "http-01",
    });

    const [updatedDomain] = await db.select().from(domainsTable).where(eq(domainsTable.id, "dom_acme_clear"));
    const [updatedAppDomain] = await db
      .select()
      .from(appStackDomains)
      .where(eq(appStackDomains.id, "asd_acme_clear"));
    expect(updatedDomain).toMatchObject({
      certStatus: "active",
      certProblem: null,
      certRetryAt: null,
      certAttempts: 0,
    });
    expect(updatedAppDomain).toMatchObject({
      certStatus: "active",
      certProblem: null,
      certRetryAt: null,
      certAttempts: 0,
    });
    // Zero edges converged with totalEdges > 0 -> do NOT enable forceHttps via reconcileAllClusters().
    expect(reconcileAllSpy).not.toHaveBeenCalled();

    // When at least one edge converges, reconcileAllClusters() runs.
    (publishStub.publishToEdgeFleet as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      desiredGeneration: 2,
      totalEdges: 2,
      convergedEdges: 1,
      allConverged: false,
      edges: [],
    });
    await broker.issueCertificate({
      organizationId: "org_acme",
      domains: ["clear-state.example.test", "clear-app.example.test"],
      challengeKind: "http-01",
    });
    expect(reconcileAllSpy).toHaveBeenCalledTimes(1);
  });

  it("exposes GET /v1/edge/dns-failover/status and POST /v1/edge/dns-failover/:recordId/verify with RBAC, 404 handling, dry-run diff, and audit logging", async () => {
    expect((await apiCall("GET", "/v1/edge/dns-failover/status")).status).toBe(401);
    expect(
      (await apiCall("GET", "/v1/edge/dns-failover/status", { token: customerToken })).status,
    ).toBe(403);
    expect(
      (await apiCall("POST", "/v1/edge/dns-failover/rec_missing/verify", { token: customerToken }))
        .status,
    ).toBe(403);

    const statusRes = await apiCall<{ data: EdgeDnsFailoverStatusDto }>(
      "GET",
      "/v1/edge/dns-failover/status",
      { token: adminToken },
    );
    expect(statusRes.status, statusRes.raw).toBe(200);
    const status = EdgeDnsFailoverStatusDtoSchema.parse(statusRes.body.data);
    expect(status.adapterMode).toBe("custom");
    expect(status.liveSyncReady).toBe(true);
    expect(status.supportedProviders).toEqual(
      expect.arrayContaining(["cloudflare", "hetzner", "ovh"]),
    );

    const missingVerify = await apiCall("POST", "/v1/edge/dns-failover/does_not_exist/verify", {
      token: adminToken,
    });
    expect(missingVerify.status).toBe(404);

    const upsertRes = await apiCall<{ data: DnsFailoverRecordDto }>(
      "PUT",
      "/v1/edge/dns-failover",
      {
        token: adminToken,
        body: {
          clusterId: "cluster_default",
          organizationId: "org_acme",
          hostname: "verify-custom.example.test",
          mode: "managed-multi-a",
          ttlSeconds: 30,
        },
      },
    );
    expect(upsertRes.status, upsertRes.raw).toBe(200);
    const record = DnsFailoverRecordDtoSchema.parse(upsertRes.body.data);
    const syncCountBefore = dnsSyncCalls.length;

    const verifyRes = await apiCall<{ data: EdgeDnsVerifyResultDto }>(
      "POST",
      `/v1/edge/dns-failover/${record.id}/verify`,
      { token: adminToken },
    );
    expect(verifyRes.status, verifyRes.raw).toBe(200);
    const verified = EdgeDnsVerifyResultDtoSchema.parse(verifyRes.body.data);
    expect(verified).toMatchObject({
      recordId: record.id,
      hostname: "verify-custom.example.test",
      adapterMode: "custom",
      status: "custom",
      provider: null,
      verified: true,
      inSync: true,
      remoteIps: ["198.51.100.10"],
      diff: {
        toCreate: [],
        toUpdate: [],
        toDelete: [],
        unchanged: ["198.51.100.10"],
      },
    });
    expect(dnsSyncCalls).toHaveLength(syncCountBefore);

    const audits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "edge.dns_failover.verify"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: "org_acme",
      action: "edge.dns_failover.verify",
      targetType: "dns_failover_record",
      targetId: record.id,
    });
    expect(audits[0]?.details).toMatchObject({
      hostname: "verify-custom.example.test",
      status: "custom",
      verified: true,
      inSync: true,
      provider: null,
    });
  });
});

describe("M2-B Integration — Live Cloudflare Adapter, Verify, Status & Auto-Reconcile", () => {
  it("wires default LiveDnsRecordSyncService with encrypted Cloudflare credentials, verifies without mutations, and auto-reconciles on Edge tunnel disconnect without leaking secrets", async () => {
    const cfSecretToken = "cf_live_secret_token_do_not_leak_98765";
    const cfZoneId = "zone_cf_example";
    let nextCfRecordId = 1;
    const cfRecords = new Map<
      string,
      { id: string; type: "A"; name: string; content: string; ttl: number; proxied: boolean }
    >();
    const cfRequests: Array<{ method: string; path: string; body: unknown }> = [];

    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${cfSecretToken}`);
      const parsedBody =
        typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : null;
      cfRequests.push({ method, path: `${url.pathname}${url.search}`, body: parsedBody });

      const jsonResponse = (payload: unknown, status = 200): Response =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (method === "GET" && url.pathname === "/client/v4/zones") {
        const name = url.searchParams.get("name");
        if (name === "example.test") {
          return jsonResponse({
            success: true,
            result: [{ id: cfZoneId, name: "example.test", status: "active" }],
          });
        }
        return jsonResponse({ success: true, result: [] });
      }

      const recordsBasePath = `/client/v4/zones/${cfZoneId}/dns_records`;
      if (method === "GET" && url.pathname === recordsBasePath) {
        const filterName = url.searchParams.get("name");
        const matched = [...cfRecords.values()].filter(
          (rec) => !filterName || rec.name === filterName,
        );
        return jsonResponse({
          success: true,
          result: matched,
          result_info: { page: 1, total_pages: 1 },
        });
      }

      if (method === "POST" && url.pathname === recordsBasePath) {
        const body = parsedBody as {
          type: "A";
          name: string;
          content: string;
          ttl: number;
          proxied: boolean;
        };
        const id = `cf_rec_${String(nextCfRecordId++)}`;
        const created = { id, ...body };
        cfRecords.set(id, created);
        return jsonResponse({ success: true, result: created });
      }

      if (url.pathname.startsWith(`${recordsBasePath}/`)) {
        const recordId = decodeURIComponent(url.pathname.slice(recordsBasePath.length + 1));
        if (method === "PATCH") {
          const existing = cfRecords.get(recordId);
          if (!existing) {
            return jsonResponse({ success: false, errors: [{ message: "Record not found" }] }, 404);
          }
          const body = parsedBody as {
            type: "A";
            name: string;
            content: string;
            ttl: number;
            proxied: boolean;
          };
          const updated = { id: recordId, ...body };
          cfRecords.set(recordId, updated);
          return jsonResponse({ success: true, result: updated });
        }
        if (method === "DELETE") {
          cfRecords.delete(recordId);
          return jsonResponse({ success: true, result: { id: recordId } });
        }
      }

      return jsonResponse({ success: false, errors: [{ message: `Unexpected request ${method} ${url.pathname}` }] }, 404);
    };

    const dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      seedPhase1: true,
      enableDevOidc: true,
      runtimeBackend: "local-simulator",
      dockerExecutor: new InMemoryDockerSimulatorAdapter(),
      hostAgent: new InMemoryHostSimulatorAdapter(),
      liveDnsSyncOptions: { fetchImpl },
      edgeDnsReconcilerOptions: { minSyncIntervalMs: 0 },
      edgeDnsReconcileIntervalMs: null,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    const apiCall = async <T = Json>(
      method: string,
      urlPath: string,
      options?: { readonly token?: string; readonly body?: unknown },
    ): Promise<{ status: number; raw: string; body: T }> => {
      const headers: Record<string, string> = {};
      if (options?.token) headers["Authorization"] = `Bearer ${options.token}`;
      if (options?.body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${app.baseUrl!}${urlPath}`, {
        method,
        headers,
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
      const raw = await res.text();
      return {
        status: res.status,
        raw,
        body: (raw ? JSON.parse(raw) : {}) as T,
      };
    };

    let edge2Tunnel: Awaited<ReturnType<typeof connectEdgeDockerTunnel>> | null = null;
    try {
      const primaryEdgeId = DEMO_IDS.hosts.acme;
      await dbClient.db
        .update(hosts)
        .set({ nodeRoles: ["worker"] })
        .where(not(eq(hosts.id, primaryEdgeId)));
      await dbClient.db
        .update(hosts)
        .set({
          ipv4Address: "198.51.100.10",
          status: "ready",
          nodeRoles: ["control-plane", "edge", "worker", "data"],
          clusterId: "cluster_default",
          faultDomainId: "fd_default",
        })
        .where(eq(hosts.id, primaryEdgeId));

      const tokenRes = await apiCall<{ data: { accessToken: string } }>(
        "POST",
        "/v1/dev/auth/token",
        { body: { userId: "usr_infra" } },
      );
      expect(tokenRes.status).toBe(200);
      const adminToken = tokenRes.body.data.accessToken;

      const saveProviderRes = await apiCall("PATCH", "/v1/admin/dns-provider", {
        token: adminToken,
        body: {
          provider: "cloudflare",
          credentials: {
            CLOUDFLARE_DNS_API_TOKEN: cfSecretToken,
          },
        },
      });
      expect(saveProviderRes.status, saveProviderRes.raw).toBe(200);
      expect(saveProviderRes.raw).not.toContain(cfSecretToken);

      const initialStatusRes = await apiCall<{ data: EdgeDnsFailoverStatusDto }>(
        "GET",
        "/v1/edge/dns-failover/status",
        { token: adminToken },
      );
      expect(initialStatusRes.status, initialStatusRes.raw).toBe(200);
      const initialStatus = EdgeDnsFailoverStatusDtoSchema.parse(initialStatusRes.body.data);
      expect(initialStatus.adapterMode).toBe("live");
      expect(initialStatus.provider).toBe("cloudflare");
      expect(initialStatus.liveSyncReady).toBe(true);
      expect(initialStatusRes.raw).not.toContain(cfSecretToken);

      const fdRes = await apiCall<{ data: { id: string } }>("POST", "/v1/fault-domains", {
        token: adminToken,
        body: {
          clusterId: "cluster_default",
          name: "OVH GRA",
          slug: "ovh-gra-live",
          providerLabel: "ovh",
        },
      });
      expect(fdRes.status, fdRes.raw).toBe(201);

      const enrRes = await apiCall<{ data: NodeEnrollmentCreatedDto }>(
        "POST",
        "/v1/nodes/enrollments",
        {
          token: adminToken,
          body: {
            clusterId: "cluster_default",
            faultDomainId: fdRes.body.data.id,
            label: "edge-cf-2",
            intendedRoles: ["edge"],
          },
        },
      );
      expect(enrRes.status, enrRes.raw).toBe(201);

      const edge2Keys = generateEd25519IpcKeyPair("edge-cf-2");
      const enrolled2 = await apiCall("POST", "/v1/nodes/enroll", {
        body: {
          token: enrRes.body.data.enrollmentToken,
          hostname: "edge2-cf.example.test",
          ipv4Address: "203.0.113.20",
          wireguardPublicKey: SAMPLE_WG_PUB_EDGE_2,
          ipcEd25519PublicKey: edge2Keys.publicKeyPem,
          totalCpuMilli: 4000,
          totalMemoryBytes: "8589934592",
          totalStorageBytes: "53687091200",
        },
      });
      expect(enrolled2.status, enrolled2.raw).toBe(201);
      const edge2Id = enrolled2.body.data.nodeId as string;

      edge2Tunnel = await connectEdgeDockerTunnel({
        baseUrl: app.baseUrl!,
        nodeId: edge2Id,
        nodeSigningKey: edge2Keys.signingKey,
        cpKeyId: enrolled2.body.data.controlPlaneKeyId as string,
        cpPubPem: enrolled2.body.data.controlPlaneEd25519PublicKey as string,
        executorSim: new InMemoryDockerSimulatorAdapter(),
      });

      const upsertRes = await apiCall<{ data: DnsFailoverRecordDto }>(
        "PUT",
        "/v1/edge/dns-failover",
        {
          token: adminToken,
          body: {
            clusterId: "cluster_default",
            organizationId: "org_acme",
            hostname: "app.example.test",
            mode: "managed-multi-a",
            ttlSeconds: 30,
          },
        },
      );
      expect(upsertRes.status, upsertRes.raw).toBe(200);
      expect(upsertRes.raw).not.toContain(cfSecretToken);
      const record = DnsFailoverRecordDtoSchema.parse(upsertRes.body.data);
      expect(record.activeIps).toEqual(["198.51.100.10", "203.0.113.20"]);
      expect(record.healthyEdgeCount).toBe(2);
      expect(record.healthStatus).toBe("healthy");
      expect([...cfRecords.values()].map((r) => r.content).sort()).toEqual([
        "198.51.100.10",
        "203.0.113.20",
      ]);

      const mutationsBeforeVerify = cfRequests.filter((r) => r.method !== "GET").length;
      const verifyRes = await apiCall<{ data: EdgeDnsVerifyResultDto }>(
        "POST",
        `/v1/edge/dns-failover/${record.id}/verify`,
        { token: adminToken },
      );
      expect(verifyRes.status, verifyRes.raw).toBe(200);
      expect(verifyRes.raw).not.toContain(cfSecretToken);
      const verify = EdgeDnsVerifyResultDtoSchema.parse(verifyRes.body.data);
      expect(verify).toMatchObject({
        recordId: record.id,
        hostname: "app.example.test",
        adapterMode: "live",
        status: "connected",
        provider: "cloudflare",
        verified: true,
        inSync: true,
        zoneName: "example.test",
        remoteIps: ["198.51.100.10", "203.0.113.20"],
        diff: {
          toCreate: [],
          toUpdate: [],
          toDelete: [],
          unchanged: ["198.51.100.10", "203.0.113.20"],
        },
        error: null,
      });
      expect(cfRequests.filter((r) => r.method !== "GET")).toHaveLength(mutationsBeforeVerify);

      edge2Tunnel.close();
      edge2Tunnel = null;

      let finalStatus: EdgeDnsFailoverStatusDto | null = null;
      let finalStatusRaw = "";
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const res = await apiCall<{ data: EdgeDnsFailoverStatusDto }>(
          "GET",
          "/v1/edge/dns-failover/status",
          { token: adminToken },
        );
        expect(res.status).toBe(200);
        finalStatusRaw = res.raw;
        finalStatus = EdgeDnsFailoverStatusDtoSchema.parse(res.body.data);
        if (
          finalStatus.recentEvents.some(
            (evt) =>
              evt.recordId === record.id &&
              evt.outcome === "synced" &&
              evt.activeIps.length === 1 &&
              evt.activeIps[0] === "198.51.100.10",
          )
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(finalStatus?.recentEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            recordId: record.id,
            hostname: "app.example.test",
            outcome: "synced",
            previousIps: ["198.51.100.10", "203.0.113.20"],
            activeIps: ["198.51.100.10"],
            error: null,
          }),
        ]),
      );
      expect([...cfRecords.values()].map((r) => r.content)).toEqual(["198.51.100.10"]);
      expect(cfRequests.some((r) => r.method === "DELETE")).toBe(true);
      expect(finalStatusRaw).not.toContain(cfSecretToken);

      const recordsAfterRes = await apiCall<{ data: DnsFailoverRecordDto[] }>(
        "GET",
        "/v1/edge/dns-failover?clusterId=cluster_default",
        { token: adminToken },
      );
      expect(recordsAfterRes.status).toBe(200);
      expect(recordsAfterRes.body.data[0]?.activeIps).toEqual(["198.51.100.10"]);
      expect(recordsAfterRes.body.data[0]?.healthStatus).toBe("degraded");
      expect(recordsAfterRes.raw).not.toContain(cfSecretToken);

      const verifyAudits = await dbClient.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, "edge.dns_failover.verify"));
      expect(verifyAudits).toHaveLength(1);
      expect(verifyAudits[0]?.organizationId).toBe("org_acme");
      const allAudits = await dbClient.db.select().from(auditEvents);
      expect(JSON.stringify(allAudits)).not.toContain(cfSecretToken);
    } finally {
      edge2Tunnel?.close();
      await app.close();
      await dbClient.close();
    }
  });
});
