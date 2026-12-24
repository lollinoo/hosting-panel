import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { BlockList, isIP } from "node:net";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  AcmeIssueResultDtoSchema,
  RequestAcmeCertificateInputSchema,
  type AcmeChallengeKind,
  type AcmeIssueResultDto,
  type ManualDnsRequest,
  type ManualDnsResult,
  type RequestAcmeCertificateInput,
} from "@hosting-panel/contracts";
import {
  and,
  asc,
  appStackDomains,
  bumpTlsDesiredGeneration,
  decryptAcmeAccountKey,
  deleteAcmeChallenge,
  domains as domainsTable,
  eq,
  findAcmeAccountByDirectory,
  getAcmeChallenge,
  getDnsProviderSettings,
  gt,
  inArray,
  insertTlsCertificateWithVersion,
  insertTlsCertificateVersion,
  isNull,
  lockTlsPublishState,
  lte,
  manualDnsOrders,
  not,
  organizations,
  pruneExpiredAcmeChallenges,
  putAcmeChallenge,
  sites,
  sql,
  tlsCertificateVersions,
  tlsCertificates,
  upsertAcmeAccount,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { ControlPlaneError, sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { createLiveDnsProviderAdapter, isLiveDnsFailoverProvider } from "../dns/providers/index.js";
import { ControlPlaneLeaderService, loopLeaseTtlMs, runWithLeaderIfEnabled } from "../runtime/control-plane-leader.service.js";
import type { DnsLookup } from "../sites/dns-check.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DNS_LOOKUP_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { TlsCertificateValidator, type ValidatedTlsMaterial } from "./tls-certificate-validator.js";
import { TlsPublishService } from "./tls-publish.service.js";

export const ACME_BROKER_OPTIONS = Symbol.for("hosting-panel.api.acmeBrokerOptions");

const RENEW_INTERVAL_MS = 60 * 60_000;
const DEFAULT_ACME_DIRECTORY_URL = "https://acme-v02.api.letsencrypt.org/directory";
const ACME_CHALLENGE_TTL_MS = 10 * 60_000;
const ACME_HTTP_TIMEOUT_MS = 15_000;
const ACME_MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_POLL_ATTEMPTS = 40;
const MAX_NONCE_RETRIES = 3;
const ACME_HTTP01_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AcmeBrokerOptions {
  readonly directoryUrl?: string;
  readonly contactEmail?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  readonly now?: () => Date;
  /** Test-only escape hatch permitting `http://127.0.0.1`, `http://[::1]`, or `http://localhost`. Defaults `false`. */
  readonly allowLoopbackForTest?: boolean;
}

export interface IssueAcmeCertificateParams extends RequestAcmeCertificateInput {
  readonly actorUserId?: string | null;
  readonly directoryUrl?: string;
}

interface AcmeDirectory {
  readonly newNonce: string;
  readonly newAccount: string;
  readonly newOrder: string;
  readonly revokeCert?: string;
  readonly keyChange?: string;
}

interface AcmeOrderResponse {
  readonly expires?: string;
  readonly status: string;
  readonly authorizations: readonly string[];
  readonly finalize: string;
  readonly certificate?: string;
}

interface AcmeAuthorizationResponse {
  readonly expires?: string;
  readonly identifier: { readonly type: string; readonly value: string };
  readonly status: string;
  readonly challenges: ReadonlyArray<{
    readonly type: string;
    readonly url: string;
    readonly token: string;
    readonly status: string;
  }>;
}

interface AcmeEcJwk {
  readonly crv: "P-256";
  readonly kty: "EC";
  readonly x: string;
  readonly y: string;
}

interface AcmeAccountContext {
  readonly directoryUrl: string;
  readonly accountUrl: string;
  readonly privateKey: KeyObject;
  readonly jwk: AcmeEcJwk;
  readonly jwkThumbprint: string;
}

interface AcmeOrderContext {
  readonly directoryUrl: string;
  readonly directory: AcmeDirectory;
  readonly account: AcmeAccountContext;
  readonly orderUrl: string;
}

interface ManualDnsTarget {
  organizationId: string;
  siteId: string;
  domainId: string;
  hostname: string;
}

/** Recheck ownership after network calls, in the same lock order as site moves and domain removal. */
export async function lockManualDnsTarget(tx: DatabaseExecutor, target: ManualDnsTarget): Promise<void> {
  const { organizationId, siteId, domainId, hostname } = target;
  const [site] = await tx.select({ id: sites.id }).from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.organizationId, organizationId))).for("share");
  if (!site) throw new ControlPlaneError("NOT_FOUND", "Requested site was not found.");
  const [domain] = await tx.select({ id: domainsTable.id }).from(domainsTable).where(and(
    eq(domainsTable.id, domainId), eq(domainsTable.siteId, siteId), eq(domainsTable.organizationId, organizationId),
    eq(domainsTable.hostname, hostname),
  )).for("share");
  if (!domain) throw new ControlPlaneError("NOT_FOUND", "Requested domain was not found.");
}

function dnsTxtValue(keyAuthorization: string): string {
  return createHash("sha256").update(keyAuthorization).digest("base64url");
}

export function isValidAcmeHttp01Token(token: string): boolean {
  return ACME_HTTP01_TOKEN_PATTERN.test(token);
}

/**
 * Converts an ASN.1 DER-encoded ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`)
 * into a fixed-width IEEE P1363 raw `(r || s)` buffer (64 bytes for P-256).
 */
