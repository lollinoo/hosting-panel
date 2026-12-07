import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BUILT_IN_WORDPRESS_SOURCE,
  PHP_SETTING_KEYS,
  SITE_TEMPLATE_ISSUE_CODES,
  SITE_TEMPLATE_MODULES,
  TEMPLATE_SOURCE_MAX_BYTES,
  type AdminSiteTemplateDetailDto,
  type AdminSiteTemplateVersionDto,
  type SiteTemplateValidationDto,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const notFound = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("@/lib/branding", () => ({ getBranding: async () => ({ name: "Studio Rossi", accent: "blue" }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    notFound();
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/templates/new",
}));

import NewSiteTemplatePage, { generateMetadata as newMetadata } from "@/app/admin/templates/new/page";
import EditSiteTemplatePage, { generateMetadata as editMetadata } from "@/app/admin/templates/[templateId]/edit/page";
import {
  SiteTemplateEditor,
  canSave,
  syntaxMarkers,
  validationErrorText,
  validationMarkers,
  type EditorTarget,
} from "@/components/admin/site-template-editor";

const NOW = "2026-11-21T10:00:00.000Z";
const BROKEN = "services:\n  app:\n image: x\n  bad";

const wrap = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  createElement(I18nProvider, { locale, messages: m, children: node });
const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(wrap(m, node, locale)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

// The attribute, not the `disabled:` utility classes every button carries.
const disabledButton = (label: string) => new RegExp(`<button[^>]*\\sdisabled=""[^>]*>[^<]*${label}`);

const CREATE: EditorTarget = { kind: "create", name: "", description: "" };
const VERSION: EditorTarget = { kind: "version", templateId: "stpl_custom", archived: false };
const ARCHIVED: EditorTarget = { kind: "version", templateId: "stpl_custom", archived: true };

type Issue = SiteTemplateValidationDto["errors"][number];
const issue = (over: Partial<Issue> = {}): Issue => ({ line: null, column: null, path: null, code: "X", message: "bad", ...over });

describe("syntaxMarkers", () => {
  const t = en.admin.templates;

  it("is empty for the built-in source", () => {
    expect(syntaxMarkers(t, BUILT_IN_WORDPRESS_SOURCE)).toEqual([]);
  });

  it("is empty for an empty source (nothing to complain about yet)", () => {
    expect(syntaxMarkers(t, "")).toEqual([]);
  });

  it("marks the line of a syntax error with a message", () => {
    const markers = syntaxMarkers(t, BROKEN);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.line).toBeGreaterThanOrEqual(1);
    expect(markers[0]!.message).not.toBe("");
  });

  it("marks a tab used as indentation", () => {
    expect(syntaxMarkers(t, "services:\n\tapp: 1")).toHaveLength(1);
  });
});

describe("validationMarkers", () => {
  const t = en.admin.templates;

  it("keeps the errors that have a line and skips the others", () => {
    expect(
      validationMarkers(t, [
        issue({ line: 3, column: 5, message: "a" }),
        issue({ line: null, message: "no position" }),
        issue({ line: 7, message: "b" }),
      ]),
    ).toEqual([
      { line: 3, message: "a" },
      { line: 7, message: "b" },
    ]);
  });

  it("is empty without errors", () => {
    expect(validationMarkers(t, [])).toEqual([]);
  });
});

describe("validationErrorText", () => {
  const t = en.admin.templates;

  it("joins position, path and message", () => {
    expect(validationErrorText(t, issue({ line: 3, column: 5, path: "services.app.ports", message: "not allowed" }))).toBe(
      "Line 3, column 5 · services.app.ports · not allowed",
    );
  });

  it("skips the position without a line and the path without one", () => {
    expect(validationErrorText(t, issue({ path: "services.app", message: "m" }))).toBe("services.app · m");
    expect(validationErrorText(t, issue({ message: "only message" }))).toBe("only message");
  });

  it("assumes column 1 when the server gave a line only, and reads Italian", () => {
    expect(validationErrorText(t, issue({ line: 2, message: "m" }))).toBe("Line 2, column 1 · m");
    expect(validationErrorText(itMsgs.admin.templates, issue({ line: 4, column: 2, message: "m" }))).toBe(
      "Riga 4, colonna 2 · m",
    );
  });
});

describe("the check's problems in the console's language (#458)", () => {
  const PHP_IT = "Scrivi almeno un'impostazione PHP sotto «x-hp-php», oppure togli «x-hp-php».";
  const PHP_EN = "Set at least one PHP setting under 'x-hp-php', or remove 'x-hp-php'.";
  const API_MESSAGE = "Set at least one PHP setting or remove 'x-hp-php'.";
  const known = issue({ line: 3, column: 5, path: "x-hp-php", code: "PHP_EMPTY", message: API_MESSAGE });
  const newer = issue({ line: 4, column: 2, path: "services", code: "A_CODE_OF_A_NEWER_API", message: "A newer message." });

  it("says the Italian sentence of a known code, after the position and the path, without the code", () => {
    expect(validationErrorText(itMsgs.admin.templates, issue({ code: "PHP_EMPTY", message: API_MESSAGE }))).toBe(PHP_IT);
    expect(validationErrorText(itMsgs.admin.templates, known)).toBe(`Riga 3, colonna 5 · x-hp-php · ${PHP_IT}`);
  });

  it("says the English sentence in the English console", () => {
    expect(validationErrorText(en.admin.templates, issue({ code: "PHP_EMPTY", message: API_MESSAGE }))).toBe(PHP_EN);
    expect(validationErrorText(en.admin.templates, known)).toBe(`Line 3, column 5 · x-hp-php · ${PHP_EN}`);
  });

  it("says the API's message for a code the console does not know, and the sentence for a known one", () => {
    expect(validationErrorText(itMsgs.admin.templates, issue({ code: "PHP_EMPTY", message: API_MESSAGE }))).not.toContain(API_MESSAGE);
    expect(validationErrorText(itMsgs.admin.templates, newer)).toBe("Riga 4, colonna 2 · services · A newer message.");
    expect(validationErrorText(en.admin.templates, newer)).toBe("Line 4, column 2 · services · A newer message.");
  });

  it("looks a code up as an own name: an inherited name says the message too", () => {
    expect(validationErrorText(itMsgs.admin.templates, issue({ code: "PHP_EMPTY", message: API_MESSAGE }))).toContain(PHP_IT);
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(validationErrorText(itMsgs.admin.templates, issue({ code, message: "odd message" }))).toBe("odd message");
    }
  });

  it("marks the gutter with the console's sentence, and with the message for an unknown code", () => {
    expect(validationMarkers(itMsgs.admin.templates, [known, issue({ message: "no position" }), newer])).toEqual([
      { line: 3, message: PHP_IT },
      { line: 4, message: "A newer message." },
    ]);
  });

  it("names the volume, the path and the versions of the module the editor chose, from the contracts, never from the message", () => {
    const wordpress = SITE_TEMPLATE_MODULES.wordpress;
    const wanted = {
      VOLUME_REQUIRED_MISSING: [wordpress.requiredMount.name, wordpress.requiredMount.target],
      VOLUME_EXTRA_NOT_ALLOWED: [wordpress.requiredMount.name, wordpress.requiredMount.target],
      PHP_VERSION_UNSUPPORTED: [...wordpress.phpVersions],
      PHP_KEY_UNKNOWN: [...PHP_SETTING_KEYS],
    } as const;
    for (const m of [itMsgs, en]) {
      for (const [code, values] of Object.entries(wanted)) {
        const one = issue({ line: 2, column: 3, path: "p", code, message: "an English message with no value" });
        const text = validationErrorText(m.admin.templates, one, "wordpress");
        for (const value of values) expect(text, `${code}: ${value}`).toContain(value);
        expect(text).not.toContain("an English message");
        expect(validationMarkers(m.admin.templates, [one], "wordpress")[0]?.message).toContain(values[0]);
      }
    }
  });

  it("names the unknown variable from the issue's own field, never from its message (#488)", () => {
    const withField = issue({ line: 6, column: 9, path: "services.app.environment.WP_X", code: "INTERP_UNKNOWN_VARIABLE", message: "'from-the-message' is not known.", variable: "DB_HOST" });
    const without = issue({ line: 6, column: 9, path: "services.app.environment.WP_X", code: "INTERP_UNKNOWN_VARIABLE", message: "'from-the-message' is not known." });
    for (const m of [itMsgs, en]) {
      const text = validationErrorText(m.admin.templates, withField, "wordpress");
      expect(text).toContain("DB_HOST");
      expect(text).not.toContain("from-the-message");
      expect(validationMarkers(m.admin.templates, [withField])[0]?.message).toContain("DB_HOST");
      expect(validationErrorText(m.admin.templates, without, "wordpress")).toContain("'from-the-message' is not known.");
      expect(validationMarkers(m.admin.templates, [without])).toEqual([{ line: 6, message: "'from-the-message' is not known." }]);
    }
  });

  it("says the API's message for a site sentence whose value the chosen module cannot give", () => {
    for (const code of ["VOLUME_REQUIRED_MISSING", "VOLUME_EXTRA_NOT_ALLOWED", "PHP_VERSION_UNSUPPORTED"]) {
      const one = issue({ line: 2, code, message: "Mount the 'files' volume at /x: this site type needs it." });
      for (const module of [undefined, "not-a-module"]) {
        expect(validationErrorText(itMsgs.admin.templates, one, module), `${code} with ${String(module)}`).toBe("Riga 2, colonna 1 · Mount the 'files' volume at /x: this site type needs it.");
        expect(validationMarkers(en.admin.templates, [one], module)).toEqual([{ line: 2, message: one.message }]);
      }
    }
  });

  it("says a syntax error of the editor's own parser in the console's language too", () => {
    const [marker] = syntaxMarkers(itMsgs.admin.templates, "services:\n\tapp: 1");
    expect(marker?.message).toBe("Indenta con spazi, non con tabulazioni.");
    expect(syntaxMarkers(en.admin.templates, "services:\n\tapp: 1")[0]?.message).toBe("Indent with spaces, not tabs.");
  });

  it("fills a limit from the contracts, never a number copied into the sentence", () => {
    const tooDeep = issue({ code: "TOO_DEEP", message: "nested too deep" });
    for (const m of [itMsgs, en]) {
      const text = validationErrorText(m.admin.templates, tooDeep);
      expect(text).toMatch(/\d/);
      expect(text).not.toMatch(/[{}]/);
    }
    expect(validationErrorText(itMsgs.admin.templates, issue({ code: "TOO_LARGE" }))).toContain(String(TEMPLATE_SOURCE_MAX_BYTES / 1024));
  });

  describe.each([
    ["Italian", itMsgs],
    ["English", en],
  ])("the %s catalogue", (_name, m) => {
    const sentences = (m.admin.templates as { issues?: Record<string, string> }).issues ?? {};

    it("has a sentence for every code the site template check can return", () => {
      expect(SITE_TEMPLATE_ISSUE_CODES.filter((code) => !Object.hasOwn(sentences, code))).toEqual([]);
    });

    it("has no sentence for a code the check cannot return, and none is empty", () => {
      const codes = new Set<string>(SITE_TEMPLATE_ISSUE_CODES);
      expect(Object.keys(sentences).filter((code) => !codes.has(code))).toEqual([]);
      expect(Object.entries(sentences).filter(([, sentence]) => sentence.trim() === "")).toEqual([]);
    });
  });
});

