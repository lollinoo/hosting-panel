// The status components of the redesign (DESIGN.md, "Components"): one pill, a dot plus the word in one of five tones; a badge
// that renders that pill for a status and nothing else; a tag, the neutral label for a kind of thing; the customer site pill,
// which speaks in the tones; and the status maps of the pages, which name a tone each.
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
  APP_STACK_TASK_RUN_STATUSES,
  APP_TEMPLATE_STATES,
  CERT_STATUSES,
  DOMAIN_STATUSES,
  HOST_ALLOCATION_STATUSES,
  HOST_DAEMON_STATUSES,
  HOST_STATUSES,
  OPERATION_STATUSES,
  OPERATION_STEP_STATUSES,
  SITE_STATUSES,
  type AppStackLinkDto,
  type AppStackLinksDto,
  type SiteDomainDto,
} from "@hosting-panel/contracts";
import { Badge, BADGE_TONE, Tag, type BadgeVariant } from "@/components/ui/badge";
import { StatusPill, TONES, type Tone } from "@/components/ui/status-pill";
import { toSiteStatusView } from "@/components/customer/status-pill";
import { APP_STACK_STATUS_TONE, COMPONENT_HEALTH_TONE } from "@/components/app-stacks/app-stack-view";
import { APP_STACK_BACKUP_STATUS_TONE } from "@/components/app-stacks/app-stack-backups";
import { AppStackLinks } from "@/components/app-stacks/app-stack-links";
import { CERTIFICATE_STATUS_TONE, DOMAIN_STATUS_TONE } from "@/components/app-stacks/app-stack-domains";
import { RUN_STATUS_TONE } from "@/components/app-stacks/app-stack-tasks";
import { APP_TEMPLATE_STATE_TONE } from "@/components/admin/app-template-list";
import { TEMPLATE_STATUS_TONE } from "@/components/admin/site-template-list";
import { DOMAIN_TONE } from "@/lib/domain-view";
import { CertificatePill } from "@/components/customer/certificate-pill";
import { domainView } from "@/lib/domain-view";
import { statusView } from "@/lib/backup-copies";
import { ALLOCATION_STATUS_TONE, HOST_STATUS_TONE, daemonTone } from "@/lib/host-status";
import { expiryView } from "@/lib/tls-view";
import { operationTone, StepIcon, stepTone } from "@/components/shared/operation-timeline";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";

// The links list reads the router for its refresh; markup alone has no router to give.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;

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
const badge = (variant: BadgeVariant, props: object = {}) =>
  renderToStaticMarkup(createElement(Badge, { variant, ...props }, "Word"));
const tag = (props: object = {}) => renderToStaticMarkup(createElement(Tag, props, "Word"));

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

  it("keeps its own tone when a caller passes a data-tone: the tone a pill reports is the tone it draws", () => {
    const markup = pill("ok", { "data-tone": "down" });
    expect(markup).toContain('data-tone="ok"');
    expect(markup).not.toContain('data-tone="down"');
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

  it("takes the five tones and the three legacy status names, and no neutral name", () => {
    expect(Object.keys(BADGE_TONE).sort()).toEqual([...TONES, "success", "warning", "destructive"].sort());
  });

  it("maps each tone to itself and the legacy names onto the tones", () => {
    for (const tone of TONES) expect(BADGE_TONE[tone]).toBe(tone);
    expect(BADGE_TONE.success).toBe("ok");
    expect(BADGE_TONE.warning).toBe("warn");
    expect(BADGE_TONE.destructive).toBe("down");
  });

  it("renders a pill for every variant it allows: a dot, the word and a tone, never a bordered label", () => {
    for (const variant of Object.keys(BADGE_TONE) as BadgeVariant[]) {
      const markup = badge(variant);
      expect(markup, variant).toBe(pill(BADGE_TONE[variant]));
      expect(markup, variant).toContain(`data-tone="${BADGE_TONE[variant]}"`);
      expect(markup, variant).toContain('aria-hidden="true"');
      expect(classesOf(markup, "span"), variant).not.toContain("rounded-md");
    }
  });

  it("passes its props on to the pill", () => {
    expect(badge("ok", { title: "T", className: "px-4" })).toBe(pill("ok", { title: "T", className: "px-4" }));
  });
});

