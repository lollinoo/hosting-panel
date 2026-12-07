// The grouped admin sidebar (DESIGN.md, "The shell"): six groups in the spec's order, every one of today's entries kept,
// one current row, and the row recipe the customer sidebar will share.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FOCUS_RING } from "@/components/ui/focus";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

let pathname = "/admin/health";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));

import { isCurrentPath } from "@/components/layout/nav-row";
import { adminNavGroups, SidebarNav } from "@/components/layout/sidebar-nav";
import { ACTION_ICON } from "@/components/ui/action-icons";

const SRC = path.resolve(__dirname, "../src/components/layout");
const source = (file: string) => fs.readFileSync(path.join(SRC, file), "utf-8");

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;

const html = (m: Messages, child: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }));

const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** Every `<a ...>` opening tag in the markup, with its class list and its href. */
function links(markup: string) {
  return [...markup.matchAll(/<a\s[^>]*>/g)].map((m) => {
    const tag = m[0];
    return {
      tag,
      href: /href="([^"]*)"/.exec(tag)?.[1] ?? "",
      classes: unescape(/class="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/),
      current: /aria-current="page"/.test(tag),
    };
  });
}

const ALL_HREFS = [
  "/admin/health",
  "/admin/hosts",
  "/admin/sites",
  "/admin/templates",
  "/admin/registry-logins",
  "/admin/certificates",
  "/admin/firewall",
  "/admin/mail",
  "/admin/backups",
  "/admin/notifications",
  "/admin/users",
  "/admin/audit",
  "/admin/logs",
  "/admin/updates",
  "/admin/branding",
];

beforeEach(() => {
  pathname = "/admin/health";
});

describe("the groups, in the spec's order", () => {
  it("six groups, with Health alone at the top", () => {
    const groups = adminNavGroups(true);
    expect(groups.map((g) => g.key)).toEqual(["health", "hosting", "traffic", "services", "people", "panel"]);
    expect(groups[0]!.items).toHaveLength(1);
    expect(groups[0]!.items[0]!.key).toBe("health");
  });

  it("the entries sit in the groups the spec names", () => {
    const byGroup = Object.fromEntries(adminNavGroups(true).map((g) => [g.key, g.items.map((i) => i.key)]));
    expect(byGroup).toEqual({
      health: ["health"],
      hosting: ["server", "sites", "templates", "registryLogins"],
      traffic: ["certificates", "firewall"],
      services: ["mail", "backups", "notifications"],
      people: ["users", "audit", "logs"],
      panel: ["updates", "branding"],
    });
  });

  it("draws the Updates entry with the update verb's icon, so the page and its action read as one", () => {
    const updates = adminNavGroups(true).flatMap((g) => g.items).find((i) => i.key === "updates");
    expect(updates?.icon).toBe(ACTION_ICON.update);
  });
});

describe("every entry stays, in order", () => {
  it("15 entries with application templates on, 14 without the registry logins", () => {
    expect(adminNavGroups(true).flatMap((g) => g.items.map((i) => i.href))).toEqual(ALL_HREFS);
    const off = adminNavGroups(false).flatMap((g) => g.items.map((i) => i.href));
    expect(off).toEqual(ALL_HREFS.filter((h) => h !== "/admin/registry-logins"));
    expect(off).toHaveLength(14);
  });

  it("the markup lists the same links, in both languages", () => {
    for (const m of [en, itMsgs]) {
      expect(links(html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true }))).map((l) => l.href)).toEqual(ALL_HREFS);
      expect(links(html(m, createElement(SidebarNav))).map((l) => l.href)).toEqual(ALL_HREFS.filter((h) => h !== "/admin/registry-logins"));
    }
  });
});

describe("group labels in both languages", () => {
  const LABELS = {
    it: { hosting: "Hosting", traffic: "Traffico e sicurezza", services: "Servizi", people: "Persone e registri", panel: "Pannello" },
    en: { hosting: "Hosting", traffic: "Traffic and security", services: "Services", people: "People and records", panel: "Panel" },
  };

  it("the strings are the spec's", () => {
    expect(itMsgs.admin.nav.groups).toEqual(LABELS.it);
    expect(en.admin.nav.groups).toEqual(LABELS.en);
  });

  it("every group but Health is a role=group named by its label", () => {
    for (const m of [en, itMsgs]) {
      const markup = html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true }));
      const groups = [...markup.matchAll(/<div role="group" aria-labelledby="([^"]+)">/g)];
      expect(groups).toHaveLength(5);
      const texts: string[] = [];
      for (const g of groups) {
        const id = g[1]!;
        const label = new RegExp(`<p id="${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"([^>]*)>([^<]*)</p>`).exec(markup);
        expect(label, `label ${id}`).not.toBeNull();
        const classes = unescape(/class="([^"]*)"/.exec(label![1]!)?.[1] ?? "").split(/\s+/);
        expect(classes).toContain("text-label");
        expect(classes).toContain("text-faint");
        texts.push(label![2]!);
      }
      const { hosting, traffic, services, people, panel } = m.admin.nav.groups;
      expect(texts).toEqual([hosting, traffic, services, people, panel]);
      expect(new Set(groups.map((g) => g[1])).size).toBe(5);
    }
  });

  it("Health has no label and no group wrapper", () => {
    const markup = html(en, createElement(SidebarNav));
    const beforeFirstGroup = markup.slice(0, markup.indexOf('role="group"'));
    expect(beforeFirstGroup).toContain('href="/admin/health"');
    expect(beforeFirstGroup).not.toContain("<p ");
  });
});

