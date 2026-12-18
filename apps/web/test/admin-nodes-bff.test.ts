import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUpstream = vi.hoisted(() => ({ fetchUpstream: vi.fn() }));
const mockSession = vi.hoisted(() => ({ getSessionFromRequest: vi.fn() }));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: mockUpstream.fetchUpstream,
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: mockSession.getSessionFromRequest,
}));

import * as clusterDetailRoute from "@/app/api/admin/nodes/clusters/[clusterId]/route";
import * as faultDomainDetailRoute from "@/app/api/admin/nodes/fault-domains/[faultDomainId]/route";
import * as hostDetailRoute from "@/app/api/admin/hosts/[hostId]/route";
import * as hostTopologyRoute from "@/app/api/admin/hosts/[hostId]/topology/route";

const ORIGIN = "http://localhost:3000";
const SESSION = { userId: "usr_admin", accessToken: "tok_admin", csrfToken: "csrf_valid" };

function makeRequest(
  path: string,
  method: "PATCH" | "DELETE",
  over: {
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
    contentType?: string | null;
  } = {},
) {
  const headers: Record<string, string> = {
    Host: "localhost:3000",
    Origin: ORIGIN,
    "X-CSRF-Token": SESSION.csrfToken,
    ...over.headers,
  };
  let body: string | undefined;
  if (over.rawBody !== undefined) {
    body = over.rawBody;
    if (over.contentType !== null) {
      headers["Content-Type"] = over.contentType ?? "application/json";
    }
  } else if (over.body !== undefined) {
    body = JSON.stringify(over.body);
    if (over.contentType !== null) {
      headers["Content-Type"] = over.contentType ?? "application/json";
    }
  }
  return new Request(`${ORIGIN}${path}`, { method, headers, body });
}

beforeEach(() => {
  mockUpstream.fetchUpstream.mockReset();
  mockSession.getSessionFromRequest.mockReset().mockResolvedValue(SESSION);
});

