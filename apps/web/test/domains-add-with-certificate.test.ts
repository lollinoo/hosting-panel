// Issue #280: an address under the customer's own imported wildcard is refused on a plain add (`captures_host`); the
// page says so and offers to add it with the certificate that covers it (ADR-0031 R3, `tlsVersionId` on the add).
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDomainDto, SiteDomainsDto, TlsCertificateDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/", redirect: vi.fn() }));

import { DomainsPanel } from "@/components/customer/domains-panel";

const BASE = "/api/bff/orgs/o1/managed-sites/s1/domains";
const NOW = Date.now();
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW + days * DAY).toISOString();
const VID = `ctv_${"a".repeat(32)}`;
const VID2 = `ctv_${"b".repeat(32)}`;

const dom = (over: Partial<SiteDomainDto> = {}): SiteDomainDto => ({
  id: "d1",
  hostname: "example.com",
  isPrimary: true,
  routed: true,
  challenge: "http-01",
  dns: { status: "ok", checkedAt: null, nextCheckAt: at(1), observedA: [], observedAaaa: [] },
  certificate: { status: "active", problem: null, expiresAt: at(60), retryAt: null, trusted: true },
  tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
  ...over,
});
const data = (...domains: SiteDomainDto[]): SiteDomainsDto => ({
  domains,
  serverIpv4: "203.0.113.5",
  routesPending: false,
  mail: { configured: false, fromAddress: null },
});
const cert = (id: string, name: string, versionId: string, sanDns: string[]): TlsCertificateDto => ({
  id,
  name,
  source: "manual",
  createdForSiteId: null,
  activeVersionId: versionId,
  versions: [
    {
      id: versionId,
      versionNumber: 1,
      status: "active",
      subject: "CN=example.com",
      issuer: "CN=CA",
      sanDns,
      wildcard: sanDns.some((n) => n.startsWith("*.")),
      notBefore: at(-10),
      notAfter: at(90),
      serialNumber: "01",
      fingerprintSha256: "a".repeat(64),
      keyType: "ec",
      keyBits: 256,
      createdAt: at(-10),
      activatedAt: at(-10),
      problem: null,
    },
  ],
  coveredDomains: [],
  assignedDomains: [],
  expiry: { tier: "ok", daysLeft: 90 },
  warnings: [],
  updatedAt: at(-10),
});
const wildcard = cert("cti_1", "Shop wildcard", VID, ["*.example.com", "example.com"]);
const unrelated = cert("cti_2", "Other company", VID2, ["*.other.org"]);

// A component called with stand-in hooks that keep their values between renders, so its handlers can be run and the
// next render read, without a DOM. State and refs are positional, as in React.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function mount<P>(C: (p: P) => ReactNode, props: P, m: Messages) {
  const states: unknown[] = [];
  const refs: unknown[] = [];
  const seenState = new Set<number>();
  const seenRef = new Set<number>();
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const out = { tree: null as ReactNode };
  const render = (): ReactNode => {
    let s = 0;
    let r = 0;
    const prev = internals.H;
    internals.H = {
      useState: (init: unknown) => {
        const k = s++;
        if (!seenState.has(k)) {
          seenState.add(k);
          states[k] = typeof init === "function" ? (init as () => unknown)() : init;
        }
        return [states[k], (x: unknown) => void (states[k] = typeof x === "function" ? (x as (v: unknown) => unknown)(states[k]) : x)];
      },
      useRef: (v: unknown) => {
        const k = r++;
        if (!seenRef.has(k)) {
          seenRef.add(k);
          refs[k] = { current: v };
        }
        return refs[k];
      },
      useCallback: (f: unknown) => f,
      useMemo: (f: () => unknown) => f(),
      useEffect: () => {},
      useLayoutEffect: () => {},
      useContext: () => ctx,
      use: () => ctx,
      useId: () => "qa-id",
    };
    try {
      out.tree = C(props);
    } finally {
      internals.H = prev;
    }
    return out.tree;
  };
  render();
  return { render, get tree() { return out.tree; } };
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number" ? String(node)
    : Array.isArray(node) ? node.map(textOf).join("")
    : isValidElement(node) ? textOf((node.props as Record<string, unknown>).children) : "";