export function derEcdsaToP1363(derSignature: Buffer, coordBytes = 32): Buffer {
  let offset = 0;
  if (derSignature[offset++] !== 0x30) {
    throw new Error("Invalid DER ECDSA signature: expected SEQUENCE");
  }

  const readLength = (): number => {
    const first = derSignature[offset++];
    if (first === undefined) {
      throw new Error("Truncated DER length");
    }
    if ((first & 0x80) === 0) {
      return first;
    }
    const numBytes = first & 0x7f;
    if (numBytes === 0 || numBytes > 2) {
      throw new Error("Unsupported DER length encoding");
    }
    let len = 0;
    for (let i = 0; i < numBytes; i += 1) {
      const b = derSignature[offset++];
      if (b === undefined) {
        throw new Error("Truncated DER length bytes");
      }
      len = (len << 8) | b;
    }
    return len;
  };

  const seqLen = readLength();
  if (offset + seqLen !== derSignature.length) {
    throw new Error("Invalid DER ECDSA signature length");
  }

  const readInt = (): Buffer => {
    if (derSignature[offset++] !== 0x02) {
      throw new Error("Invalid DER ECDSA signature: expected INTEGER");
    }
    const len = readLength();
    if (offset + len > derSignature.length) {
      throw new Error("Truncated DER INTEGER");
    }
    let slice = derSignature.subarray(offset, offset + len);
    offset += len;
    while (slice.length > coordBytes && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > coordBytes) {
      throw new Error("DER ECDSA coordinate exceeds curve size");
    }
    return slice;
  };

  const r = readInt();
  const s = readInt();
  if (offset !== derSignature.length) {
    throw new Error("Trailing bytes in DER ECDSA signature");
  }

  const out = Buffer.alloc(coordBytes * 2);
  r.copy(out, coordBytes - r.length);
  s.copy(out, coordBytes * 2 - s.length);
  return out;
}

// -- Minimal ASN.1 DER builder for PKCS#10 CSRs (zero external library) -------------------------------------------

function derLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(parts));
}

function derSet(...parts: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(parts));
}

