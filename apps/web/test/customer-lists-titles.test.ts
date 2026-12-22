// The tab title of every page of the customer's lists and creation wizards (#513): the text the page shows, then the panel's name.
import { describe, expect, it, vi } from "vitest";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async () => ({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => null, getSessionFromRequest: async () => null }));
vi.mock("@/lib/server-api", () => ({}));
const ctx = vi.hoisted(() => ({ support: null as unknown, isServerAdmin: false }));
vi.mock("@/app/(customer)/sites/data", () => ({
  getCustomerContext: async () => ({ support: ctx.support, session: { user: { isServerAdmin: ctx.isServerAdmin } } }),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), notFound: vi.fn(), useRouter: () => ({}) }));

import { generateMetadata as apps } from "@/app/(customer)/apps/page";
import { generateMetadata as catalogue } from "@/app/(customer)/apps/new/page";
import { generateMetadata as wizard } from "@/app/(customer)/apps/new/[templateId]/page";
import { generateMetadata as newSite } from "@/app/(customer)/sites/new/page";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

describe("the customer's list and creation pages name their tab", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s", async (l, m) => {
    locale.current = l;
    expect(await apps()).toEqual({ title: { absolute: `${m.apps.list.title} - Studio Rossi` } });
    expect(await catalogue()).toEqual({ title: { absolute: `${m.apps.catalog.title} - Studio Rossi` } });
    expect(await wizard()).toEqual({ title: { absolute: `${m.apps.catalog.title} - Studio Rossi` } });
    expect(await newSite()).toEqual({ title: { absolute: `${m.site.create.title} - Studio Rossi` } });
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: the list's tab reads the support visit as its header does", async (l, m) => {
    locale.current = l;
    ctx.support = { organizationId: "org_b" };
    expect(await apps()).toEqual({ title: { absolute: `${m.apps.nav} - Studio Rossi` } });
    ctx.support = null;
    expect(await apps()).toEqual({ title: { absolute: `${m.apps.list.title} - Studio Rossi` } });
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: an administrator's tab reads Applications, as the header of a failed read does", async (l, m) => {
    locale.current = l;
    ctx.isServerAdmin = true;
    expect(await apps()).toEqual({ title: { absolute: `${m.apps.nav} - Studio Rossi` } });
    ctx.isServerAdmin = false;
  });
});