describe("Tag is the neutral label of a kind of thing", () => {
  it("is a bordered label in the muted colour, with no dot, no tone and no ground", () => {
    const markup = tag();
    const list = classesOf(markup, "span");
    for (const token of ["border", "border-border", "rounded-md", "text-label", "font-medium", "text-muted-2"]) {
      expect(list, token).toContain(token);
    }
    expect(markup).not.toContain("aria-hidden");
    expect(markup).not.toContain("data-tone");
    expect(list.some((c) => c.endsWith("-bg"))).toBe(false);
    expect(list.some((c) => SHADOW.test(c))).toBe(false);
  });

  it("merges a caller's class last, and passes the span props on", () => {
    const markup = tag({ className: "px-4", title: "T" });
    const list = classesOf(markup, "span");
    expect(list).toContain("px-4");
    expect(list).not.toContain("px-1.5");
    expect(markup).toContain('title="T"');
  });
});

describe("a status and a tag read the same size everywhere", () => {
  const SRC_DIR = path.resolve(__dirname, "../src");
  const SIZE = /(?<![\w-])text-(?:\[\d+px\]|xs|sm|base|lg|\d?xl)(?![\w-])/;

  it("no Badge and no Tag takes a text size from its caller", () => {
    const sources = fs
      .readdirSync(SRC_DIR, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".tsx") && !file.startsWith(`components${path.sep}ui${path.sep}`));
    expect(sources.length).toBeGreaterThan(50);
    const sized: string[] = [];
    for (const file of sources) {
      const source = fs.readFileSync(path.join(SRC_DIR, file), "utf-8");
      for (const opening of source.matchAll(/<(?:Badge|Tag)\b[^>]*>/g)) {
        const className = /className="([^"]*)"/.exec(opening[0])?.[1];
        if (className !== undefined && SIZE.test(className)) sized.push(`${file}: ${opening[0].replace(/\s+/g, " ")}`);
      }
    }
    expect(sized).toEqual([]);
  });
});

describe("the shadow sweep sees every way a class can add a shadow", () => {
  it.each(["shadow", "shadow-md", "shadow-[0_1px_2px_red]", "drop-shadow-lg", "drop-shadow", "inset-shadow-sm", "hover:shadow-lg", "dark:shadow-[0_0_4px_#000]"])(
    "%s",
    (utility) => {
      expect(`rounded-md ${utility} p-2`).toMatch(SHADOW);
    },
  );

  it.each(["rounded-md p-2", "text-shadow-none-not", "shadowed", "box-shadows", "ring-1 ring-border"])("sees none in %s", (classes) => {
    expect(classes).not.toMatch(SHADOW);
  });
});

