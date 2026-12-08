import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminSiteDto } from "@hosting-panel/contracts";

// The hook stand-in of the other key tests: while a slot is active a component is a plain function whose state and
// refs live on the slot, so its handlers can be driven without a DOM.
const hooks = vi.hoisted(() => ({
  active: null as null | { state: unknown[]; refs: { current: unknown }[]; i: number; r: number; ctx: unknown },
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const useState = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useState(init);
    const i = h.i++;
    if (!(i in h.state)) h.state[i] = typeof init === "function" ? (init as () => unknown)() : init;
    return [h.state[i], (v: unknown) => (h.state[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(h.state[i]) : v)];
  };
  const useRef = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useRef(init);
    const i = h.r++;
    h.refs[i] ??= { current: init };
    return h.refs[i];
  };
  const useEffect = (fn: () => void, deps?: unknown[]) => (hooks.active ? undefined : real.useEffect(fn, deps));
  const useContext = (c: never) => (hooks.active ? hooks.active.ctx : real.useContext(c));
  const patched = { useState, useRef, useEffect, useContext };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));

import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { Button } from "@/components/ui/button";
import { RowActionsItem } from "@/components/ui/row-actions";
import { SiteProgress } from "@/components/customer/site-progress";
import { SitesTable } from "@/components/admin/sites-table";

afterEach(() => vi.unstubAllGlobals());

function walk(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n as ReactNode, out));
  else if (isValidElement(node)) {
    out.push(node);
    walk((node.props as { children?: ReactNode }).children, out);
  }
  return out;
}

/** Calls a component as a plain function on its own hook slot; each call is a new render with the same state and refs. */
function slot(m: Messages) {
  const h = { state: [] as unknown[], refs: [] as { current: unknown }[], i: 0, r: 0, ctx: { locale: m === en ? "en" : "it", messages: m } };
  return {
    run<P>(component: (p: P) => ReactNode, props: P): ReactElement[] {
      hooks.active = h;
      h.i = 0;
      h.r = 0;
      try {
        return walk(component(props));
      } finally {
        hooks.active = null;
      }
    },
  };
}

type Props = { onClick?: () => unknown; onSelect?: () => unknown; children?: unknown };
const props = (e: ReactElement) => e.props as Props;
const buttons = (tree: ReactElement[], text: string) => tree.filter((e) => (e.type === Button || e.type === RowActionsItem) && (props(e).children === text || (Array.isArray(props(e).children) && (props(e).children as unknown[]).at(-1) === text)));
/** Presses a button, or selects the item of a row menu. */
const press = (e: ReactElement) => (props(e).onClick ?? props(e).onSelect)!();
/** Every text a component shows as the plain children of an element. */
const texts = (tree: ReactElement[]) => tree.map((e) => props(e).children).filter((c): c is string => typeof c === "string");

/** Answers the next POST with a 409 that names the reason, as the API does for a site whose delete was asked. */
function refusing(reason: string | null) {
  const error = {
    code: "RESOURCE_LOCKED",
    message: "refused",
    details: reason === null ? [] : [{ field: "siteId", message: "refused", reason }],
  };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error }), { status: 409, headers: { "content-type": "application/json" } })));
}

const degraded = { id: "site_1", name: "shop", status: "degraded", siteType: "wordpress", primaryDomain: "shop.example.test", owner: null, phpVersion: "8.4", template: null } as unknown as AdminSiteDto;

describe.each([
  ["en", en],
  ["it", itMsgs],
] as const)("Try again of a site whose delete was asked (#322), %s", (_name, m) => {
  it("the customer's Try again says the site is being deleted", async () => {
    refusing("delete_requested");
    const s = slot(m);
    const p = { orgId: "org_1", siteId: "site_1", csrfToken: "csrf", initial: { id: "op_0", status: "failed" as const, steps: [] }, steps: [] };
    await press(buttons(s.run(SiteProgress, p), m.site.progress.retry)[0]!);

    const shown = texts(s.run(SiteProgress, p));
    expect(shown).toContain(m.site.manage.deleteRequested);
    expect(shown).not.toContain(m.errors.RESOURCE_LOCKED);
  });

  it("the customer's Try again keeps the text of any other refusal", async () => {
    refusing(null);
    const s = slot(m);
    const p = { orgId: "org_1", siteId: "site_1", csrfToken: "csrf", initial: { id: "op_0", status: "failed" as const, steps: [] }, steps: [] };
    await press(buttons(s.run(SiteProgress, p), m.site.progress.retry)[0]!);

    const shown = texts(s.run(SiteProgress, p));
    expect(shown).toContain(m.errors.RESOURCE_LOCKED);
    expect(shown).not.toContain(m.site.manage.deleteRequested);
  });

  it("the administrator's Try again says the site is being deleted", async () => {
    refusing("delete_requested");
    const s = slot(m);
    const p = { sites: [degraded], customers: [], csrfToken: "csrf" };
    await press(buttons(s.run(SitesTable, p), m.admin.sites.retry)[0]!);

    const shown = texts(s.run(SitesTable, p));
    expect(shown).toContain(m.site.manage.deleteRequested);
    expect(shown).not.toContain(m.errors.RESOURCE_LOCKED);
  });

  it("the administrator's Try again keeps the text of any other refusal", async () => {
    refusing(null);
    const s = slot(m);
    const p = { sites: [degraded], customers: [], csrfToken: "csrf" };
    await press(buttons(s.run(SitesTable, p), m.admin.sites.retry)[0]!);

    const shown = texts(s.run(SitesTable, p));
    expect(shown).toContain(m.errors.RESOURCE_LOCKED);
    expect(shown).not.toContain(m.site.manage.deleteRequested);
  });
});

describe.each([
  ["en", en],
  ["it", itMsgs],
] as const)("the administrator's list offers Try again where a retry would accept it (#341), %s", (_name, m) => {
  const offered = (row: Partial<AdminSiteDto>) => {
    const p = { sites: [{ ...degraded, ...row } as AdminSiteDto], customers: [], csrfToken: "csrf" };
    return buttons(slot(m).run(SitesTable, p), m.admin.sites.retry).length;
  };

  it("a degraded row the retry would refuse has no Try again", () => {
    expect(offered({ retryable: false })).toBe(0);
  });

  it("a degraded row the retry would accept has it", () => {
    expect(offered({ retryable: true })).toBe(1);
  });

  it("a degraded row from an API that does not say has it, as before", () => {
    expect(offered({})).toBe(1);
  });

  it("a row that is not degraded, from an API that does not say, has none", () => {
    expect(offered({ status: "ready" })).toBe(0);
  });
});
