// Issue #329: the host page's operation panel and the site setup card stop reading when the session has ended or the
// operation can no longer be read, say so in the page's own language (never the web server's message), and never start
// a read while the previous one is still waiting. The host panel also gives up, with a "reload later" line, after 10
// minutes. Both are driven without a DOM, with fake timers and a stand-in fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { mountWithHooks, textOf } from "./hook-runtime";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/", redirect: vi.fn() }));

import { OperationTimeline } from "@/components/shared/operation-timeline";
import { SiteProgress } from "@/components/customer/site-progress";

const MINUTE = 60_000;
const HOST_URL = "/api/bff/hosts/h1/operations/op_1";
const SITE_URL = "/api/bff/orgs/o1/operations/op_1";
// The web server's own message for a refused read: in Italian whatever the language of the page.
const RAW = "Sessione non autenticata o scaduta";

const operation = (status: string) => ({ id: "op_1", status, kind: "host.maintenance", resourceId: null, steps: [] });
// An operation an administrator closed by hand (issue #201): failed, with the code and the English sentence of the server.
const SERVER_TEXT = "An administrator closed this action by hand because its outcome was never confirmed. Check the state before you try again.";
const closedByHand = { ...operation("failed"), errorCode: "OPERATION_AMBIGUOUS", errorMessage: SERVER_TEXT };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refusal = (status: number) => answer(status, { error: { code: "X", message: RAW, requestId: "r", retryable: false, details: [] } });
const fetchMock = vi.fn();

const host = (m: Messages = en) => mountWithHooks(OperationTimeline, { pollUrl: HOST_URL, operationId: "op_1", initialStatus: "accepted" as const }, m);
const setup = (m: Messages = en) =>
  mountWithHooks(
    SiteProgress,
    { orgId: "o1", siteId: "s1", csrfToken: "csrf", initial: { id: "op_1", status: "processing" as const, steps: [] }, steps: ["create_database", "deploy_site"] as const },
    m,
  );

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  router.refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("OperationTimeline: the host page's operation panel (issue #329)", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a 401 stops it after one read and says to sign in again", async (_n, m) => {
    fetchMock.mockResolvedValue(refusal(401));
    const p = host(m);
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(HOST_URL, expect.objectContaining({ method: "GET" }));
    expect(textOf(p.tree)).toContain(m.errors.UNAUTHENTICATED);
    expect(textOf(p.tree)).not.toContain(RAW);
  });

  it.each([403, 404])("a %s stops it after one read and says the status cannot be refreshed, not the server's message", async (status) => {
    fetchMock.mockResolvedValue(refusal(status));
    const p = host();
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(textOf(p.tree)).toContain(en.admin.operation.pollFailed);
    expect(textOf(p.tree)).not.toContain(RAW);
  });

  it("a read that fails for another reason is tried again, and its message is not shown either", async () => {
    fetchMock.mockResolvedValueOnce(refusal(500)).mockResolvedValue(answer(200, { data: operation("processing") }));
    const p = host(itMsgs);
    await vi.advanceTimersByTimeAsync(0);
    p.render();
    expect(textOf(p.tree)).toContain(itMsgs.admin.operation.pollFailed);
    expect(textOf(p.tree)).not.toContain(RAW);
    await vi.advanceTimersByTimeAsync(1_000);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(textOf(p.tree)).not.toContain(itMsgs.admin.operation.pollFailed);
  });

  it("a lost connection is told as such and tried again", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue(answer(200, { data: operation("processing") }));
    const p = host();
    await vi.advanceTimersByTimeAsync(0);
    p.render();
    expect(textOf(p.tree)).toContain(en.admin.operation.pollOffline);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never starts a read while the previous one is still waiting", async () => {
    let release!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
    fetchMock.mockResolvedValue(answer(200, { data: operation("processing") }));
    host();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release(answer(200, { data: operation("processing") }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: after 10 minutes it stops and says to reload later", async (_n, m) => {
    fetchMock.mockImplementation(async () => answer(200, { data: operation("unknown") }));
    const p = host(m);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    p.render();
    expect(textOf(p.tree)).not.toContain(m.admin.operation.slow);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    p.render();
    expect(textOf(p.tree)).toContain(m.admin.operation.slow);
    const reads = fetchMock.mock.calls.length;
    expect(reads).toBeGreaterThan(500);
    expect(reads).toBeLessThan(700);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(reads);
  });

  it("an operation that ended is shown, refreshes the page once and is not read again", async () => {
    fetchMock.mockResolvedValue(answer(200, { data: operation("succeeded") }));
    const p = host();
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(textOf(p.tree)).toContain(en.admin.operation.status.succeeded);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: an operation closed without knowing how it ended says so in the page's language, not the server's sentence (issue #201)", async (_n, m) => {
    fetchMock.mockResolvedValue(answer(200, { data: closedByHand }));
    const p = host(m);
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(textOf(p.tree)).toContain(m.admin.operation.errorUnconfirmed);
    expect(textOf(p.tree)).not.toContain(SERVER_TEXT);
    // Another failure keeps the sentence the server gave.
    fetchMock.mockResolvedValue(answer(200, { data: { ...operation("failed"), errorCode: "INTERNAL_ERROR", errorMessage: "The disk is full." } }));
    const other = host(m);
    await vi.advanceTimersByTimeAsync(MINUTE);
    other.render();
    expect(textOf(other.tree)).toContain("The disk is full.");
    expect(textOf(other.tree)).not.toContain(m.admin.operation.errorUnconfirmed);
  });

  it("stops reading when the panel is closed", async () => {
    fetchMock.mockResolvedValue(answer(200, { data: operation("processing") }));
    const p = host();
    await vi.advanceTimersByTimeAsync(3_000);
    const reads = fetchMock.mock.calls.length;
    p.unmount();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(reads);
  });
});

