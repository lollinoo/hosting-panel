import { describe, expect, it } from "vitest";
import {
  assertSafeProviderResourceId,
  candidateZoneNames,
  compareLex,
  computeARecordDiff,
  diffSummaryIps,
  normalizeDnsHostname,
  normalizeDnsName,
  sortedUniqueIps,
} from "../src/dns/providers/dns-diff.js";
import {
  ALLOWED_DNS_PROVIDER_ORIGINS,
  MAX_DNS_PROVIDER_RESPONSE_BYTES,
  assertAllowedDnsProviderUrl,
  dnsProviderJsonRequest,
  readBoundedResponseText,
  sanitizeDnsProviderError,
} from "../src/dns/providers/dns-provider-http.js";
import type { ProviderARecord } from "../src/dns/providers/types.js";

function streamedResponse(
  chunks: readonly Uint8Array[],
  init?: ResponseInit,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, init);
}

describe("dns-diff", () => {
  describe("normalizeDnsHostname", () => {
    it("trims, strips trailing dots, and lowercases valid hostnames", () => {
      expect(normalizeDnsHostname("  App.Example.COM...  ")).toBe("app.example.com");
      expect(normalizeDnsHostname("edge-1.sub.example.co.uk.")).toBe("edge-1.sub.example.co.uk");
    });

    it("exports compareLex, sortedUniqueIps, normalizeDnsName, and assertSafeProviderResourceId", () => {
      expect(compareLex("a", "b")).toBe(-1);
      expect(compareLex("b", "a")).toBe(1);
      expect(compareLex("a", "a")).toBe(0);
      expect(sortedUniqueIps([{ ip: "2.2.2.2" }, { ip: "1.1.1.1" }, { ip: "2.2.2.2" }])).toEqual([
        "1.1.1.1",
        "2.2.2.2",
      ]);
      expect(normalizeDnsName("  Sub.Example.COM... ")).toBe("sub.example.com");

      expect(assertSafeProviderResourceId("abc_123-XYZ", "test ID")).toBe("abc_123-XYZ");
      expect(assertSafeProviderResourceId(42, "test ID")).toBe("42");
      expect(assertSafeProviderResourceId("  rec-1  ", "test ID")).toBe("rec-1");

      for (const badId of [
        "",
        "   ",
        ".",
        "..",
        "a/b",
        "a\\b",
        "rec id",
        "rec\nid",
        "a".repeat(129),
        0,
        -1,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
        null,
        undefined,
      ]) {
        expect(() => assertSafeProviderResourceId(badId, "test ID"), String(badId)).toThrow(
          /Invalid test ID/i,
        );
      }
    });

    it("rejects invalid hostnames", () => {
      for (const invalid of [
        "",
        ".",
        "localhost",
        "*.example.com",
        "-bad.example.com",
        "a_b.example.com",
        "https://example.com",
        "example.com:443",
        "203.0.113.10",
      ]) {
        expect(() => normalizeDnsHostname(invalid), invalid).toThrow(/hostname/i);
      }
    });
  });

  describe("candidateZoneNames", () => {
    it("returns suffixes from longest to shortest down to 2 labels", () => {
      expect(candidateZoneNames("A.B.Example.CO.UK.")).toEqual([
        "a.b.example.co.uk",
        "b.example.co.uk",
        "example.co.uk",
        "co.uk",
      ]);
      expect(candidateZoneNames("example.com")).toEqual(["example.com"]);
    });
  });

  describe("computeARecordDiff and diffSummaryIps", () => {
    it("computes create-only diff deterministically", () => {
      const diff = computeARecordDiff(["198.51.100.20", "198.51.100.10", "198.51.100.20"], 60, []);
      expect(diff).toEqual({
        toCreate: ["198.51.100.10", "198.51.100.20"],
        toUpdate: [],
        toDelete: [],
        unchanged: [],
      });
      expect(diffSummaryIps(diff)).toEqual({
        toCreate: ["198.51.100.10", "198.51.100.20"],
        toUpdate: [],
        toDelete: [],
        unchanged: [],
        inSync: false,
      });
    });

    it("computes delete-only diff sorted by ip then id", () => {
      const remote: ProviderARecord[] = [
        { id: "rec-2", ip: "198.51.100.20", ttl: 60 },
        { id: "rec-b", ip: "198.51.100.10", ttl: 60 },
        { id: "rec-a", ip: "198.51.100.10", ttl: 60 },
      ];
      const diff = computeARecordDiff([], 60, remote);
      expect(diff).toEqual({
        toCreate: [],
        toUpdate: [],
        toDelete: [
          { id: "rec-a", ip: "198.51.100.10", ttl: 60 },
          { id: "rec-b", ip: "198.51.100.10", ttl: 60 },
          { id: "rec-2", ip: "198.51.100.20", ttl: 60 },
        ],
        unchanged: [],
      });
      expect(diffSummaryIps(diff)).toEqual({
        toCreate: [],
        toUpdate: [],
        toDelete: ["198.51.100.10", "198.51.100.20"],
        unchanged: [],
        inSync: false,
      });
    });

    it("handles rolling swap, TTL mismatch update, and in-sync records", () => {
      const remote: ProviderARecord[] = [
        { id: "rec-keep", ip: "198.51.100.10", ttl: 30 },
        { id: "rec-ttl", ip: "198.51.100.20", ttl: 300 },
        { id: "rec-old", ip: "203.0.113.5", ttl: 30 },
      ];
      const diff = computeARecordDiff(
        ["198.51.100.30", "198.51.100.20", "198.51.100.10"],
        30,
        remote,
      );
      expect(diff).toEqual({
        toCreate: ["198.51.100.30"],
        toUpdate: [{ id: "rec-ttl", ip: "198.51.100.20", ttl: 300 }],
        toDelete: [{ id: "rec-old", ip: "203.0.113.5", ttl: 30 }],
        unchanged: [{ id: "rec-keep", ip: "198.51.100.10", ttl: 30 }],
      });
      expect(diffSummaryIps(diff).inSync).toBe(false);
    });

    it("forces update when requireUnproxied is enabled and remote record is proxied", () => {
      const remote: ProviderARecord[] = [
        { id: "cf-1", ip: "198.51.100.10", ttl: 60, proxied: true },
        { id: "cf-2", ip: "198.51.100.20", ttl: 60, proxied: false },
      ];
      const withoutFlag = computeARecordDiff(["198.51.100.10", "198.51.100.20"], 60, remote);
      expect(withoutFlag.toUpdate).toEqual([]);
      expect(diffSummaryIps(withoutFlag).inSync).toBe(true);

      const withFlag = computeARecordDiff(["198.51.100.10", "198.51.100.20"], 60, remote, {
        requireUnproxied: true,
      });
      expect(withFlag.toUpdate).toEqual([{ id: "cf-1", ip: "198.51.100.10", ttl: 60, proxied: true }]);
      expect(withFlag.unchanged).toEqual([{ id: "cf-2", ip: "198.51.100.20", ttl: 60, proxied: false }]);
      expect(diffSummaryIps(withFlag).inSync).toBe(false);
    });

    it("deduplicates duplicate remote A records for the same IP, preferring matching state then lowest id", () => {
      const remote: ProviderARecord[] = [
        { id: "id-a", ip: "198.51.100.10", ttl: 120 },
        { id: "id-z", ip: "198.51.100.10", ttl: 60 },
        { id: "id-m", ip: "198.51.100.10", ttl: 60 },
        { id: "dup-2", ip: "198.51.100.20", ttl: 300 },
        { id: "dup-1", ip: "198.51.100.20", ttl: 300 },
      ];
      const diff = computeARecordDiff(["198.51.100.10", "198.51.100.20"], 60, remote);
      expect(diff.unchanged).toEqual([{ id: "id-m", ip: "198.51.100.10", ttl: 60 }]);
      expect(diff.toUpdate).toEqual([{ id: "dup-1", ip: "198.51.100.20", ttl: 300 }]);
      expect(diff.toDelete).toEqual([
        { id: "id-a", ip: "198.51.100.10", ttl: 120 },
        { id: "id-z", ip: "198.51.100.10", ttl: 60 },
        { id: "dup-2", ip: "198.51.100.20", ttl: 300 },
      ]);
    });

    it("rejects private, loopback, CGNAT, link-local, and invalid desired IPv4 values", () => {
      for (const badIp of [
        "",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "127.0.0.1",
        "100.64.0.1",
        "169.254.169.254",
        "2001:db8::1",
        "01.02.03.04",
        "not-an-ip",
      ]) {
        expect(() => computeARecordDiff([badIp], 60, []), badIp).toThrow(/public IPv4/i);
      }
    });
  });
});

