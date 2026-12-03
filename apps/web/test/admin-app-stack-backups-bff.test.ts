// #61: the server administrator's routes of one application's backups: the list, the request for an archive and the
// archive's stream. The streaming itself is the one the site backups use (site-backups.test.ts); what is checked here is
// what is the administrator's own: the paths, the answers before the first byte, the type and the name of the file.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUpstream = vi.hoisted(() => ({ fetchUpstream: vi.fn() }));
const mockSession = vi.hoisted(() => ({ getSessionFromRequest: vi.fn() }));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: mockUpstream.fetchUpstream,
}));
vi.mock("@/lib/server-session", () => ({ getSessionFromRequest: mockSession.getSessionFromRequest }));

import { GET as listGet } from "@/app/api/admin/app-stacks/[stackId]/backups/route";
import { GET as downloadGet, POST as downloadPost } from "@/app/api/admin/app-stacks/[stackId]/backups/[backupId]/download/route";

const STACK = "stk_a1";
const BACKUP = "sbak_0123456789abcdef01234567";
const TARGET = `bkt_${"a".repeat(32)}`;
const ORIGIN = "http://localhost:3000";
const SESSION = { userId: "user_1", accessToken: "access-token-1", csrfToken: "csrf-valid-token" };
const BASE = `v1/admin/app-stacks/${STACK}/backups`;
const PAGE = `/admin/apps/${STACK}`;

const ctx = (stackId = STACK, backupId = BACKUP) => ({ params: Promise.resolve({ stackId, backupId }) });
const listCtx = (stackId = STACK) => ({ params: Promise.resolve({ stackId }) });
const archiveUrl = `${ORIGIN}/api/admin/app-stacks/${STACK}/backups/${BACKUP}/download`;
const post = (init: { body?: string; key?: string | null; csrf?: string; origin?: string } = {}) =>
  new Request(archiveUrl, {
    method: "POST",
    headers: {
      origin: init.origin ?? ORIGIN,
      "x-csrf-token": init.csrf ?? SESSION.csrfToken,
      "content-type": "application/json",
      ...(init.key === null ? {} : { "Idempotency-Key": init.key ?? "idem-dl-1" }),
    },
    body: init.body ?? "{}",
  });
const chunk = (bytes: number[], over: Record<string, unknown> = {}) => ({
  ok: true,
  status: 200,
  data: {
    data: { dataBase64: Buffer.from(new Uint8Array(bytes)).toString("base64"), size: bytes.length, eof: true, fileName: `notes-backup-2026-11-22-1000.tar`, ...over },
  },
});

beforeEach(() => {
  mockUpstream.fetchUpstream.mockReset();
  mockSession.getSessionFromRequest.mockReset().mockResolvedValue(SESSION);
});

describe("the list of one application's backups", () => {
  const request = () => new Request(`${ORIGIN}/api/admin/app-stacks/${STACK}/backups`);

  it("reads the administrator's path with the session's token and a bound, and returns what the API answered", async () => {
    const body = { data: { available: true, backups: [] } };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: body });
    const res = await listGet(request(), listCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledTimes(1);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(BASE, expect.objectContaining({ method: "GET", accessToken: SESSION.accessToken, timeoutMs: 10_000 }));
  });

  it("without a session it is 401 and asks the API for nothing; a path that is not one segment is 400 before the session", async () => {
    mockSession.getSessionFromRequest.mockResolvedValueOnce(null);
    expect((await listGet(request(), listCtx())).status).toBe(401);
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
    mockSession.getSessionFromRequest.mockClear();
    for (const bad of ["bad..id", "%2e%2e", "bad id", "a".repeat(129)]) expect((await listGet(request(), listCtx(bad))).status).toBe(400);
    expect(mockSession.getSessionFromRequest).not.toHaveBeenCalled();
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("passes a refusal through with its status", async () => {
    const error = { error: { code: "PERMISSION_DENIED", message: "no" } };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 403, error });
    const res = await listGet(request(), listCtx());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(error);
  });
});