const buttons = (tree: ReactNode) => els(tree).filter((e) => e.type === Button);
const withCertificate = (tree: ReactNode, m: Messages) => buttons(tree).filter((b) => textOf(b).startsWith(m.site.domains.tls.addWith.split("{")[0]!));
const hostInput = (tree: ReactNode) => els(tree).find((e) => e.type === Input && e.props.id === "domain-hostname")!;
const form = (tree: ReactNode) => els(tree).find((e) => e.type === "form")!;
const ev = { preventDefault() {} };

const fetchMock = vi.fn();
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refusal = (code: string, details: unknown[] = []) => ({ error: { code, message: "m", requestId: "r", retryable: false, details } });
const CAPTURES = refusal("CERTIFICATE_IN_USE", [{ field: "hostname", reason: "captures_host", message: "b.example.com" }]);
const added = data(dom(), dom({ id: "d2", hostname: "b.example.com", isPrimary: false, tls: { mode: "manual", certificateId: "cti_1", versionId: VID, state: "applying", problem: null } }));

const panel = (certificates: TlsCertificateDto[] | null, m: Messages = en) =>
  mount(
    DomainsPanel,
    { basePath: BASE, csrfToken: "csrf", initial: data(dom()), tls: { certificates, manualAvailable: true } },
    m,
  );
