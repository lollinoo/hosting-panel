// The status components of the redesign (DESIGN.md, "Components"): one pill, a dot plus the word in one of five tones; a badge
// that renders that pill for a status and is a neutral label otherwise; the customer site pill, which speaks in the tones; and
// the status maps of the application pages, which name a tone each.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  APP_STACK_BACKUP_STATUSES,
  APP_STACK_BUSY_STATUSES,
  APP_STACK_COMPONENT_HEALTH,
  APP_STACK_STATUSES,
  OPERATION_STATUSES,
  OPERATION_STEP_STATUSES,
  SITE_STATUSES,
  type AppStackLinkDto,
  type AppStackLinksDto,
  type SiteDomainDto,
} from "@hosting-panel/contracts";
import { Badge, BADGE_TONE, type BadgeVariant } from "@/components/ui/badge";
import { StatusPill, TONES, type Tone } from "@/components/ui/status-pill";
import { toSiteStatusView } from "@/components/customer/status-pill";
import { APP_STACK_STATUS_TONE, COMPONENT_HEALTH_TONE } from "@/components/app-stacks/app-stack-view";
import { APP_STACK_BACKUP_STATUS_TONE } from "@/components/app-stacks/app-stack-backups";
import { AppStackLinks } from "@/components/app-stacks/app-stack-links";
import { DOMAIN_TONE } from "@/components/customer/domains-panel";
import { CertificatePill } from "@/components/customer/certificate-pill";
import { domainView } from "@/lib/domain-view";
import { getOperationBadgeVariant, getStepBadgeVariant } from "@/components/shared/operation-timeline";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";

// The links list reads the router for its refresh; markup alone has no router to give.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const SHADOW = /(?<![\w-])shadow(?:-[\w]+)?(?![\w-])/;

const UI_DIR = path.resolve(__dirname, "../src/components/ui");

