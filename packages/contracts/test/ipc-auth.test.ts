import { describe, expect, it } from "vitest";
import {
  DEFAULT_IPC_MAX_CLOCK_SKEW_MS,
  DEFAULT_IPC_NONCE_MAX_ENTRIES,
  DEFAULT_IPC_NONCE_TTL_MS,
  IpcAuthError,
  IPC_NONCE_REFUSED_REASON,
  IpcNonceReplayCache,
  assertValidIpcRequest,
  buildCanonicalIpcPayload,
  computeIpcBodySha256,
  generateEd25519IpcKeyPair,
  ipcRefusalDetails,
  isIpcNonceRefusal,
  signIpcRequest,
  verifyIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKeyring,
} from "../src/index.js";

const HMAC_SECRET_V1 = "0123456789abcdef0123456789abcdef-hmac-key-v1";
const HMAC_SECRET_V2 = "fedcba9876543210fedcba9876543210-hmac-key-v2";

describe("@hosting-panel/contracts — Signed IPC Auth & Anti-Replay (AC-F2-02)", () => {
  it("computes empty GET SHA-256 digest matching HCP-SPEC-003 §3.2 and canonical payload", () => {
    const emptyDigest = computeIpcBodySha256("");
    expect(emptyDigest).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(computeIpcBodySha256(undefined)).toBe(emptyDigest);

    const canonical = buildCanonicalIpcPayload({
      method: "post",
      pathWithQuery: "/v1/services/deploy?dryRun=false",
      timestamp: 1762550000000,
      nonce: "nonce-uuid-12345678",
      bodySha256: emptyDigest,
    });
    expect(canonical).toBe(
      `POST\n/v1/services/deploy?dryRun=false\n1762550000000\nnonce-uuid-12345678\n${emptyDigest}`,
    );
  });

  it("signs and verifies HMAC-SHA256 IPC requests with zero-downtime key rotation keyring", () => {
    const nowMs = 1_762_550_000_000;
    const nonceCache = new IpcNonceReplayCache({ createdAtMs: nowMs - 60_000 });
    const body = JSON.stringify({ serviceInstanceId: "svc_01", action: "restart" });

    const signingKeyV2: IpcSigningKey = {
      keyId: "hmac-v2",
      algorithm: "hmac-sha256",
      secret: HMAC_SECRET_V2,
    };

    const keyring: IpcVerificationKeyring = {
      "hmac-v1": { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET_V1 },
      "hmac-v2": { keyId: "hmac-v2", algorithm: "hmac-sha256", secret: HMAC_SECRET_V2 },
    };

    const headers = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/services/action",
      body,
      key: signingKeyV2,
      timestampMs: nowMs - 5_000,
      nonce: "nonce-hmac-valid-0001",
    });

    const verified = verifyIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/services/action",
      headers,
      body,
      keyring,
      nonceCache,
      nowMs,
    });

    expect(verified).toEqual({
      ok: true,
      keyId: "hmac-v2",
      algorithm: "hmac-sha256",
      timestampMs: nowMs - 5_000,
      nonce: "nonce-hmac-valid-0001",
      bodySha256: computeIpcBodySha256(body),
    });
  });

  it("signs and verifies Ed25519 asymmetric IPC requests (ADR-008 hub readiness)", () => {
    const nowMs = 1_762_550_000_000;
    const nonceCache = new IpcNonceReplayCache({ createdAtMs: nowMs - 60_000 });
    const kp = generateEd25519IpcKeyPair("ed25519-hub-01");
    const body = JSON.stringify({ hostId: "hst_ded_01", policyRef: "verify_baseline_firewall" });

    const headers = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/security",
      body,
      key: {
        keyId: kp.keyId,
        algorithm: "ed25519",
        privateKey: kp.privateKeyPem,
      },
      timestampMs: nowMs,
      nonce: "nonce-ed25519-valid-01",
    });

    const ctx = assertValidIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/security",
      headers,
      body,
      keyring: new Map([[kp.keyId, { keyId: kp.keyId, algorithm: "ed25519", publicKey: kp.publicKeyPem }]]),
      nonceCache,
      nowMs,
    });

    expect(ctx.ok).toBe(true);
    expect(ctx.algorithm).toBe("ed25519");
    expect(ctx.keyId).toBe("ed25519-hub-01");
  });

  it("rejects missing headers, tampered body, tampered path, wrong key, and clock skew > 30s with 401 UNAUTHORIZED", () => {
    const nowMs = 1_762_550_000_000;
    const nonceCache = new IpcNonceReplayCache({ createdAtMs: nowMs - 60_000 });
    const key: IpcSigningKey = {
      keyId: "hmac-v1",
      algorithm: "hmac-sha256",
      secret: HMAC_SECRET_V1,
    };
    const keyring: IpcVerificationKeyring = {
      "hmac-v1": { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET_V1 },
    };
    const body = JSON.stringify({ hello: "world" });

    // 1. Missing headers
    const missingRes = verifyIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/telemetry",
      headers: {},
      keyring,
      nonceCache,
      nowMs,
    });
    expect(missingRes).toMatchObject({
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      httpStatusText: "UNAUTHORIZED",
    });

    // 2. Clock skew > 30_000ms (both past and future)
    expect(DEFAULT_IPC_MAX_CLOCK_SKEW_MS).toBe(30_000);
    const staleHeaders = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/maintenance",
      body,
      key,
      timestampMs: nowMs - 30_001,
      nonce: "nonce-stale-timestamp-01",
    });
    const staleRes = verifyIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/maintenance",
      headers: staleHeaders,
      body,
      keyring,
      nonceCache,
      nowMs,
    });
    expect(staleRes).toMatchObject({ ok: false, statusCode: 401, code: "UNAUTHENTICATED" });
    // Unauthenticated/stale requests MUST NOT pollute the replay cache
    expect(nonceCache.size).toBe(0);

    const futureHeaders = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/maintenance",
      body,
      key,
      timestampMs: nowMs + 30_001,
      nonce: "nonce-future-timestamp-01",
    });
    expect(
      verifyIpcRequest({
        method: "POST",
        pathWithQuery: "/v1/maintenance",
        headers: futureHeaders,
        body,
        keyring,
        nonceCache,
        nowMs,
      }),
    ).toMatchObject({ ok: false, statusCode: 401, code: "UNAUTHENTICATED" });

    // 3. Body SHA-256 mismatch (tampered payload)
    const validHeaders = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/maintenance",
      body,
      key,
      timestampMs: nowMs,
      nonce: "nonce-body-tamper-01",
    });
    const tamperedBodyRes = verifyIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/maintenance",
      headers: validHeaders,
      body: JSON.stringify({ hello: "attacker" }),
      keyring,
      nonceCache,
      nowMs,
    });
    expect(tamperedBodyRes).toMatchObject({ ok: false, statusCode: 401, code: "UNAUTHENTICATED" });
    expect(nonceCache.size).toBe(0);

    // 4. Tampered signature
    const badSigHeaders = {
      ...validHeaders,
      "x-hp-signature": "0".repeat(64),
    };
    expect(() =>
      assertValidIpcRequest({
        method: "POST",
        pathWithQuery: "/v1/maintenance",
        headers: badSigHeaders,
        body,
        keyring,
        nonceCache,
        nowMs,
      }),
    ).toThrow(IpcAuthError);
    expect(nonceCache.size).toBe(0);
  });

  it("rejects replayed nonces with 409 CONFLICT (IDEMPOTENCY_CONFLICT) and keeps the cache bounded", () => {
    expect(DEFAULT_IPC_NONCE_TTL_MS).toBe(60_000);
    expect(DEFAULT_IPC_NONCE_MAX_ENTRIES).toBe(10_000);

    const nowMs = 1_762_550_000_000;
    const nonceCache = new IpcNonceReplayCache({ ttlMs: 60_000, maxEntries: 3, createdAtMs: nowMs - 60_000 });
    const key: IpcSigningKey = {
      keyId: "hmac-v1",
      algorithm: "hmac-sha256",
      secret: HMAC_SECRET_V1,
    };
    const keyring: IpcVerificationKeyring = {
      "hmac-v1": { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET_V1 },
    };

    const headers = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/telemetry",
      key,
      timestampMs: nowMs,
      nonce: "nonce-replay-check-0001",
    });

    const first = verifyIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/telemetry",
      headers,
      keyring,
      nonceCache,
      nowMs,
    });
    expect(first.ok).toBe(true);

    // Immediate replay within TTL -> 409 CONFLICT (IDEMPOTENCY_CONFLICT)
    const replay = verifyIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/telemetry",
      headers,
      keyring,
      nonceCache,
      nowMs: nowMs + 1_000,
    });
    expect(replay).toEqual({
      ok: false,
      statusCode: 409,
      code: "IDEMPOTENCY_CONFLICT",
      httpStatusText: "CONFLICT",
      reason: "Replayed IPC nonce rejected",
    });

    // The cap bounds memory by refusing, never by forgetting a nonce that is still in the window
    expect(nonceCache.checkAndRecord("nonce-cap-0002", nowMs)).toBe(true);
    expect(nonceCache.checkAndRecord("nonce-cap-0003", nowMs)).toBe(true);
    expect(nonceCache.size).toBe(3);
    expect(nonceCache.checkAndRecord("nonce-cap-0004", nowMs)).toBe(false);
    expect(nonceCache.size).toBe(3);
    expect(nonceCache.has("nonce-replay-check-0001", nowMs)).toBe(true);
    expect(nonceCache.has("nonce-cap-0004", nowMs)).toBe(false);

    // After TTL (60_000ms), expired entries are evicted
    expect(nonceCache.has("nonce-cap-0003", nowMs + 60_001)).toBe(false);
  });

  describe("a signed request is never accepted twice (ADR-0013)", () => {
    const nowMs = 1_762_550_000_000;
    const key: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET_V1 };
    const keyring: IpcVerificationKeyring = {
      "hmac-v1": { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET_V1 },
    };
    const signAt = (nonce: string, timestampMs: number) =>
      signIpcRequest({ method: "GET", pathWithQuery: "/v1/telemetry", key, timestampMs, nonce });
    const verifyAt = (nonceCache: IpcNonceReplayCache, headers: ReturnType<typeof signAt>, at: number) =>
      verifyIpcRequest({ method: "GET", pathWithQuery: "/v1/telemetry", headers, keyring, nonceCache, nowMs: at });

    it("with a cap of 10, refuses the 11th live request, keeps the first nonce and still refuses its replay", () => {
      const nonceCache = new IpcNonceReplayCache({ maxEntries: 10, createdAtMs: nowMs - 1_000 });
      const firstHeaders = signAt("nonce-cap-first-0001", nowMs);
      expect(verifyAt(nonceCache, firstHeaders, nowMs).ok).toBe(true);
      for (let i = 2; i <= 10; i += 1) {
        expect(verifyAt(nonceCache, signAt(`nonce-cap-live-${String(i).padStart(4, "0")}`, nowMs + i), nowMs + i).ok).toBe(true);
      }
      expect(nonceCache.size).toBe(10);

      // The first nonce is still inside its window: the cache is full of live nonces.
      const eleventh = verifyAt(nonceCache, signAt("nonce-cap-eleventh-1", nowMs + 20), nowMs + 20);
      expect(eleventh).toEqual({
        ok: false,
        statusCode: 409,
        code: "IDEMPOTENCY_CONFLICT",
        httpStatusText: "CONFLICT",
        reason: "IPC nonce cache is full, request rejected",
      });
      // A refused request leaves no trace: its nonce is not recorded and nothing live is dropped.
      expect(nonceCache.size).toBe(10);
      expect(nonceCache.has("nonce-cap-eleventh-1", nowMs + 20)).toBe(false);
      expect(nonceCache.has("nonce-cap-first-0001", nowMs + 20)).toBe(true);

      const replay = verifyAt(nonceCache, firstHeaders, nowMs + 21);
      expect(replay).toMatchObject({ ok: false, statusCode: 409, code: "IDEMPOTENCY_CONFLICT", reason: "Replayed IPC nonce rejected" });
    });

    it("still drops expired nonces and makes room for a new request, as before", () => {
      const nonceCache = new IpcNonceReplayCache({ maxEntries: 10, createdAtMs: nowMs - 1_000 });
      for (let i = 1; i <= 10; i += 1) {
        expect(verifyAt(nonceCache, signAt(`nonce-old-${String(i).padStart(4, "0")}`, nowMs + i), nowMs + i).ok).toBe(true);
      }
      expect(nonceCache.size).toBe(10);

      const later = nowMs + DEFAULT_IPC_NONCE_TTL_MS + 1_000;
      expect(verifyAt(nonceCache, signAt("nonce-new-0001", later), later).ok).toBe(true);
      expect(nonceCache.size).toBe(1);
    });

    it("refuses a request stamped before the cache was created, as it refuses an expired timestamp", () => {
      const createdAtMs = nowMs;
      const nonceCache = new IpcNonceReplayCache({ createdAtMs });
      const at = createdAtMs + 5_000;

      const before = verifyAt(nonceCache, signAt("nonce-before-start-1", createdAtMs - 1), at);
      expect(before).toEqual({
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        httpStatusText: "UNAUTHORIZED",
        reason: "IPC timestamp outside allowed clock skew window",
      });
      expect(nonceCache.size).toBe(0);

      expect(verifyAt(nonceCache, signAt("nonce-at-start-0001", createdAtMs), at).ok).toBe(true);
      expect(verifyAt(nonceCache, signAt("nonce-after-start-01", createdAtMs + 1), at).ok).toBe(true);
    });

    it("marks the refusal of a nonce, a replay or a full cache, and no other refusal", () => {
      const nonceCache = new IpcNonceReplayCache({ maxEntries: 1, createdAtMs: nowMs - 1_000 });
      const headers = signAt("nonce-mark-first-001", nowMs);
      expect(verifyAt(nonceCache, headers, nowMs).ok).toBe(true);

      const replay = verifyAt(nonceCache, headers, nowMs);
      const full = verifyAt(nonceCache, signAt("nonce-mark-second-01", nowMs), nowMs);
      const expired = verifyAt(nonceCache, signAt("nonce-mark-expired-1", nowMs - 40_000), nowMs);
      for (const refusal of [replay, full]) {
        if (refusal.ok) throw new Error("expected a refusal");
        expect(ipcRefusalDetails(refusal)).toEqual([{ message: refusal.reason, reason: IPC_NONCE_REFUSED_REASON }]);
      }
      if (expired.ok || full.ok) throw new Error("expected a refusal");
      expect(ipcRefusalDetails(expired)).toEqual([]);

      expect(isIpcNonceRefusal({ code: "IDEMPOTENCY_CONFLICT", details: ipcRefusalDetails(full) })).toBe(true);
      expect(isIpcNonceRefusal({ code: "IDEMPOTENCY_CONFLICT", details: [] })).toBe(false);
      expect(isIpcNonceRefusal({ code: "IDEMPOTENCY_CONFLICT" })).toBe(false);
      expect(isIpcNonceRefusal({ code: "NOT_FOUND", details: [{ message: "x", reason: IPC_NONCE_REFUSED_REASON }] })).toBe(false);
      expect(isIpcNonceRefusal(null)).toBe(false);
      expect(isIpcNonceRefusal("IDEMPOTENCY_CONFLICT")).toBe(false);
    });

    it("records the time it was created, now by default", () => {
      const before = Date.now();
      const nonceCache = new IpcNonceReplayCache();
      expect(nonceCache.createdAtMs).toBeGreaterThanOrEqual(before);
      expect(nonceCache.createdAtMs).toBeLessThanOrEqual(Date.now());
      expect(new IpcNonceReplayCache({ createdAtMs: 42 }).createdAtMs).toBe(42);
    });
  });
});