describe("the request for an archive", () => {
  it("forwards `{}` and a destination to the administrator's path with the page's own key and a bound", async () => {
    const accepted = { data: { stackId: STACK, backupId: BACKUP, operationId: "op_dl_1" } };
    mockUpstream.fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: accepted });
    const res = await downloadPost(post(), ctx());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual(accepted);
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledWith(
      `${BASE}/${BACKUP}/download`,
      expect.objectContaining({ method: "POST", accessToken: SESSION.accessToken, idempotencyKey: "idem-dl-1", body: {}, timeoutMs: 8_000 }),
    );
    await downloadPost(post({ body: JSON.stringify({ targetId: TARGET }) }), ctx());
    expect(mockUpstream.fetchUpstream.mock.lastCall?.[1]).toMatchObject({ body: { targetId: TARGET } });
  });

  it("refuses any other body, a missing key, a stale token and a foreign origin before the API", async () => {
    for (const body of [JSON.stringify({ extra: 1 }), JSON.stringify({ targetId: "nope" }), JSON.stringify({ targetId: 5 }), JSON.stringify({ confirmName: "x" }), "[]", '"str"']) {
      expect((await downloadPost(post({ body }), ctx())).status).toBe(400);
    }
    expect((await downloadPost(post({ key: null }), ctx())).status).toBe(400);
    expect((await downloadPost(post({ csrf: "wrong" }), ctx())).status).toBe(403);
    expect((await downloadPost(post({ origin: "https://evil.example" }), ctx())).status).toBe(403);
    expect((await downloadPost(post({ body: "x".repeat(1_048_577) }), ctx())).status).toBe(413);
    mockSession.getSessionFromRequest.mockResolvedValueOnce(null);
    expect((await downloadPost(post(), ctx())).status).toBe(401);
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("a path that is not one segment never reaches the session or the API", async () => {
    for (const bad of ["bad..id", "%2e%2e", "bad id", "a".repeat(129)]) {
      expect((await downloadPost(post(), ctx(bad))).status).toBe(400);
      expect((await downloadPost(post(), ctx(STACK, bad))).status).toBe(400);
    }
    expect(mockSession.getSessionFromRequest).not.toHaveBeenCalled();
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });

  it("passes the API's refusal through, with its status and body", async () => {
    const error = { error: { code: "RESOURCE_LOCKED", message: "busy", details: [{ reason: "site_busy" }] } };
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error });
    const res = await downloadPost(post(), ctx());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(error);
  });
});