/** A class attribute as React writes it into markup: `&`, `<`, `>` and quotes arrive as entities, so read them back. */
const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** The classes of the first `<tag>` in the markup, as a list, so `toContain` matches whole classes and not pieces of one. */
function classesOf(markup: string, tag: string): string[] {
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*?\\sclass="([^"]*)"`).exec(markup);
  expect(match, `${tag} in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

const pill = (tone: Tone, props: object = {}) => renderToStaticMarkup(createElement(StatusPill, { tone, ...props }, "Word"));
const badge = (variant: BadgeVariant | undefined, props: object = {}) =>
  renderToStaticMarkup(createElement(Badge, { variant, ...props }, "Word"));

describe("a pill is a dot plus the word", () => {
  it.each(TONES)("%s is a fully rounded span on its own ground, in its own colour, at the label size", (tone) => {
    const markup = pill(tone);
    const list = classesOf(markup, "span");
    for (const token of ["rounded-full", `bg-${tone}-bg`, `text-${tone}`, "text-label", "font-medium"]) {
      expect(list, token).toContain(token);
    }
    expect(markup).toContain(`data-tone="${tone}"`);
  });

  it.each(TONES)("%s has an aria-hidden dot span first, and the word after it", (tone) => {
    const markup = pill(tone);
    expect(markup).toMatch(/^<span [^>]*>\s*<span [^>]*aria-hidden="true"[^>]*><\/span>Word<\/span>$/);
  });

  it("keeps its weight when a caller passes a size", () => {
    const list = classesOf(pill("ok", { className: "text-xs" }), "span");
    expect(list).toContain("font-medium");
    expect(list).toContain("text-xs");
    expect(list).not.toContain("text-label");
  });

  it("merges a caller's class last", () => {
    const list = classesOf(pill("ok", { className: "px-4" }), "span");
    expect(list).toContain("px-4");
    expect(list).not.toContain("px-2");
  });
});

describe("the busy dot is a ring", () => {
  const dot = (tone: Tone) => classesOf(pill(tone).replace(/^<span[^>]*>/, ""), "span");

  it("is a bordered circle with no fill", () => {
    const list = dot("busy");
    expect(list).toContain("border-busy");
    expect(list).toContain("rounded-full");
    expect(list).not.toContain("bg-busy");
  });

  it.each(TONES.filter((tone) => tone !== "busy"))("%s is a filled circle", (tone) => {
    const list = dot(tone);
    expect(list).toContain(`bg-${tone}`);
    expect(list).toContain("rounded-full");
    expect(list.some((c) => c.startsWith("border"))).toBe(false);
  });
});

describe("Badge renders the pill for a status", () => {
  const STATUS: [BadgeVariant, Tone][] = [
    ["ok", "ok"],
    ["success", "ok"],
    ["warning", "warn"],
    ["destructive", "down"],
    ["busy", "busy"],
  ];

  it.each(STATUS)("%s renders the same markup as the %s pill", (variant, tone) => {
    expect(badge(variant)).toBe(pill(tone));
  });

  it("maps each tone to itself and the legacy names onto the tones", () => {
    for (const tone of TONES) expect(BADGE_TONE[tone]).toBe(tone);
    expect(BADGE_TONE.success).toBe("ok");
    expect(BADGE_TONE.warning).toBe("warn");
    expect(BADGE_TONE.destructive).toBe("down");
    expect(BADGE_TONE.secondary).toBeUndefined();
    expect(BADGE_TONE.outline).toBeUndefined();
    expect(BADGE_TONE.default).toBeUndefined();
  });

  it("passes its props on to the pill", () => {
    expect(badge("ok", { title: "T", className: "px-4" })).toBe(pill("ok", { title: "T", className: "px-4" }));
  });
});

describe("Badge renders a neutral label otherwise", () => {
  it.each<[string, BadgeVariant | undefined]>([
    ["secondary", "secondary"],
    ["outline", "outline"],
    ["default", "default"],
    ["no variant", undefined],
  ])("%s is a bordered label in the muted colour, with no dot and no ground", (_name, variant) => {
    const markup = badge(variant);
    const list = classesOf(markup, "span");
    for (const token of ["border", "border-border", "rounded-md", "text-label", "font-medium", "text-muted-2"]) {
      expect(list, token).toContain(token);
    }
    expect(markup).not.toContain("aria-hidden");
    expect(markup).not.toContain("data-tone");
    expect(list.some((c) => c.endsWith("-bg"))).toBe(false);
    expect(list.some((c) => SHADOW.test(c))).toBe(false);
  });

  it("merges a caller's class last", () => {
    const list = classesOf(badge("outline", { className: "px-4" }), "span");
    expect(list).toContain("px-4");
    expect(list).not.toContain("px-1.5");
  });
});

describe("only menus and dialogs carry a shadow", () => {
  const FLOATING = ["dialog.tsx", "dropdown-menu.tsx", "select.tsx"];

  it("keeps every other ui component flat", () => {
    const files = fs.readdirSync(UI_DIR).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(0);
    const withShadow = files.filter((f) => SHADOW.test(fs.readFileSync(path.join(UI_DIR, f), "utf-8")));
    for (const f of withShadow) expect(FLOATING, `${f} carries a shadow`).toContain(f);
  });
});

describe("the customer site pill speaks in tones", () => {
  it.each<[string, (typeof SITE_STATUSES)[number], Tone, boolean]>([
    ["a ready site is ok", "ready", "ok", false],
    ["a ready site with a drift summary is warn", "ready", "warn", true],
    ["a deploying site is busy", "deploying", "busy", false],
    ["a stopped site is idle", "stopped", "idle", false],
    ["a degraded site is down", "degraded", "down", false],
    ["a site in maintenance is warn", "maintenance", "warn", false],
  ])("%s", (_name, status, tone, drifted) => {
    const drift = {
      totalServices: 1,
      inSyncCount: 0,
      driftedCount: 1,
      unknownCount: 0,
      overallDriftStatus: "drifted" as const,
    };
    expect(toSiteStatusView(status, drifted ? drift : undefined).tone).toBe(tone);
  });

  it("returns a tone of the pill for every status", () => {
    for (const status of SITE_STATUSES) expect(TONES, status).toContain(toSiteStatusView(status).tone);
  });
});

describe("every status map names a tone", () => {
  /** The map's tone for each key, and every tone in the pill's five: a map may not name a badge variant that is not one. */
  const names = (map: Readonly<Record<string, string>>) => {
    for (const [key, tone] of Object.entries(map)) expect(TONES, key).toContain(tone);
  };
  /** Each tone with the statuses it stands for, and together they are every status of the map, once. */
  const groups = (map: Readonly<Record<string, string>>, expected: Readonly<Record<Tone, readonly string[]>>) => {
    for (const tone of TONES) for (const key of expected[tone]) expect(map[key], key).toBe(tone);
    expect(Object.keys(map).sort()).toEqual(TONES.flatMap((tone) => expected[tone]).sort());
  };

  it("an application status is one of the tones, and every status has one", () => {
    expect(Object.keys(APP_STACK_STATUS_TONE).sort()).toEqual([...APP_STACK_STATUSES].sort());
    names(APP_STACK_STATUS_TONE);
  });

  it("a component health is one of the tones, and every health has one", () => {
    expect(Object.keys(COMPONENT_HEALTH_TONE).sort()).toEqual([...APP_STACK_COMPONENT_HEALTH].sort());
    names(COMPONENT_HEALTH_TONE);
  });

  it("a backup status is one of the tones, and every status has one", () => {
    expect(Object.keys(APP_STACK_BACKUP_STATUS_TONE).sort()).toEqual([...APP_STACK_BACKUP_STATUSES].sort());
    names(APP_STACK_BACKUP_STATUS_TONE);
  });

  it("a domain tone is one of the tones", () => {
    names(DOMAIN_TONE);
  });

  it.each([
    ["an operation", OPERATION_STATUSES, getOperationBadgeVariant],
    ["an operation step", OPERATION_STEP_STATUSES, getStepBadgeVariant],
  ] as const)("%s status is one of the tones, whatever the status", (_name, statuses, toneOf) => {
    for (const status of statuses) expect(TONES, status).toContain(toneOf(status as never));
  });

  describe("a status keeps its meaning", () => {
    it("an application: what the panel is working on is busy, what is at rest is idle", () => {
      groups(APP_STACK_STATUS_TONE, {
        ok: ["running"],
        warn: ["degraded", "unknown"],
        down: ["failed", "delete_failed"],
        idle: ["draft", "stopped", "deleted"],
        busy: [...APP_STACK_BUSY_STATUSES],
      });
    });

    it("a component: starting is busy, stopped is idle, a warning stays a warning", () => {
      groups(COMPONENT_HEALTH_TONE, {
        ok: ["healthy"],
        warn: ["unknown"],
        down: ["unhealthy", "missing"],
        idle: ["stopped"],
        busy: ["starting"],
      });
    });

    it("a backup: running is busy, partial stays a warning", () => {
      groups(APP_STACK_BACKUP_STATUS_TONE, { ok: ["succeeded"], warn: ["partial"], down: ["failed"], idle: [], busy: ["running"] });
    });

    it("a domain: the muted tone is work in progress, the error tone is down", () => {
      groups(DOMAIN_TONE, { ok: ["ok"], warn: ["warn"], down: ["error"], idle: [], busy: ["muted"] });
    });

    it("an operation: processing, accepted, reconciling and queued are busy, cancelled is idle", () => {
      const tones = Object.fromEntries(OPERATION_STATUSES.map((s) => [s, getOperationBadgeVariant(s)]));
      groups(tones, {
        ok: ["succeeded"],
        warn: ["unknown"],
        down: ["failed"],
        idle: ["cancelled"],
        busy: ["queued", "processing", "accepted", "reconciling"],
      });
    });

    it("an operation step: only the running one is busy, a step not reached yet and cancelled and skipped ones are idle", () => {
      const tones = Object.fromEntries(OPERATION_STEP_STATUSES.map((s) => [s, getStepBadgeVariant(s)]));
      groups(tones, {
        ok: ["succeeded"],
        warn: ["unknown"],
        down: ["failed"],
        idle: ["pending", "cancelled", "skipped"],
        busy: ["running"],
      });
    });
  });

  describe("a link between applications", () => {
    const LINK: AppStackLinkDto = {
      id: "slnk_1",
      state: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      databaseStackId: "stk_db1",
      databaseName: "orders-db",
      databaseKind: "Database MariaDB",
      applicationStackId: "stk_a1",
      applicationName: "team-notes",
      connection: null,
    };
    const stateOf = (state: AppStackLinkDto["state"]): string => {
      const initial: AppStackLinksDto = { stackId: "stk_a1", role: "application", connection: null, links: [{ ...LINK, state }], candidates: [], limit: 4 };
      const markup = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(AppStackLinks, { orgId: "org_1", stackId: "stk_a1", csrfToken: "csrf", initial, canUpdate: false }),
        }),
      );
      return new RegExp(`data-tone="(\\w+)"[^>]*>(?:<span[^>]*></span>)?${en.apps.links.state[state]}<`).exec(markup)?.[1] ?? "none";
    };

    it.each<[AppStackLinkDto["state"], Tone]>([
      ["active", "ok"],
      ["pending", "busy"],
      ["removing", "busy"],
    ])("a %s link shows the %s pill", (state, tone) => {
      expect(stateOf(state)).toBe(tone);
    });
  });
});

describe("the certificate pill and the domains panel give an address the same tone", () => {
  const NOW = new Date("2026-02-01T00:00:00.000Z");
  const domain = (over: Partial<SiteDomainDto> = {}, certificate: Partial<SiteDomainDto["certificate"]> = {}): SiteDomainDto => ({
    id: "d1",
    hostname: "shop.example.com",
    isPrimary: true,
    routed: true,
    challenge: "http-01",
    dns: { status: "ok", checkedAt: null, nextCheckAt: "2026-02-01T00:05:00.000Z", observedA: [], observedAaaa: [] },
    certificate: { status: "active", problem: null, expiresAt: null, retryAt: null, trusted: true, ...certificate },
    tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
    ...over,
  });
  const toneOf = (d: SiteDomainDto) => {
    const markup = renderToStaticMarkup(createElement(CertificatePill, { domain: d, primary: d, m: en, locale: "en", now: NOW }));
    return /data-tone="(\w+)"/.exec(markup)?.[1];
  };

  it.each<[string, SiteDomainDto, "ok" | "warn" | "error" | "muted"]>([
    ["a secure address", domain(), "ok"],
    ["an address waiting for DNS", domain({ dns: { ...domain().dns, status: "not_found" } }), "warn"],
    ["a certificate that failed", domain({}, { status: "failed" }), "error"],
    ["an address not yet routed", domain({ routed: false }), "muted"],
    ["a certificate being requested", domain({}, { status: "requested" }), "muted"],
    ["a certificate change being applied", domain({ tls: { mode: "acme", certificateId: null, versionId: null, state: "applying", problem: null } }), "muted"],
  ])("%s", (_name, d, view) => {
    expect(domainView(d, d, NOW).tone).toBe(view);
    expect(toneOf(d)).toBe(DOMAIN_TONE[view]);
  });

  it("a name being set up or secured is busy, not idle", () => {
    expect(toneOf(domain({ routed: false }))).toBe("busy");
    expect(toneOf(domain({}, { status: "requested" }))).toBe("busy");
  });
});
