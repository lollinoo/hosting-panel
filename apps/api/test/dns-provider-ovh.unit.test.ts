import { describe, expect, it } from "vitest";
import {
  OVH_API_BASE_URLS,
  computeOvhSignature,
  createOvhDnsAdapter,
} from "../src/dns/providers/ovh-adapter.js";
import type { DnsProviderFetch } from "../src/dns/providers/types.js";

const APP_KEY = "ovh-app-key-123456";
const APP_SECRET = "ovh-app-secret-789012";
const CONSUMER_KEY = "ovh-consumer-key-abcdef";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
}

function makeCredentials(overrides?: Partial<Record<string, string>>): Record<string, string> {
  return {
    OVH_ENDPOINT: "ovh-eu",
    OVH_APPLICATION_KEY: APP_KEY,
    OVH_APPLICATION_SECRET: APP_SECRET,
    OVH_CONSUMER_KEY: CONSUMER_KEY,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { readonly fetchImpl: DnsProviderFetch; readonly calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fetchImpl: DnsProviderFetch = async (input, init) => {
    const req: RecordedRequest = {
      url: typeof input === "string" ? input : input.toString(),
      method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(req);
    return handler(req);
  };
  return { fetchImpl, calls };
}

function assertSignedHeaders(
  req: RecordedRequest,
  expectedTimestamp: number,
  expectedBody = "",
): string {
  const signature = computeOvhSignature({
    applicationSecret: APP_SECRET,
    consumerKey: CONSUMER_KEY,
    method: req.method,
    url: req.url,
    body: expectedBody,
    timestamp: expectedTimestamp,
  });

  expect(req.headers.get("accept")).toBe("application/json");
  expect(req.headers.get("x-ovh-application")).toBe(APP_KEY);
  expect(req.headers.get("x-ovh-consumer")).toBe(CONSUMER_KEY);
  expect(req.headers.get("x-ovh-timestamp")).toBe(String(expectedTimestamp));
  expect(req.headers.get("x-ovh-signature")).toBe(signature);

  if (expectedBody.length > 0) {
    expect(req.headers.get("content-type")).toBe("application/json");
  } else {
    expect(req.headers.get("content-type")).toBeNull();
  }

  return signature;
}

describe("ovh-adapter", () => {
  it("publishes and removes only its ACME TXT record, refreshing after both changes", async () => {
    const { fetchImpl, calls } = recordFetch(({ url, body }) => {
      if (url.endsWith("/auth/time")) return jsonResponse(Math.floor(Date.now() / 1000));
      if (url.endsWith("/domain/zone")) return jsonResponse(["example.test"]);
      if (url.endsWith("/record")) {
        expect(JSON.parse(body!)).toMatchObject({
          fieldType: "TXT", subDomain: "_acme-challenge.www", target: '"proof"',
        });
        return jsonResponse({ id: 33 });
      }
      return jsonResponse(null);
    });
    const remove = await createOvhDnsAdapter(makeCredentials(), { fetchImpl }).presentAcmeTxt("www.example.test", "proof");
    await remove();
    expect(calls.slice(-4).map(({ method, url }) => [method, url.split("example.test/")[1]])).toEqual([
      ["POST", "record"], ["POST", "refresh"], ["DELETE", "record/33"], ["POST", "refresh"],
    ]);
  });

  describe("computeOvhSignature", () => {
    it("matches the exact OVH APIv1 $1$<sha1-hex> digest specification", () => {
      const sig = computeOvhSignature({
        applicationSecret: "app-secret-123456",
        consumerKey: "consumer-key-abcdef",
        method: "POST",
        url: "https://eu.api.ovh.com/1.0/domain/zone/example.com/record",
        body: '{"fieldType":"A"}',
        timestamp: 1_700_000_120,
      });

      expect(sig).toBe("$1$345ac6d5720bf20ea5e27218ab0862938bb0d84e");
    });
  });

  describe("endpoint and credential validation", () => {
    it.each([
      ["ovh-eu", "https://eu.api.ovh.com/1.0"],
      ["ovh-ca", "https://ca.api.ovh.com/1.0"],
      ["ovh-us", "https://api.us.ovhcloud.com/1.0"],
    ] as const)("routes %s to %s", async (endpoint, expectedBaseUrl) => {
      expect(OVH_API_BASE_URLS[endpoint]).toBe(expectedBaseUrl);

      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url === `${expectedBaseUrl}/auth/time`) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url === `${expectedBaseUrl}/domain/zone`) {
          return jsonResponse(["example.com"]);
        }
        if (req.url === `${expectedBaseUrl}/domain/zone/example.com/record?fieldType=A&subDomain=app`) {
          return jsonResponse([]);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials({ OVH_ENDPOINT: endpoint }), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const result = await adapter.verifyARecords("app.example.com", ["198.51.100.10"], 60);
      expect(result.zoneName).toBe("example.com");
      expect(calls.every((call) => call.url.startsWith(`${expectedBaseUrl}/`))).toBe(true);
    });

    it("rejects invalid OVH_ENDPOINT values and missing credentials", () => {
      for (const endpoint of ["", "  ", "ovh-ap", "https://eu.api.ovh.com/1.0", "toString", "constructor"]) {
        expect(() => createOvhDnsAdapter(makeCredentials({ OVH_ENDPOINT: endpoint }))).toThrow(
          /OVH_ENDPOINT/,
        );
      }

      for (const envName of [
        "OVH_APPLICATION_KEY",
        "OVH_APPLICATION_SECRET",
        "OVH_CONSUMER_KEY",
      ] as const) {
        expect(() => createOvhDnsAdapter(makeCredentials({ [envName]: "" }))).toThrow(
          new RegExp(envName),
        );
        expect(() => createOvhDnsAdapter(makeCredentials({ [envName]: "   " }))).toThrow(
          new RegExp(envName),
        );
      }
    });
  });

  describe("clock drift sync and signed headers", () => {
    it("caches /auth/time drift once per adapter instance and signs every request", async () => {
      let currentMs = 1_700_000_000_000;
      const serverTimeAtStart = 1_700_000_045; // +45s ahead of local clock

      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(serverTimeAtStart);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=api")) {
          return jsonResponse([10]);
        }
        if (req.url.endsWith("/record/10")) {
          return jsonResponse({ id: 10, fieldType: "A", subDomain: "api", target: "198.51.100.10", ttl: 60 });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => currentMs,
      });

      await adapter.verifyARecords("api.example.com", ["198.51.100.10"], 60);
      currentMs += 10_000;
      await adapter.verifyARecords("api.example.com", ["198.51.100.10"], 60);

      const timeCalls = calls.filter((call) => call.url.endsWith("/auth/time"));
      expect(timeCalls).toHaveLength(1);
      expect(timeCalls[0]?.headers.get("x-ovh-application")).toBeNull();
      expect(timeCalls[0]?.headers.get("x-ovh-signature")).toBeNull();

      const signedFirstRun = calls.slice(1, 4);
      const signedSecondRun = calls.slice(4);
      expect(signedFirstRun).toHaveLength(3);
      expect(signedSecondRun).toHaveLength(3);

      for (const req of signedFirstRun) {
        assertSignedHeaders(req, 1_700_000_045);
      }
      for (const req of signedSecondRun) {
        assertSignedHeaders(req, 1_700_000_055);
      }
    });
  });

  describe("zone matching and non-A isolation", () => {
    it("selects the longest matching zone suffix and handles zone apex", async () => {
      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com.", "Staging.Example.COM.", "other.net"]);
        }
        if (req.url.endsWith("/domain/zone/staging.example.com/record?fieldType=A&subDomain=sub")) {
          return jsonResponse([]);
        }
        if (req.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain=")) {
          return jsonResponse([]);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const nested = await adapter.verifyARecords("Sub.Staging.Example.Com.", ["198.51.100.1"], 60);
      expect(nested.zoneName).toBe("staging.example.com");

      const apex = await adapter.verifyARecords("EXAMPLE.COM.", ["198.51.100.1"], 60);
      expect(apex.zoneName).toBe("example.com");
      expect(
        calls.some((call) =>
          call.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain="),
        ),
      ).toBe(true);
    });

    it("throws a sanitized error when no zone matches or suffix boundary fails", async () => {
      const { fetchImpl } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      await expect(adapter.verifyARecords("myexample.com", ["198.51.100.1"], 60)).rejects.toThrow(
        "No OVH DNS zone found for hostname.",
      );
    });

    it("ignores MX, TXT, CNAME, NS, and mismatched subDomain records", async () => {
      const detailById = new Map<number, Record<string, unknown>>([
        [1, { id: 1, fieldType: "MX", subDomain: "app", target: "10 mail.example.com.", ttl: 300 }],
        [2, { id: 2, fieldType: "TXT", subDomain: "app", target: '"v=spf1 -all"', ttl: 300 }],
        [3, { id: 3, fieldType: "CNAME", subDomain: "app", target: "other.example.com.", ttl: 300 }],
        [4, { id: 4, fieldType: "NS", subDomain: "app", target: "ns1.example.com.", ttl: 300 }],
        [5, { id: 5, fieldType: "A", subDomain: "www", target: "198.51.100.99", ttl: 60 }],
        [6, { id: 6, fieldType: "A", subDomain: "app", target: "198.51.100.10", ttl: 60 }],
      ]);

      const { fetchImpl } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain=app")) {
          return jsonResponse([1, 2, 3, 4, 5, 6]);
        }
        const match = /\/record\/(\d+)$/.exec(req.url);
        if (match !== null) {
          return jsonResponse(detailById.get(Number(match[1])));
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const result = await adapter.verifyARecords("app.example.com", ["198.51.100.10"], 60);
      expect(result).toEqual({
        zoneName: "example.com",
        remoteIps: ["198.51.100.10"],
        diff: {
          toCreate: [],
          toUpdate: [],
          toDelete: [],
          unchanged: [{ id: "6", ip: "198.51.100.10", ttl: 60 }],
        },
        inSync: true,
      });
    });
  });

  describe("syncARecords", () => {
    it("executes create-before-update-before-delete and calls POST /refresh with empty body", async () => {
      const detailById = new Map<number, Record<string, unknown>>([
        [100, { id: 100, fieldType: "A", subDomain: "app", target: "198.51.100.10", ttl: 60 }], // unchanged
        [101, { id: 101, fieldType: "A", subDomain: "app", target: "198.51.100.20", ttl: 300 }], // update ttl
        [102, { id: 102, fieldType: "A", subDomain: "app", target: "198.51.100.30", ttl: 60 }], // delete
      ]);
      const timestamp = 1_700_000_000;

      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(timestamp);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain=app")) {
          return jsonResponse([100, 101, 102]);
        }
        if (req.method === "GET") {
          const match = /\/record\/(\d+)$/.exec(req.url);
          if (match !== null) {
            return jsonResponse(detailById.get(Number(match[1])));
          }
        }
        if (req.method === "POST" && req.url.endsWith("/domain/zone/example.com/record")) {
          return jsonResponse({ id: 200 });
        }
        if (req.method === "PUT" && req.url.endsWith("/domain/zone/example.com/record/101")) {
          return jsonResponse(null);
        }
        if (req.method === "DELETE" && req.url.endsWith("/domain/zone/example.com/record/102")) {
          return jsonResponse(null);
        }
        if (req.method === "POST" && req.url.endsWith("/domain/zone/example.com/refresh")) {
          return jsonResponse(null);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => timestamp * 1000,
      });

      const result = await adapter.syncARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20", "198.51.100.40"],
        60,
      );

      expect(result).toEqual({
        zoneName: "example.com",
        providerRecordIds: {
          "198.51.100.10": "100",
          "198.51.100.20": "101",
          "198.51.100.40": "200",
        },
        diff: {
          toCreate: ["198.51.100.40"],
          toUpdate: [{ id: "101", ip: "198.51.100.20", ttl: 300 }],
          toDelete: [{ id: "102", ip: "198.51.100.30", ttl: 60 }],
          unchanged: [{ id: "100", ip: "198.51.100.10", ttl: 60 }],
        },
      });

      const mutations = calls.filter((call) => call.method !== "GET");
      expect(mutations.map((call) => `${call.method} ${call.url}`)).toEqual([
        "POST https://eu.api.ovh.com/1.0/domain/zone/example.com/record",
        "PUT https://eu.api.ovh.com/1.0/domain/zone/example.com/record/101",
        "DELETE https://eu.api.ovh.com/1.0/domain/zone/example.com/record/102",
        "POST https://eu.api.ovh.com/1.0/domain/zone/example.com/refresh",
      ]);

      const expectedCreateBody = JSON.stringify({
        fieldType: "A",
        subDomain: "app",
        target: "198.51.100.40",
        ttl: 60,
      });
      const expectedUpdateBody = JSON.stringify({
        subDomain: "app",
        target: "198.51.100.20",
        ttl: 60,
      });

      expect(mutations[0]?.body).toBe(expectedCreateBody);
      assertSignedHeaders(mutations[0]!, timestamp, expectedCreateBody);

      expect(mutations[1]?.body).toBe(expectedUpdateBody);
      assertSignedHeaders(mutations[1]!, timestamp, expectedUpdateBody);

      expect(mutations[2]?.body).toBeUndefined();
      assertSignedHeaders(mutations[2]!, timestamp, "");

      expect(mutations[3]?.body).toBeUndefined();
      assertSignedHeaders(mutations[3]!, timestamp, "");
    });

    it("skips writes and POST /refresh when already in sync", async () => {
      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain=app")) {
          return jsonResponse([100]);
        }
        if (req.url.endsWith("/record/100")) {
          return jsonResponse({
            id: 100,
            fieldType: "A",
            subDomain: "app",
            target: "198.51.100.10",
            ttl: 60,
          });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const result = await adapter.syncARecords("app.example.com", ["198.51.100.10"], 60);
      expect(result.providerRecordIds).toEqual({ "198.51.100.10": "100" });
      expect(calls.every((call) => call.method === "GET")).toBe(true);
      expect(calls.some((call) => call.url.endsWith("/refresh"))).toBe(false);
    });

    it("normalizes ttlSeconds below 60 to 60 in both diff and write payloads", async () => {
      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse([100]);
        }
        if (req.method === "GET" && req.url.endsWith("/record/100")) {
          return jsonResponse({
            id: 100,
            fieldType: "A",
            subDomain: "app",
            target: "198.51.100.10",
            ttl: 30,
          });
        }
        if (req.method === "PUT" && req.url.endsWith("/record/100")) {
          return jsonResponse(null);
        }
        if (req.method === "POST" && req.url.endsWith("/refresh")) {
          return jsonResponse(null);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const verify = await adapter.verifyARecords("app.example.com", ["198.51.100.10"], 30);
      expect(verify.inSync).toBe(false);
      expect(verify.diff.toUpdate.map((r) => r.id)).toEqual(["100"]);

      await adapter.syncARecords("app.example.com", ["198.51.100.10"], 30);
      const putCall = calls.find((call) => call.method === "PUT");
      expect(putCall?.body).toBe(
        JSON.stringify({ subDomain: "app", target: "198.51.100.10", ttl: 60 }),
      );
    });

    it("tracks failed POST /refresh in pendingOvhRefreshZones and retries it even when diff is empty", async () => {
      const pendingOvhRefreshZones = new Set<string>();
      let remoteRecords: Array<{ id: number; target: string; ttl: number }> = [
        { id: 100, target: "198.51.100.10", ttl: 60 },
      ];
      let refreshCalls = 0;

      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse(remoteRecords.map((r) => r.id));
        }
        if (req.method === "GET") {
          const match = /\/record\/(\d+)$/.exec(req.url);
          const found = remoteRecords.find((r) => r.id === Number(match?.[1]));
          return jsonResponse({
            id: found?.id,
            fieldType: "A",
            subDomain: "app",
            target: found?.target,
            ttl: found?.ttl,
          });
        }
        if (req.method === "POST" && req.url.endsWith("/record")) {
          remoteRecords = [...remoteRecords, { id: 200, target: "198.51.100.20", ttl: 60 }];
          return jsonResponse({ id: 200 });
        }
        if (req.method === "POST" && req.url.endsWith("/refresh")) {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            return jsonResponse({ message: "temporary refresh failure" }, 503);
          }
          return jsonResponse(null);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
        pendingOvhRefreshZones,
      });

      await expect(
        adapter.syncARecords("app.example.com", ["198.51.100.10", "198.51.100.20"], 60),
      ).rejects.toThrow(/HTTP 503/);
      expect(pendingOvhRefreshZones.has("example.com")).toBe(true);
      expect(refreshCalls).toBe(1);

      // verifyARecords must execute GETs only, never clear the pending flag, and report inSync: false while pending.
      const callsBeforeVerify = calls.length;
      const verify = await adapter.verifyARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20"],
        60,
      );
      expect(verify.inSync).toBe(false);
      expect(calls.slice(callsBeforeVerify).every((call) => call.method === "GET")).toBe(true);
      expect(refreshCalls).toBe(1);
      expect(pendingOvhRefreshZones.has("example.com")).toBe(true);

      // Retry sync with empty draft diff must still call POST /refresh and clear the pending flag.
      const retry = await adapter.syncARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20"],
        60,
      );
      expect(retry.diff.toCreate).toEqual([]);
      expect(retry.diff.toUpdate).toEqual([]);
      expect(retry.diff.toDelete).toEqual([]);
      expect(refreshCalls).toBe(2);
      expect(pendingOvhRefreshZones.has("example.com")).toBe(false);

      const verifyAfterSync = await adapter.verifyARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20"],
        60,
      );
      expect(verifyAfterSync.inSync).toBe(true);
    });

    it("preserves pending refresh state internally for standalone adapter instances", async () => {
      let remoteRecords: Array<{ id: number; target: string; ttl: number }> = [
        { id: 100, target: "198.51.100.10", ttl: 60 },
      ];
      let refreshCalls = 0;

      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse(remoteRecords.map((r) => r.id));
        }
        if (req.method === "GET") {
          const match = /\/record\/(\d+)$/.exec(req.url);
          const found = remoteRecords.find((r) => r.id === Number(match?.[1]));
          return jsonResponse({
            id: found?.id,
            fieldType: "A",
            subDomain: "app",
            target: found?.target,
            ttl: found?.ttl,
          });
        }
        if (req.method === "POST" && req.url.endsWith("/record")) {
          remoteRecords = [...remoteRecords, { id: 200, target: "198.51.100.20", ttl: 60 }];
          return jsonResponse({ id: 200 });
        }
        if (req.method === "POST" && req.url.endsWith("/refresh")) {
          refreshCalls += 1;
          return refreshCalls === 1
            ? jsonResponse({ message: "temporary refresh failure" }, 503)
            : jsonResponse(null);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      await expect(
        adapter.syncARecords("app.example.com", ["198.51.100.10", "198.51.100.20"], 60),
      ).rejects.toThrow(/HTTP 503/);

      const callsBeforeVerify = calls.length;
      const pendingVerify = await adapter.verifyARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20"],
        60,
      );
      expect(pendingVerify.inSync).toBe(false);
      expect(calls.slice(callsBeforeVerify).every((call) => call.method === "GET")).toBe(true);
      expect(refreshCalls).toBe(1);

      await adapter.syncARecords("app.example.com", ["198.51.100.10", "198.51.100.20"], 60);
      expect(refreshCalls).toBe(2);

      const syncedVerify = await adapter.verifyARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.20"],
        60,
      );
      expect(syncedVerify.inSync).toBe(true);
    });

    it("attempts best-effort POST /refresh on partial mutation failure before rethrowing", async () => {
      const pendingOvhRefreshZones = new Set<string>();
      const mutations: string[] = [];

      const { fetchImpl } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse([100]);
        }
        if (req.method === "GET" && req.url.endsWith("/record/100")) {
          return jsonResponse({
            id: 100,
            fieldType: "A",
            subDomain: "app",
            target: "198.51.100.10",
            ttl: 60,
          });
        }
        if (req.method === "POST" && req.url.endsWith("/record")) {
          mutations.push("POST /record");
          return jsonResponse({ id: 200 });
        }
        if (req.method === "DELETE" && req.url.endsWith("/record/100")) {
          mutations.push("DELETE /record/100");
          return jsonResponse({ message: "delete failed" }, 500);
        }
        if (req.method === "POST" && req.url.endsWith("/refresh")) {
          mutations.push("POST /refresh");
          return jsonResponse(null);
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
        pendingOvhRefreshZones,
      });

      await expect(adapter.syncARecords("app.example.com", ["198.51.100.20"], 60)).rejects.toThrow(
        /HTTP 500/,
      );
      expect(mutations).toEqual(["POST /record", "DELETE /record/100", "POST /refresh"]);
      expect(pendingOvhRefreshZones.has("example.com")).toBe(false);
    });

    it("fails closed above 100 record IDs, bounds fetch concurrency to 5, and rejects non-integer IDs", async () => {
      // > 100 unique IDs fails closed without issuing per-record GETs.
      const overflowFetch = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse(Array.from({ length: 101 }, (_, i) => i + 1));
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });
      const overflowAdapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl: overflowFetch.fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });
      await expect(
        overflowAdapter.verifyARecords("app.example.com", ["198.51.100.10"], 60),
      ).rejects.toThrow(/101 A record IDs.*max 100/i);

      // Concurrency cap check across 12 record fetches.
      let active = 0;
      let maxActive = 0;
      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      const concurrentFetch = recordFetch(async (req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.includes("/record?fieldType=A&subDomain=app")) {
          return jsonResponse(ids);
        }
        const match = /\/record\/(\d+)$/.exec(req.url);
        if (match !== null) {
          const id = Number(match[1]);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return jsonResponse({
            id,
            fieldType: "A",
            subDomain: id === 12 ? "app" : "other",
            target: id === 12 ? "198.51.100.10" : "198.51.100.99",
            ttl: 60,
          });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });
      const concurrentAdapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl: concurrentFetch.fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });
      const result = await concurrentAdapter.verifyARecords("app.example.com", ["198.51.100.10"], 60);
      expect(result.inSync).toBe(true);
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(5);

      // Non-integer / non-positive IDs rejected in both ID list and fetched record payload.
      for (const badId of [0, -5, "..", "123"]) {
        const badListFetch = recordFetch((req) => {
          if (req.url.endsWith("/auth/time")) {
            return jsonResponse(1_700_000_000);
          }
          if (req.url.endsWith("/domain/zone")) {
            return jsonResponse(["example.com"]);
          }
          return jsonResponse([badId]);
        });
        const badListAdapter = createOvhDnsAdapter(makeCredentials(), {
          fetchImpl: badListFetch.fetchImpl,
          nowMs: () => 1_700_000_000_000,
        });
        await expect(
          badListAdapter.verifyARecords("app.example.com", ["198.51.100.10"], 60),
          `list id=${String(badId)}`,
        ).rejects.toThrow(/invalid record ID/i);

        const badPayloadFetch = recordFetch((req) => {
          if (req.url.endsWith("/auth/time")) {
            return jsonResponse(1_700_000_000);
          }
          if (req.url.endsWith("/domain/zone")) {
            return jsonResponse(["example.com"]);
          }
          if (req.url.includes("/record?fieldType=A&subDomain=app")) {
            return jsonResponse([10]);
          }
          return jsonResponse({
            id: badId,
            fieldType: "A",
            subDomain: "app",
            target: "198.51.100.10",
            ttl: 60,
          });
        });
        const badPayloadAdapter = createOvhDnsAdapter(makeCredentials(), {
          fetchImpl: badPayloadFetch.fetchImpl,
          nowMs: () => 1_700_000_000_000,
        });
        await expect(
          badPayloadAdapter.verifyARecords("app.example.com", ["198.51.100.10"], 60),
          `payload id=${String(badId)}`,
        ).rejects.toThrow(/malformed A record/i);
      }
    });
  });

  describe("verifyARecords", () => {
    it("performs zero mutations and never calls /refresh when out of sync", async () => {
      const { fetchImpl, calls } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        if (req.url.endsWith("/domain/zone")) {
          return jsonResponse(["example.com"]);
        }
        if (req.url.endsWith("/domain/zone/example.com/record?fieldType=A&subDomain=app")) {
          return jsonResponse([10, 11]);
        }
        if (req.url.endsWith("/record/10")) {
          return jsonResponse({ id: 10, fieldType: "A", subDomain: "app", target: "198.51.100.20", ttl: 60 });
        }
        if (req.url.endsWith("/record/11")) {
          return jsonResponse({ id: 11, fieldType: "A", subDomain: "app", target: "198.51.100.10", ttl: 120 });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      const result = await adapter.verifyARecords(
        "app.example.com",
        ["198.51.100.10", "198.51.100.30"],
        60,
      );

      expect(result).toEqual({
        zoneName: "example.com",
        remoteIps: ["198.51.100.10", "198.51.100.20"],
        diff: {
          toCreate: ["198.51.100.30"],
          toUpdate: [{ id: "11", ip: "198.51.100.10", ttl: 120 }],
          toDelete: [{ id: "10", ip: "198.51.100.20", ttl: 60 }],
          unchanged: [],
        },
        inSync: false,
      });
      expect(calls.every((call) => call.method === "GET")).toBe(true);
      expect(calls.some((call) => call.url.endsWith("/refresh"))).toBe(false);
    });
  });

  describe("secret redaction", () => {
    it("redacts app key, app secret, consumer key, and X-Ovh-Signature from error messages", async () => {
      let echoedSignature = "";

      const { fetchImpl } = recordFetch((req) => {
        if (req.url.endsWith("/auth/time")) {
          return jsonResponse(1_700_000_000);
        }
        echoedSignature = req.headers.get("x-ovh-signature") ?? "";
        return jsonResponse(
          {
            message: `Bad auth key=${APP_KEY} secret=${APP_SECRET} consumer=${CONSUMER_KEY} sig=${echoedSignature}`,
          },
          403,
        );
      });

      const adapter = createOvhDnsAdapter(makeCredentials(), {
        fetchImpl,
        nowMs: () => 1_700_000_000_000,
      });

      let caughtMessage = "";
      try {
        await adapter.verifyARecords("app.example.com", ["198.51.100.10"], 60);
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }

      expect(echoedSignature.length).toBeGreaterThan(10);
      expect(caughtMessage).toContain("HTTP 403");
      expect(caughtMessage).toContain("[REDACTED]");
      expect(caughtMessage).not.toContain(APP_KEY);
      expect(caughtMessage).not.toContain(APP_SECRET);
      expect(caughtMessage).not.toContain(CONSUMER_KEY);
      expect(caughtMessage).not.toContain(echoedSignature);
    });
  });
});