describe("the archive's stream", () => {
  const get = (url = archiveUrl) => new Request(url);

  it("streams the chunks unchanged as a tar, reading each one only when the reader asks for it", async () => {
    const total = 4 + 3 + 2;
    const base = { size: total, fileName: "notes-backup-2026-11-22-1000.tar" };
    const b64 = (bytes: number[]) => Buffer.from(new Uint8Array(bytes)).toString("base64");
    mockUpstream.fetchUpstream
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { ...base, dataBase64: b64([1, 2, 3, 4]), eof: false } } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { ...base, dataBase64: b64([5, 6, 7]), eof: false } } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { ...base, dataBase64: b64([8, 9]), eof: true } } });
    const res = await downloadGet(get(), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/x-tar");
    expect(res.headers.get("Content-Disposition")).toBe(
      `attachment; filename="notes-backup-2026-11-22-1000.tar"; filename*=UTF-8''notes-backup-2026-11-22-1000.tar`,
    );
    expect(res.headers.get("Content-Length")).toBe(String(total));
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    await Promise.resolve();
    expect(mockUpstream.fetchUpstream).toHaveBeenCalledTimes(1);
    const reader = res.body!.getReader();
    expect(Array.from((await reader.read()).value!)).toEqual([1, 2, 3, 4]);
    expect(Array.from((await reader.read()).value!)).toEqual([5, 6, 7]);
    expect(Array.from((await reader.read()).value!)).toEqual([8, 9]);
    expect((await reader.read()).done).toBe(true);
    const calls = mockUpstream.fetchUpstream.mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      `${BASE}/${BACKUP}/download?offset=0&length=524288`,
      `${BASE}/${BACKUP}/download?offset=4&length=524288`,
      `${BASE}/${BACKUP}/download?offset=7&length=524288`,
    ]);
    for (const [, opts] of calls) expect(opts).toMatchObject({ method: "GET", accessToken: SESSION.accessToken, timeoutMs: 40_000 });
  });

  it("a file name that is not the API's own shape becomes backup.tar", async () => {
    for (const fileName of ["../../etc/passwd", "a/b.tar", "x\r\nSet-Cookie: a=b", 5, undefined]) {
      mockUpstream.fetchUpstream.mockResolvedValueOnce(chunk([1, 2], { fileName }));
      const res = await downloadGet(get(), ctx());
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="backup.tar"; filename*=UTF-8''backup.tar`);
    }
  });

  it("ends the stream with an error when a later chunk fails, and reads nothing more once the reader cancels", async () => {
    const c0 = Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64");
    mockUpstream.fetchUpstream
      .mockResolvedValueOnce({ ok: true, status: 200, data: { data: { dataBase64: c0, size: 8, eof: false, fileName: "a.tar" } } })
      .mockResolvedValueOnce({ ok: false, status: 404, error: { error: { code: "NOT_FOUND", message: "archive_gone" } } });
    const failed = (await downloadGet(get(), ctx())).body!.getReader();
    await failed.read();
    await expect(failed.read()).rejects.toThrow();

    const before = mockUpstream.fetchUpstream.mock.calls.length;
    mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { dataBase64: c0, size: 12, eof: false, fileName: "a.tar" } } });
    const cancelled = (await downloadGet(get(), ctx())).body!.getReader();
    await cancelled.read();
    await cancelled.cancel("stop");
    await Promise.resolve();
    expect(mockUpstream.fetchUpstream.mock.calls.length - before).toBe(1);
  });

  it("before the first byte, each failure is a relative 303 to the application's page, never a body", async () => {
    const hostile = `https://evil.host.example/api/admin/app-stacks/${STACK}/backups/${BACKUP}/download`;
    const location = async (setup: () => void) => {
      setup();
      const res = await downloadGet(get(hostile), ctx());
      expect(res.status).toBe(303);
      expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
      expect(res.body).toBeNull();
      return res.headers.get("Location");
    };
    expect(await location(() => mockSession.getSessionFromRequest.mockResolvedValueOnce(null))).toBe("/login");
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 401, error: {} }))).toBe("/login");
    // 404: the archive is gone or past its time; 409: it is still being prepared; 5xx and a lost answer: failed.
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 404, error: {} }))).toBe(`${PAGE}?download=gone`);
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 409, error: {} }))).toBe(`${PAGE}?download=failed`);
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: false, status: 500, error: {} }))).toBe(`${PAGE}?download=failed`);
    expect(await location(() => mockUpstream.fetchUpstream.mockRejectedValueOnce(new Error("timeout")))).toBe(`${PAGE}?download=failed`);
    // An answer that is not a chunk is not offered as a file.
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { dataBase64: 1, size: "x", eof: 0 } } }))).toBe(`${PAGE}?download=failed`);
    expect(await location(() => mockUpstream.fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: null }))).toBe(`${PAGE}?download=failed`);
  });

  it("a path that is not one segment is 400 before the session", async () => {
    for (const bad of ["bad..id", "%2e%2e", "bad id", "a".repeat(129)]) {
      expect((await downloadGet(get(), ctx(bad))).status).toBe(400);
      expect((await downloadGet(get(), ctx(STACK, bad))).status).toBe(400);
    }
    expect(mockSession.getSessionFromRequest).not.toHaveBeenCalled();
    expect(mockUpstream.fetchUpstream).not.toHaveBeenCalled();
  });
});
