import { describe, expect, it } from "vitest";
import { createCloudflareDnsAdapter } from "../src/dns/providers/cloudflare-adapter.js";
import { createHetznerDnsAdapter } from "../src/dns/providers/hetzner-adapter.js";
import type { DnsProviderFetch } from "../src/dns/providers/types.js";

interface RecordedCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFetchRecorder(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): { readonly calls: RecordedCall[]; readonly fetchImpl: DnsProviderFetch } {
  const calls: RecordedCall[] = [];
  const fetchImpl: DnsProviderFetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      url: new URL(rawUrl),
      headers: new Headers(init?.headers),
      body: rawBody !== undefined ? (JSON.parse(rawBody) as unknown) : undefined,
    };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

describe("createCloudflareDnsAdapter", () => {
  it("requires a non-empty CLOUDFLARE_DNS_API_TOKEN credential", () => {
    expect(() => createCloudflareDnsAdapter({})).toThrow(/CLOUDFLARE_DNS_API_TOKEN/);
    expect(() => createCloudflareDnsAdapter({ CLOUDFLARE_DNS_API_TOKEN: "   " })).toThrow(
      /CLOUDFLARE_DNS_API_TOKEN/,
    );
  });

  it("resolves multi-level TLD zones by walking candidate suffixes", async () => {
    const token = "cf-test-token-multi-tld-9999";
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        const queriedName = call.url.searchParams.get("name");
        if (queriedName === "app.example.co.uk") {
          return jsonResponse({ success: true, result: [] });
        }
        if (queriedName === "example.co.uk") {
          return jsonResponse({
            success: true,
            result: [{ id: "zone-co-uk", name: "example.co.uk" }],
          });
        }
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-co-uk/dns_records") {
        return jsonResponse({
          success: true,
          result: [
            {
              id: "rec-1",
              type: "A",
              name: "app.example.co.uk",
              content: "1.1.1.1",
              ttl: 30,
              proxied: false,
            },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: token },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.verifyARecords("App.Example.Co.UK.", ["1.1.1.1"], 30);
    expect(output.zoneName).toBe("example.co.uk");
    expect(output.remoteIps).toEqual(["1.1.1.1"]);
    expect(output.inSync).toBe(true);

    expect(recorder.calls.map((call) => call.url.searchParams.get("name"))).toEqual([
      "app.example.co.uk",
      "example.co.uk",
      "app.example.co.uk",
    ]);
    for (const call of recorder.calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(call.headers.get("accept")).toBe("application/json");
    }
  });

  it("ignores non-A and sibling records and paginates DNS record queries", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        const page = call.url.searchParams.get("page");
        if (page === "1") {
          return jsonResponse({
            success: true,
            result: [
              { id: "mx-1", type: "MX", name: "edge.example.com", content: "mail.example.com", ttl: 300 },
              { id: "txt-1", type: "TXT", name: "edge.example.com", content: "v=spf1", ttl: 300 },
              { id: "cname-1", type: "CNAME", name: "edge.example.com", content: "other.example.com", ttl: 300 },
              { id: "ns-1", type: "NS", name: "edge.example.com", content: "ns1.example.com", ttl: 300 },
              { id: "aaaa-1", type: "AAAA", name: "edge.example.com", content: "2606:4700:4700::1111", ttl: 30 },
              { id: "sibling-a", type: "A", name: "other.example.com", content: "9.9.9.9", ttl: 30, proxied: false },
            ],
            result_info: { page: 1, total_pages: 2 },
          });
        }
        return jsonResponse({
          success: true,
          result: [
            { id: "target-a", type: "A", name: "edge.example.com.", content: "1.1.1.1", ttl: 30, proxied: false },
          ],
          result_info: { page: 2, total_pages: 2 },
        });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-ignore-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const result = await adapter.syncARecords("edge.example.com", ["1.1.1.1"], 30);
    expect(result.diff.toCreate).toEqual([]);
    expect(result.diff.toUpdate).toEqual([]);
    expect(result.diff.toDelete).toEqual([]);
    expect(result.providerRecordIds).toEqual({ "1.1.1.1": "target-a" });
    expect(recorder.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("enforces create-before-delete order during edge IP swap with proxied=false and ttl=30", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({
          success: true,
          result: [
            { id: "old-rec", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 30, proxied: false },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      if (call.method === "POST" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({ success: true, result: { id: "new-rec" } });
      }
      if (call.method === "DELETE" && call.url.pathname === "/client/v4/zones/zone-1/dns_records/old-rec") {
        return jsonResponse({ success: true, result: { id: "old-rec" } });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-swap-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.syncARecords("edge.example.com", ["8.8.8.8"], 30);
    expect(output.zoneName).toBe("example.com");
    expect(output.providerRecordIds).toEqual({ "8.8.8.8": "new-rec" });

    const mutations = recorder.calls.filter((call) => call.method !== "GET");
    expect(mutations.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "POST /client/v4/zones/zone-1/dns_records",
      "DELETE /client/v4/zones/zone-1/dns_records/old-rec",
    ]);
    expect(mutations[0]?.body).toEqual({
      type: "A",
      name: "edge.example.com",
      content: "8.8.8.8",
      ttl: 30,
      proxied: false,
    });
    expect(mutations[0]?.headers.get("content-type")).toBe("application/json");
  });

  it("patches matching A records when proxied is true or TTL mismatches", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({
          success: true,
          result: [
            { id: "proxied-rec", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 30, proxied: true },
            { id: "ttl-rec", type: "A", name: "edge.example.com", content: "8.8.8.8", ttl: 300, proxied: false },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      if (call.method === "PATCH") {
        const recordId = call.url.pathname.split("/").pop();
        return jsonResponse({ success: true, result: { id: recordId } });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-patch-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.syncARecords("edge.example.com", ["1.1.1.1", "8.8.8.8"], 30);
    expect(output.providerRecordIds).toEqual({
      "1.1.1.1": "proxied-rec",
      "8.8.8.8": "ttl-rec",
    });

    const patches = recorder.calls.filter((call) => call.method === "PATCH");
    expect(patches.map((call) => call.url.pathname)).toEqual([
      "/client/v4/zones/zone-1/dns_records/proxied-rec",
      "/client/v4/zones/zone-1/dns_records/ttl-rec",
    ]);
    expect(patches[0]?.body).toEqual({
      type: "A",
      name: "edge.example.com",
      content: "1.1.1.1",
      ttl: 30,
      proxied: false,
    });
    expect(patches[1]?.body).toEqual({
      type: "A",
      name: "edge.example.com",
      content: "8.8.8.8",
      ttl: 30,
      proxied: false,
    });
  });

  it("removes duplicate remote A records for the same IP while keeping the in-sync record", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({
          success: true,
          result: [
            { id: "dup-stale", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 300, proxied: true },
            { id: "dup-good", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 30, proxied: false },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      if (call.method === "DELETE" && call.url.pathname === "/client/v4/zones/zone-1/dns_records/dup-stale") {
        return jsonResponse({ success: true, result: { id: "dup-stale" } });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-dedup-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.syncARecords("edge.example.com", ["1.1.1.1"], 30);
    expect(output.providerRecordIds).toEqual({ "1.1.1.1": "dup-good" });
    expect(output.diff.unchanged.map((record) => record.id)).toEqual(["dup-good"]);
    expect(output.diff.toDelete.map((record) => record.id)).toEqual(["dup-stale"]);

    const mutations = recorder.calls.filter((call) => call.method !== "GET");
    expect(mutations.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "DELETE /client/v4/zones/zone-1/dns_records/dup-stale",
    ]);
  });

  it("verifyARecords performs zero mutations and reports remoteIps, diff, and inSync", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({
          success: true,
          result: [
            { id: "r1", type: "A", name: "edge.example.com", content: "8.8.8.8", ttl: 30, proxied: false },
            { id: "r2", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 60, proxied: true },
          ],
          result_info: { page: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-verify-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.verifyARecords("edge.example.com", ["1.1.1.1", "9.9.9.9"], 30);
    expect(output.zoneName).toBe("example.com");
    expect(output.remoteIps).toEqual(["1.1.1.1", "8.8.8.8"]);
    expect(output.inSync).toBe(false);
    expect(output.diff.toCreate).toEqual(["9.9.9.9"]);
    expect(output.diff.toUpdate.map((record) => record.id)).toEqual(["r2"]);
    expect(output.diff.toDelete.map((record) => record.id)).toEqual(["r1"]);
    expect(
      recorder.calls.filter((call) => ["POST", "PATCH", "DELETE"].includes(call.method)),
    ).toHaveLength(0);
  });

  it("redacts CLOUDFLARE_DNS_API_TOKEN from HTTP and envelope error messages", async () => {
    const secret = "cf-super-secret-token-value-xyz";
    const httpErrRecorder = createFetchRecorder(() =>
      jsonResponse({ success: false, errors: [{ message: `invalid token ${secret}` }] }, 401),
    );
    const httpAdapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: secret },
      { fetchImpl: httpErrRecorder.fetchImpl },
    );

    await expect(httpAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes(secret) &&
        err.message.includes("[REDACTED]"),
    );

    const envErrRecorder = createFetchRecorder(() =>
      jsonResponse({ success: false, errors: [{ code: 10000, message: `bad credential ${secret}` }] }),
    );
    const envAdapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: secret },
      { fetchImpl: envErrRecorder.fetchImpl },
    );

    await expect(envAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        err.message.startsWith("Cloudflare API error:") &&
        !err.message.includes(secret) &&
        err.message.includes("[REDACTED]"),
    );
  });

  it("fails closed when Cloudflare reports more than 10 pages of A records", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/client/v4/zones/zone-1/dns_records") {
        return jsonResponse({
          success: true,
          result: [],
          result_info: { page: 1, total_pages: 11 },
        });
      }
      throw new Error(`Unexpected Cloudflare request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-pages-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    await expect(adapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toThrow(
      /11 pages.*max 10/i,
    );
    expect(recorder.calls.filter((call) => call.url.pathname.endsWith("/dns_records"))).toHaveLength(1);
  });

  it("rejects malicious Cloudflare zone and record IDs containing path traversal", async () => {
    const badZoneRecorder = createFetchRecorder(() =>
      jsonResponse({
        success: true,
        result: [{ id: "..", name: "example.com", status: "active" }],
      }),
    );
    const badZoneAdapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-bad-zone-1234" },
      { fetchImpl: badZoneRecorder.fetchImpl },
    );
    await expect(badZoneAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toThrow(
      /Invalid Cloudflare zone ID/i,
    );

    const badRecRecorder = createFetchRecorder((call) => {
      if (call.url.pathname === "/client/v4/zones") {
        return jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "example.com", status: "active" }],
        });
      }
      return jsonResponse({
        success: true,
        result: [{ id: "..", type: "A", name: "edge.example.com", content: "1.1.1.1", ttl: 30, proxied: false }],
        result_info: { page: 1, total_pages: 1 },
      });
    });
    const badRecAdapter = createCloudflareDnsAdapter(
      { CLOUDFLARE_DNS_API_TOKEN: "cf-token-bad-rec-1234" },
      { fetchImpl: badRecRecorder.fetchImpl },
    );
    await expect(badRecAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toThrow(
      /Invalid Cloudflare DNS record ID/i,
    );
  });
});

describe("createHetznerDnsAdapter", () => {
  it("publishes a relative TXT record and deletes only the returned id", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET") return jsonResponse({ zones: [{ name: "example.com", id: "zone" }] });
      if (call.method === "POST") {
        expect(call.body).toMatchObject({ name: "_acme-challenge.www", type: "TXT", value: '"proof"' });
        return jsonResponse({ record: { id: "created" } });
      }
      return jsonResponse({});
    });
    const adapter = createHetznerDnsAdapter({ HETZNER_API_TOKEN: "test-token" }, { fetchImpl: recorder.fetchImpl });
    const cleanup = await adapter.presentAcmeTxt("www.example.com", "proof");
    await cleanup();
    expect(recorder.calls.at(-1)).toMatchObject({ method: "DELETE", url: { pathname: "/api/v1/records/created" } });
  });

  it("requires a non-empty HETZNER_API_TOKEN credential", () => {
    expect(() => createHetznerDnsAdapter({})).toThrow(/HETZNER_API_TOKEN/);
    expect(() => createHetznerDnsAdapter({ HETZNER_API_TOKEN: "   " })).toThrow(
      /HETZNER_API_TOKEN/,
    );
  });

  it("supports zone apex (@) and subdomain relative record names", async () => {
    const token = "hz-test-token-apex-9999";
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        const name = call.url.searchParams.get("name");
        if (name === "example.com") {
          return jsonResponse({ zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] });
        }
        return jsonResponse({ zones: [] });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({ records: [] });
      }
      if (call.method === "POST" && call.url.pathname === "/api/v1/records") {
        const body = call.body as { name?: string };
        return jsonResponse({
          record: { id: body.name === "@" ? "rec-apex" : "rec-sub" },
        });
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: token },
      { fetchImpl: recorder.fetchImpl },
    );

    const apexResult = await adapter.syncARecords("example.com", ["1.1.1.1"], 30);
    expect(apexResult.zoneName).toBe("example.com");
    expect(apexResult.providerRecordIds).toEqual({ "1.1.1.1": "rec-apex" });

    const subResult = await adapter.syncARecords("edge.example.com", ["8.8.8.8"], 30);
    expect(subResult.zoneName).toBe("example.com");
    expect(subResult.providerRecordIds).toEqual({ "8.8.8.8": "rec-sub" });

    const posts = recorder.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.body)).toEqual([
      { zone_id: "hz-zone-1", type: "A", name: "@", value: "1.1.1.1", ttl: 60 },
      { zone_id: "hz-zone-1", type: "A", name: "edge", value: "8.8.8.8", ttl: 60 },
    ]);
    for (const call of recorder.calls) {
      expect(call.headers.get("auth-api-token")).toBe(token);
      expect(call.headers.get("accept")).toBe("application/json");
    }
  });

  it("ignores MX, TXT, CNAME, NS, and other subdomains in the same zone", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        const name = call.url.searchParams.get("name");
        return jsonResponse({
          zones: name === "example.com" ? [{ id: "hz-zone-1", name: "example.com", ttl: 600 }] : [],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({
          records: [
            { id: "mx-1", type: "MX", name: "edge", value: "mail.example.com", ttl: 300 },
            { id: "txt-1", type: "TXT", name: "edge", value: "hello", ttl: 300 },
            { id: "cname-1", type: "CNAME", name: "edge", value: "target.example.com", ttl: 300 },
            { id: "ns-1", type: "NS", name: "@", value: "ns1.hetzner.com", ttl: 86400 },
            { id: "other-a", type: "A", name: "api", value: "9.9.9.9", ttl: 60 },
            { id: "apex-a", type: "A", name: "@", value: "4.2.2.1", ttl: 60 },
            { id: "ext-a", type: "A", name: "edge.other.com.", value: "4.2.2.2", ttl: 60 },
            { id: "match-a", type: "A", name: "edge.example.com.", value: "1.1.1.1", ttl: 60 },
          ],
        });
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-ignore-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.syncARecords("edge.example.com", ["1.1.1.1"], 30);
    expect(output.providerRecordIds).toEqual({ "1.1.1.1": "match-a" });
    expect(output.diff.toCreate).toEqual([]);
    expect(output.diff.toUpdate).toEqual([]);
    expect(output.diff.toDelete).toEqual([]);
    expect(recorder.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("enforces create-before-delete order and updates TTL via PUT /records/{id}", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        const name = call.url.searchParams.get("name");
        return jsonResponse({
          zones: name === "example.com" ? [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] : [],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({
          records: [
            { id: "rec-old", type: "A", name: "edge", value: "1.1.1.1", ttl: 30 },
            { id: "rec-ttl", type: "A", name: "edge", value: "9.9.9.9", ttl: 300 },
          ],
        });
      }
      if (call.method === "POST" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({ record: { id: "rec-new" } });
      }
      if (call.method === "PUT" && call.url.pathname === "/api/v1/records/rec-ttl") {
        return jsonResponse({ record: { id: "rec-ttl" } });
      }
      if (call.method === "DELETE" && call.url.pathname === "/api/v1/records/rec-old") {
        return jsonResponse({});
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-swap-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.syncARecords("edge.example.com", ["8.8.8.8", "9.9.9.9"], 30);
    expect(output.providerRecordIds).toEqual({
      "8.8.8.8": "rec-new",
      "9.9.9.9": "rec-ttl",
    });

    const mutations = recorder.calls.filter((call) => call.method !== "GET");
    expect(mutations.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "POST /api/v1/records",
      "PUT /api/v1/records/rec-ttl",
      "DELETE /api/v1/records/rec-old",
    ]);
    expect(mutations[0]?.body).toEqual({
      zone_id: "hz-zone-1",
      type: "A",
      name: "edge",
      value: "8.8.8.8",
      ttl: 60,
    });
    expect(mutations[1]?.body).toEqual({
      zone_id: "hz-zone-1",
      type: "A",
      name: "edge",
      value: "9.9.9.9",
      ttl: 60,
    });
    expect(mutations[0]?.headers.get("content-type")).toBe("application/json");
    expect(mutations[1]?.headers.get("content-type")).toBe("application/json");
  });

  it("verifyARecords performs zero mutations and reports remoteIps, diff, and inSync", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        return jsonResponse({
          zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }],
        });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({
          records: [
            { id: "r1", type: "A", name: "", value: "8.8.8.8" },
            { id: "r2", type: "A", name: "@", value: "1.1.1.1", ttl: 60 },
          ],
        });
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-verify-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.verifyARecords("example.com", ["1.1.1.1", "8.8.8.8"], 30);
    expect(output.zoneName).toBe("example.com");
    expect(output.remoteIps).toEqual(["1.1.1.1", "8.8.8.8"]);
    expect(output.inSync).toBe(false);
    expect(output.diff.unchanged.map((record) => record.id)).toEqual(["r2"]);
    expect(output.diff.toUpdate.map((record) => ({ id: record.id, ttl: record.ttl }))).toEqual([
      { id: "r1", ttl: 300 },
    ]);
    expect(
      recorder.calls.filter((call) => ["POST", "PUT", "DELETE"].includes(call.method)),
    ).toHaveLength(0);
  });

  it("redacts HETZNER_API_TOKEN from HTTP error responses", async () => {
    const secret = "hz-super-secret-token-value-abc";
    const recorder = createFetchRecorder(() =>
      jsonResponse({ message: `unauthorized for token ${secret}` }, 401),
    );
    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: secret },
      { fetchImpl: recorder.fetchImpl },
    );

    await expect(adapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes(secret) &&
        err.message.includes("[REDACTED]"),
    );
  });

  it("walks past HTTP 404 when resolving subdomain zone candidates", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        const name = call.url.searchParams.get("name");
        if (name === "app.example.co.uk") {
          return jsonResponse({ message: "zone not found" }, 404);
        }
        if (name === "example.co.uk") {
          return jsonResponse({ zones: [{ id: "hz-zone-uk", name: "example.co.uk", ttl: 300 }] });
        }
        return jsonResponse({ message: "zone not found" }, 404);
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({
          records: [{ id: "rec-uk", type: "A", name: "app", value: "1.1.1.1", ttl: 60 }],
          meta: { pagination: { page: 1, last_page: 1 } },
        });
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-404-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const output = await adapter.verifyARecords("app.example.co.uk", ["1.1.1.1"], 30);
    expect(output.zoneName).toBe("example.co.uk");
    expect(output.inSync).toBe(true);
    expect(recorder.calls.slice(0, 2).map((call) => call.url.searchParams.get("name"))).toEqual([
      "app.example.co.uk",
      "example.co.uk",
    ]);
  });

  it("paginates GET /records across pages and fails closed when last_page exceeds 10", async () => {
    const pagedRecorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        return jsonResponse({ zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        expect(call.url.searchParams.get("per_page")).toBe("100");
        const page = call.url.searchParams.get("page");
        if (page === "1") {
          return jsonResponse({
            records: [{ id: "rec-p1", type: "A", name: "other", value: "9.9.9.9", ttl: 60 }],
            meta: { pagination: { page: 1, last_page: 2 } },
          });
        }
        if (page === "2") {
          return jsonResponse({
            records: [{ id: "rec-p2", type: "A", name: "edge", value: "1.1.1.1", ttl: 60 }],
            meta: { pagination: { page: 2, last_page: 2 } },
          });
        }
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const pagedAdapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-pages-1234" },
      { fetchImpl: pagedRecorder.fetchImpl },
    );
    const pagedResult = await pagedAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 60);
    expect(pagedResult.inSync).toBe(true);
    expect(pagedResult.diff.unchanged.map((r) => r.id)).toEqual(["rec-p2"]);

    const overflowRecorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        return jsonResponse({ zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] });
      }
      return jsonResponse({
        records: [],
        meta: { pagination: { page: 1, last_page: 11 } },
      });
    });
    const overflowAdapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-overflow-1234" },
      { fetchImpl: overflowRecorder.fetchImpl },
    );
    await expect(overflowAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 60)).rejects.toThrow(
      /11 pages.*max 10/i,
    );
  });

  it("normalizes ttlSeconds below 60 to 60 in both diff and write payloads", async () => {
    const recorder = createFetchRecorder((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/v1/zones") {
        return jsonResponse({ zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] });
      }
      if (call.method === "GET" && call.url.pathname === "/api/v1/records") {
        return jsonResponse({
          records: [{ id: "rec-30", type: "A", name: "edge", value: "1.1.1.1", ttl: 30 }],
        });
      }
      if (call.method === "PUT" && call.url.pathname === "/api/v1/records/rec-30") {
        return jsonResponse({ record: { id: "rec-30" } });
      }
      throw new Error(`Unexpected Hetzner request: ${call.method} ${call.url.toString()}`);
    });

    const adapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-ttl-1234" },
      { fetchImpl: recorder.fetchImpl },
    );

    const verify = await adapter.verifyARecords("edge.example.com", ["1.1.1.1"], 30);
    expect(verify.inSync).toBe(false);
    expect(verify.diff.toUpdate.map((r) => r.id)).toEqual(["rec-30"]);

    await adapter.syncARecords("edge.example.com", ["1.1.1.1"], 30);
    const putCall = recorder.calls.find((call) => call.method === "PUT");
    expect(putCall?.body).toEqual({
      zone_id: "hz-zone-1",
      type: "A",
      name: "edge",
      value: "1.1.1.1",
      ttl: 60,
    });
  });

  it("rejects malicious Hetzner zone and record IDs containing path traversal", async () => {
    const badZoneRecorder = createFetchRecorder(() =>
      jsonResponse({ zones: [{ id: "..", name: "example.com", ttl: 300 }] }),
    );
    const badZoneAdapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-bad-zone-1234" },
      { fetchImpl: badZoneRecorder.fetchImpl },
    );
    await expect(badZoneAdapter.verifyARecords("example.com", ["1.1.1.1"], 60)).rejects.toThrow(
      /Invalid Hetzner zone ID/i,
    );

    const badRecRecorder = createFetchRecorder((call) => {
      if (call.url.pathname === "/api/v1/zones") {
        return jsonResponse({ zones: [{ id: "hz-zone-1", name: "example.com", ttl: 300 }] });
      }
      return jsonResponse({
        records: [{ id: "..", type: "A", name: "edge", value: "1.1.1.1", ttl: 60 }],
      });
    });
    const badRecAdapter = createHetznerDnsAdapter(
      { HETZNER_API_TOKEN: "hz-token-bad-rec-1234" },
      { fetchImpl: badRecRecorder.fetchImpl },
    );
    await expect(badRecAdapter.verifyARecords("edge.example.com", ["1.1.1.1"], 60)).rejects.toThrow(
      /Invalid Hetzner DNS record ID/i,
    );
  });
});
