// Issue #327: the Domains tab follows each accepted change for its own full time and says when it stops. The panel is
// driven without a DOM, with fake timers and a stand-in fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDomainDto, SiteDomainsDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { Input } from "@/components/ui/input";
import { els, mountWithHooks, textOf } from "./hook-runtime";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/", redirect: vi.fn() }));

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

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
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