describe("dns-provider-http", () => {
  describe("assertAllowedDnsProviderUrl", () => {
    it("accepts all 5 allowlisted HTTPS origins including api.us.ovhcloud.com and rejects api.ovh.com", () => {
      expect(ALLOWED_DNS_PROVIDER_ORIGINS.size).toBe(5);
      expect(ALLOWED_DNS_PROVIDER_ORIGINS.has("https://api.us.ovhcloud.com")).toBe(true);
      expect(ALLOWED_DNS_PROVIDER_ORIGINS.has("https://api.ovh.com")).toBe(false);
      for (const origin of ALLOWED_DNS_PROVIDER_ORIGINS) {
        const parsed = assertAllowedDnsProviderUrl(`${origin}/v1/zones?page=1`);
        expect(parsed.origin).toBe(origin);
      }
      expect(() => assertAllowedDnsProviderUrl("https://api.ovh.com/1.0/domain/zone")).toThrow(
        /not allowlisted/i,
      );
    });

    it("rejects http, embedded credentials, non-allowlisted hosts, ports, loopback, and metadata IPs", () => {
      for (const badUrl of [
        "not a url",
        "http://api.cloudflare.com/client/v4/zones",
        "https://user:pass@api.cloudflare.com/client/v4/zones",
        "https://token@dns.hetzner.com/api/v1/zones",
        "https://api.cloudflare.com:8443/client/v4/zones",
        "https://evil.example.com/zones",
        "https://127.0.0.1/zones",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/zones",
      ]) {
        expect(() => assertAllowedDnsProviderUrl(badUrl), badUrl).toThrow();
      }
    });
  });

  describe("sanitizeDnsProviderError", () => {
    it("redacts provider secrets, URL-encoded secrets, Bearer headers, PEM blocks, and host paths", () => {
      const cfToken = "cf_live_token_abc123+xyz=";
      const hetznerToken = "hetzner_api_secret_999";
      const ovhAppSecret = "ovh_app_secret_777/aaa";
      const ovhConsumerKey = "ovh_consumer_key_555";
      const ovhSignature = "$1$abcdef0123456789";

      const raw = [
        `cf=${cfToken}`,
        `cfEnc=${encodeURIComponent(cfToken)}`,
        `hz=${hetznerToken}`,
        `ovh=${ovhAppSecret} ${ovhConsumerKey} ${ovhSignature}`,
        "Authorization: Bearer someOtherBearerToken.123",
        "path=/etc/panel/dns-secret.json",
        "-----BEGIN PRIVATE KEY-----\nMIIBVQ==\n-----END PRIVATE KEY-----",
      ].join("\n");

      const sanitized = sanitizeDnsProviderError(raw, [
        cfToken,
        hetznerToken,
        ovhAppSecret,
        ovhConsumerKey,
        ovhSignature,
        "ab",
        undefined,
        null,
      ]);

      expect(sanitized).not.toContain(cfToken);
      expect(sanitized).not.toContain(encodeURIComponent(cfToken));
      expect(sanitized).not.toContain(hetznerToken);
      expect(sanitized).not.toContain(ovhAppSecret);
      expect(sanitized).not.toContain(ovhConsumerKey);
      expect(sanitized).not.toContain(ovhSignature);
      expect(sanitized).not.toContain("someOtherBearerToken.123");
      expect(sanitized).not.toContain("/etc/panel/dns-secret.json");
      expect(sanitized).not.toContain("MIIBVQ==");
      expect(sanitized).not.toMatch(/[\r\n]/);
      expect(sanitized).toContain("[REDACTED]");
      expect(sanitized).toContain("[REDACTED_PATH]");
      expect(sanitized).toContain("[REDACTED_PEM]");
    });

    it("falls back to default message when empty and truncates long errors to 300 chars", () => {
      expect(sanitizeDnsProviderError("   \n\t  ")).toBe("DNS provider API request failed.");
      const longMessage = "x".repeat(500);
      expect(sanitizeDnsProviderError(longMessage)).toHaveLength(300);
    });
  });

  describe("readBoundedResponseText", () => {
    it("rejects responses whose Content-Length header exceeds maxBytes", async () => {
      const res = new Response("small", {
        headers: { "content-length": String(MAX_DNS_PROVIDER_RESPONSE_BYTES + 1) },
      });
      await expect(readBoundedResponseText(res)).rejects.toThrow(/maximum allowed size/i);
    });

    it("rejects streamed responses exceeding maxBytes", async () => {
      const chunk = new Uint8Array(128 * 1024);
      const res = streamedResponse([chunk, chunk, new Uint8Array(1)]);
      await expect(readBoundedResponseText(res)).rejects.toThrow(/maximum allowed size/i);
    });
  });

  describe("dnsProviderJsonRequest", () => {
    it("sends redirect: 'error' and parses 200 JSON responses", async () => {
      let seenUrl: string | URL | undefined;
      let seenInit: RequestInit | undefined;

      const result = await dnsProviderJsonRequest<{ readonly success: boolean }>({
        url: "https://api.cloudflare.com/client/v4/zones",
        method: "GET",
        headers: { Authorization: "Bearer cf-secret-token" },
        secretValues: ["cf-secret-token"],
        options: {
          fetchImpl: async (input, init) => {
            seenUrl = input;
            seenInit = init;
            return new Response(JSON.stringify({ success: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        },
      });

      expect(seenUrl).toBe("https://api.cloudflare.com/client/v4/zones");
      expect(seenInit?.redirect).toBe("error");
      expect(seenInit?.method).toBe("GET");
      expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
      expect(result.status).toBe(200);
      expect(result.data).toEqual({ success: true });
    });

    it("returns null data for 204 or empty response body", async () => {
      const result = await dnsProviderJsonRequest<null>({
        url: "https://dns.hetzner.com/api/v1/records/abc",
        method: "DELETE",
        secretValues: ["hz-secret"],
        options: {
          fetchImpl: async () => new Response(null, { status: 204 }),
        },
      });

      expect(result.status).toBe(204);
      expect(result.data).toBeNull();
      expect(result.rawText).toBe("");
    });

    it("rejects streamed response larger than 256 KiB", async () => {
      const chunk = new Uint8Array(100 * 1024).fill(65);
      await expect(
        dnsProviderJsonRequest({
          url: "https://eu.api.ovh.com/1.0/domain/zone",
          method: "GET",
          secretValues: [],
          options: {
            fetchImpl: async () => streamedResponse([chunk, chunk, chunk], { status: 200 }),
          },
        }),
      ).rejects.toThrow(/maximum allowed size/i);
    });

    it("sanitizes secrets echoed in 401/500 provider error bodies", async () => {
      const secret = "hetzner_super_secret_token";
      await expect(
        dnsProviderJsonRequest({
          url: "https://dns.hetzner.com/api/v1/zones",
          method: "GET",
          secretValues: [secret],
          options: {
            fetchImpl: async () =>
              new Response(JSON.stringify({ message: `bad token ${secret}` }), { status: 401 }),
          },
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).toContain("HTTP 401");
        expect(message).not.toContain(secret);
        expect(message).toContain("[REDACTED]");
        return true;
      });
    });

    it("returns null data on HTTP 404 only when allowNotFound is true", async () => {
      const notFoundResult = await dnsProviderJsonRequest<null>({
        url: "https://dns.hetzner.com/api/v1/zones?name=app.example.co.uk",
        method: "GET",
        secretValues: ["hz-secret"],
        allowNotFound: true,
        options: {
          fetchImpl: async () => new Response('{"message":"zone not found"}', { status: 404 }),
        },
      });
      expect(notFoundResult.status).toBe(404);
      expect(notFoundResult.data).toBeNull();
      expect(notFoundResult.rawText).toBe('{"message":"zone not found"}');

      await expect(
        dnsProviderJsonRequest({
          url: "https://dns.hetzner.com/api/v1/zones?name=app.example.co.uk",
          method: "GET",
          secretValues: ["hz-secret"],
          options: {
            fetchImpl: async () => new Response('{"message":"zone not found"}', { status: 404 }),
          },
        }),
      ).rejects.toThrow(/HTTP 404/);
    });

    it("sanitizes secrets inside thrown fetch errors", async () => {
      const secret = "ovh_consumer_secret_value";
      await expect(
        dnsProviderJsonRequest({
          url: "https://api.us.ovhcloud.com/1.0/domain/zone/example.com/record",
          method: "POST",
          body: "{}",
          secretValues: [secret],
          options: {
            fetchImpl: async () => {
              throw new Error(`network failure with ${secret}`);
            },
          },
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).not.toContain(secret);
        expect(message).toContain("[REDACTED]");
        return true;
      });
    });
  });
});
