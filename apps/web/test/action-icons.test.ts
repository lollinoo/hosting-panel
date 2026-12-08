// ACTION_ICON (DESIGN.md, "Icons"): one icon per verb, so every page draws the same action the same way.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Archive, ArrowRight, ArrowUpRight, CircleArrowUp, Download, ExternalLink, FolderArchive, Globe, PlugZap, ScrollText, Send, ShieldCheck, UserCog, UserPen } from "lucide-react";
import { ACTION_ICON } from "@/components/ui/action-icons";

/** The verbs of the map, by the group DESIGN.md lists them in. A verb added to the map is added here and in the table of DESIGN.md. */
const VERBS = [
  "add", "edit", "delete", "unlink", "open", "external", "back", "settings",
  "start", "stop", "restart", "retry", "refresh", "apply", "update",
  "copy", "download", "upload", "import", "backup", "restore", "rollback", "archive",
  "move", "rename", "compress", "extract",
  "logs", "terminal", "files", "database", "domain", "certificate",
  "password", "twoFactor", "disable", "enable", "owner", "limit", "block", "unblock",
  "details", "search", "filter", "clear", "leave", "test", "check",
];

describe("ACTION_ICON", () => {
  it("has the verbs DESIGN.md lists and no other", () => {
    expect(Object.keys(ACTION_ICON).sort()).toEqual([...VERBS].sort());
  });

  it.each(VERBS)("draws %s as an icon: a component that renders an svg", (verb) => {
    const Icon = ACTION_ICON[verb as keyof typeof ACTION_ICON] as ComponentType<object>;
    expect(Icon, verb).toBeDefined();
    expect(renderToStaticMarkup(createElement(Icon))).toMatch(/^<svg\b/);
  });

  it("gives each verb an icon of its own, so one picture never means two actions", () => {
    expect(new Set(Object.values(ACTION_ICON)).size).toBe(VERBS.length);
  });

  it("draws the owner as UserPen and a page of the panel as ArrowRight, so neither is taken for another thing", () => {
    // UserCog is the Account page's icon in the sidebar; ArrowUpRight is what an external link looks like.
    expect(ACTION_ICON.owner).toBe(UserPen);
    expect(ACTION_ICON.owner).not.toBe(UserCog);
    expect(ACTION_ICON.open).toBe(ArrowRight);
    expect(ACTION_ICON.open).not.toBe(ArrowUpRight);
    expect(ACTION_ICON.external).toBe(ExternalLink);
  });

  it("draws update as an arrow up in a circle, and keeps download for a file, so two different things never share a glyph", () => {
    expect(ACTION_ICON.update).toBe(CircleArrowUp);
    expect(ACTION_ICON.update).not.toBe(Download);
    expect(ACTION_ICON.download).toBe(Download);
  });

  it("draws every update on the Updates page with update, and no download", () => {
    const page = fs.readFileSync(path.resolve(__dirname, "../src/app/admin/updates/page.tsx"), "utf-8");
    expect(page).not.toMatch(/ACTION_ICON\.download|icon="download"/);
    expect(page.match(/ACTION_ICON\.update/g)).toHaveLength(1);
    // The panel's update, the OS packages' install and the sites' menu item.
    expect(page.match(/<Update aria-hidden \/>/g)).toHaveLength(2);
    expect(page).toContain('icon="update"');
  });

  it("keeps test for sending a test message, and check (PlugZap) for a check of a connection", () => {
    expect(ACTION_ICON.test).toBe(Send);
    expect(ACTION_ICON.check).toBe(PlugZap);
    expect(ACTION_ICON.check).not.toBe(ACTION_ICON.test);
  });

  it("draws archive as FolderArchive, so it is never taken for a backup (Archive, the sidebar's icon)", () => {
    expect(ACTION_ICON.archive).toBe(FolderArchive);
    expect(ACTION_ICON.archive).not.toBe(ACTION_ICON.backup);
  });

  it("has no save: the submit of a form carries its words and has no icon", () => {
    expect(Object.keys(ACTION_ICON)).not.toContain("save");
  });

  it("reuses the icon the sidebar gives the same thing", () => {
    expect(ACTION_ICON.logs).toBe(ScrollText);
    expect(ACTION_ICON.backup).toBe(Archive);
    expect(ACTION_ICON.certificate).toBe(ShieldCheck);
    expect(ACTION_ICON.domain).toBe(Globe);
    const sidebar = fs.readFileSync(path.resolve(__dirname, "../src/components/layout/sidebar-nav.tsx"), "utf-8");
    for (const name of ["ScrollText", "Archive", "ShieldCheck", "Globe"]) expect(sidebar, name).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it("is checked by the compiler to hold icons only, and keeps its verbs as literal keys", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/action-icons.ts"), "utf-8");
    expect(source).toContain("as const satisfies Record<string, LucideIcon>");
  });
});
