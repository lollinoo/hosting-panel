import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiErrorEnvelopeSchema, SITE_FILE_CHUNK_BASE64_MAX, SITE_FILE_CHUNK_BYTES } from "@hosting-panel/contracts";

const fetchUpstream = vi.fn();
const getSessionFromRequest = vi.fn();

vi.mock("@/lib/upstream", () => ({
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...args: unknown[]) => getSessionFromRequest(...args),
}));

import { GET as listFiles } from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/route";
import {
  GET as readContent,
  PUT as writeContent,
} from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/content/route";
import { GET as downloadFile } from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/download/route";
import { POST as createFolder } from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/folders/route";
import { POST as moveFiles } from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/move/route";
import { POST as deleteFiles } from "@/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/delete/route";

const BASE_UPSTREAM = "v1/admin/app-stacks/stack-1/volumes/data";

const ctx = (stackId = "stack-1", volumeKey = "data") => ({
  params: Promise.resolve({ stackId, volumeKey }),
});

function makeReq(
  method: string,
  opts: { query?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string } = {},
): Request {
  const url = `http://localhost:3000/api/admin/app-stacks/stack-1/volumes/data/files${opts.query ?? ""}`;
  const headers: Record<string, string> = {
    Host: "localhost:3000",
    Origin: "http://localhost:3000",
    "X-CSRF-Token": "csrf",
    ...(opts.headers ?? {}),
  };
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return new Request(url, { method, headers, body });
}

const validWriteBody = (overrides: Record<string, unknown> = {}) => ({
  path: "uploads/hello.txt",
  uploadId: "upload-1234567890ab",
  offset: 0,
  dataBase64: Buffer.from("hello").toString("base64"),
  final: true,
  overwrite: true,
  ...overrides,
});

