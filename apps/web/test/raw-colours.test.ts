// A colour is set in one place, apps/web/src/theme/tokens.ts. Everywhere else a component names a token
// (DESIGN.md, "Raw colours"). This scan fails when a hand-set colour appears outside the allowlist, which
// each redesign PR shrinks by the files it cleans.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");

const PALETTE =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const RULES = {
  palette: new RegExp(
    `(?<![\\w-])(?:[\\w\\[\\]=&/.-]+:)*(?:bg|text|border(?:-[trblxy])?|ring|ring-offset|outline|divide|fill|stroke|from|via|to|decoration|placeholder|caret|accent|shadow)-(?:(?:${PALETTE})-\\d{2,3}|black|white)(?![\\w-])`,
  ),
  // A Tailwind variant never has whitespace after its colon, while an object key such as `dark: Moon` does.
  darkVariant: /(?<![\w-])dark:(?!\s)/,
  hex: /(?:\[|["'`:(,\s])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/,
  colourFunction: /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/,
};

// The files that set colours by hand when step 1 of the redesign started. Each later PR removes its own.
const ALLOWLIST = [
  "app/admin/audit/page.tsx",
  "app/admin/hosts/[hostId]/page.tsx",
  "app/admin/hosts/page.tsx",
  "components/account/password-form.tsx",
  "components/account/totp-card.tsx",
  "components/admin/customer-app-limit.tsx",
  "components/admin/customer-resource-limits.tsx",
  "components/admin/customer-site-limits.tsx",
  "components/admin/host-detail-actions.tsx",
  "components/app-stacks/app-stack-list.tsx",
  "components/customer/site-databases.tsx",
  "components/customer/site-progress.tsx",
  "components/shared/operation-timeline.tsx",
  "components/ui/alert.tsx",
  "components/ui/badge.tsx",
  "components/ui/dialog.tsx",
];

// Files that keep a raw colour for good.
const EXCEPTIONS: Record<string, string> = {
  "lib/phpmyadmin-forwarder.ts": "a standalone HTML page served without the panel's CSS",
  "app/tokens.css": "generated from theme/tokens.ts",
};

// src/theme/ is where the values live, are parsed and are rendered.
const SKIPPED_DIR = "theme";

type Kind = "ts" | "css";

// Comments are prose. `//` is a comment in TS but can be part of a URL anywhere, and in CSS it is not a comment.
function stripComments(src: string, kind: Kind): string {
  const blockless = src.replace(/\/\*[\s\S]*?\*\//g, "");
  return kind === "ts" ? blockless.replace(/(^|[^:])\/\/.*$/gm, "$1") : blockless;
}

// The names of the rules the source breaks; empty when it is clean.
function colours(src: string, kind: Kind): string[] {
  const code = stripComments(src, kind);
  return Object.entries(RULES)
    .filter(([, rule]) => rule.test(code))
    .map(([name]) => name);
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return full === path.join(SRC, SKIPPED_DIR) ? [] : sources(full);
    return /\.(?:tsx?|css)$/.test(entry.name) ? [full] : [];
  });
}

// The files under apps/web/src, relative to it with "/", that break a rule.
function offenders(): string[] {
  return sources(SRC)
    .filter((file) => colours(fs.readFileSync(file, "utf-8"), file.endsWith(".css") ? "css" : "ts").length > 0)
    .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
    .sort();
}

const found = offenders();

describe("raw colours", () => {
  it("finds no hand-set colour outside the allowlist", () => {
    const stray = found.filter((f) => !ALLOWLIST.includes(f) && !(f in EXCEPTIONS));
    expect(stray, "use a token from DESIGN.md; see 'Raw colours'").toEqual([]);
  });
  it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
    expect(ALLOWLIST.filter((f) => !found.includes(f))).toEqual([]);
  });
  it("keeps no exception for a clean or missing file", () => {
    expect(Object.keys(EXCEPTIONS).filter((f) => !found.includes(f))).toEqual([]);
  });
  it.each([
    'className="text-amber-700"',
    'className="dark:bg-surface"',
    'className="bg-[#0b57d0]"',
    'style={{ color: "#fff" }}',
    'const c = "rgb(0 0 0)";',
    'const c = "oklch(0.5 0 0)";',
    'className="bg-black/80"',
    'className="hover:text-white"',
    'className="data-[state=open]:bg-blue-500"',
    'const a = "https://x.io", c = "#fff";',
  ])("catches %s", (src) => {
    expect(colours(src, "ts")).not.toEqual([]);
  });
  it.each([
    'className="text-muted bg-accent-soft text-ok border-control-border"',
    "// fixes #329\nconst a = 1;",
    'const url = "https://example.com/#top";',
    "const ICONS = { system: Monitor, light: Sun, dark: Moon };",
    "/** see #412 */\nconst a = 1;",
  ])("lets %s through", (src) => {
    expect(colours(src, "ts")).toEqual([]);
  });
  it("catches a colour after a protocol-relative url in CSS, where // is not a comment", () => {
    expect(colours("a { background: url(//cdn.example/a.png); color: #fff; }", "css")).toContain("hex");
  });
});