function derInt(value: Buffer): Buffer {
  const needsZero = (value[0] ?? 0) & 0x80;
  return derTlv(0x02, needsZero ? Buffer.concat([Buffer.from([0x00]), value]) : value);
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map((segment) => Number(segment));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID '${dotted}'`);
  }
  const encoded: number[] = [40 * parts[0]! + parts[1]!];
  for (const part of parts.slice(2)) {
    const group: number[] = [part & 0x7f];
    let rest = Math.floor(part / 128);
    while (rest > 0) {
      group.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    encoded.push(...group);
  }
  return derTlv(0x06, Buffer.from(encoded));
}

function derUtf8(value: string): Buffer {
  return derTlv(0x0c, Buffer.from(value, "utf8"));
}

function derOctetString(content: Buffer): Buffer {
  return derTlv(0x04, content);
}

function derBitString(content: Buffer): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derContextConstructed(tagNumber: number, content: Buffer): Buffer {
  return derTlv(0xa0 | tagNumber, content);
}

function derDnsGeneralName(hostname: string): Buffer {
  return derTlv(0x82, Buffer.from(hostname, "ascii"));
}

/**
 * Builds a PKCS#10 DER Certificate Signing Request (`CertificationRequest`) signed with an ECDSA P-256 keypair,
 * embedding all DNS SAN entries (`2.5.29.17`) via `extensionRequest` (`1.2.840.113549.1.9.14`).
 */
export function buildEcP256CsrDer(
  domains: readonly string[],
  keyPair: { readonly privateKey: KeyObject; readonly publicKey: KeyObject },
): Buffer {
  if (domains.length === 0) {
    throw new Error("CSR requires at least one DNS domain");
  }
  const normalized = domains.map((d) => d.trim().toLowerCase());
  const cn = normalized[0]!;

  const version = derInt(Buffer.from([0x00]));
  const subject = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn))));
  const subjectPkInfo = keyPair.publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const sanExtensionValue = derSeq(...normalized.map((d) => derDnsGeneralName(d)));
  const sanExtension = derSeq(derOid("2.5.29.17"), derOctetString(sanExtensionValue));
  const extensions = derSeq(sanExtension);
  const extensionRequest = derSeq(derOid("1.2.840.113549.1.9.14"), derSet(extensions));
  const attributes = derContextConstructed(0, extensionRequest);

  const certificationRequestInfo = derSeq(version, subject, subjectPkInfo, attributes);
  // ecdsa-with-SHA256 (RFC 5758 §3.2: parameters omitted)
  const signatureAlgorithm = derSeq(derOid("1.2.840.10045.4.3.2"));
  const derSignature = sign("sha256", certificationRequestInfo, keyPair.privateKey);

  return derSeq(certificationRequestInfo, signatureAlgorithm, derBitString(derSignature));
}

/** Computes the canonical RFC 7638 JWK and SHA-256 JWK Thumbprint for an EC P-256 public key. */
export function computeJwkThumbprint(publicKey: KeyObject): {
  readonly jwk: AcmeEcJwk;
  readonly thumbprint: string;
} {
  const exported = publicKey.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
    y?: string;
  };
  if (
    exported.kty !== "EC" ||
    exported.crv !== "P-256" ||
    typeof exported.x !== "string" ||
    typeof exported.y !== "string"
  ) {
    throw new Error("ACME account key must be an ECDSA P-256 key");
  }
  const jwk: AcmeEcJwk = {
    crv: "P-256",
    kty: "EC",
    x: exported.x,
    y: exported.y,
  };
  // RFC 7638 §3.2: lexicographically ordered required EC members with no whitespace
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  const thumbprint = createHash("sha256").update(canonical, "utf8").digest("base64url");
  return { jwk, thumbprint };
}

const BLOCKED_ACME_V4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const BLOCKED_ACME_V6_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];

const blockedAcmeIps = new BlockList();
for (const [net, prefix] of BLOCKED_ACME_V4_RANGES) {
  blockedAcmeIps.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of BLOCKED_ACME_V6_RANGES) {
  blockedAcmeIps.addSubnet(net, prefix, "ipv6");
}

function normalizeUrlHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  const unwrapped = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return unwrapped.replace(/\.+$/, "");
}

function isDisallowedPrivateHostname(host: string): boolean {
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }
  const family = isIP(host);
  if (family === 4) {
    return blockedAcmeIps.check(host, "ipv4");
  }
  if (family === 6) {
    return blockedAcmeIps.check(host, "ipv6");
  }
  return !host.includes(".");
}

export function assertSafeAcmeUrl(rawUrl: string, allowLoopbackForTest = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL is not a valid URL.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL must not include credentials.");
  }

  const host = normalizeUrlHostname(parsed.hostname);
  if (!host) {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL is missing a valid host.");
  }

  const isExplicitTestLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";

  if (parsed.protocol === "http:") {
    if (!allowLoopbackForTest || !isExplicitTestLoopback) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "ACME URL must use https:// (http:// is forbidden outside test loopback).",
      );
    }
    return parsed;
  }

  if (parsed.protocol !== "https:") {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL uses an unsupported protocol.");
  }

  if (allowLoopbackForTest && isExplicitTestLoopback) {
    return parsed;
  }

  if (isDisallowedPrivateHostname(host)) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      "ACME URL targets a disallowed loopback, private, link-local, or internal host.",
    );
  }

  return parsed;
}

async function readBoundedText(res: Response, maxBytes = ACME_MAX_RESPONSE_BYTES): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLength = Number(contentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME server response exceeded maximum allowed size.",
      );
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME server response exceeded maximum allowed size.",
      );
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ControlPlaneError(
          "CERTIFICATE_APPLY_FAILED",
          "ACME server response exceeded maximum allowed size.",
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function parseAcmeJson<T>(bodyText: string, context: string): T {
  try {
    return JSON.parse(bodyText) as T;
  } catch {
    throw new ControlPlaneError(
      "CERTIFICATE_APPLY_FAILED",
      `ACME server returned invalid JSON for ${context}.`,
    );
  }
}

function canonicalDomainSetKey(domains: readonly string[]): string {
  return JSON.stringify([...new Set(domains.map((d) => d.trim().toLowerCase()))].sort());
}

function validateAndNormalizeAcmeDomains(
  rawDomains: readonly string[],
  challengeKind: AcmeChallengeKind,
): string[] {
  const unique = [...new Set(rawDomains.map((d) => d.trim().toLowerCase()))];
  if (unique.length === 0) {
    throw new ControlPlaneError("VALIDATION_ERROR", "At least one domain is required for ACME issuance.");
  }
  for (const domain of unique) {
    if (domain.length === 0 || domain.length > 253 || isIP(domain) !== 0) {
      throw new ControlPlaneError("VALIDATION_ERROR", "ACME domain must be a valid DNS hostname.");
    }
    const isWildcard = domain.startsWith("*.");
    if (isWildcard && challengeKind === "http-01") {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Wildcard domains require dns-01 challenge and cannot use http-01.",
      );
    }
    const base = isWildcard ? domain.slice(2) : domain;
    if (base.includes("*")) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Unsupported wildcard domain format.");
    }
    const labels = base.split(".");
    if (labels.length < 2 || labels.some((label) => !DNS_LABEL_PATTERN.test(label))) {
      throw new ControlPlaneError("VALIDATION_ERROR", "ACME domain must be a valid multi-label DNS hostname.");
    }
  }
  return unique;
}

function splitPemCertificateChain(pemChain: string): { leafPem: string; chainPem: string } {
  const blocks = pemChain.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) {
    throw new ControlPlaneError("CERTIFICATE_INVALID", "ACME server returned no X.509 certificate.");
  }
  const leafPem = `${blocks[0]!.trim()}\n`;
  const intermediates = blocks.slice(1).map((block) => block.trim());
  const chainPem = intermediates.length > 0 ? `${intermediates.join("\n")}\n` : "";
  return { leafPem, chainPem };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) return fallbackMs;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(Math.round(seconds * 1000), 50), 5_000);
  }
  return fallbackMs;
}

@Injectable()
export class AcmeBrokerService {
  #renewTimer: NodeJS.Timeout | null = null;
  #renewing: Promise<void> | null = null;
  #stopped = false;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => Date;
  readonly #pollIntervalMs: number;
  readonly #maxPollAttempts: number;
  readonly #noncesByDirectory = new Map<string, string[]>();
  readonly #accountLocks = new Map<string, Promise<unknown>>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(TlsCertificateValidator) private readonly validator: TlsCertificateValidator,
    @Inject(TlsPublishService) private readonly tlsPublish: TlsPublishService,
    @Optional() @Inject(ACME_BROKER_OPTIONS) private readonly options: AcmeBrokerOptions = {},
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(DNS_LOOKUP_TOKEN) private readonly dns?: DnsLookup,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.#now = options.now ?? (() => new Date());
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#maxPollAttempts = options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  }

  /** Resolves an active HTTP-01 challenge token from `acme_challenges` (null if malformed, missing, or expired). */
  public async resolveHttp01Challenge(token: string): Promise<string | null> {
    if (!isValidAcmeHttp01Token(token)) {
      return null;
    }
    const row = await getAcmeChallenge(this.dbClient.db, token, this.#now());
    return row ? row.keyAuthorization : null;
  }

  /** Run at startup and hourly, with one active renewal pass across the fleet. */
  public startRenewalLoop(): void {
    if (this.#renewTimer || this.#stopped) return;
    const run = () => {
      if (this.#renewing || this.#stopped) return;
      this.#renewing = runWithLeaderIfEnabled(
        this.leader, "loop:acme-renewal", loopLeaseTtlMs(RENEW_INTERVAL_MS),
        () => this.renewDueCertificates(),
      ).catch(() => {
        console.warn(JSON.stringify({ event: "acme_renewal_loop_failed" }));
      }).finally(() => { this.#renewing = null; });
    };
    run();
    this.#renewTimer = setInterval(run, RENEW_INTERVAL_MS);
    this.#renewTimer.unref();
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#renewTimer) clearInterval(this.#renewTimer);
    await this.#renewing;
  }

  /** Renew in the last third of validity, up to 30 days before expiry. */
  public async renewDueCertificates(now = this.#now()): Promise<number> {
    await this.dbClient.db.delete(manualDnsOrders).where(lte(manualDnsOrders.expiresAt, now));
    const v = tlsCertificateVersions;
    const c = tlsCertificates;
    const due = await this.dbClient.db.select({
      id: c.id, organizationId: c.organizationId, siteId: c.createdForSiteId,
      versionId: v.id, domains: v.sanDns, challengeKind: c.acmeChallenge,
    }).from(c).innerJoin(v, eq(c.activeVersionId, v.id))
      .where(and(
        eq(c.source, "acme"), eq(c.autoRenew, true), eq(v.status, "active"),
        sql`${v.notAfter} - least(interval '30 days', (${v.notAfter} - ${v.notBefore}) / 3) <= ${now.toISOString()}::timestamptz`,
      )).orderBy(asc(v.notAfter), asc(c.id));
    let renewed = 0;
    for (const row of due) {
      if (this.#stopped) break;
      try {
        await this.#issue({
          organizationId: row.organizationId, domains: row.domains, challengeKind: row.challengeKind,
          ...(row.siteId ? { siteId: row.siteId } : {}),
        }, row);
        renewed += 1;
      } catch {
        console.warn(JSON.stringify({ event: "acme_renewal_failed", certificateId: row.id }));
      }
    }
    return renewed;
  }

  /** Issue a validated certificate and distribute it to the Edge fleet. */
  public issueCertificate(input: IssueAcmeCertificateParams): Promise<AcmeIssueResultDto> {
    return this.#issue(input);
  }

  async #issue(
    input: IssueAcmeCertificateParams,
    renewal?: { id: string; versionId: string },
  ): Promise<AcmeIssueResultDto> {
    const parsed = RequestAcmeCertificateInputSchema.parse({
      organizationId: input.organizationId,
      domains: input.domains,
      challengeKind: input.challengeKind,
      ...(input.siteId !== undefined ? { siteId: input.siteId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    });

    const normalizedDomains = validateAndNormalizeAcmeDomains(parsed.domains, parsed.challengeKind);

    const [org] = await this.dbClient.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, parsed.organizationId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }

    if (parsed.siteId !== undefined) {
      const [site] = await this.dbClient.db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, parsed.siteId), eq(sites.organizationId, parsed.organizationId)))
        .limit(1);
      if (!site) {
        throw new ControlPlaneError("NOT_FOUND", "Requested site was not found in this organization.");
      }
    }

    const dns = parsed.challengeKind === "dns-01" ? await this.#dnsProvider() : null;
    const context = await this.#newOrder(normalizedDomains, this.#directoryUrl(input.directoryUrl));
    const { directoryUrl, directory, account, orderUrl } = context;
    let order = context.order;

    const insertedTokens: string[] = [];
    const cleanups: (() => Promise<void>)[] = [];
    try {
      for (const authzUrl of order.authorizations) {
        const proof = await this.#challenge(context, authzUrl, normalizedDomains, parsed.challengeKind);
        if (!proof) continue;
        const { challenge, domainName, keyAuthorization } = proof;
        if (dns) {
          const value = dnsTxtValue(keyAuthorization);
          try {
            cleanups.push(await dns.presentAcmeTxt(domainName, value));
          } catch {
            throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "Could not publish DNS-01 challenge.");
          }
          await this.#waitForTxt(`_acme-challenge.${domainName}`, value);
        } else {
          await putAcmeChallenge(this.dbClient.db, {
            token: challenge.token, domain: domainName, keyAuthorization,
            expiresAt: new Date(this.#now().getTime() + ACME_CHALLENGE_TTL_MS),
          });
          insertedTokens.push(challenge.token);
        }

        await this.#signedPostJson(
          directoryUrl,
          directory,
          account,
          challenge.url,
          {},
        );
      }

      if (order.status !== "ready" && order.status !== "valid") {
        order = await this.#pollOrderUntil(
          directoryUrl,
          directory,
          account,
          orderUrl,
          new Set(["ready", "valid"]),
        );
      }
    } finally {
      for (const cleanup of cleanups) {
        await cleanup().catch(() => console.warn(JSON.stringify({ event: "acme_txt_cleanup_failed" })));
      }
      for (const token of insertedTokens) {
        await deleteAcmeChallenge(this.dbClient.db, token).catch(() => undefined);
      }
      await pruneExpiredAcmeChallenges(this.dbClient.db, this.#now()).catch(() => undefined);
    }

    const validatedMaterial = await this.#finalize(context, order, normalizedDomains);
    const certName = (parsed.name?.trim() || `ACME (${normalizedDomains[0]!})`).slice(0, 120);
    const now = this.#now();

    const stored = await this.dbClient.db.transaction(async (tx) => {
      await lockTlsPublishState(tx);
      const db = tx as unknown as HostingPanelDatabase;
      const material = {
        organizationId: parsed.organizationId,
        createdByUserId: input.actorUserId ?? null,
        version: validatedMaterial,
        masterKey: this.config.secretsMasterKey,
      };
      if (renewal) {
        const [current] = await tx.select({ id: tlsCertificates.id }).from(tlsCertificates)
          .where(and(
            eq(tlsCertificates.id, renewal.id), eq(tlsCertificates.activeVersionId, renewal.versionId),
            eq(tlsCertificates.autoRenew, true), eq(tlsCertificates.source, "acme"),
          )).for("update");
        if (!current) throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "Certificate changed during renewal.");
      }
      const inserted = renewal
        ? { certificateId: renewal.id, ...await insertTlsCertificateVersion(db, { ...material, certificateId: renewal.id }) }
        : await insertTlsCertificateWithVersion(db, {
            ...material, name: certName, source: "acme", autoRenew: true, createdForSiteId: parsed.siteId ?? null,
          });
      const desiredGeneration = await bumpTlsDesiredGeneration(tx);
      await tx
        .update(tlsCertificateVersions)
        .set({
          status: "active",
          activatedAt: now,
          publishGeneration: desiredGeneration,
        })
        .where(eq(tlsCertificateVersions.id, inserted.versionId));
      await tx
        .update(tlsCertificates)
        .set({
          activeVersionId: inserted.versionId,
          acmeChallenge: parsed.challengeKind,
          updatedAt: now,
        })
        .where(eq(tlsCertificates.id, inserted.certificateId));

      // Retire older active ACME broker versions in the same organization covering the exact same sorted domain set.
      const targetDomainSetKey = canonicalDomainSetKey(validatedMaterial.sanDns);
      const activeAcmeVersions = await tx
        .select({
          versionId: tlsCertificateVersions.id,
          sanDns: tlsCertificateVersions.sanDns,
        })
        .from(tlsCertificateVersions)
        .innerJoin(tlsCertificates, eq(tlsCertificates.id, tlsCertificateVersions.certificateId))
        .where(
          and(
            eq(tlsCertificates.organizationId, parsed.organizationId),
            eq(tlsCertificates.source, "acme"),
            eq(tlsCertificateVersions.status, "active"),
            not(eq(tlsCertificateVersions.id, inserted.versionId)),
          ),
        );
      const supersededVersionIds = activeAcmeVersions
        .filter((row) => canonicalDomainSetKey(row.sanDns) === targetDomainSetKey)
        .map((row) => row.versionId);
      if (supersededVersionIds.length > 0) {
        await tx
          .update(tlsCertificateVersions)
          .set({ status: "inactive" })
          .where(inArray(tlsCertificateVersions.id, supersededVersionIds));
        await tx
          .update(tlsCertificates)
          .set({ activeVersionId: null, updatedAt: now })
          .where(inArray(tlsCertificates.activeVersionId, supersededVersionIds));
      }

      if (validatedMaterial.sanDns.length > 0) {
        const sanHostnames = [...validatedMaterial.sanDns];
        await tx
          .update(domainsTable)
          .set({
            certStatus: "active",
            certExpiresAt: validatedMaterial.notAfter,
            certProblem: null,
            certRetryAt: null,
            certAttempts: 0,
            updatedAt: now,
          })
          .where(
            and(
              eq(domainsTable.organizationId, parsed.organizationId),
              eq(domainsTable.certMode, "acme"),
              inArray(domainsTable.hostname, sanHostnames),
            ),
          );
        await tx
          .update(appStackDomains)
          .set({
            certStatus: "active",
            certExpiresAt: validatedMaterial.notAfter,
            certProblem: null,
            certRetryAt: null,
            certAttempts: 0,
            updatedAt: now,
          })
          .where(
            and(
              eq(appStackDomains.organizationId, parsed.organizationId),
              inArray(appStackDomains.hostname, sanHostnames),
              isNull(appStackDomains.removalRequestedAt),
            ),
          );
      }
      return inserted;
    });

    const fleetStatus = await this.tlsPublish.publishToEdgeFleet();
    if (fleetStatus.totalEdges === 0 || fleetStatus.convergedEdges > 0) {
      await this.edgeRouteReconciler?.reconcileAllClusters().catch(() => undefined);
    }

    return AcmeIssueResultDtoSchema.parse({
      certificateId: stored.certificateId,
      versionId: stored.versionId,
      domains: [...validatedMaterial.sanDns],
      source: "acme",
      notAfter: validatedMaterial.notAfter.toISOString(),
      edgeSyncTriggered: true,
    });
  }

  /** A manual order stays in the database while the operator edits DNS. No leaf key exists yet. */
  public async manualDns(
    target: ManualDnsTarget,
    request: ManualDnsRequest,
  ): Promise<Exclude<ManualDnsResult, { status: "issued" }> | { status: "validated"; material: ValidatedTlsMaterial }> {
    if (!this.dns?.lookupTxt) throw new ControlPlaneError("NOT_SUPPORTED", "TXT lookup is unavailable.");
    const db = this.dbClient.db;
    const table = manualDnsOrders;
    const directoryUrl = this.#directoryUrl();
    const { domainId, hostname } = target;
    const matches = and(
      eq(table.domainId, domainId), eq(table.siteId, target.siteId), eq(table.organizationId, target.organizationId),
      eq(table.hostname, hostname), eq(table.directoryUrl, directoryUrl),
    );
    const read = async () => (await db.select().from(table).where(and(matches, gt(table.expiresAt, this.#now()))))[0];
    let row = await read();
    if (!row && request.action === "start") {
      const names = validateAndNormalizeAcmeDomains([hostname], "dns-01");
      const context = await this.#newOrder(names, directoryUrl);
      const { order, orderUrl } = context;
      if (order.authorizations.length !== 1 || !["pending", "ready"].includes(order.status)) {
        throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "Unexpected ACME order.");
      }
      const proof = await this.#challenge(context, order.authorizations[0]!, names, "dns-01");
      const now = this.#now();
      const expiry = Math.min(now.getTime() + 86_400_000, ...[order.expires, proof?.expires].map(
        (value) => value === undefined ? Infinity : Date.parse(value),
      ));
      if (!Number.isFinite(expiry) || expiry <= now.getTime()) {
        throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "ACME order expired.");
      }
      const values = {
        ...target, directoryUrl, orderUrl, orderId: randomUUID(), expiresAt: new Date(expiry),
        challengeUrl: proof?.challenge.url ?? null,
        txtValue: proof ? dnsTxtValue(proof.keyAuthorization) : null,
      };
      // Concurrent starts share the first live order and never replace a displayed record.
      await db.transaction(async (tx) => {
        await lockManualDnsTarget(tx, target);
        await tx.insert(table).values(values).onConflictDoUpdate({
          target: table.domainId, set: values,
          setWhere: sql`${table.expiresAt} <= ${now.toISOString()}::timestamptz OR NOT (${matches})`,
        });
      });
      row = await read();
    }
    const gone = () => new ControlPlaneError("NOT_FOUND", "Manual DNS order is no longer available.");
    if (!row || (request.action !== "start" && row.orderId !== request.orderId)) throw gone();
    const record = row.txtValue ? { name: `_acme-challenge.${hostname}`, value: row.txtValue } : null;
    if (request.action === "start" || (request.action === "verify" && record &&
      !(await this.dns.lookupTxt(record.name).catch((): string[] => [])).includes(record.value))) {
      return { status: "pending", orderId: row.orderId, expiresAt: row.expiresAt.toISOString(), record };
    }

    // Only the request that consumes this exact order can ask the CA to validate it.
    const { orderId } = row;
    await db.transaction(async (tx) => {
      await lockManualDnsTarget(tx, target);
      const [claimed] = await tx.delete(table).where(and(
        matches, eq(table.orderId, orderId), gt(table.expiresAt, this.#now()),
      )).returning({ id: table.orderId });
      if (!claimed) throw gone();
    });
    if (request.action === "cancel") return { status: "cancelled" };

    const { orderUrl, challengeUrl } = row;
    const protocol = new URL(directoryUrl).protocol;
    this.#assertSafeSubUrl(orderUrl, protocol);
    const directory = await this.#fetchDirectory(directoryUrl, protocol);
    const account = await this.#getOrCreateAccount(directoryUrl, directory, protocol);
    if (challengeUrl) {
      this.#assertSafeSubUrl(challengeUrl, protocol);
      await this.#signedPostJson(directoryUrl, directory, account, challengeUrl, {});
    }
    const order = await this.#pollOrderUntil(directoryUrl, directory, account, orderUrl, new Set(["ready"]));
    const material = await this.#finalize({ directoryUrl, directory, account, orderUrl }, order, [hostname]);
    return { status: "validated", material };
  }

  #directoryUrl(override?: string): string {
    const url = override ?? this.options.directoryUrl ?? process.env["HP_ACME_DIRECTORY_URL"] ?? DEFAULT_ACME_DIRECTORY_URL;
    return assertSafeAcmeUrl(url.trim(), this.options.allowLoopbackForTest === true).toString();
  }

  async #newOrder(domains: string[], directoryUrl: string) {
    const protocol = new URL(directoryUrl).protocol;
    const directory = await this.#fetchDirectory(directoryUrl, protocol);
    const account = await this.#getOrCreateAccount(directoryUrl, directory, protocol);
    const created = await this.#createOrderWithAccountRecovery(directoryUrl, directory, account, domains, protocol);
    return { directoryUrl, directory, ...created };
  }

  async #challenge(context: AcmeOrderContext, authzUrl: string, domains: string[], kind: AcmeChallengeKind) {
    const { directoryUrl, directory, account } = context;
    const protocol = new URL(directoryUrl).protocol;
    this.#assertSafeSubUrl(authzUrl, protocol);
    const { data: authz } = await this.#signedPostJson<AcmeAuthorizationResponse>(
      directoryUrl, directory, account, authzUrl, null,
    );
    const domainName = authz.identifier.value.trim().toLowerCase();
    if (authz.identifier.type !== "dns" || !domains.some((d) => d.replace(/^\*\./, "") === domainName)) {
      throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "Unexpected ACME authorization identifier.");
    }
    if (authz.status === "valid") return null;
    const challenge = authz.challenges.find((c) => c.type === kind);
    if (authz.status !== "pending" || !challenge || !isValidAcmeHttp01Token(challenge.token)) {
      throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", `ACME authorization has no valid ${kind} challenge.`);
    }
    this.#assertSafeSubUrl(challenge.url, protocol);
    return { domainName, challenge, keyAuthorization: `${challenge.token}.${account.jwkThumbprint}`, expires: authz.expires };
  }

  async #finalize(context: AcmeOrderContext, order: AcmeOrderResponse, normalizedDomains: string[]) {
    const { directoryUrl, directory, account, orderUrl } = context;
    const directoryProtocol = new URL(directoryUrl).protocol;
    const leafKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const leafPrivateKeyPem = leafKeyPair.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    const csrDer = buildEcP256CsrDer(normalizedDomains, leafKeyPair);

    if (order.status !== "valid") {
      this.#assertSafeSubUrl(order.finalize, directoryProtocol);
      const finalizeRes = await this.#signedPostJson<AcmeOrderResponse>(
        directoryUrl,
        directory,
        account,
        order.finalize,
        { csr: csrDer.toString("base64url") },
      );
      order = finalizeRes.data;
      if (order.status !== "valid" || !order.certificate) {
        order = await this.#pollOrderUntil(
          directoryUrl,
          directory,
          account,
          orderUrl,
          new Set(["valid"]),
        );
      }
    }

    if (!order.certificate) {
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME order became valid without a certificate download URL.",
      );
    }
    this.#assertSafeSubUrl(order.certificate, directoryProtocol);

    let certPemRes: { bodyText: string; location: string | null; retryAfter: string | null };
    try {
      certPemRes = await this.#signedPostRaw(
        directoryUrl,
        directory,
        { privateKey: account.privateKey, kid: account.accountUrl },
        order.certificate,
        null,
        "application/pem-certificate-chain",
      );
    } catch (err) {
      if (err instanceof AcmeProtocolError) {
        throw err.toControlPlaneError();
      }
      throw err;
    }
    const { leafPem, chainPem } = splitPemCertificateChain(certPemRes.bodyText);

    const validatedMaterial = await this.validator.validate({
      leafPem,
      chainPem,
      privateKeyPem: leafPrivateKeyPem,
    });

    if (canonicalDomainSetKey(validatedMaterial.sanDns) !== canonicalDomainSetKey(normalizedDomains)) {
      throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "Issued certificate names differ from the request.");
    }
    return validatedMaterial;
  }

  async #dnsProvider() {
    const settings = await getDnsProviderSettings(this.dbClient.db, this.config.secretsMasterKey.toString("hex"));
    if (!settings || !isLiveDnsFailoverProvider(settings.provider) || !this.dns?.lookupTxt) {
      throw new ControlPlaneError("NOT_SUPPORTED", "DNS-01 requires a supported live DNS provider and TXT resolver.");
    }
    return createLiveDnsProviderAdapter(settings.provider, settings.credentials, { fetchImpl: this.#fetchImpl });
  }

  async #waitForTxt(name: string, value: string): Promise<void> {
    for (let attempt = 0; attempt < this.#maxPollAttempts && !this.#stopped; attempt++) {
      const records = await this.dns!.lookupTxt!(name).catch((): string[] => []);
      if (records.includes(value)) return;
      if (attempt + 1 < this.#maxPollAttempts) await sleep(this.options.pollIntervalMs ?? 3000);
    }
    throw new ControlPlaneError("CERTIFICATE_APPLY_FAILED", "DNS-01 challenge did not propagate.");
  }

  #assertSafeSubUrl(rawUrl: string, directoryProtocol: string): URL {
    const parsed = assertSafeAcmeUrl(rawUrl, this.options.allowLoopbackForTest === true);
    if (directoryProtocol === "https:" && parsed.protocol !== "https:") {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "ACME sub-resource URL must match the https:// directory protocol.",
      );
    }
    return parsed;
  }

  async #safeFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.#fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(ACME_HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof ControlPlaneError) {
        throw err;
      }
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME server request failed, redirected, or timed out.",
      );
    }
  }

  async #fetchDirectory(
    directoryUrl: string,
    directoryProtocol: string,
  ): Promise<AcmeDirectory> {
    const res = await this.#safeFetch(directoryUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    this.#recordNonce(directoryUrl, res.headers);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        `ACME directory lookup failed with HTTP ${String(res.status)}.`,
      );
    }
    const bodyText = await readBoundedText(res);
    const raw = parseAcmeJson<Partial<AcmeDirectory>>(bodyText, "directory");
    if (
      typeof raw.newNonce !== "string" ||
      typeof raw.newAccount !== "string" ||
      typeof raw.newOrder !== "string"
    ) {
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME directory response is missing required RFC 8555 endpoints.",
      );
    }
    this.#assertSafeSubUrl(raw.newNonce, directoryProtocol);
    this.#assertSafeSubUrl(raw.newAccount, directoryProtocol);
    this.#assertSafeSubUrl(raw.newOrder, directoryProtocol);
    return {
      newNonce: raw.newNonce,
      newAccount: raw.newAccount,
      newOrder: raw.newOrder,
      ...(typeof raw.revokeCert === "string" ? { revokeCert: raw.revokeCert } : {}),
      ...(typeof raw.keyChange === "string" ? { keyChange: raw.keyChange } : {}),
    };
  }

  async #withAccountLock<T>(directoryUrl: string, work: () => Promise<T>): Promise<T> {
    const prev = this.#accountLocks.get(directoryUrl) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.catch(() => undefined);
    this.#accountLocks.set(directoryUrl, tail);
    try {
      return await run;
    } finally {
      if (this.#accountLocks.get(directoryUrl) === tail) {
        this.#accountLocks.delete(directoryUrl);
      }
    }
  }

  async #getOrCreateAccount(
    directoryUrl: string,
    directory: AcmeDirectory,
    directoryProtocol: string,
    forceCreate = false,
  ): Promise<AcmeAccountContext> {
    return this.#withAccountLock(directoryUrl, async () => {
      if (!forceCreate) {
        const stored = await findAcmeAccountByDirectory(this.dbClient.db, directoryUrl);
        if (stored) {
          const privateKeyPem = decryptAcmeAccountKey(stored, this.config.secretsMasterKey);
          const privateKey = createPrivateKey(privateKeyPem);
          const publicKey = createPublicKey(privateKey);
          const { jwk, thumbprint } = computeJwkThumbprint(publicKey);
          return {
            directoryUrl,
            accountUrl: stored.accountUrl,
            privateKey,
            jwk,
            jwkThumbprint: thumbprint,
          };
        }
      }

      const keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateKeyPem = keyPair.privateKey.export({
        type: "pkcs8",
        format: "pem",
      }) as string;
      const { jwk, thumbprint } = computeJwkThumbprint(keyPair.publicKey);
      const contactEmail = this.options.contactEmail?.trim() || null;

      const payload: Record<string, unknown> = {
        termsOfServiceAgreed: true,
        ...(contactEmail ? { contact: [`mailto:${contactEmail}`] } : {}),
      };

      let res: { bodyText: string; location: string | null; retryAfter: string | null };
      try {
        res = await this.#signedPostRaw(
          directoryUrl,
          directory,
          { privateKey: keyPair.privateKey, jwk },
          directory.newAccount,
          payload,
        );
      } catch (err) {
        if (err instanceof AcmeProtocolError) {
          throw err.toControlPlaneError();
        }
        throw err;
      }
      const parsedBody = res.bodyText
        ? parseAcmeJson<{ id?: string }>(res.bodyText, "account registration")
        : {};
      const accountUrl = res.location ?? parsedBody.id ?? "";
      if (!accountUrl) {
        throw new ControlPlaneError(
          "CERTIFICATE_APPLY_FAILED",
          "ACME server did not return an account Location URL.",
        );
      }
      this.#assertSafeSubUrl(accountUrl, directoryProtocol);

      await upsertAcmeAccount(this.dbClient.db, {
        directoryUrl,
        accountUrl,
        contactEmail,
        privateKeyPem,
        masterKey: this.config.secretsMasterKey,
      });

      return {
        directoryUrl,
        accountUrl,
        privateKey: keyPair.privateKey,
        jwk,
        jwkThumbprint: thumbprint,
      };
    });
  }

  async #createOrderWithAccountRecovery(
    directoryUrl: string,
    directory: AcmeDirectory,
    account: AcmeAccountContext,
    normalizedDomains: readonly string[],
    directoryProtocol: string,
  ): Promise<{ account: AcmeAccountContext; order: AcmeOrderResponse; orderUrl: string }> {
    const orderPayload = {
      identifiers: normalizedDomains.map((domain) => ({ type: "dns", value: domain })),
    };

    try {
      const res = await this.#signedPostJson<AcmeOrderResponse>(
        directoryUrl,
        directory,
        account,
        directory.newOrder,
        orderPayload,
      );
      const orderUrl = res.location ?? "";
      if (!orderUrl) {
        throw new ControlPlaneError(
          "CERTIFICATE_APPLY_FAILED",
          "ACME server did not return an order Location URL.",
        );
      }
      this.#assertSafeSubUrl(orderUrl, directoryProtocol);
      return { account, order: res.data, orderUrl };
    } catch (err) {
      if (
        err instanceof AcmeProtocolError &&
        err.acmeType === "urn:ietf:params:acme:error:accountDoesNotExist"
      ) {
        const refreshed = await this.#getOrCreateAccount(
          directoryUrl,
          directory,
          directoryProtocol,
          true,
        );
        const res = await this.#signedPostJson<AcmeOrderResponse>(
          directoryUrl,
          directory,
          refreshed,
          directory.newOrder,
          orderPayload,
        );
        const orderUrl = res.location ?? "";
        if (!orderUrl) {
          throw new ControlPlaneError(
            "CERTIFICATE_APPLY_FAILED",
            "ACME server did not return an order Location URL.",
          );
        }
        this.#assertSafeSubUrl(orderUrl, directoryProtocol);
        return { account: refreshed, order: res.data, orderUrl };
      }
      if (err instanceof AcmeProtocolError) {
        throw err.toControlPlaneError();
      }
      throw err;
    }
  }

  async #pollOrderUntil(
    directoryUrl: string,
    directory: AcmeDirectory,
    account: AcmeAccountContext,
    orderUrl: string,
    targetStatuses: ReadonlySet<string>,
  ): Promise<AcmeOrderResponse> {
    for (let attempt = 0; attempt < this.#maxPollAttempts; attempt += 1) {
      const res = await this.#signedPostJson<AcmeOrderResponse>(
        directoryUrl,
        directory,
        account,
        orderUrl,
        null,
      );
      const order = res.data;
      if (order.status === "invalid") {
        throw new ControlPlaneError(
          "CERTIFICATE_APPLY_FAILED",
          "ACME order entered invalid state during validation.",
        );
      }
      if (targetStatuses.has(order.status)) {
        return order;
      }
      const waitMs = parseRetryAfterMs(res.retryAfter, this.#pollIntervalMs);
      await sleep(waitMs);
    }
    throw new ControlPlaneError(
      "CERTIFICATE_APPLY_FAILED",
      "Timed out waiting for ACME order to reach target state.",
    );
  }

  #recordNonce(directoryUrl: string, headers: Headers): void {
    const nonce = headers.get("replay-nonce")?.trim();
    if (!nonce) return;
    const queue = this.#noncesByDirectory.get(directoryUrl) ?? [];
    queue.push(nonce);
    if (queue.length > 8) {
      queue.shift();
    }
    this.#noncesByDirectory.set(directoryUrl, queue);
  }

  async #takeNonce(directoryUrl: string, newNonceUrl: string): Promise<string> {
    const queue = this.#noncesByDirectory.get(directoryUrl);
    const cached = queue?.shift();
    if (cached) {
      return cached;
    }
    let res = await this.#safeFetch(newNonceUrl, { method: "HEAD" });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 405) {
      res = await this.#safeFetch(newNonceUrl, { method: "GET" });
      await res.body?.cancel().catch(() => undefined);
    }
    this.#recordNonce(directoryUrl, res.headers);
    const fresh = this.#noncesByDirectory.get(directoryUrl)?.shift();
    if (!fresh) {
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        "ACME server did not provide a Replay-Nonce header.",
      );
    }
    return fresh;
  }

  async #signedPostJson<T>(
    directoryUrl: string,
    directory: AcmeDirectory,
    account: AcmeAccountContext,
    url: string,
    payload: unknown | null,
  ): Promise<{ data: T; location: string | null; retryAfter: string | null }> {
    try {
      const res = await this.#signedPostRaw(
        directoryUrl,
        directory,
        { privateKey: account.privateKey, kid: account.accountUrl },
        url,
        payload,
      );
      return {
        data: res.bodyText ? parseAcmeJson<T>(res.bodyText, "ACME order response") : ({} as T),
        location: res.location,
        retryAfter: res.retryAfter,
      };
    } catch (err) {
      if (err instanceof AcmeProtocolError) {
        if (err.acmeType === "urn:ietf:params:acme:error:accountDoesNotExist") {
          throw err;
        }
        throw err.toControlPlaneError();
      }
      throw err;
    }
  }

  async #signedPostRaw(
    directoryUrl: string,
    directory: AcmeDirectory,
    signer:
      | {
          readonly privateKey: KeyObject;
          readonly jwk: AcmeEcJwk;
          readonly kid?: never;
          readonly accountUrl?: never;
        }
      | {
          readonly privateKey: KeyObject;
          readonly kid: string;
          readonly jwk?: never;
          readonly accountUrl?: never;
        },
    url: string,
    payload: unknown | null,
    accept = "application/json",
  ): Promise<{ bodyText: string; location: string | null; retryAfter: string | null }> {
    for (let attempt = 0; attempt <= MAX_NONCE_RETRIES; attempt += 1) {
      const nonce = await this.#takeNonce(directoryUrl, directory.newNonce);
      const protectedHeader =
        signer.kid !== undefined
          ? { alg: "ES256", kid: signer.kid, nonce, url }
          : { alg: "ES256", jwk: signer.jwk, nonce, url };

      const protectedB64 = Buffer.from(JSON.stringify(protectedHeader), "utf8").toString("base64url");
      // RFC 8555 §6.3: POST-as-GET carries an empty payload string `""`.
      const payloadB64 =
        payload === null
          ? ""
          : Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const signingInput = `${protectedB64}.${payloadB64}`;
      const derSig = sign("sha256", Buffer.from(signingInput, "ascii"), signer.privateKey);
      const rawSig = derEcdsaToP1363(derSig, 32);
      const signatureB64 = rawSig.toString("base64url");

      const jwsBody = JSON.stringify({
        protected: protectedB64,
        payload: payloadB64,
        signature: signatureB64,
      });

      const res = await this.#safeFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/jose+json",
          Accept: accept,
        },
        body: jwsBody,
      });
      this.#recordNonce(directoryUrl, res.headers);
      const bodyText = await readBoundedText(res);

      if (res.ok) {
        return {
          bodyText,
          location: res.headers.get("location")?.trim() || null,
          retryAfter: res.headers.get("retry-after"),
        };
      }

      let problemType = "";
      let problemDetail = "";
      try {
        const parsedProblem = JSON.parse(bodyText) as { type?: unknown; detail?: unknown };
        if (typeof parsedProblem.type === "string") problemType = parsedProblem.type;
        if (typeof parsedProblem.detail === "string") problemDetail = parsedProblem.detail;
      } catch {
        // non-JSON problem response
      }

      if (
        res.status === 400 &&
        problemType === "urn:ietf:params:acme:error:badNonce" &&
        attempt < MAX_NONCE_RETRIES
      ) {
        continue;
      }

      throw new AcmeProtocolError(res.status, problemType, problemDetail);
    }

    throw new ControlPlaneError(
      "CERTIFICATE_APPLY_FAILED",
      "ACME request failed after Replay-Nonce retries.",
    );
  }
}

class AcmeProtocolError extends Error {
  public constructor(
    public readonly status: number,
    public readonly acmeType: string,
    public readonly acmeDetail: string,
  ) {
    super(acmeDetail || acmeType || `ACME HTTP ${String(status)}`);
    this.name = "AcmeProtocolError";
  }

  public toControlPlaneError(): ControlPlaneError {
    const safeDetail = this.acmeDetail
      ? sanitizePublicErrorMessage(this.acmeDetail).slice(0, 240)
      : `ACME server rejected request with HTTP ${String(this.status)}.`;
    return new ControlPlaneError("CERTIFICATE_APPLY_FAILED", safeDetail);
  }
}
