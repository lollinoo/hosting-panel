// Issue #487: every sentence that names the template source's limit gives it in KiB, the unit of the limit, and takes the
// number from the contracts. The contracts are replaced here by ones with other limits (a different one for each language
// of template), so a number typed into the copy, or read from the wrong limit, shows as the wrong number.
import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const limits = vi.hoisted(() => ({ siteKiB: 48, appKiB: 96 }));

vi.mock("@hosting-panel/contracts", async () => {
  const actual = await vi.importActual<typeof import("@hosting-panel/contracts")>("@hosting-panel/contracts");
  return {
    ...actual,
    TEMPLATE_SOURCE_MAX_BYTES: limits.siteKiB * 1024,
    APP_TEMPLATE_LIMITS: { ...actual.APP_TEMPLATE_LIMITS, sourceBytes: limits.appKiB * 1024 },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/templates",
  redirect: vi.fn(),
}));

import { AppTemplateComposeImport } from "@/components/admin/app-template-compose-import";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";
import { SiteTemplateEditor } from "@/components/admin/site-template-editor";

const locales = [
  ["English", en],
  ["Italian", itMsgs],
] as const;

const wrap = (m: Messages, node: ReactNode) => createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node });
const html = (m: Messages, node: ReactNode) =>
  renderToStaticMarkup(wrap(m, node)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
/** The text of the element with this id: its sentence, as the reader sees it. */
const textOfId = (out: string, id: string) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(out)?.[1];

// The component called once with a stand-in for its state hooks, so the importer shows a file over the limit.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function importer(m: Messages, compose: string): ReactNode {
  let slot = 0;
  const previous = internals.H;
  internals.H = {
    useState: (initial: unknown) => [slot++ === 0 ? compose : initial, () => {}],
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect: () => {},
    useContext: () => ({ locale: m === en ? "en" : "it", messages: m }),
  };
  try {
    return AppTemplateComposeImport({ csrfToken: "csrf" });
  } finally {
    internals.H = previous;
  }
}

const site = (m: Messages, source: string) =>
  html(m, createElement(SiteTemplateEditor, { csrfToken: "csrf", module: "wordpress", initialSource: source, target: { kind: "create", name: "", description: "" } }));
const app = (m: Messages, source: string) =>
  html(m, createElement(AppTemplateEditor, { csrfToken: "csrf", initialSource: source, target: { kind: "create" } }));

/** A sentence as the reader sees it: the limit in KiB, filled in, and the old unit nowhere. */
function expectLimit(shown: string | undefined, sentence: string, kib: number) {
  expect(shown).toBe(format(sentence, { sourceKiB: kib }));
  expect(shown).toContain(`${kib} KiB`);
  expect(shown).not.toMatch(/[{}]|\bKB\b/);
}

describe("the site template editor's size sentence (#487)", () => {
  it.each(locales)("%s: says the limit of the site source, in KiB", (_name, m) => {
    const out = site(m, "a".repeat(limits.siteKiB * 1024 + 1));
    expectLimit(textOfId(out, "template-source-status"), m.admin.templates.editor.tooLarge, limits.siteKiB);
  });

  it.each(locales)("%s: names no limit while the source fits", (_name, m) => {
    expect(textOfId(site(m, "a".repeat(limits.siteKiB * 1024)), "template-source-status")).not.toContain("KiB");
  });
});

describe("the application template editor's size sentences (#487)", () => {
  it.each(locales)("%s: the source hint gives the limit of the application source, in KiB", (_name, m) => {
    expectLimit(textOfId(app(m, ""), "app-template-source-hint"), m.admin.appTemplates.editor.sourceHint, limits.appKiB);
  });

  it.each(locales)("%s: the too-large sentence gives it too", (_name, m) => {
    const out = app(m, "a".repeat(limits.appKiB * 1024 + 1));
    expectLimit(textOfId(out, "app-template-source-status"), m.admin.appTemplates.editor.tooLarge, limits.appKiB);
  });
});

describe("the Compose importer's size sentences (#487)", () => {
  it.each(locales)("%s: the file hint gives the limit of the application source, in KiB", (_name, m) => {
    expectLimit(textOfId(html(m, importer(m, "")), "compose-import-file-hint"), m.admin.appTemplates.importer.composeHint, limits.appKiB);
  });

  it.each(locales)("%s: the too-large sentence gives it too", (_name, m) => {
    const out = html(m, importer(m, "x".repeat(limits.appKiB * 1024 + 1)));
    expectLimit(textOfId(out, "compose-import-file-error"), m.admin.appTemplates.importer.tooLarge, limits.appKiB);
  });
});
