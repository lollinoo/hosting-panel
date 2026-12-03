import { afterEach, describe, expect, it, vi } from "vitest";

// Issue #337: the reader of the operations sends the filters the API route takes, as repeated query parameters.

const upstream = vi.hoisted(() => ({ fetchUpstream: vi.fn() }));

vi.mock("@/lib/server-session", () => ({ getServerSession: async () => ({ accessToken: "token_o1" }) }));
vi.mock("@/lib/upstream", async () => ({ ...(await vi.importActual<object>("@/lib/upstream")), fetchUpstream: upstream.fetchUpstream }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

import { fetchServerOrgOperations } from "@/lib/server-api";

const answer = (data: unknown) => upstream.fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data } });
const askedPath = () => String(upstream.fetchUpstream.mock.calls[0]?.[0]);

describe("fetchServerOrgOperations", () => {
  afterEach(() => vi.clearAllMocks());

  it("without a filter reads the organization's operations as before", async () => {
    answer([]);
    expect(await fetchServerOrgOperations("org_o1")).toEqual([]);
    expect(askedPath()).toBe("v1/organizations/org_o1/operations");
  });

  it("repeats resourceId and kind for each value and sends the limit", async () => {
    answer([]);
    await fetchServerOrgOperations("org_o1", { resourceIds: ["site_o1", "svc_o1"], kinds: ["site.provision", "service.restart"], limit: 5 });
    expect(askedPath()).toBe(
      "v1/organizations/org_o1/operations?resourceId=site_o1&resourceId=svc_o1&kind=site.provision&kind=service.restart&limit=5",
    );
  });

  it("an empty filter adds no query, and an answer that cannot be read is null, not an empty list", async () => {
    upstream.fetchUpstream.mockResolvedValue({ ok: false, status: 500, error: { error: { code: "INTERNAL_ERROR" } } });
    expect(await fetchServerOrgOperations("org_o1", { resourceIds: [], kinds: [] })).toBeNull();
    expect(askedPath()).toBe("v1/organizations/org_o1/operations");
  });
});