describe("SiteProgress: the site setup card (issue #329)", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a 401 stops it after one read and says to sign in again, not that it keeps trying", async (_n, m) => {
    fetchMock.mockResolvedValue(refusal(401));
    const p = setup(m);
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(SITE_URL, expect.objectContaining({ cache: "no-store" }));
    expect(textOf(p.tree)).toContain(m.errors.UNAUTHENTICATED);
    expect(textOf(p.tree)).not.toContain(m.site.progress.pollError);
    expect(textOf(p.tree)).not.toContain(RAW);
  });

  it.each([403, 404])("a %s stops it after one read and says the progress can no longer be read", async (status) => {
    fetchMock.mockResolvedValue(refusal(status));
    const p = setup();
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(textOf(p.tree)).toContain(en.site.progress.pollStopped);
    expect(textOf(p.tree)).not.toContain(en.site.progress.pollError);
    expect(textOf(p.tree)).not.toContain(RAW);
  });

  it("a read that fails for another reason says it keeps trying, and does", async () => {
    fetchMock.mockResolvedValueOnce(refusal(500)).mockResolvedValue(answer(200, { data: operation("processing") }));
    const p = setup();
    await vi.advanceTimersByTimeAsync(2_000);
    p.render();
    expect(textOf(p.tree)).toContain(en.site.progress.pollError);
    await vi.advanceTimersByTimeAsync(2_000);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(textOf(p.tree)).not.toContain(en.site.progress.pollError);
  });

  it("never starts a read while the previous one is still waiting", async () => {
    let release!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
    fetchMock.mockResolvedValue(answer(200, { data: operation("processing") }));
    setup();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release(answer(200, { data: operation("processing") }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a setup closed without knowing how it ended asks to look at the site first, and still offers Try again (issue #201)", async (_n, m) => {
    fetchMock.mockResolvedValue(answer(200, { data: closedByHand }));
    const p = setup(m);
    await vi.advanceTimersByTimeAsync(2_000);
    p.render();
    expect(textOf(p.tree)).toContain(m.site.progress.unconfirmed);
    expect(textOf(p.tree)).not.toContain(m.site.progress.failed);
    expect(textOf(p.tree)).not.toContain(SERVER_TEXT);
    expect(textOf(p.tree)).toContain(m.site.progress.retry);
  });

  it("a failed setup that is not in doubt keeps its own sentence", async () => {
    fetchMock.mockResolvedValue(answer(200, { data: { ...operation("failed"), errorCode: "INTERNAL_ERROR", errorMessage: "x" } }));
    const p = setup();
    await vi.advanceTimersByTimeAsync(2_000);
    p.render();
    expect(textOf(p.tree)).toContain(en.site.progress.failed);
    expect(textOf(p.tree)).not.toContain(en.site.progress.unconfirmed);
  });

  it("a finished setup refreshes the page once and is not read again", async () => {
    fetchMock.mockResolvedValue(answer(200, { data: operation("succeeded") }));
    const p = setup();
    await vi.advanceTimersByTimeAsync(2_000);
    p.render();
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.render();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });
});