describe("the current row", () => {
  it("exactly one row is current: the entry whose path holds the page", () => {
    pathname = "/admin/sites/s1/domains";
    for (const m of [en, itMsgs]) {
      const current = links(html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true }))).filter((l) => l.current);
      expect(current).toHaveLength(1);
      expect(current[0]!.href).toBe("/admin/sites");
      expect(current[0]!.classes).toContain("bg-accent-soft");
      expect(current[0]!.classes).toContain("text-accent");
    }
  });

  it("no row is current on a near miss", () => {
    pathname = "/admin/sitesx";
    expect(html(en, createElement(SidebarNav))).not.toContain("aria-current");
  });

  it("an application's page marks the Applications row current, as its breadcrumb names it, and no other row", () => {
    for (const path of ["/admin/apps/st1", "/admin/apps/st1/files"]) {
      pathname = path;
      for (const m of [en, itMsgs]) {
        const rows = links(html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true })));
        const current = rows.filter((l) => l.current);
        expect(current.map((l) => l.href), path).toEqual(["/admin/sites"]);
        expect(current[0]!.classes).toContain("bg-accent-soft");
        expect(current[0]!.classes).toContain("text-accent");
        expect(rows.find((l) => l.href === "/admin/health")!.current).toBe(false);
      }
    }
  });

  it("a path that only starts like the applications' pages marks nothing", () => {
    pathname = "/admin/appsx/st1";
    expect(html(en, createElement(SidebarNav))).not.toContain("aria-current");
  });

  it("the icon of the current row is the accent, the others' is faint", () => {
    pathname = "/admin/mail";
    const markup = html(en, createElement(SidebarNav));
    const row = (href: string) => markup.slice(markup.indexOf(`href="${href}"`)).split("</a>")[0]!;
    expect(row("/admin/mail")).toMatch(/<svg[^>]*class="[^"]*\btext-accent\b/);
    expect(row("/admin/mail")).not.toMatch(/<svg[^>]*class="[^"]*\btext-faint\b/);
    expect(row("/admin/backups")).toMatch(/<svg[^>]*class="[^"]*\btext-faint group-hover:text-text-2\b/);
  });
});

describe("isCurrentPath", () => {
  it("is the path itself or a page under it, never a near miss", () => {
    expect(isCurrentPath("/admin/sites", "/admin/sites")).toBe(true);
    expect(isCurrentPath("/admin/sites/x", "/admin/sites")).toBe(true);
    expect(isCurrentPath("/admin/sitesx", "/admin/sites")).toBe(false);
  });

  it("an exact row is current only on its own path", () => {
    expect(isCurrentPath("/sites/s1/domains", "/sites/s1", true)).toBe(false);
    expect(isCurrentPath("/sites/s1", "/sites/s1", true)).toBe(true);
  });
});

describe("the row recipe", () => {
  it("every link carries the row classes and the focus ring", () => {
    pathname = "/admin/users";
    const rows = links(html(en, createElement(SidebarNav, { applicationTemplatesAvailable: true })));
    expect(rows).toHaveLength(15);
    for (const row of rows) {
      for (const cls of ["group", "flex", "h-8.5", "min-w-0", "items-center", "gap-2.5", "rounded-md", "px-2.5", "text-body", "font-medium", "transition-colors", ...FOCUS_RING.split(" ")]) {
        expect(row.classes, `${row.href}: ${cls}`).toContain(cls);
      }
      expect(row.classes).not.toContain("outline-none");
    }
  });

  it("a row that is not current is quiet, and answers hover", () => {
    pathname = "/admin/users";
    const rows = links(html(en, createElement(SidebarNav, { applicationTemplatesAvailable: true }))).filter((l) => !l.current);
    expect(rows).toHaveLength(14);
    for (const row of rows) {
      for (const cls of ["text-text-2", "hover:bg-hover", "hover:text-foreground"]) expect(row.classes, `${row.href}: ${cls}`).toContain(cls);
      expect(row.classes).not.toContain("bg-accent-soft");
    }
  });

  it("the label is a truncating span holding the bare text, and the icon is hidden from readers", () => {
    for (const m of [en, itMsgs]) {
      const markup = html(m, createElement(SidebarNav, { applicationTemplatesAvailable: true }));
      const t = m.admin.nav;
      for (const label of [t.health, t.server, t.sites, t.templates, t.registryLogins, t.certificates, t.firewall, t.mail, t.backups, t.notifications, t.users, t.audit, t.logs, t.branding, t.updates]) {
        expect(markup).toContain(`<span class="truncate">${label}</span>`);
      }
      const svgs = [...markup.matchAll(/<svg[^>]*>/g)].map((s) => s[0]);
      expect(svgs).toHaveLength(15);
      for (const svg of svgs) {
        expect(svg).toContain('aria-hidden="true"');
        expect(svg).toContain("size-4");
        expect(svg).toContain("shrink-0");
      }
    }
  });
});

describe("the nav", () => {
  it("is one navigation landmark named Administration, and no landmark inside it", () => {
    const markup = html(en, createElement(SidebarNav));
    expect(markup.startsWith('<nav aria-label="Administration"')).toBe(true);
    expect(markup.endsWith("</nav>")).toBe(true);
    expect(markup).not.toContain("<aside");
    expect(html(itMsgs, createElement(SidebarNav))).toContain('<nav aria-label="Amministrazione"');
  });
});

describe("the restyled files", () => {
  it("use the type scale, tokens and borders only", () => {
    for (const file of ["sidebar-nav.tsx", "nav-row.tsx"]) {
      const text = source(file);
      expect(text, file).not.toMatch(/text-(sm|xs)\b|text-\[\d+px\]/);
      expect(text, file).not.toMatch(SHADOW);
      expect(text, file).not.toContain("bg-primary");
      expect(text, file).not.toContain("text-muted-foreground");
      expect(text, file).not.toContain("outline-none");
    }
  });
});
