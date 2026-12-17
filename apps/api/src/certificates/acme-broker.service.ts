import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { isIP } from "node:net";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  AcmeIssueResultDtoSchema,
  RequestAcmeCertificateInputSchema,
  type AcmeChallengeKind,
  type AcmeIssueResultDto,
  type RequestAcmeCertificateInput,
} from "@hosting-panel/contracts";
import {
  and,
  bumpTlsDesiredGeneration,
  decryptAcmeAccountKey,
  deleteAcmeChallenge,
  domains as domainsTable,
  eq,
  findAcmeAccountByDirectory,
  getAcmeChallenge,
  inArray,
  insertTlsCertificateWithVersion,
  isNull,
  lockTlsPublishState,
  organizations,
  pruneExpiredAcmeChallenges,
  putAcmeChallenge,
  sites,
  tlsCertificateVersions,
  tlsCertificates,
  upsertAcmeAccount,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { ControlPlaneError, sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { TlsCertificateValidator } from "./tls-certificate-validator.js";
import { TlsPublishService } from "./tls-publish.service.js";

export const ACME_BROKER_OPTIONS = Symbol.for("hosting-panel.api.acmeBrokerOptions");

const DEFAULT_ACME_DIRECTORY_URL = "https://acme-v02.api.letsencrypt.org/directory";
const ACME_CHALLENGE_TTL_MS = 10 * 60_000;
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
  readonly status: string;
  readonly authorizations: readonly string[];
  readonly finalize: string;
  readonly certificate?: string;
}

interface AcmeAuthorizationResponse {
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

function assertSafeAcmeUrl(rawUrl: string, allowedProtocols: ReadonlySet<string>): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL is not a valid URL.");
  }
  if (!allowedProtocols.has(parsed.protocol) || parsed.username !== "" || parsed.password !== "") {
    throw new ControlPlaneError("VALIDATION_ERROR", "ACME URL uses an unsupported protocol or credentials.");
  }
  return parsed;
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

  /**
   * Issues an ACME v2 certificate using RFC 8555 (ES256 JWS, HTTP-01 challenge storage, pure DER CSR),
   * validates the issued leaf + chain, persists the AES-256-GCM encrypted key into `tls_certificates`,
   * and triggers per-Edge fleet TLS fan-out.
   */
  public async issueCertificate(input: IssueAcmeCertificateParams): Promise<AcmeIssueResultDto> {
    const parsed = RequestAcmeCertificateInputSchema.parse({
      organizationId: input.organizationId,
      domains: input.domains,
      challengeKind: input.challengeKind,
      ...(input.siteId !== undefined ? { siteId: input.siteId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    });

    if (parsed.challengeKind !== "http-01") {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        `Centralized ACME broker currently supports 'http-01' challenges only (got '${parsed.challengeKind}').`,
      );
    }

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

    const rawDirectoryUrl = (
      input.directoryUrl ??
      this.options.directoryUrl ??
      process.env["HP_ACME_DIRECTORY_URL"]?.trim() ??
      DEFAULT_ACME_DIRECTORY_URL
    ).trim();
    const dirUrlObj = assertSafeAcmeUrl(rawDirectoryUrl, new Set(["http:", "https:"]));
    const directoryUrl = dirUrlObj.toString();
    const allowedSubProtocols =
      dirUrlObj.protocol === "https:" ? new Set(["https:"]) : new Set(["http:", "https:"]);

    const directory = await this.#fetchDirectory(directoryUrl, allowedSubProtocols);
    let account = await this.#getOrCreateAccount(directoryUrl, directory, allowedSubProtocols);

    const orderCreation = await this.#createOrderWithAccountRecovery(
      directoryUrl,
      directory,
      account,
      normalizedDomains,
      allowedSubProtocols,
    );
    account = orderCreation.account;
    let order = orderCreation.order;
    const orderUrl = orderCreation.orderUrl;

    const insertedTokens: string[] = [];
    try {
      for (const authzUrl of order.authorizations) {
        assertSafeAcmeUrl(authzUrl, allowedSubProtocols);
        const authzRes = await this.#signedPostJson<AcmeAuthorizationResponse>(
          directoryUrl,
          directory,
          account,
          authzUrl,
          null,
        );
        const authz = authzRes.data;
        if (authz.status === "valid") {
          continue;
        }
        const httpChallenge = authz.challenges.find((c) => c.type === "http-01");
        if (!httpChallenge) {
          throw new ControlPlaneError(
            "CERTIFICATE_APPLY_FAILED",
            "ACME authorization did not provide an http-01 challenge.",
          );
        }
        if (!isValidAcmeHttp01Token(httpChallenge.token)) {
          throw new ControlPlaneError(
            "CERTIFICATE_APPLY_FAILED",
            "ACME server returned an invalid HTTP-01 challenge token.",
          );
        }
        assertSafeAcmeUrl(httpChallenge.url, allowedSubProtocols);

        const domainName = authz.identifier.value.trim().toLowerCase();
        const keyAuthorization = `${httpChallenge.token}.${account.jwkThumbprint}`;
        const expiresAt = new Date(this.#now().getTime() + ACME_CHALLENGE_TTL_MS);

        await putAcmeChallenge(this.dbClient.db, {
          token: httpChallenge.token,
          domain: domainName,
          keyAuthorization,
          expiresAt,
        });
        insertedTokens.push(httpChallenge.token);

        await this.#signedPostJson(
          directoryUrl,
          directory,
          account,
          httpChallenge.url,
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
      for (const token of insertedTokens) {
        await deleteAcmeChallenge(this.dbClient.db, token).catch(() => undefined);
      }
      await pruneExpiredAcmeChallenges(this.dbClient.db, this.#now()).catch(() => undefined);
    }

    const leafKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const leafPrivateKeyPem = leafKeyPair.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    const csrDer = buildEcP256CsrDer(normalizedDomains, leafKeyPair);

    if (order.status !== "valid") {
      assertSafeAcmeUrl(order.finalize, allowedSubProtocols);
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
    assertSafeAcmeUrl(order.certificate, allowedSubProtocols);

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

    const certName = (parsed.name?.trim() || `ACME (${normalizedDomains[0]!})`).slice(0, 120);
    const now = this.#now();

    const stored = await this.dbClient.db.transaction(async (tx) => {
      await lockTlsPublishState(tx);
      const inserted = await insertTlsCertificateWithVersion(
        tx as unknown as HostingPanelDatabase,
        {
          organizationId: parsed.organizationId,
          name: certName,
          source: "acme",
          autoRenew: true,
          createdForSiteId: parsed.siteId ?? null,
          createdByUserId: input.actorUserId ?? null,
          version: validatedMaterial,
          masterKey: this.config.secretsMasterKey,
        },
      );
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
          updatedAt: now,
        })
        .where(eq(tlsCertificates.id, inserted.certificateId));
      if (validatedMaterial.sanDns.length > 0) {
        await tx
          .update(domainsTable)
          .set({
            certStatus: "active",
            certExpiresAt: validatedMaterial.notAfter,
            updatedAt: now,
          })
          .where(
            and(
              eq(domainsTable.organizationId, parsed.organizationId),
              eq(domainsTable.certMode, "acme"),
              inArray(domainsTable.hostname, [...validatedMaterial.sanDns]),
            ),
          );
      }
      return inserted;
    });

    await this.tlsPublish.publishToEdgeFleet();

    return AcmeIssueResultDtoSchema.parse({
      certificateId: stored.certificateId,
      versionId: stored.versionId,
      domains: [...validatedMaterial.sanDns],
      source: "acme",
      notAfter: validatedMaterial.notAfter.toISOString(),
      edgeSyncTriggered: true,
    });
  }

  async #fetchDirectory(
    directoryUrl: string,
    allowedSubProtocols: ReadonlySet<string>,
  ): Promise<AcmeDirectory> {
    const res = await this.#fetchImpl(directoryUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    this.#recordNonce(directoryUrl, res.headers);
    if (!res.ok) {
      throw new ControlPlaneError(
        "CERTIFICATE_APPLY_FAILED",
        `ACME directory lookup failed with HTTP ${String(res.status)}.`,
      );
    }
    const raw = (await res.json()) as Partial<AcmeDirectory>;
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
    assertSafeAcmeUrl(raw.newNonce, allowedSubProtocols);
    assertSafeAcmeUrl(raw.newAccount, allowedSubProtocols);
    assertSafeAcmeUrl(raw.newOrder, allowedSubProtocols);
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
    allowedSubProtocols: ReadonlySet<string>,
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
      const parsedBody = res.bodyText ? (JSON.parse(res.bodyText) as { id?: string }) : {};
      const accountUrl = res.location ?? parsedBody.id ?? "";
      if (!accountUrl) {
        throw new ControlPlaneError(
          "CERTIFICATE_APPLY_FAILED",
          "ACME server did not return an account Location URL.",
        );
      }
      assertSafeAcmeUrl(accountUrl, allowedSubProtocols);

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
    allowedSubProtocols: ReadonlySet<string>,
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
      assertSafeAcmeUrl(orderUrl, allowedSubProtocols);
      return { account, order: res.data, orderUrl };
    } catch (err) {
      if (
        err instanceof AcmeProtocolError &&
        err.acmeType === "urn:ietf:params:acme:error:accountDoesNotExist"
      ) {
        const refreshed = await this.#getOrCreateAccount(
          directoryUrl,
          directory,
          allowedSubProtocols,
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
        assertSafeAcmeUrl(orderUrl, allowedSubProtocols);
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
    let res = await this.#fetchImpl(newNonceUrl, { method: "HEAD" });
    if (res.status === 405) {
      res = await this.#fetchImpl(newNonceUrl, { method: "GET" });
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
        data: (res.bodyText ? JSON.parse(res.bodyText) : {}) as T,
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

      const res = await this.#fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/jose+json",
          Accept: accept,
        },
        body: jwsBody,
      });
      this.#recordNonce(directoryUrl, res.headers);
      const bodyText = await res.text();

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