describe("BFF proxy: /api/admin/nodes/clusters/[clusterId]", () => {
  const ctx = (clusterId = "cluster_eu") => ({ params: Promise.resolve({ clusterId }) });

  it("PATCH forwards valid cluster updates with idempotency key and no-store cache headers", async () => {
    const body = {
      name: "EU West",
      region: "eu-west-1",
      wireguardCidr: "10.205.0.0/24",
      wireguardListenPort: 51840,
      wireguardMtu: 1380,
    };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { id: "cluster_eu", ...body } },
    });

    const res = await clusterDetailRoute.PATCH(
      makeRequest("/api/admin/nodes/clusters/cluster_eu", "PATCH", {
        headers: { "Idempotency-Key": "idem-cluster-patch-1" },
        body,
      }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      "v1/clusters/cluster_eu",
      expect.objectContaining({
        method: "PATCH",
        accessToken: SESSION.accessToken,
        idempotencyKey: "idem-cluster-patch-1",
        body,
      }),
    );
  });

  it("PATCH rejects empty/invalid bodies, bad path segments, missing auth, bad CSRF, and foreign Origin", async () => {
    for (const badBody of [{}, { wireguardCidr: "10.205.0.1/24" }, { wireguardListenPort: 80 }, { wireguardMtu: 9999 }]) {
      const res = await clusterDetailRoute.PATCH(
        makeRequest("/api/admin/nodes/clusters/cluster_eu", "PATCH", { body: badBody }),
        ctx(),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("VALIDATION_ERROR");
    }

    for (const badId of ["bad..id", "a/b", "bad id"]) {
      const res = await clusterDetailRoute.PATCH(
        makeRequest("/api/admin/nodes/clusters/bad", "PATCH", { body: { name: "Valid" } }),
        ctx(badId),
      );
      expect(res.status).toBe(400);
    }

    mockSession.getSessionFromRequest.mockResolvedValueOnce(null);
    expect(
      (await clusterDetailRoute.PATCH(makeRequest("/api/admin/nodes/clusters/cluster_eu", "PATCH", { body: { name: "Ok" } }), ctx())).status,
    ).toBe(401);

    expect(
      (
        await clusterDetailRoute.PATCH(
          makeRequest("/api/admin/nodes/clusters/cluster_eu", "PATCH", {
            headers: { "X-CSRF-Token": "stale" },
            body: { name: "Ok" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await clusterDetailRoute.PATCH(
          makeRequest("/api/admin/nodes/clusters/cluster_eu", "PATCH", {
            headers: { Origin: "https://evil.example" },
            body: { name: "Ok" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(403);

    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("DELETE forwards bodyless requests, rejects non-empty bodies, and passes through upstream errors", async () => {
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { id: "cluster_eu" } },
    });

    const okRes = await clusterDetailRoute.DELETE(
      makeRequest("/api/admin/nodes/clusters/cluster_eu", "DELETE", {
        headers: { "Idempotency-Key": "idem-cluster-del-1" },
      }),
      ctx(),
    );
    expect(okRes.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      "v1/clusters/cluster_eu",
      expect.objectContaining({
        method: "DELETE",
        accessToken: SESSION.accessToken,
        idempotencyKey: "idem-cluster-del-1",
        body: undefined,
      }),
    );

    mockUpstream.fetchUpstream.mockClear();
    const nonEmptyRes = await clusterDetailRoute.DELETE(
      makeRequest("/api/admin/nodes/clusters/cluster_eu", "DELETE", { body: { force: true } }),
      ctx(),
    );
    expect(nonEmptyRes.status).toBe(400);
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();

    const conflictPayload = {
      error: {
        code: "RESOURCE_LOCKED",
        message: "Cluster still has 2 assigned node(s).",
        details: [{ field: "clusterId", reason: "cluster_has_nodes" }],
      },
    };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error: conflictPayload });
    const errRes = await clusterDetailRoute.DELETE(
      makeRequest("/api/admin/nodes/clusters/cluster_eu", "DELETE"),
      ctx(),
    );
    expect(errRes.status).toBe(409);
    expect(await errRes.json()).toEqual(conflictPayload);
  });
});

describe("BFF proxy: /api/admin/nodes/fault-domains/[faultDomainId]", () => {
  const ctx = (faultDomainId = "fd_milan") => ({ params: Promise.resolve({ faultDomainId }) });

  it("PATCH forwards valid updates and rejects empty/invalid bodies and bad segments", async () => {
    const body = { name: "Milan DC2", providerLabel: "ServerEasy" };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { id: "fd_milan", ...body } },
    });

    const res = await faultDomainDetailRoute.PATCH(
      makeRequest("/api/admin/nodes/fault-domains/fd_milan", "PATCH", {
        headers: { "Idempotency-Key": "idem-fd-patch-1" },
        body,
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      "v1/fault-domains/fd_milan",
      expect.objectContaining({
        method: "PATCH",
        accessToken: SESSION.accessToken,
        idempotencyKey: "idem-fd-patch-1",
        body,
      }),
    );

    mockUpstream.fetchUpstream.mockClear();
    for (const badBody of [{}, { name: "" }, { providerLabel: "   " }]) {
      expect(
        (await faultDomainDetailRoute.PATCH(makeRequest("/api/admin/nodes/fault-domains/fd_milan", "PATCH", { body: badBody }), ctx())).status,
      ).toBe(400);
    }
    expect(
      (await faultDomainDetailRoute.PATCH(makeRequest("/api/admin/nodes/fault-domains/bad", "PATCH", { body }), ctx("bad..fd"))).status,
    ).toBe(400);
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("DELETE enforces emptyBody, auth/CSRF/Origin guards, and forwards cleanly", async () => {
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { id: "fd_milan" } },
    });

    const okRes = await faultDomainDetailRoute.DELETE(
      makeRequest("/api/admin/nodes/fault-domains/fd_milan", "DELETE"),
      ctx(),
    );
    expect(okRes.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      "v1/fault-domains/fd_milan",
      expect.objectContaining({ method: "DELETE", accessToken: SESSION.accessToken, body: undefined }),
    );

    mockUpstream.fetchUpstream.mockClear();
    expect(
      (
        await faultDomainDetailRoute.DELETE(
          makeRequest("/api/admin/nodes/fault-domains/fd_milan", "DELETE", { body: { cascade: true } }),
          ctx(),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await faultDomainDetailRoute.DELETE(
          makeRequest("/api/admin/nodes/fault-domains/fd_milan", "DELETE", {
            headers: { "X-CSRF-Token": "wrong" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(403);
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("BFF proxy: /api/admin/hosts/[hostId]/topology", () => {
  const ctx = (hostId = "host_worker_1") => ({ params: Promise.resolve({ hostId }) });

  it("PATCH forwards valid host topology changes with idempotency key", async () => {
    const body = {
      clusterId: "cluster_eu",
      faultDomainId: "fd_milan",
      nodeRoles: ["worker", "edge"],
      networkExposure: "nat-port-forwarded",
      privateIpv4: "10.0.1.25",
      publicIpv4: "198.51.100.77",
      wireguardEndpoint: "198.51.100.77:51845",
    };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { id: "host_worker_1", ...body } },
    });

    const res = await hostTopologyRoute.PATCH(
      makeRequest("/api/admin/hosts/host_worker_1/topology", "PATCH", {
        headers: { "Idempotency-Key": "idem-topo-1" },
        body,
      }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      "v1/hosts/host_worker_1/topology",
      expect.objectContaining({
        method: "PATCH",
        accessToken: SESSION.accessToken,
        idempotencyKey: "idem-topo-1",
        body,
      }),
    );
  });

  it("PATCH rejects empty/invalid topology payloads and enforces segment and CSRF guards", async () => {
    for (const badBody of [
      {},
      { nodeRoles: [] },
      { nodeRoles: ["worker", "worker"] },
      { networkExposure: "carrier-grade-nat" },
      { publicIpv4: "not-an-ip" },
    ]) {
      const res = await hostTopologyRoute.PATCH(
        makeRequest("/api/admin/hosts/host_worker_1/topology", "PATCH", { body: badBody }),
        ctx(),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("VALIDATION_ERROR");
    }

    expect(
      (
        await hostTopologyRoute.PATCH(
          makeRequest("/api/admin/hosts/bad/topology", "PATCH", { body: { networkExposure: "nat-outbound" } }),
          ctx("bad..host"),
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await hostTopologyRoute.PATCH(
          makeRequest("/api/admin/hosts/host_worker_1/topology", "PATCH", {
            headers: { Origin: "https://evil.example" },
            body: { networkExposure: "nat-outbound" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(403);

    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("PATCH emits custom Zod reason wireguard_endpoint_invalid from BFF schema refusal", async () => {
    const res = await hostTopologyRoute.PATCH(
      makeRequest("/api/admin/hosts/host_worker_1/topology", "PATCH", {
        body: { wireguardEndpoint: "not-a-valid-endpoint" },
      }),
      ctx(),
    );

    expect(res.status).toBe(400);
    const payload = (await res.json()) as {
      error: { code: string; details: { field?: string; reason?: string; message?: string }[] };
    };
    expect(payload.error.code).toBe("VALIDATION_ERROR");
    expect(payload.error.details[0]?.field).toBe("wireguardEndpoint");
    expect(payload.error.details[0]?.reason).toBe("wireguard_endpoint_invalid");
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("BFF proxy: /api/admin/hosts/[hostId] DELETE", () => {
  const ctx = (hostId = "host_worker_1") => ({ params: Promise.resolve({ hostId }) });

  it("accepts empty body, {}, and explicit { cleanupRemote } boolean payloads", async () => {
    const deleteResult = {
      data: {
        hostId: "host_worker_1",
        deleted: true,
        remoteCleanupAttempted: false,
        remoteCleanupStatus: "not_requested",
        remoteCleanupMessage: null,
        wireguardReconciled: true,
        manualCleanupCommand: "sudo /usr/local/sbin/hp-decommission-worker",
      },
    };

    // 1. Bodyless DELETE
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: deleteResult });
    const resEmpty = await hostDetailRoute.DELETE(
      makeRequest("/api/admin/hosts/host_worker_1", "DELETE"),
      ctx(),
    );
    expect(resEmpty.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_worker_1",
      expect.objectContaining({
        method: "DELETE",
        accessToken: SESSION.accessToken,
        body: undefined,
      }),
    );

    // 2. Empty object `{}`
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: deleteResult });
    const resObj = await hostDetailRoute.DELETE(
      makeRequest("/api/admin/hosts/host_worker_1", "DELETE", { body: {} }),
      ctx(),
    );
    expect(resObj.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_worker_1",
      expect.objectContaining({ method: "DELETE", accessToken: SESSION.accessToken, body: {} }),
    );

    // 3. Explicit `{ cleanupRemote: true }` with Idempotency-Key
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        data: { ...deleteResult.data, remoteCleanupAttempted: true, remoteCleanupStatus: "scheduled" },
      },
    });
    const resCleanup = await hostDetailRoute.DELETE(
      makeRequest("/api/admin/hosts/host_worker_1", "DELETE", {
        headers: { "Idempotency-Key": "idem-del-host-1" },
        body: { cleanupRemote: true },
      }),
      ctx(),
    );
    expect(resCleanup.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_worker_1",
      expect.objectContaining({
        method: "DELETE",
        accessToken: SESSION.accessToken,
        idempotencyKey: "idem-del-host-1",
        body: { cleanupRemote: true },
      }),
    );

    // 4. Query parameter `?cleanupRemote=true` forwarded to upstream path
    mockUpstream.fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        data: { ...deleteResult.data, remoteCleanupAttempted: true, remoteCleanupStatus: "scheduled" },
      },
    });
    const resQuery = await hostDetailRoute.DELETE(
      makeRequest("/api/admin/hosts/host_worker_1?cleanupRemote=true", "DELETE"),
      ctx(),
    );
    expect(resQuery.status).toBe(200);
    expect(mockUpstream.fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_worker_1?cleanupRemote=true",
      expect.objectContaining({
        method: "DELETE",
        accessToken: SESSION.accessToken,
        body: undefined,
      }),
    );
  });

  it("rejects invalid JSON bodies, bad hostId, missing auth, and bad CSRF before upstream", async () => {
    for (const badBody of [{ cleanupRemote: "yes" }, null, [], "true", 123]) {
      const res = await hostDetailRoute.DELETE(
        makeRequest("/api/admin/hosts/host_worker_1", "DELETE", { body: badBody }),
        ctx(),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("VALIDATION_ERROR");
    }

    expect(
      (
        await hostDetailRoute.DELETE(
          makeRequest("/api/admin/hosts/bad", "DELETE", { body: { cleanupRemote: false } }),
          ctx("../etc"),
        )
      ).status,
    ).toBe(400);

    mockSession.getSessionFromRequest.mockResolvedValueOnce(null);
    expect(
      (await hostDetailRoute.DELETE(makeRequest("/api/admin/hosts/host_worker_1", "DELETE"), ctx())).status,
    ).toBe(401);

    expect(
      (
        await hostDetailRoute.DELETE(
          makeRequest("/api/admin/hosts/host_worker_1", "DELETE", {
            headers: { "X-CSRF-Token": "wrong" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(403);

    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("passes upstream host deletion conflicts through unchanged", async () => {
    const conflict = {
      error: {
        code: "RESOURCE_LOCKED",
        message: "Host still has 2 active managed site(s).",
        details: [{ field: "hostId", reason: "host_has_active_workloads" }],
      },
    };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error: conflict });

    const res = await hostDetailRoute.DELETE(
      makeRequest("/api/admin/hosts/host_worker_1", "DELETE", { body: { cleanupRemote: false } }),
      ctx(),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(conflict);
  });
});
