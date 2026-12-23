import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const src = path.resolve(__dirname, "../src");
const dirs = [
  "app/login",
  "app/forgot-password",
  "app/reset-password",
  "app/confirm-email",
  "app/account",
  "app/(customer)/sites",
  "app/(customer)",
  "components/auth",
  "components/account",
  "components/customer",
  "components/shared",
  "components/app-stacks",
].map((d) => path.join(src, d));
// Sections only a server administrator sees, each with the pages it belongs to.
const adminOnly: Record<string, string> = { admin: "every page under /admin (app/admin)" };
const sections = ["cloud", "common", "login", "account", "shell", "site", "apps", "notifications", "notFound", "errors"] as const;

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

// Comments and imports are code, not copy.
const strip = (t: string) =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^(\s*)"[a-z]+\.[a-z]+":/gm, "$1") // operation-kind keys are identifiers, not copy
    .replace(/^\s*import[^;]*;?$/gm, "");
const sources = () => dirs.flatMap(files).map((f) => strip(fs.readFileSync(f, "utf-8")));
const jargon = /\b(container|docker|image|volume|network|service|template|mariadb|job|organization|revision|drift|allocation|outbox|relay|smtp|postfix|spf|dkim|schema|contenitore|contenitori|immagine|immagini|volumi|servizio|servizi|rete|reti|revisione|revisioni|organizzazione|organizzazioni)\b|HCP-SPEC|AC-F|ADR-/i;
// What a visitor's browser shows, quoted so the customer can recognise it (issue #199): the web server's own words,
// not the panel's. Only this exact quoted message is let through; the same word elsewhere is still jargon.
const QUOTED_BROWSER_MESSAGE = /(?:\\"|«)Service Unavailable(?:\\"|»)/g;
// Exact Milestone 4 product names for tenant-managed HA datastores & object storage (never bare `service`/`servizio`).
const MANAGED_SERVICE_COPY = /\b(?:MariaDB HA|mariadb-ha|managed services?|serviz(?:io|i) gestit(?:o|i))\b/gi;
const copy = () =>
  [
    ...sources(),
    ...sections.flatMap((s) => [JSON.stringify(en[s]), JSON.stringify(itMsgs[s])]),
  ].map((text) => text.replace(QUOTED_BROWSER_MESSAGE, "").replace(MANAGED_SERVICE_COPY, ""));

describe("ui copy", () => {
  it("no persona or dev-login remnants", () => {
    const legacy = /(?<!im)persona|dev\/auth|fetchServerPersonas/i;
    expect("selectedPersona").toMatch(legacy);
    expect("ImpersonationBanner").not.toMatch(legacy);
    for (const text of sources()) {
      expect(text).not.toMatch(legacy);
    }
  });

  it("customer surfaces avoid infrastructure jargon", () => {
    for (const text of copy()) expect(text).not.toMatch(jargon);
  });

  it("scans the import wizard's files and catalog group, and its regex catches a planted word", () => {
    const scanned = dirs.flatMap(files).map((f) => path.relative(src, f));
    for (const f of [
      "app/(customer)/sites/[siteId]/wordpress/import/page.tsx",
      "components/customer/wordpress-import.tsx",
      "components/customer/wordpress-import-card.tsx",
    ])
      expect(scanned).toContain(f);
    const all = copy().join("\n");
    for (const l of [en, itMsgs]) expect(all).toContain(JSON.stringify(l.site.wordpress.import.reasons.staging_unsafe));
    const planted = en.site.wordpress.import.reasons.dump_unsafe.replace("database export", "database schema");
    expect(planted).not.toBe(en.site.wordpress.import.reasons.dump_unsafe);
    expect(planted).toMatch(jargon);
  });

  it("reads every catalog section but the administrator's (a new section must be classified), and knows the Italian words", () => {
    expect(Object.keys(itMsgs).sort()).toEqual(Object.keys(en).sort());
    expect([...sections, ...Object.keys(adminOnly)].sort()).toEqual(Object.keys(en).sort());
    for (const w of ["contenitore", "contenitori", "immagine", "immagini", "volume", "volumi"]) {
      expect(`Il ${w} non risponde`).toMatch(jargon);
    }
  });
});

describe("admin hard-coded Italian is gone", () => {
  const adminDirs = ["app/admin", "components/admin", "components/layout", "components/shared"].map((d) =>
    path.join(src, d),
  );
  const text = /[A-Za-z]/;
  // JSX text nodes (between tags, around {expressions}) and literal accessible-name attributes.
  const jsxText = [/(?<![=/-])>([^<>{}]*)</g, /(?<![=/-])>([^<>{}]*)\{/g, /\}([^<>{}]*)</g];
  // Generics, arrows and statements between braces also sit between > and <; they are code.
  const isCode = (t: string) => /[;]|^\s*[()=,.:?]|\b(?:return|const|case|default|else|function|satisfies)\b/.test(t);
  const attrs = /\b(?:title|placeholder|aria-label|alt)="([^"]*)"/g;

  it("keeps copy out of JSX text and title/placeholder/aria-label literals", () => {
    const offenders: string[] = [];
    for (const f of adminDirs.flatMap(files)) {
      const t = strip(fs.readFileSync(f, "utf-8"));
      for (const re of [...jsxText, attrs])
        for (const m of t.matchAll(re)) if (text.test(m[1]!) && !isCode(m[1]!)) offenders.push(`${path.relative(src, f)}: ${m[1]!.trim()}`);
    }
    expect(offenders).toEqual([]);
  });

  it("has an English counterpart for every admin key", () => {
    expect(Object.keys(en.admin).sort()).toEqual(Object.keys(itMsgs.admin).sort());
  });
});
