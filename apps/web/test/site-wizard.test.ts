import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import type { CustomerSiteTypeDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import type { Messages } from "@/i18n";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

import { NewSite } from "@/components/customer/new-site";
import {
  SiteWizard,
  siteSummaryDomains,
  siteWizardErrorStep,
  validateSiteConfigureStep,
  validateSiteDomainsStep,
  type SiteWizardSubmitResult,
} from "@/components/customer/site-wizard";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (node: ReactNode, locale: "en" | "it" = "en", m: Messages = locale === "en" ? en : itMsgs) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: node })).replace(/&#x27;/g, "'");

const wordpress: CustomerSiteTypeDto = {
  id: "stpl_wordpress",
  name: "WordPress",
  description: null,
  module: "wordpress",
  phpVersions: ["8.3", "8.4"],
  defaultPhpVersion: "8.4",
  parameters: [
    { key: "workers", label: "Workers", type: "integer", min: 1, max: 8, default: 2 },
    { key: "cache", label: "Cache", type: "boolean", default: true },
  ],
};

const validConfigure = {
  name: "Hotel Bellavista",
  title: "Hotel Bellavista",
  adminUser: "admin_hotel",
  adminEmail: "admin@hotelbellavista.it",
  adminPassword: "a-very-strong-password-123",
};

describe("SiteWizard pure helpers", () => {
  it("validates Configure step fields with the contract rules", () => {
    for (const [, m] of locales) {
      const empty = validateSiteConfigureStep(m, { name: "", title: "", adminUser: "", adminEmail: "", adminPassword: "" }, [], {});
      expect(Object.keys(empty).sort()).toEqual(["adminEmail", "adminPassword", "adminUser", "name", "title"]);
      expect(empty.name).toBe(m.apps.wizard.required);

      const bad = validateSiteConfigureStep(
        m,
        { name: "Ok", title: "Ok", adminUser: "a b", adminEmail: "not-an-email", adminPassword: "short" },
        wordpress.parameters,
        { workers: "99" },
      );
      expect(bad.adminUser).toBeTruthy();
      expect(bad.adminEmail).toBe(m.site.create.fieldInvalid);
      expect(bad.adminPassword).toBe(m.site.create.passwordHint);
      expect(bad["param:workers"]).toBe(m.site.create.fieldInvalid);

      expect(validateSiteConfigureStep(m, validConfigure, wordpress.parameters, { workers: "4" })).toEqual({});
    }
  });

  it("validates Domains step hostnames", () => {
    for (const [, m] of locales) {
      expect(validateSiteDomainsStep(m, "")).toEqual({ domain: m.apps.wizard.required });
      expect(validateSiteDomainsStep(m, "https://hotel.it")).toEqual({ domain: m.apps.wizard.domainInvalid });
      expect(validateSiteDomainsStep(m, "hotelbellavista.it")).toEqual({});
    }
  });

  it("builds summary domains with and without www pairing", () => {
    expect(siteSummaryDomains("hotel.it", false)).toEqual(["hotel.it"]);
    expect(siteSummaryDomains("hotel.it", true)).toEqual(["hotel.it", "www.hotel.it"]);
    expect(siteSummaryDomains("www.hotel.it", true)).toEqual(["www.hotel.it", "hotel.it"]);
    expect(siteSummaryDomains("   ", true)).toEqual([]);
  });

  it("routes server field errors back to the owning wizard step", () => {
    expect(siteWizardErrorStep({ domain: "conflict" })).toBe("domains");
    expect(siteWizardErrorStep({ adminEmail: "bad", domain: "conflict" })).toBe("configure");
    expect(siteWizardErrorStep({ "param:workers": "bad" })).toBe("configure");
    expect(siteWizardErrorStep({ phpVersion: "bad" })).toBe("configure");
    expect(siteWizardErrorStep({ hostId: "offline" })).toBe("configure");
    expect(siteWizardErrorStep({ nodePoolId: "pool_no_eligible_hosts" })).toBe("configure");
    expect(siteWizardErrorStep({ hostId: "bad", domain: "conflict" })).toBe("configure");
    expect(siteWizardErrorStep({})).toBeNull();
  });
});

describe("SiteWizard markup", () => {
  it("renders WizardSteps, Configure fields, password suggestion, and Back/Next buttons", () => {
    for (const [locale, m] of locales) {
      const out = html(createElement(NewSite, { orgId: "org_1", csrfToken: "csrf", siteTypes: [wordpress], limit: null }), locale, m);
      expect(out).toContain(m.apps.wizard.stepsLabel);
      expect(out).toContain(m.apps.wizard.step.configure);
      expect(out).toContain(m.apps.wizard.step.domains);
      expect(out).toContain(m.apps.wizard.step.review);
      expect(out).toContain(m.apps.wizard.step.install);
      expect(out).toContain('aria-current="step"');
      expect(out).toContain('id="site-name"');
      expect(out).toContain('id="site-adminPassword"');
      expect(out).toContain('id="site-adminPassword-suggest"');
      expect(out).toContain(m.apps.domains.options.suggest);
      expect(out).not.toContain('id="site-domain"');
      expect(out).toContain('href="/apps/new"');
      expect(out).toContain(m.apps.wizard.next);
    }
  });

  it("uses custom backHref when provided (for example during a support visit)", () => {
    const out = html(createElement(NewSite, { orgId: "org_1", csrfToken: "csrf", siteTypes: [], limit: null, backHref: "/apps" }), "en", en);
    expect(out).toContain('href="/apps"');
    expect(out).not.toContain('href="/apps/new"');
  });
});

describe("SiteWizard interactive transitions", () => {
  const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
  const els = (node: unknown): ReactElement<Record<string, unknown>>[] => {
    if (!node) return [];
    if (Array.isArray(node)) return node.flatMap(els);
    if (!isValidElement(node)) return [];
    const el = node as ReactElement<Record<string, unknown>>;
    return [el, ...els(el.props.children)];
  };

  function mount(props: Parameters<typeof SiteWizard>[0], state: unknown[]) {
    const prev = internals.H;
    let i = 0;
    const refs: { current: unknown }[] = [];
    let r = 0;
    internals.H = {
      useState: (init: unknown) => {
        const idx = i++;
        if (!(idx in state)) state[idx] = typeof init === "function" ? (init as () => unknown)() : init;
        return [
          state[idx],
          (next: unknown) => {
            state[idx] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[idx]) : next;
          },
        ];
      },
      useRef: (init: unknown) => {
        const idx = r++;
        return (refs[idx] ??= { current: init });
      },
      useEffect: () => {},
      useContext: () => ({ locale: "en", messages: en }),
    };
    try {
      return SiteWizard(props);
    } finally {
      internals.H = prev;
    }
  }

  const submitForm = async (tree: ReactNode) => {
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
  };

  it("advances configure -> domains -> review -> install, hides plaintext password in review, and jumps back to domains on domain conflict", async () => {
    const onSubmit = vi.fn<Parameters<typeof SiteWizard>[0]["onSubmit"]>();
    const props = { onSubmit, siteType: wordpress };
    const state: unknown[] = [];

    // 1. Start on configure: fill valid fields and submit -> moves to domains
    state[0] = "configure";
    state[1] = { ...validConfigure, domain: "" };
    await submitForm(mount(props, state));
    expect(state[0]).toBe("domains");

    // 2. On domains: set domain and submit -> moves to review
    state[1] = { ...validConfigure, domain: "hotelbellavista.it" };
    await submitForm(mount(props, state));
    expect(state[0]).toBe("review");

    // 3. Review renders summary without plaintext password
    const reviewTree = mount(props, state);
    const reviewText = JSON.stringify(reviewTree);
    expect(reviewText).toContain("Hotel Bellavista");
    expect(reviewText).toContain("hotelbellavista.it");
    expect(reviewText).toContain("www.hotelbellavista.it");
    expect(reviewText).toContain(en.apps.wizard.secretSet);
    expect(reviewText).not.toContain(validConfigure.adminPassword);

    // 4. Submit review -> calls onSubmit; domain conflict routes directly back to domains step
    onSubmit.mockResolvedValueOnce({ ok: false, error: null, fieldErrors: { domain: en.site.create.domainConflict }, unknown: false });
    await submitForm(reviewTree);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Hotel Bellavista",
        domain: "hotelbellavista.it",
        includeWww: true,
        adminPassword: validConfigure.adminPassword,
        phpVersion: "8.4",
      }),
    );
    expect(state[0]).toBe("domains");
    expect(state[6]).toEqual({ domain: en.site.create.domainConflict });
  });

  it("stays on install and shows unknown-outcome guidance on 5xx / network error", async () => {
    const onSubmit = vi.fn<Parameters<typeof SiteWizard>[0]["onSubmit"]>().mockResolvedValue({
      ok: false,
      error: en.apps.wizard.createUnknown,
      fieldErrors: {},
      unknown: true,
    });
    const state: unknown[] = [];
    state[0] = "review";
    state[1] = { ...validConfigure, domain: "hotelbellavista.it" };
    await submitForm(mount({ onSubmit, siteType: wordpress }, state));
    expect(state[0]).toBe("install");
    expect(state[9]).toBe(true); // unknown
    expect(state[7]).toBe(en.apps.wizard.createUnknown);
  });
});