describe("canSave", () => {
  const ok = { source: "a: 1", initialSource: "a: 0", syntaxOk: true, target: VERSION, name: "", busy: false };

  it("allows a changed source on a live template", () => {
    expect(canSave(ok)).toBe(true);
  });

  it("refuses while busy, on a syntax error and on an empty or blank source", () => {
    expect(canSave({ ...ok, busy: true })).toBe(false);
    expect(canSave({ ...ok, syntaxOk: false })).toBe(false);
    expect(canSave({ ...ok, source: "" })).toBe(false);
    expect(canSave({ ...ok, source: " \n  " })).toBe(false);
  });

  it("refuses a new version that is unchanged or whose template is archived", () => {
    expect(canSave({ ...ok, source: ok.initialSource })).toBe(false);
    expect(canSave({ ...ok, target: ARCHIVED })).toBe(false);
  });

  it("creating needs a name, but not a changed source", () => {
    const create = { ...ok, target: CREATE, source: ok.initialSource };
    expect(canSave({ ...create, name: "" })).toBe(false);
    expect(canSave({ ...create, name: "   " })).toBe(false);
    expect(canSave({ ...create, name: "Blog" })).toBe(true);
  });
});

describe("SiteTemplateEditor", () => {
  const render = (props: Partial<Parameters<typeof SiteTemplateEditor>[0]> = {}, m: Messages = en) =>
    html(
      m,
      createElement(SiteTemplateEditor, {
        csrfToken: "csrf",
        module: "wordpress",
        initialSource: BUILT_IN_WORDPRESS_SOURCE,
        target: CREATE,
        ...props,
      }),
      m === en ? "en" : "it",
    );

  it("create: shows name, description and module, the code editor with its hint, and no 'make default'", () => {
    const out = render();
    const e = en.admin.templates.editor;
    expect(out).toContain('id="template-name"');
    expect(out).toMatch(/id="template-name"[^>]*maxLength="80"/);
    expect(out).toContain('id="template-description"');
    expect(out).toContain('id="template-module"');
    expect(out).toContain(`>${en.admin.templates.modules.wordpress}</option>`);
    expect(out).toMatch(/<label[^>]*for="template-source"/);
    expect(out).toContain(e.keyboardHint);
    expect(out).toContain('id="template-source"');
    expect(out).toContain('aria-describedby="template-source-hint template-source-status"');
    expect(out).not.toContain(e.makeDefault);
    expect(out).toContain(e.saveCreate);
    expect(out).toContain(e.validate);
  });

  describe("the form page layout (DESIGN.md, \"Form page\")", () => {
    it("create: is one column at the form width, name and module in one row, the description under, then the editor", () => {
      const out = render();
      expect(out).toMatch(/^<div class="max-w-3xl space-y-6">/);
      const at = ['id="template-name"', 'id="template-module"', 'id="template-description"', 'id="template-source"'].map((x) => out.indexOf(x));
      expect(at.every((x) => x > 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      // The module is the panel's own select, the label above every field.
      expect(out).toMatch(/<select [^>]*class="[^"]*appearance-none[^"]*"[^>]*>|<select [^>]*id="template-module"/);
      expect(out).not.toContain("flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm");
      for (const id of ["template-name", "template-module", "template-description", "template-source"])
        expect(out).toMatch(new RegExp(`<label class="[^"]*mb-1.5[^"]*" for="${id}">`));
    });

    it("puts the help under the editor, in the caption size, before the status that follows it", () => {
      const out = render();
      const e = en.admin.templates.editor;
      expect(out.indexOf('id="template-source"')).toBeLessThan(out.indexOf('id="template-source-hint"'));
      expect(out.indexOf('id="template-source-hint"')).toBeLessThan(out.indexOf('id="template-source-status"'));
      expect(out).toContain(`id="template-source-hint" class="mt-1.5 text-caption text-muted">${e.keyboardHint}<`);
      expect(out).toMatch(/id="template-source-status" role="status" class="mt-1.5 text-caption text-muted"/);
      expect(out).not.toMatch(/text-sm|text-xs|muted-foreground|text-destructive/);
    });

    it("shows a syntax error in the error colour", () => {
      expect(render({ initialSource: BROKEN })).toMatch(/id="template-source-status" role="status" class="mt-1.5 text-caption text-down"/);
    });

    it("ends with its two buttons, Validate then the primary save, with no icon", () => {
      const out = render();
      const e = en.admin.templates.editor;
      expect(out).toMatch(new RegExp(`<div class="flex flex-wrap gap-2"><button[^>]*>${e.validate}</button><button[^>]*>${e.saveCreate}</button></div>`));
    });
  });

  it("create: pre-fills the name and description it was given", () => {
    const out = render({ target: { kind: "create", name: "Blog (copy)", description: "A tuned blog" } });
    expect(out).toContain('value="Blog (copy)"');
    expect(out).toContain("A tuned blog");
  });

  it("version: no name fields, 'make default' ticked, and the save button says new version", () => {
    const out = render({ target: VERSION });
    const e = en.admin.templates.editor;
    expect(out).not.toContain('id="template-name"');
    expect(out).not.toContain('id="template-module"');
    expect(out).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    expect(out).toMatch(new RegExp(`<label[^>]*for="template-make-default"[^>]*>${e.makeDefault}</label>`));
    expect(out).toContain(e.save);
    expect(out).not.toContain(e.saveCreate);
  });

  it("archived: shows the notice instead of 'make default', and the editor is read-only", () => {
    const out = render({ target: ARCHIVED });
    expect(out).toContain(en.admin.templates.detail.archivedNotice);
    expect(out).not.toContain(en.admin.templates.editor.makeDefault);
    expect(out).toMatch(/<textarea[^>]*readOnly=""/);
    expect(out).toMatch(disabledButton("Save as new version"));
  });

  it("starts with the save button disabled until the source changes (version) or a name is typed (create)", () => {
    expect(render({ target: VERSION })).toMatch(disabledButton("Save as new version"));
    expect(render({ target: CREATE })).toMatch(disabledButton("Create template"));
    expect(render({ target: { kind: "create", name: "Blog", description: "" } })).not.toMatch(
      disabledButton("Create template"),
    );
  });

  it("status line: syntax OK for the built-in source, and no error marker in the gutter", () => {
    const out = render();
    expect(out).toMatch(/id="template-source-status" role="status"[^>]*>Syntax is correct\./);
    expect(out).not.toContain("data-error-line");
    expect(out).not.toContain('aria-invalid="true"');
  });

  it("status line: the first syntax error with its position, a marked gutter line and a disabled Validate", () => {
    const out = render({ initialSource: BROKEN });
    expect(out).not.toContain(en.admin.templates.editor.syntaxOk);
    expect(out).toMatch(/id="template-source-status" role="status"[^>]*>Line \d+, column \d+: /);
    expect(out).toContain("data-error-line");
    expect(out).toContain('aria-invalid="true"');
    expect(out).toMatch(disabledButton("Validate"));
  });

  it("an empty source parses (a blank editor is not a syntax error), but cannot be saved", () => {
    const out = render({ initialSource: "", target: { kind: "create", name: "Blog", description: "" } });
    expect(out).toContain(en.admin.templates.editor.syntaxOk);
    expect(out).toMatch(disabledButton("Create template"));
  });

  it("speaks Italian", () => {
    const out = render({}, itMsgs);
    expect(out).toContain(itMsgs.admin.templates.editor.saveCreate);
    expect(out).toContain(itMsgs.admin.templates.editor.syntaxOk);
    expect(out).toContain(itMsgs.admin.templates.editor.keyboardHint);
  });
});

describe("template editor pages", () => {
  const VERSIONS: Record<string, AdminSiteTemplateVersionDto> = {
    stv_custom_2: { id: "stv_custom_2", templateId: "stpl_custom", versionNumber: 2, createdAt: NOW, source: "# default v2\nservices: {}\n" },
    stv_custom_1: { id: "stv_custom_1", templateId: "stpl_custom", versionNumber: 1, createdAt: NOW, source: "# old v1\nservices: {}\n" },
  };
  const detail = (over: Partial<AdminSiteTemplateDetailDto> = {}): AdminSiteTemplateDetailDto =>
    ({
      id: "stpl_custom",
      module: "wordpress",
      name: "Blog",
      description: "A tuned blog",
      builtIn: false,
      enabled: true,
      archivedAt: null,
      defaultVersionId: "stv_custom_2",
      defaultVersionNumber: 2,
      versionCount: 2,
      siteCount: 3,
      createdAt: NOW,
      updatedAt: NOW,
      versions: [],
      ...over,
    }) as AdminSiteTemplateDetailDto;
  const envelope = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const route = (over: Record<string, unknown> = {}) => {
    const table: Record<string, unknown> = {
      "v1/admin/site-templates/stpl_custom": envelope(detail()),
      "v1/admin/site-templates/stpl_custom/versions/stv_custom_2": envelope(VERSIONS.stv_custom_2),
      "v1/admin/site-templates/stpl_custom/versions/stv_custom_1": envelope(VERSIONS.stv_custom_1),
      ...over,
    };
    fetchUpstream.mockImplementation(async (path: string) => table[path] ?? { ok: false, status: 404, data: null, error: null });
  };
  const paths = () => fetchUpstream.mock.calls.map((c) => c[0]);
  const render = async (node: Promise<ReactElement>, m: Messages = en) => html(m, await node, m === en ? "en" : "it");
  const newPage = (query: { from?: string; version?: string } = {}) =>
    NewSiteTemplatePage({ searchParams: Promise.resolve(query) });
  const editPage = (query: { version?: string } = {}, templateId = "stpl_custom") =>
    EditSiteTemplatePage({ params: Promise.resolve({ templateId }), searchParams: Promise.resolve(query) });

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    notFound.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
    route();
  });

  it("redirect to /login without a session, before any upstream call", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(newPage()).rejects.toThrow("REDIRECT:/login");
    await expect(editPage()).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("new: starts from the built-in WordPress source without any upstream call", async () => {
    const out = await render(newPage());
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(out).toMatch(/<h1[^>]*>New template<\/h1>/);
    // The header has no back button: the tabs and the sidebar are the way.
    expect(out).not.toContain('href="/admin/templates"');
    expect(out).not.toContain(en.admin.templates.back);
    expect(out).toContain('id="template-name"');
    expect(out).toContain(en.admin.templates.editor.syntaxOk);
    // The first line of the built-in definition is in the editor.
    expect(out).toContain(BUILT_IN_WORDPRESS_SOURCE.split("\n").find((l) => l.trim() !== "")!.trim());
  });

  it("new?from=: loads the template and its default version, prefilling the copy name, description and source", async () => {
    const out = await render(newPage({ from: "stpl_custom" }));
    expect(paths()).toEqual(["v1/admin/site-templates/stpl_custom", "v1/admin/site-templates/stpl_custom/versions/stv_custom_2"]);
    expect(out).toContain(`value="${format(en.admin.templates.editor.duplicateName, { name: "Blog" })}"`);
    expect(out).toContain("A tuned blog");
    expect(out).toContain("# default v2");
    expect(out).not.toContain("# old v1");
  });

  it("new?from=&version=: copies that version", async () => {
    const out = await render(newPage({ from: "stpl_custom", version: "stv_custom_1" }));
    expect(paths()).toEqual(["v1/admin/site-templates/stpl_custom", "v1/admin/site-templates/stpl_custom/versions/stv_custom_1"]);
    expect(out).toContain("# old v1");
  });

  it("new?from=: cuts a long copy name to the 80 characters the name field accepts", async () => {
    route({ "v1/admin/site-templates/stpl_custom": envelope(detail({ name: "N".repeat(80) })) });
    const out = await render(newPage({ from: "stpl_custom" }));
    expect(out).toContain(`value="${format(en.admin.templates.editor.duplicateName, { name: "N".repeat(80) }).slice(0, 80)}"`);
    expect(out).not.toContain("(copy)");
  });

  it("new?from=: a failed load shows the load error, not an empty editor", async () => {
    route({ "v1/admin/site-templates/stpl_custom": { ok: false, status: 500, data: null, error: null } });
    const out = await render(newPage({ from: "stpl_custom" }));
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).not.toContain('id="template-source"');
    route({ "v1/admin/site-templates/stpl_custom/versions/stv_custom_2": { ok: false, status: 500, data: null, error: null } });
    expect(await render(newPage({ from: "stpl_custom" }))).toContain(en.shell.loadErrorTitle);
  });

  it("edit: loads the template and its default version, titles the page and shows the base version", async () => {
    const out = await render(editPage());
    expect(paths()).toEqual(["v1/admin/site-templates/stpl_custom", "v1/admin/site-templates/stpl_custom/versions/stv_custom_2"]);
    expect(out).toContain(format(en.admin.templates.editor.versionTitle, { name: "Blog" }));
    expect(out).toContain(format(en.admin.templates.editor.baseVersion, { version: 2 }));
    expect(out).not.toContain('href="/admin/templates/stpl_custom"');
    expect(out).toContain("# default v2");
    expect(out).toContain(en.admin.templates.editor.makeDefault);
    expect(out).not.toContain('id="template-name"');
  });

  it("edit?version=: starts from that version", async () => {
    const out = await render(editPage({ version: "stv_custom_1" }));
    expect(paths()).toEqual(["v1/admin/site-templates/stpl_custom", "v1/admin/site-templates/stpl_custom/versions/stv_custom_1"]);
    expect(out).toContain(format(en.admin.templates.editor.baseVersion, { version: 1 }));
    expect(out).toContain("# old v1");
  });

  it("edit: an archived template opens read-only", async () => {
    route({ "v1/admin/site-templates/stpl_custom": envelope(detail({ archivedAt: NOW, enabled: false })) });
    const out = await render(editPage());
    expect(out).toContain(en.admin.templates.detail.archivedNotice);
    expect(out).toMatch(/<textarea[^>]*readOnly=""/);
  });

  it("edit: a missing template is notFound(), a failed load is the load error", async () => {
    await expect(editPage({}, "stpl_missing")).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);

    notFound.mockReset();
    route({ "v1/admin/site-templates/stpl_custom": { ok: false, status: 500, data: null, error: null } });
    expect(await render(editPage())).toContain(en.shell.loadErrorTitle);
    expect(notFound).not.toHaveBeenCalled();

    route({ "v1/admin/site-templates/stpl_custom/versions/stv_custom_2": { ok: false, status: 500, data: null, error: null } });
    expect(await render(editPage())).toContain(en.shell.loadErrorTitle);
  });

  it("edit: encodes the template id it sends upstream", async () => {
    await expect(editPage({}, "a/b")).rejects.toThrow("NOT_FOUND");
    expect(paths()).toEqual(["v1/admin/site-templates/a%2Fb"]);
  });

  it("both pages open with the page header: one h1, the base version as one sentence under the title of the edit page", async () => {
    const created = await render(newPage());
    expect(created.match(/<h1/g)).toHaveLength(1);
    expect(created.indexOf("</h1>")).toBeLessThan(created.indexOf('id="template-name"'));
    // A form page is a title and a subtitle: the new page says in one sentence what creating does.
    expect(created.indexOf("</h1>")).toBeLessThan(created.indexOf(en.admin.templates.editor.newSubtitle));
    expect(created.indexOf(en.admin.templates.editor.newSubtitle)).toBeLessThan(created.indexOf('id="template-name"'));
    for (const m of [en, itMsgs]) expect(m.admin.templates.editor.newSubtitle.match(/[.!?]/g)).toHaveLength(1);
    const edited = await render(editPage());
    expect(edited.match(/<h1/g)).toHaveLength(1);
    expect(edited).toMatch(new RegExp(`<h1[^>]*>${format(en.admin.templates.editor.versionTitle, { name: "Blog" })}</h1>`));
    expect(edited.indexOf("</h1>")).toBeLessThan(edited.indexOf(format(en.admin.templates.editor.baseVersion, { version: 2 })));
    for (const m of [en, itMsgs]) expect(format(m.admin.templates.editor.baseVersion, { version: 2 }).match(/[.!?]/g)).toHaveLength(1);
  });

  it("a failed load keeps the header of its page, so the page is named", async () => {
    route({ "v1/admin/site-templates/stpl_custom": { ok: false, status: 500, data: null, error: null } });
    const created = await render(newPage({ from: "stpl_custom" }));
    expect(created).toMatch(/<h1[^>]*>New template<\/h1>/);
    expect(created.indexOf("</h1>")).toBeLessThan(created.indexOf(en.shell.loadErrorTitle));
    const edited = await render(editPage());
    expect(edited).toMatch(new RegExp(`<h1[^>]*>${en.admin.templates.title}</h1>`));
    expect(edited.indexOf("</h1>")).toBeLessThan(edited.indexOf(en.shell.loadErrorTitle));
  });

  it("titles the tab by the new page's title and by the section's name for a record, then the panel's name", async () => {
    getRequestLocale.mockResolvedValue("en");
    expect(await newMetadata()).toEqual({ title: { absolute: `${en.admin.templates.editor.newTitle} - Studio Rossi` } });
    expect(await editMetadata()).toEqual({ title: { absolute: `${en.admin.templates.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await newMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.templates.editor.newTitle} - Studio Rossi` } });
    expect(await editMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.templates.title} - Studio Rossi` } });
  });

  it("both pages speak Italian when the locale is Italian", async () => {
    getRequestLocale.mockResolvedValue("it");
    expect(await render(newPage(), itMsgs)).toContain(itMsgs.admin.templates.editor.newTitle);
    expect(await render(editPage(), itMsgs)).toContain(format(itMsgs.admin.templates.editor.versionTitle, { name: "Blog" }));
  });
});