describe("application files BFF (ADR-0045)", () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    getSessionFromRequest.mockReset();
    getSessionFromRequest.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  });

  it("refuses a missing session with 401 on every route, without calling the API", async () => {
    getSessionFromRequest.mockResolvedValue(null);
    const responses = await Promise.all([
      listFiles(makeReq("GET", { query: "?path=" }), ctx()),
      readContent(makeReq("GET", { query: "?path=a.txt&offset=0&length=10" }), ctx()),
      downloadFile(makeReq("GET", { query: "?path=a.txt" }), ctx()),
      writeContent(makeReq("PUT", { body: validWriteBody() }), ctx()),
      createFolder(makeReq("POST", { body: { path: "docs" } }), ctx()),
      moveFiles(makeReq("POST", { body: { from: "a", to: "b" } }), ctx()),
      deleteFiles(makeReq("POST", { body: { paths: ["a"] } }), ctx()),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(ApiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("UNAUTHENTICATED");
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("checks the CSRF token and the Origin on every route that changes something", async () => {
    const calls: Array<(headers: Record<string, string>) => Promise<Response>> = [
      (headers) => writeContent(makeReq("PUT", { headers, body: validWriteBody() }), ctx()),
      (headers) => createFolder(makeReq("POST", { headers, body: { path: "docs" } }), ctx()),
      (headers) => moveFiles(makeReq("POST", { headers, body: { from: "a", to: "b" } }), ctx()),
      (headers) => deleteFiles(makeReq("POST", { headers, body: { paths: ["a"] } }), ctx()),
    ];
    for (const call of calls) {
      const refused: Array<Record<string, string>> = [{ "X-CSRF-Token": "wrong" }, { Origin: "https://evil.example" }];
      for (const headers of refused) {
        const res = await call(headers);
        expect(res.status).toBe(403);
        expect(ApiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("PERMISSION_DENIED");
      }
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("refuses a stack id or a volume key that is not a plain segment", async () => {
    for (const [stackId, volumeKey] of [
      ["../x", "data"],
      ["stack-1", "da/ta"],
      ["stack-1", ".."],
      ["stack-1", "a b"],
    ] as const) {
      const responses = [
        await listFiles(makeReq("GET", { query: "?path=" }), ctx(stackId, volumeKey)),
        await downloadFile(makeReq("GET", { query: "?path=a.txt" }), ctx(stackId, volumeKey)),
        await createFolder(makeReq("POST", { body: { path: "docs" } }), ctx(stackId, volumeKey)),
      ];
      for (const res of responses) expect(res.status).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("refuses an unsafe path, a reserved name and a bad move before the API is called", async () => {
    for (const bad of ["../x", "/etc", "a//b", "a/", ".htpanel-upload-1.part", "x\u0000", "a".repeat(1025)]) {
      const q = `?path=${encodeURIComponent(bad)}`;
      expect((await listFiles(makeReq("GET", { query: q }), ctx())).status).toBe(400);
      expect((await readContent(makeReq("GET", { query: q }), ctx())).status).toBe(400);
      expect((await downloadFile(makeReq("GET", { query: q }), ctx())).status).toBe(400);
      expect((await createFolder(makeReq("POST", { body: { path: bad } }), ctx())).status).toBe(400);
      expect((await moveFiles(makeReq("POST", { body: { from: bad, to: "ok" } }), ctx())).status).toBe(400);
      expect((await deleteFiles(makeReq("POST", { body: { paths: [bad] } }), ctx())).status).toBe(400);
    }
    expect((await readContent(makeReq("GET", { query: "?path=" }), ctx())).status).toBe(400);
    expect((await moveFiles(makeReq("POST", { body: { from: "a", to: "a" } }), ctx())).status).toBe(400);
    expect((await moveFiles(makeReq("POST", { body: { from: "a", to: "a/b" } }), ctx())).status).toBe(400);
    expect((await deleteFiles(makeReq("POST", { body: { paths: [] } }), ctx())).status).toBe(400);
    expect(
      (await writeContent(makeReq("PUT", { body: validWriteBody({ dataBase64: "A".repeat(SITE_FILE_CHUNK_BASE64_MAX + 1) }) }), ctx())).status,
    ).toBe(400);
    expect((await writeContent(makeReq("PUT", { body: validWriteBody({ uploadId: "a/b" }) }), ctx())).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("forwards every route to the administrator path of the volume, with its method, body and timeout", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: {} } });

    await listFiles(makeReq("GET", { query: "?path=wp-content/themes" }), ctx());
    await readContent(makeReq("GET", { query: "?path=index.php&offset=12&length=256" }), ctx());
    const writeBody = validWriteBody();
    await writeContent(makeReq("PUT", { body: writeBody }), ctx());
    await createFolder(makeReq("POST", { body: { path: "new-dir" } }), ctx());
    await moveFiles(makeReq("POST", { body: { from: "a.txt", to: "b/a.txt" } }), ctx());
    await deleteFiles(makeReq("POST", { body: { paths: ["a.txt", "b.txt"] } }), ctx());

    expect(fetchUpstream.mock.calls).toEqual([
      [`${BASE_UPSTREAM}/files?path=wp-content%2Fthemes`, { method: "GET", accessToken: "tok", timeoutMs: 20_000 }],
      [
        `${BASE_UPSTREAM}/files/content?path=index.php&offset=12&length=256`,
        { method: "GET", accessToken: "tok", timeoutMs: 30_000 },
      ],
      [`${BASE_UPSTREAM}/files/content`, { method: "PUT", accessToken: "tok", body: writeBody, timeoutMs: 30_000 }],
      [
        `${BASE_UPSTREAM}/files/folders`,
        { method: "POST", accessToken: "tok", body: { path: "new-dir" }, timeoutMs: 20_000 },
      ],
      [
        `${BASE_UPSTREAM}/files/move`,
        { method: "POST", accessToken: "tok", body: { from: "a.txt", to: "b/a.txt" }, timeoutMs: 20_000 },
      ],
      [
        `${BASE_UPSTREAM}/files/delete`,
        { method: "POST", accessToken: "tok", body: { paths: ["a.txt", "b.txt"] }, timeoutMs: 60_000 },
      ],
    ]);
    // No site path and no idempotency key: the API's routes ask for neither.
    expect(JSON.stringify(fetchUpstream.mock.calls)).not.toContain("managed-sites");
    expect(JSON.stringify(fetchUpstream.mock.calls)).not.toContain("idempotencyKey");
  });

  it("passes the API's own refusal through with its status", async () => {
    const body = {
      error: {
        code: "RESOURCE_LOCKED",
        message: "Stop the application to open its files.",
        requestId: "req-1",
        retryable: false,
        details: [{ reason: "app_not_stopped", message: "Stop the application to open its files." }],
      },
    };
    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error: body });
    const res = await listFiles(makeReq("GET", { query: "?path=" }), ctx());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(body);
  });

  it("streams a download chunk by chunk with an attachment header, reading the administrator path", async () => {
    const part1 = Buffer.alloc(SITE_FILE_CHUNK_BYTES, 0x41);
    const part2 = Buffer.from("tail");
    const total = part1.length + part2.length;
    fetchUpstream
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { dataBase64: part1.toString("base64"), size: total, eof: false } } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { dataBase64: part2.toString("base64"), size: total, eof: true } } });

    const res = await downloadFile(makeReq("GET", { query: `?path=${encodeURIComponent("uploads/a b.bin")}` }), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe(String(total));
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-disposition")).toContain("a%20b.bin");
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.concat([part1, part2]))).toBe(true);
    expect(fetchUpstream.mock.calls.map(([p]) => p)).toEqual([
      `${BASE_UPSTREAM}/files/content?path=uploads%2Fa%20b.bin&offset=0&length=${SITE_FILE_CHUNK_BYTES}`,
      `${BASE_UPSTREAM}/files/content?path=uploads%2Fa%20b.bin&offset=${SITE_FILE_CHUNK_BYTES}&length=${SITE_FILE_CHUNK_BYTES}`,
    ]);
  });

  it("answers a download of an application that is running with the API's JSON, not a broken stream", async () => {
    const body = {
      error: { code: "RESOURCE_LOCKED", message: "x", requestId: "r", retryable: false, details: [] },
    };
    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error: body });
    const res = await downloadFile(makeReq("GET", { query: "?path=a.txt" }), ctx());
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(body);
  });
});