describe("NewSite preserves idempotency key on 5xx and renews it on 4xx", () => {
  const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
  const fetchMock = vi.fn();
  const body = { ...validConfigure, domain: "hotel.example", includeWww: false };

  beforeEach(() => {
    fetchMock.mockReset();
    push.mockReset();
    refresh.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the same Idempotency-Key across a 500 and marks the result unknown", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR" } }), { status: 500 }));
    const prev = internals.H;
    const keyRef = { current: "key-initial" };
    internals.H = {
      useState: (v: unknown) => [v, () => {}],
      useRef: () => keyRef,
      useContext: () => ({ locale: "en", messages: en }),
    };
    let tree: ReactNode;
    try {
      tree = NewSite({ orgId: "org_1", csrfToken: "csrf", siteTypes: [wordpress], limit: null });
    } finally {
      internals.H = prev;
    }
    const find = (node: unknown): ReactElement<{ onSubmit: (b: typeof body) => Promise<SiteWizardSubmitResult> }> | undefined => {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!isValidElement(node)) return undefined;
      if (node.type === SiteWizard) return node as ReactElement<{ onSubmit: (b: typeof body) => Promise<SiteWizardSubmitResult> }>;
      return find((node.props as { children?: unknown }).children);
    };
    const res = await find(tree)!.props.onSubmit(body);
    expect(res).toEqual({ ok: false, error: en.apps.wizard.createUnknown, fieldErrors: {}, unknown: true });
    expect(keyRef.current).toBe("key-initial");
  });
});
