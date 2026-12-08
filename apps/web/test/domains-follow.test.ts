// Issues #327 and #328: the Domains tab follows each accepted change for its own full time and says when it stops, and the
// site's header (drawn by the layout from the list read at page load) is refreshed when the tab moves the main address
// or its certificate label. The panel is driven without a DOM, with fake timers and a stand-in fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDomainDto, SiteDomainsDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { RowActionsItem } from "@/components/ui/row-actions";
import { Input } from "@/components/ui/input";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/", redirect: vi.fn() }));

import { DomainsPanel } from "@/components/customer/domains-panel";

const BASE = "/api/bff/orgs/o1/managed-sites/s1/domains";
const MINUTE = 60_000;

const securing = { status: "requested", problem: null, expiresAt: null, retryAt: null, trusted: false } as const;
const secure = { status: "active", problem: null, expiresAt: "2099-01-01T00:00:00.000Z", retryAt: null, trusted: true } as const;
const dom = (over: Partial<SiteDomainDto> = {}): SiteDomainDto => ({
  id: "d1",
  hostname: "example.com",
  isPrimary: true,
  routed: true,
  challenge: "http-01",
  dns: { status: "ok", checkedAt: null, nextCheckAt: "2099-01-01T00:00:00.000Z", observedA: [], observedAaaa: [] },
  certificate: secure,
  tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
  ...over,
});
const data = (...domains: SiteDomainDto[]): SiteDomainsDto => ({
  domains,
  serverIpv4: "203.0.113.5",
  routesPending: false,
  mail: { configured: false, fromAddress: null },
});
const mainSecuring = data(dom({ certificate: securing }));
const mainSecure = data(dom());
const added = data(dom({ certificate: securing }), dom({ id: "d2", hostname: "b.example.com", isPrimary: false, routed: false }));

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn();
/** GET answers `read`, any change answers `changed`; the caller can swap `read` between reads. */
function server(read: () => SiteDomainsDto, changed: SiteDomainsDto = added) {
  fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
    init?.method && init.method !== "GET" ? answer(202, { data: changed }) : answer(200, { data: read() }),
  );
}
const reads = () => fetchMock.mock.calls.filter(([, init]) => !(init as { method?: string } | undefined)?.method).length;

const panel = (initial: SiteDomainsDto, m: Messages = en) => mountWithHooks(DomainsPanel, { basePath: BASE, csrfToken: "csrf", initial }, m);
type Panel = ReturnType<typeof panel>;
const hostInput = (p: Panel) => els(p.tree).find((e) => e.type === Input && e.props.id === "domain-hostname")!;
const form = (p: Panel) => els(p.tree).find((e) => e.type === "form")!;
async function addAddress(p: Panel, host: string) {
  (hostInput(p).props.onChange as (e: unknown) => void)({ target: { value: host } });
  p.render();
  await (form(p).props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
  p.render();
}
const makeMainButtons = (p: Panel, m: Messages = en) => els(p.tree).filter((e) => e.type === RowActionsItem && textOf(e) === m.site.domains.makeMain);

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

describe("DomainsPanel: the follow (issue #327)", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: after 10 minutes it says it stopped, and the next accepted change is followed for a fresh 10 minutes", async (_n, m) => {
    server(() => mainSecuring);
    const p = panel(mainSecuring, m);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(textOf(p.tree)).not.toContain(m.site.domains.followSlow);

    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    p.render();
    expect(textOf(p.tree)).toContain(m.site.domains.followSlow);
    // it stopped reading
    const stopped = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(stopped);

    // an accepted add: the list is read again within 5 seconds, and the line is gone
    await addAddress(p, "b.example.com");
    expect(textOf(p.tree)).not.toContain(m.site.domains.followSlow);
    const afterAdd = reads();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(afterAdd + 1);

    // and it is the add's own 10 minutes: still following 9 minutes later, the line only after the 10th
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    p.render();
    expect(textOf(p.tree)).not.toContain(m.site.domains.followSlow);
    expect(reads()).toBeGreaterThan(afterAdd + 100);
    await vi.advanceTimersByTimeAsync(MINUTE + 10_000);
    p.render();
    expect(textOf(p.tree)).toContain(m.site.domains.followSlow);
  });

  it("does not say it stopped when nothing was in progress any more", async () => {
    server(() => mainSecure);
    const p = panel(mainSecure);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    p.render();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(textOf(p.tree)).not.toContain(en.site.domains.followSlow);
  });

  it("stops following when the panel is gone", async () => {
    server(() => mainSecuring);
    const p = panel(mainSecuring);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(1);
    p.unmount();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(reads()).toBe(1);
  });
});

describe("DomainsPanel: the site's header follows the tab (issue #328)", () => {
  const swapped = data(dom({ isPrimary: false }), dom({ id: "d2", hostname: "b.example.com", isPrimary: true }));
  const twoSecure = data(dom(), dom({ id: "d2", hostname: "b.example.com", isPrimary: false }));

  it("an accepted Make main refreshes the page once", async () => {
    server(() => twoSecure, swapped);
    const p = panel(twoSecure);
    const buttons = makeMainButtons(p);
    expect(buttons).toHaveLength(1);
    await (buttons[0]!.props.onSelect as () => Promise<void>)();
    p.render();
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/d2/primary`, expect.objectContaining({ method: "POST" }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("an accepted add refreshes the page once", async () => {
    server(() => mainSecure);
    const p = panel(mainSecure);
    await addAddress(p, "b.example.com");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("a refused change does not refresh it", async () => {
    fetchMock.mockResolvedValue(answer(409, { error: { code: "DOMAIN_CONFLICT", message: "m", requestId: "r", retryable: false, details: [] } }));
    const p = panel(mainSecure);
    await addAddress(p, "b.example.com");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("a poll answer that turns the main address Secure refreshes it once, and the same answer again does not", async () => {
    server(() => mainSecure);
    const p = panel(mainSecuring);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    // the page has not rendered yet, so it reads once more: the answer is the same, the header already follows it
    await vi.advanceTimersByTimeAsync(5_000);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    p.render();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("a poll answer that moves the main address refreshes it", async () => {
    server(() => swapped);
    panel(data(dom({ certificate: securing }), dom({ id: "d2", hostname: "b.example.com", isPrimary: false, routed: false })));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("a poll answer that changes nothing the header shows does not refresh it", async () => {
    // the same main address and label; another address moved on and the next check time changed
    const next = data(dom({ certificate: securing, dns: { status: "ok", checkedAt: null, nextCheckAt: "2099-02-02T00:00:00.000Z", observedA: [], observedAaaa: [] } }), dom({ id: "d2", hostname: "b.example.com", isPrimary: false, routed: false }));
    server(() => next);
    panel(mainSecuring);
    await vi.advanceTimersByTimeAsync(3 * 5_000);
    expect(reads()).toBe(3);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("a refresh does not reset the tab: its list starts from the first `initial` only", async () => {
    server(() => mainSecure);
    const p = panel(mainSecure);
    await addAddress(p, "b.example.com");
    expect(textOf(p.tree)).toContain("b.example.com");
    // the page rendered again with the list the server holds (here an older one): the tab keeps its own
    p.setProps({ basePath: BASE, csrfToken: "csrf", initial: data(dom({ hostname: "older.example.com" })) });
    p.render();
    // a second render shows any state an effect set from the new `initial` during the first one
    p.render();
    expect(textOf(p.tree)).toContain("b.example.com");
    expect(textOf(p.tree)).not.toContain("older.example.com");
  });
});