describe("only menus, dialogs and the drawer carry a shadow", () => {
  const FLOATING = ["dialog.tsx", "dropdown-menu.tsx", "select.tsx", "sheet.tsx"];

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

  it("the domains panel and the certificate pill read one domain tone map, and neither keeps a copy", () => {
    const pill = fs.readFileSync(path.resolve(__dirname, "../src/components/customer/certificate-pill.tsx"), "utf-8");
    const panel = fs.readFileSync(path.resolve(__dirname, "../src/components/customer/domains-panel.tsx"), "utf-8");
    expect(pill).toContain("DOMAIN_TONE[");
    expect(pill).not.toMatch(/\bconst TONE\b/);
    expect(panel).toContain("DOMAIN_TONE[");
    expect(panel).not.toMatch(/\bconst DOMAIN_TONE\b/);
  });

  it.each([
    ["an application", APP_STACK_STATUS_TONE, APP_STACK_STATUSES],
    ["a component of an application", COMPONENT_HEALTH_TONE, APP_STACK_COMPONENT_HEALTH],
    ["a backup of an application", APP_STACK_BACKUP_STATUS_TONE, APP_STACK_BACKUP_STATUSES],
    ["an address of an application", DOMAIN_STATUS_TONE, DOMAIN_STATUSES],
    ["the certificate of an address of an application", CERTIFICATE_STATUS_TONE, CERT_STATUSES],
    ["a run of a task", RUN_STATUS_TONE, APP_STACK_TASK_RUN_STATUSES],
    ["a server", HOST_STATUS_TONE, HOST_STATUSES],
    ["an allocation on a server", ALLOCATION_STATUS_TONE, HOST_ALLOCATION_STATUSES],
    ["an application template", APP_TEMPLATE_STATE_TONE, APP_TEMPLATE_STATES],
  ] as const)("%s has a tone for every status, and each is one of the tones", (_name, map, statuses) => {
    expect(Object.keys(map).sort()).toEqual([...statuses].sort());
    names(map);
  });

  it("a site template has a tone for every state it can be in, and each is one of the tones", () => {
    expect(Object.keys(TEMPLATE_STATUS_TONE).sort()).toEqual(["archived", "disabled", "enabled"]);
    names(TEMPLATE_STATUS_TONE);
  });

  it("a daemon, whatever its heartbeat, and no heartbeat at all, is one of the tones", () => {
    for (const status of [...HOST_DAEMON_STATUSES, undefined]) expect(TONES, String(status)).toContain(daemonTone(status));
  });

  it("a backup copy and a certificate expiry name a variant that is a tone, and not a neutral one", () => {
    for (const status of ["running", "succeeded", "failed", "partial", "unknown", "missing", "whatever"]) {
      expect(TONES, status).toContain(statusView(status).variant);
    }
    const now = new Date("2026-02-01T00:00:00.000Z");
    const day = 86_400_000;
    for (const days of [-3, 0, 1, 5, 20, 90]) {
      expect(TONES, `${days} days`).toContain(expiryView(new Date(now.getTime() + days * day), now).variant);
    }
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

    it("an address of an application: pending is work in progress, a certificate not asked for is at rest", () => {
      groups(DOMAIN_STATUS_TONE, { ok: ["active"], warn: [], down: ["failed"], idle: [], busy: ["pending"] });
      groups(CERTIFICATE_STATUS_TONE, { ok: ["active"], warn: [], down: ["failed"], idle: ["none"], busy: ["requested"] });
    });

    it("a run of a task: waiting and running are busy, a run whose answer was lost is a warning", () => {
      groups(RUN_STATUS_TONE, {
        ok: ["succeeded"],
        warn: ["unknown"],
        down: ["failed", "timed_out", "not_started"],
        idle: [],
        busy: ["queued", "running"],
      });
    });

    it("a server: provisioning is busy, maintenance a warning, drained is at rest, offline is down", () => {
      groups(HOST_STATUS_TONE, { ok: ["ready"], warn: ["maintenance"], down: ["offline"], idle: ["drained"], busy: ["provisioning"] });
      groups(ALLOCATION_STATUS_TONE, { ok: ["active"], warn: ["suspended"], down: [], idle: ["released"], busy: ["pending"] });
      expect(daemonTone("online")).toBe("ok");
      expect(daemonTone("degraded")).toBe("warn");
      expect(daemonTone("offline")).toBe("down");
      expect(daemonTone(undefined)).toBe("idle");
    });

    it("an application template: published is ok, a draft and an archived one are at rest", () => {
      groups(APP_TEMPLATE_STATE_TONE, { ok: ["published"], warn: [], down: [], idle: ["draft", "archived"], busy: [] });
      groups(TEMPLATE_STATUS_TONE, { ok: ["enabled"], warn: [], down: [], idle: ["disabled", "archived"], busy: [] });
    });

    it("a backup copy: a copy that is gone is down, and one the panel cannot tell about is a warning", () => {
      const tones = Object.fromEntries(["running", "succeeded", "failed", "partial", "unknown", "missing"].map((s) => [s, statusView(s).variant]));
      groups(tones, { ok: ["succeeded"], warn: ["partial", "unknown"], down: ["failed", "missing"], idle: [], busy: ["running"] });
    });

    it("a certificate expiry: a valid one is ok until a renewal is due, then warn, then down", () => {
      const now = new Date("2026-02-01T00:00:00.000Z");
      const day = 86_400_000;
      const at = (days: number) => expiryView(new Date(now.getTime() + days * day), now);
      expect(at(90)).toMatchObject({ tier: "ok", variant: "ok" });
      expect(at(20)).toMatchObject({ tier: "notice", variant: "ok" });
      expect(at(10)).toMatchObject({ tier: "warning", variant: "warn" });
      expect(at(5)).toMatchObject({ tier: "critical", variant: "down" });
      expect(at(-3)).toMatchObject({ tier: "expired", variant: "down" });
    });

    it("a domain: the muted tone is work in progress, the error tone is down", () => {
      groups(DOMAIN_TONE, { ok: ["ok"], warn: ["warn"], down: ["error"], idle: [], busy: ["muted"] });
    });

    it("an operation: processing, accepted, reconciling and queued are busy, cancelled is idle", () => {
      const tones = Object.fromEntries(OPERATION_STATUSES.map((s) => [s, operationTone(s)]));
      groups(tones, {
        ok: ["succeeded"],
        warn: ["unknown"],
        down: ["failed"],
        idle: ["cancelled"],
        busy: ["queued", "processing", "accepted", "reconciling"],
      });
    });

    it("an operation step: only the running one is busy, a step not reached yet and cancelled and skipped ones are idle", () => {
      const tones = Object.fromEntries(OPERATION_STEP_STATUSES.map((s) => [s, stepTone(s)]));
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
    /**
     * The tone of the pill whose visible text is `word`. A pill is found by its `data-tone` wherever that sits among the
     * attributes, and its text is what stands between its opening tag and the first closing span once its decoration (the
     * dot, an icon) is taken out. Nothing here depends on attribute order or on what stands before the word.
     */
    const toneOfPillWith = (markup: string, word: string): string => {
      for (const open of markup.matchAll(/<span\b[^>]*?\sdata-tone="(\w+)"[^>]*>/g)) {
        const inside = markup
          .slice(open.index + open[0].length)
          .replace(/<span\b[^>]*><\/span>/g, "")
          .replace(/<svg\b[\s\S]*?<\/svg>/g, "");
        if (unescape(inside.slice(0, inside.indexOf("</span>"))) === word) return open[1]!;
      }
      return "none";
    };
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
      return toneOfPillWith(markup, en.apps.links.state[state]);
    };

    it("finds a pill by its word whatever the order of its attributes and whatever decoration stands before the word", () => {
      const dot = '<span aria-hidden="true" class="size-1.5 rounded-full bg-ok"></span>';
      const icon = '<svg aria-hidden="true" class="size-3"><path d="M0 0"></path></svg>';
      const pills = [
        `<span data-tone="ok" class="a">${dot}Active</span>`,
        `<span class="a" data-tone="warn">${dot}Pending</span>`,
        `<span class="a" data-tone="busy" title="t">${dot}${icon}Don&#x27;t stop</span>`,
      ].join("");
      expect(toneOfPillWith(pills, "Active")).toBe("ok");
      expect(toneOfPillWith(pills, "Pending")).toBe("warn");
      expect(toneOfPillWith(pills, "Don't stop")).toBe("busy");
      expect(toneOfPillWith(pills, "Gone")).toBe("none");
    });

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

describe("the step icons of an operation timeline take the tone tokens", () => {
  const icon = (status: (typeof OPERATION_STEP_STATUSES)[number]) => renderToStaticMarkup(createElement(StepIcon, { status }));
  const RAW = /\b(?:text|bg|border)-(?:emerald|amber|red|green|yellow|orange|blue|slate|gray|zinc|neutral|stone)-\d{2,3}\b/;

  it.each(OPERATION_STEP_STATUSES.map((status) => [status] as const))("a %s step has the colour of its tone", (status) => {
    const markup = icon(status);
    expect(markup).toMatch(/^<svg\b/);
    const classes = /class="([^"]*)"/.exec(markup)![1]!.split(/\s+/);
    expect(classes, status).toContain(`text-${stepTone(status)}`);
    expect(markup).not.toMatch(RAW);
    expect(markup).not.toMatch(/text-(?:destructive|primary|muted-foreground)/);
  });

  it("a running step turns, and every icon is hidden from a screen reader", () => {
    expect(icon("running")).toContain("animate-spin");
    for (const status of OPERATION_STEP_STATUSES) expect(icon(status), status).toContain('aria-hidden="true"');
  });

  it("names its tone functions for what they return", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/components/shared/operation-timeline.tsx"), "utf-8");
    expect(source).not.toMatch(/BadgeVariant/);
  });
});
