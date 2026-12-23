import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import RootLayout from "@/app/layout";
import OrganizationsPage, { generateMetadata } from "@/app/organizations/page";
import { getBranding } from "@/lib/branding";

const getServerSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server-session", () => ({ getServerSession }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/theme/server", () => ({ getRequestTheme: async () => "light" }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/app/fonts", () => ({ sans: { variable: "sans" }, mono: { variable: "mono" } }));
vi.mock("@/lib/server-api", () => ({
  fetchServerMe: async () => ({
    memberships: ["Alpha", "Beta"].map((organizationName) => ({
      organizationId: organizationName, organizationName, organizationStatus: "active",
    })),
  }),
}));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async (path: string) => {
    const shared = path === "v1/branding";
    return { ok: true, data: { data: {
      name: shared ? "Central Panel" : "Company Panel",
      accent: shared ? "blue" : "teal",
      links: { supportEmail: shared ? "help@central.test" : "help@company.test" },
      metaDescription: { en: shared ? "Central description" : "Company description", it: null },
    } } };
  },
}));

describe("company picker", () => {
  it.each([null, "Alpha"])("uses the central brand with current choice %s", async (activeOrgId) => {
    getServerSession.mockResolvedValue({ activeOrgId, user: {}, csrfToken: "csrf" });
    const h = renderToStaticMarkup(await RootLayout({ children: await OrganizationsPage() }));
    expect(h).toContain("Central Panel");
    expect(h).toContain("help@central.test");
    expect(h).not.toContain("Company Panel");
    expect(h).not.toContain("help@company.test");
    expect(h).toContain("Alpha");
    expect(h).toContain("Beta");
    expect(h.includes('aria-current="true"')).toBe(Boolean(activeOrgId));
    expect(await generateMetadata()).toMatchObject({
      title: { absolute: expect.stringContaining(" - Central Panel") },
      description: "Central description", icons: null,
    });
    getServerSession.mockResolvedValue({ activeOrgId: "Beta", user: {} });
    expect((await getBranding()).name).toBe("Company Panel");
  });
});