// Types the address and submits the plain add; the refusal is the first answer queued.
async function submitAdd(p: ReturnType<typeof panel>, host: string) {
  (hostInput(p.tree).props.onChange as (e: unknown) => void)({ target: { value: host } });
  p.render();
  await (form(p.tree).props.onSubmit as (e: unknown) => Promise<void>)(ev);
  p.render();
}
const sent = (n: number) => {
  const [url, init] = fetchMock.mock.calls[n] as [string, { method: string; headers: Record<string, string>; body: string }];
  return { url, method: init.method, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("DomainsPanel: an address under an imported wildcard (issue #280)", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: the refusal says captures_host and offers the covering certificate, not the unrelated one", async (_n, m) => {
    fetchMock.mockResolvedValueOnce(answer(409, CAPTURES));
    const p = panel([wildcard, unrelated], m);
    await submitAdd(p, " B.Example.com ");
    // the plain add went out as it always did
    expect(sent(0)).toMatchObject({ url: BASE, method: "POST", body: { hostname: "b.example.com", includeWww: false } });
    const text = textOf(p.tree);
    expect(text).toContain(m.site.domains.tls.reason.captures_host);
    expect(text).not.toContain(m.errors.CERTIFICATE_IN_USE);
    const offers = withCertificate(p.tree, m);
    expect(offers).toHaveLength(1);
    expect(textOf(offers[0])).toContain("Shop wildcard");
    expect(textOf(offers[0])).toMatch(/\d{4}/); // its expiry date
    expect(textOf(p.tree)).not.toContain("Other company");
  });

  it("pressing it posts hostname, includeWww and tlsVersionId with an Idempotency-Key, then clears the form", async () => {
    fetchMock.mockResolvedValueOnce(answer(409, CAPTURES)).mockResolvedValueOnce(answer(202, { data: added }));
    const p = panel([wildcard, unrelated]);
    await submitAdd(p, "b.example.com");
    await (withCertificate(p.tree, en)[0]!.props.onClick as () => Promise<void>)();
    p.render();
    // the add, the add with the certificate, then the certificates are read again (one of them has an address now)
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([BASE, BASE, "/api/bff/orgs/o1/managed-sites/s1/tls-certificates"]);
    const second = sent(1);
    expect(second.url).toBe(BASE);
    expect(second.method).toBe("POST");
    expect(second.body).toEqual({ hostname: "b.example.com", includeWww: false, tlsVersionId: VID });
    expect(second.headers["Idempotency-Key"]).toBeTruthy();
    expect(second.headers["X-CSRF-Token"]).toBe("csrf");
    // success: the new address is listed, the form is empty and the offer is gone
    expect(textOf(p.tree)).toContain("b.example.com");
    expect(hostInput(p.tree).props.value).toBe("");
    expect(withCertificate(p.tree, en)).toHaveLength(0);
    expect(textOf(p.tree)).not.toContain(en.site.domains.tls.reason.captures_host);
  });

  it("keeps the Idempotency-Key for the same address and certificate after a 5xx", async () => {
    fetchMock
      .mockResolvedValueOnce(answer(409, CAPTURES))
      .mockResolvedValueOnce(answer(503, refusal("INTERNAL_ERROR")))
      .mockResolvedValueOnce(answer(202, { data: added }));
    const p = panel([wildcard]);
    await submitAdd(p, "b.example.com");
    await (withCertificate(p.tree, en)[0]!.props.onClick as () => Promise<void>)();
    p.render();
    expect(withCertificate(p.tree, en)).toHaveLength(1); // still offered after the failure
    await (withCertificate(p.tree, en)[0]!.props.onClick as () => Promise<void>)();
    expect(sent(2).body).toEqual(sent(1).body);
    expect(sent(2).headers["Idempotency-Key"]).toBe(sent(1).headers["Idempotency-Key"]);
  });

  it("ticking 'also www' asks for a certificate that covers both names", async () => {
    // *.example.com covers b.example.com but not www.b.example.com; only the certificate with both is offered
    const both = cert("cti_3", "Both names", VID2, ["b.example.com", "www.b.example.com"]);
    fetchMock.mockResolvedValueOnce(answer(409, CAPTURES)).mockResolvedValueOnce(answer(202, { data: added }));
    const p = panel([wildcard, both]);
    (els(p.tree).find((e) => e.type === "input" && e.props.type === "checkbox")!.props.onChange as (e: unknown) => void)({ target: { checked: true } });
    p.render();
    await submitAdd(p, "b.example.com");
    expect(sent(0).body).toEqual({ hostname: "b.example.com", includeWww: true });
    const offers = withCertificate(p.tree, en);
    expect(offers.map((o) => textOf(o))).toEqual([expect.stringContaining("Both names")]);
    await (offers[0]!.props.onClick as () => Promise<void>)();
    expect(sent(1).body).toEqual({ hostname: "b.example.com", includeWww: true, tlsVersionId: VID2 });
  });

  it("shows only the text when no certificate covers the address, or the page could not read them", async () => {
    for (const certificates of [[unrelated], [], null]) {
      fetchMock.mockReset().mockResolvedValueOnce(answer(409, CAPTURES));
      const p = panel(certificates);
      await submitAdd(p, "b.example.com");
      expect(textOf(p.tree)).toContain(en.site.domains.tls.reason.captures_host);
      expect(withCertificate(p.tree, en)).toHaveLength(0);
    }
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a stale token on the add, or on the add with a certificate, reads as a page to reload (#249)", async (_n, m) => {
    const stale = refusal("PERMISSION_DENIED", [{ field: "X-CSRF-Token", reason: "csrf_token_stale" }]);
    // the plain add
    fetchMock.mockResolvedValueOnce(answer(403, stale));
    const p = panel([wildcard], m);
    await submitAdd(p, "b.example.com");
    expect(textOf(p.tree)).toContain(m.errors.csrfStale);
    expect(textOf(p.tree)).not.toContain(m.errors.PERMISSION_DENIED);
    expect(withCertificate(p.tree, m)).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // the add with the certificate, after a captures_host refusal
    fetchMock.mockReset().mockResolvedValueOnce(answer(409, CAPTURES)).mockResolvedValueOnce(answer(403, stale));
    const q = panel([wildcard], m);
    await submitAdd(q, "b.example.com");
    await (withCertificate(q.tree, m)[0]!.props.onClick as () => Promise<void>)();
    q.render();
    expect(textOf(q.tree)).toContain(m.errors.csrfStale);
    expect(textOf(q.tree)).not.toContain(m.errors.PERMISSION_DENIED);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("offers nothing for another refusal, with or without a CERTIFICATE_* code", async () => {
    for (const body of [refusal("CERTIFICATE_IN_USE"), refusal("DOMAIN_CONFLICT"), refusal("CERTIFICATE_IN_USE", [{ reason: "manual_overlap" }])]) {
      fetchMock.mockReset().mockResolvedValueOnce(answer(409, body));
      const p = panel([wildcard]);
      await submitAdd(p, "b.example.com");
      expect(withCertificate(p.tree, en)).toHaveLength(0);
    }
  });

  it("drops the offer when the address in the form is no longer the one that was refused", async () => {
    fetchMock.mockResolvedValueOnce(answer(409, CAPTURES));
    const p = panel([wildcard]);
    await submitAdd(p, "b.example.com");
    expect(withCertificate(p.tree, en)).toHaveLength(1);
    (hostInput(p.tree).props.onChange as (e: unknown) => void)({ target: { value: "c.example.com" } });
    p.render();
    expect(withCertificate(p.tree, en)).toHaveLength(0);
  });
});
