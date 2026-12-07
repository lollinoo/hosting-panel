import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  APP_TEMPLATE_ISSUE_CODES,
  APP_TEMPLATE_LIMITS,
  type AdminAppTemplateDetailDto,
  type AdminAppTemplateVersionDto,
  type AppStackPreview,
  type AppTemplateIssue,
  type AppTemplateValidationDto,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
const notFound = vi.fn();
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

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
  useRouter: () => router,
  usePathname: () => "/admin/templates/apps/new",
}));

import NewAppTemplatePage, { generateMetadata as newMetadata } from "@/app/admin/templates/apps/new/page";
import EditAppTemplatePage, { generateMetadata as editMetadata } from "@/app/admin/templates/apps/[templateId]/edit/page";
import {
  AppIssueList,
  AppTemplateEditor,
  appIssueMarkers,
  appIssueText,
  appParameterDefaultText,
  canSaveAppTemplate,
  type AppEditorTarget,
} from "@/components/admin/app-template-editor";

const NOW = "2026-11-22T10:00:00.000Z";
const SOURCE = "# HCP-STACK/v1\nservices:\n  web:\n    expose:\n      - 8080\n";
const BROKEN = "services:\n  web:\n image: x\n  bad";
const CREATE: AppEditorTarget = { kind: "create" };
const VERSION: AppEditorTarget = { kind: "version", templateId: "atpl_notes", archived: false };
const ARCHIVED: AppEditorTarget = { kind: "version", templateId: "atpl_notes", archived: true };
const t = en.admin.appTemplates;

const wrap = (m: Messages, node: ReactNode) =>
  createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node });
const html = (m: Messages, node: ReactNode) =>
  renderToStaticMarkup(wrap(m, node)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
// The attribute, not the `disabled:` utility classes every button carries.
const disabledButton = (label: string) => new RegExp(`<button[^>]*\\sdisabled=""[^>]*>[^<]*${label}`);

const issue = (over: Partial<AppTemplateIssue> = {}): AppTemplateIssue =>
  ({ path: "", code: "IMAGE_DIGEST_REQUIRED", reason: "STACK_IMAGE_NOT_ALLOWED", message: "msg", ...over }) as AppTemplateIssue;
const PREVIEW = {
  components: [{ key: "web", secretFiles: [{ envName: "DB_PASSWORD_FILE", parameterKey: "db_password" }] }],
  volumes: [],
  ingress: [{ componentKey: "web", port: 8080 }],
} as unknown as AppStackPreview;
const VALID: AppTemplateValidationDto = {
  valid: true,
  issues: [],
  parameters: [
    { key: "title", label: "Title", type: "string", default: "Notes", customer: true },
    { key: "db_password", label: "Database password", type: "secret", required: true, customer: true },
  ],
  preview: PREVIEW,
};
const INVALID: AppTemplateValidationDto = {
  valid: false,
  issues: [issue({ line: 3, column: 5, path: "services.web" }), issue({ code: "SPEC_INTERNAL", message: "no position" })],
  parameters: [],
  preview: null,
};

// ---------------------------------------------------------------- pure helpers

describe("appIssueText", () => {
  // A code no console knows keeps the API's message, so these tests read the layout of the line, not a sentence.
  const unknown = (over: Partial<AppTemplateIssue> = {}) =>
    issue({ code: "A_CODE_OF_A_NEWER_API" as AppTemplateIssue["code"], ...over });

  it("joins position, path, code and message", () => {
    expect(appIssueText(itMsgs.admin.appTemplates, unknown({ line: 3, column: 5, path: "services.web" }))).toBe(
      "Riga 3, colonna 5 · services.web · A_CODE_OF_A_NEWER_API · msg",
    );
    expect(appIssueText(t, unknown({ line: 3, column: 5, path: "services.web" }))).toBe(
      "Line 3, column 5 · services.web · A_CODE_OF_A_NEWER_API · msg",
    );
  });

  it("omits what is absent: the column without a line, the empty path, the position", () => {
    expect(appIssueText(t, unknown({ line: 2 }))).toBe("Line 2 · A_CODE_OF_A_NEWER_API · msg");
    expect(appIssueText(t, unknown({ column: 4, path: "services" }))).toBe("services · A_CODE_OF_A_NEWER_API · msg");
    expect(appIssueText(t, unknown())).toBe("A_CODE_OF_A_NEWER_API · msg");
  });

  it("keeps a message that looks like a placeholder literal", () => {
    expect(appIssueText(t, unknown({ line: 1, message: "{line} $& $1" }))).toBe("Line 1 · A_CODE_OF_A_NEWER_API · {line} $& $1");
  });
});

describe("appIssueMarkers", () => {
  it("marks the issues that have a line, with code and message, and drops the others", () => {
    const unknown = (over: Partial<AppTemplateIssue> = {}) =>
      issue({ code: "A_CODE_OF_A_NEWER_API" as AppTemplateIssue["code"], ...over });
    expect(appIssueMarkers(t, [unknown({ line: 3, column: 5 }), unknown({ path: "services" }), unknown({ line: 7, message: "b" })])).toEqual([
      { line: 3, message: "A_CODE_OF_A_NEWER_API: msg" },
      { line: 7, message: "A_CODE_OF_A_NEWER_API: b" },
    ]);
    expect(appIssueMarkers(t, [])).toEqual([]);
  });
});

describe("the check's problems in the console's language (#458)", () => {
  const DIGEST_IT = "Fissa l'immagine con la sua impronta: aggiungi «@sha256:» seguito da 64 caratteri esadecimali.";
  const DIGEST_EN = "Pin the image by its digest: add '@sha256:' followed by 64 hex digits.";
  const API_MESSAGE = "Pin the image by digest: add '@sha256:<64 hex digits>'.";
  const known = issue({ line: 3, column: 5, path: "services.web", message: API_MESSAGE });

  it("says the Italian sentence of a known code, with the position, the path and the code as before", () => {
    expect(appIssueText(itMsgs.admin.appTemplates, issue({ message: API_MESSAGE }))).toBe(`IMAGE_DIGEST_REQUIRED · ${DIGEST_IT}`);
    expect(appIssueText(itMsgs.admin.appTemplates, known)).toBe(`Riga 3, colonna 5 · services.web · IMAGE_DIGEST_REQUIRED · ${DIGEST_IT}`);
  });

  it("says the English sentence of the English console, not the API's message", () => {
    expect(appIssueText(t, issue({ message: API_MESSAGE }))).toBe(`IMAGE_DIGEST_REQUIRED · ${DIGEST_EN}`);
    expect(appIssueText(t, known)).toBe(`Line 3, column 5 · services.web · IMAGE_DIGEST_REQUIRED · ${DIGEST_EN}`);
  });

  it("says the API's message for a code the console does not know, and the sentence for a known one", () => {
    const newer = issue({ code: "A_CODE_OF_A_NEWER_API" as AppTemplateIssue["code"], path: "services", message: "A newer message." });
    expect(appIssueText(itMsgs.admin.appTemplates, issue({ message: API_MESSAGE }))).not.toContain(API_MESSAGE);
    expect(appIssueText(itMsgs.admin.appTemplates, newer)).toBe("services · A_CODE_OF_A_NEWER_API · A newer message.");
    expect(appIssueText(t, newer)).toBe("services · A_CODE_OF_A_NEWER_API · A newer message.");
  });

  it("looks a code up as an own name: an inherited name says the message too", () => {
    expect(appIssueText(itMsgs.admin.appTemplates, issue({ message: API_MESSAGE }))).toContain(DIGEST_IT);
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const odd = issue({ code: code as AppTemplateIssue["code"], message: "odd message" });
      expect(appIssueText(itMsgs.admin.appTemplates, odd)).toBe(`${code} · odd message`);
    }
  });

  it("fills a limit from the contracts' limits, in the sentence of either language", () => {
    const name = issue({ code: "HEADER_NAME_INVALID", path: "x-hp-stack.name", message: "The name is not valid." });
    for (const m of [itMsgs, en]) {
      const text = appIssueText(m.admin.appTemplates, name);
      expect(text).toContain(String(APP_TEMPLATE_LIMITS.stackName));
      expect(text).not.toMatch(/[{}]/);
    }
  });

  it("marks the gutter with the console's sentence, and with the message for an unknown code", () => {
    const newer = issue({ line: 9, code: "A_CODE_OF_A_NEWER_API" as AppTemplateIssue["code"], message: "A newer message." });
    expect(appIssueMarkers(itMsgs.admin.appTemplates, [known, issue({ path: "services" }), newer])).toEqual([
      { line: 3, message: `IMAGE_DIGEST_REQUIRED: ${DIGEST_IT}` },
      { line: 9, message: "A_CODE_OF_A_NEWER_API: A newer message." },
    ]);
  });

  it("shows the list of a stored version's issues in the console's language", () => {
    const out = html(itMsgs, createElement(AppIssueList, { issues: [known] }));
    expect(out).toContain(`<li>Riga 3, colonna 5 · services.web · IMAGE_DIGEST_REQUIRED · ${DIGEST_IT}</li>`);
    expect(out).not.toContain(API_MESSAGE);
  });

  describe.each([
    ["Italian", itMsgs],
    ["English", en],
  ])("the %s catalogue", (_name, m) => {
    const sentences = (m.admin.appTemplates as { issues?: Record<string, string> }).issues ?? {};

    it("has a sentence for every code the application template check can return", () => {
      expect(APP_TEMPLATE_ISSUE_CODES.filter((code) => !Object.hasOwn(sentences, code))).toEqual([]);
    });

    it("has no sentence for a code the check cannot return, and none is empty", () => {
      const known = new Set<string>(APP_TEMPLATE_ISSUE_CODES);
      expect(Object.keys(sentences).filter((code) => !known.has(code))).toEqual([]);
      expect(Object.entries(sentences).filter(([, sentence]) => sentence.trim() === "")).toEqual([]);
    });
  });
});

describe("appParameterDefaultText", () => {
  type Parameter = AppTemplateValidationDto["parameters"][number];
  const secret = (over: object = {}) => ({ key: "db_password", label: "Database password", type: "secret", required: true, customer: true, ...over }) as Parameter;

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("a value parameter shows its default as text (%s)", (_l, m) => {
    const e = m.admin.appTemplates.editor;
    expect(appParameterDefaultText(e, { key: "title", label: "Title", type: "string", default: "Notes", customer: true })).toBe("Notes");
    expect(appParameterDefaultText(e, { key: "debug", label: "Debug", type: "boolean", default: false, customer: false })).toBe("false");
    expect(appParameterDefaultText(e, { key: "workers", label: "Workers", type: "integer", default: 4, customer: true } as Parameter)).toBe("4");
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("a secret never shows a value: it says who sets it, and how the platform makes a generated one (%s)", (_l, m) => {
    const e = m.admin.appTemplates.editor;
    // HCP-STACK/v1 has no `generate`; in v2 null means the customer sets it.
    expect(appParameterDefaultText(e, secret())).toBe(e.secretNoDefault);
    expect(appParameterDefaultText(e, secret({ generate: null }))).toBe(e.secretNoDefault);
    const generated = appParameterDefaultText(e, secret({ customer: false, generate: { kind: "hex", length: 64 } }));
    expect(generated).toBe(format(e.secretGenerated, { kind: "hex", length: 64 }));
    expect(generated).toContain("hex");
    expect(generated).toContain("64");
    expect(generated).not.toMatch(/[{}]/);
  });
});

describe("canSaveAppTemplate", () => {
  const ok = { source: SOURCE, syntaxOk: true, busy: false, archived: false, slug: null };

  it("allows a version save of a non-blank, parsing source while idle", () => {
    expect(canSaveAppTemplate(ok)).toBe(true);
  });

  it("refuses a blank source, a syntax error, a busy editor and an archived template", () => {
    expect(canSaveAppTemplate({ ...ok, source: "" })).toBe(false);
    expect(canSaveAppTemplate({ ...ok, source: " \n  " })).toBe(false);
    expect(canSaveAppTemplate({ ...ok, syntaxOk: false })).toBe(false);
    expect(canSaveAppTemplate({ ...ok, busy: true })).toBe(false);
    expect(canSaveAppTemplate({ ...ok, archived: true })).toBe(false);
  });

  it("create needs a valid slug", () => {
    for (const slug of ["", "A", "-x", "a", "a b", "n".repeat(49)]) expect(canSaveAppTemplate({ ...ok, slug }), slug).toBe(false);
    for (const slug of ["ab", "notes", "my-app-2", "n".repeat(48)]) expect(canSaveAppTemplate({ ...ok, slug }), slug).toBe(true);
  });

  it("create refuses the slug of a built-in template, as the server does (issue #350)", () => {
    for (const slug of ["valkey", "mariadb", "postgresql", "http-cache", "worker-storage", "wordpress-mariadb"]) {
      expect(canSaveAppTemplate({ ...ok, slug }), slug).toBe(false);
    }
    expect(canSaveAppTemplate({ ...ok, slug: "valkey-two" })).toBe(true);
  });
});

// ---------------------------------------------------------------- the editor, with stand-in hooks

// Calls a client component once with stand-in hooks; `over` forces the value of a state slot (by call order).
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages = en, over: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in over ? over[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: () => {},
    useContext: () => ctx,
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const click = (tree: ReactNode, label: string) => {
  const button = els(tree).find((e) => typeof e.props.onClick === "function" && textOf(e) === label);
  if (!button) throw new Error(`no button ${label}`);
  return (button.props.onClick as () => Promise<void>)();
};

const editor = (target: AppEditorTarget = VERSION, over: Record<number, unknown> = {}, m: Messages = en) =>
  callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target }, m, over);

type Answer = { status: number; body: unknown };
const fetchMock = vi.fn();
/** Answers the validate route with `validation` and the save route with the next of `saves`. */
function answer(validation: AppTemplateValidationDto, saves: Answer[] = []) {
  fetchMock.mockImplementation(async (url: string) => {
    const a = url === "/api/admin/app-templates/validate" ? { status: 200, body: { data: validation } } : saves.shift()!;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  });
}
const sent = (url: string) =>
  fetchMock.mock.calls
    .filter((c) => c[0] === url)
    .map((c) => {
      const init = c[1] as RequestInit;
      return { method: init.method, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
    });
const VERSIONS_URL = "/api/admin/app-templates/atpl_notes/versions";
const created = (isNew: boolean) => ({
  status: 201,
  body: { data: { template: { id: "atpl_notes" }, versionId: "atv_notes_3", versionNumber: 3, created: isNew } },
});
const refusal = (status: number, code: string, reason?: string) => ({
  status,
  body: { error: { code, message: "x", details: reason ? [{ field: "slug", reason }] : [] } },
});

describe("AppTemplateEditor", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("create: slug field with its hint and limit, the code editor with its hint and status, no 'make default'", () => {
    const out = html(en, editor(CREATE).tree);
    expect(out).toMatch(/<label[^>]*for="app-template-slug"/);
    expect(out).toMatch(/id="app-template-slug"[^>]*maxLength="48"/);
    expect(out).toContain(t.editor.slugHint);
    expect(out).toMatch(/<label[^>]*for="app-template-source"/);
    expect(out).toContain('id="app-template-source"');
    expect(out).toContain('aria-describedby="app-template-source-hint app-template-source-status"');
    expect(out).toContain(format(t.editor.sourceHint, { sourceKiB: APP_TEMPLATE_LIMITS.sourceBytes / 1024 }));
    expect(out).toMatch(/id="app-template-source-status" role="status"[^>]*>Syntax OK\./);
    expect(out).not.toContain(t.editor.makeDefault);
    expect(out).toMatch(disabledButton(t.editor.saveCreate));
  });

  it("create: a malformed slug is aria-invalid, a valid one enables the save", () => {
    expect(html(en, editor(CREATE, { 5: "A" }).tree)).toMatch(/id="app-template-slug"[^>]*aria-invalid="true"/);
    // The rule is the help; a malformed slug shows it as the error, in its place and in the error colour.
    const bad = html(en, editor(CREATE, { 5: "A" }).tree);
    expect(bad).toMatch(new RegExp(`id="app-template-slug-error" class="[^"]*text-down[^"]*">${t.editor.slugHint}<`));
    expect(bad).not.toContain('id="app-template-slug-hint"');
    expect(bad.split(t.editor.slugHint)).toHaveLength(2);
    const good = html(en, editor(CREATE, { 5: "notes" }).tree);
    expect(good).toMatch(new RegExp(`id="app-template-slug-hint" class="[^"]*text-muted[^"]*">${t.editor.slugHint}<`));
    expect(good).toMatch(/id="app-template-slug"[^>]*aria-describedby="app-template-slug-hint"/);
    expect(good).not.toContain('id="app-template-slug-error"');
    const out = html(en, editor(CREATE, { 5: "notes" }).tree);
    expect(out).not.toContain('aria-invalid="true"');
    expect(out).not.toMatch(disabledButton(t.editor.saveCreate));
  });

  it("create: the slug of a built-in says it is taken before any request, and keeps the save off", () => {
    const out = html(en, editor(CREATE, { 5: "valkey" }).tree);
    expect(out).toMatch(/id="app-template-slug"[^>]*aria-invalid="true"/);
    // The error takes the place of the help: the field points at it alone, and it is announced.
    expect(out).toMatch(/id="app-template-slug"[^>]*aria-describedby="app-template-slug-error"/);
    expect(out).toMatch(new RegExp(`id="app-template-slug-error"[^>]*><span role="alert">${t.reasons.slug_taken}</span><`));
    expect(out).not.toContain('id="app-template-slug-hint"');
    expect(out).toMatch(disabledButton(t.editor.saveCreate));
  });

  it("version: no slug, 'make default' ticked, the save says new version", () => {
    const out = html(en, editor().tree);
    expect(out).not.toContain('id="app-template-slug"');
    expect(out).toMatch(/<input type="checkbox"[^>]*id="app-template-make-default"[^>]*checked=""/);
    expect(out).toMatch(/<label[^>]*for="app-template-make-default"/);
    expect(out).not.toMatch(disabledButton(t.editor.save));
  });

  it("archived: the notice instead of 'make default', a read-only editor and a disabled save", () => {
    const out = html(en, editor(ARCHIVED).tree);
    expect(out).toContain(t.editor.archived);
    expect(out).not.toContain(t.editor.makeDefault);
    expect(out).toMatch(/<textarea[^>]*readOnly=""/);
    expect(out).toMatch(disabledButton(t.editor.save));
  });

  it("a syntax error shows its position, marks the gutter and disables Validate", () => {
    const out = html(en, editor(VERSION, { 0: BROKEN }).tree);
    expect(out).toMatch(/id="app-template-source-status" role="status"[^>]*>Line \d+, column \d+: /);
    expect(out).toContain("data-error-line");
    expect(out).toMatch(disabledButton(t.editor.validate));
    expect(out).toMatch(disabledButton(t.editor.save));
  });

  it("the starter source of both locales parses", () => {
    for (const m of [en, itMsgs]) {
      const out = html(m, callHooks(AppTemplateEditor, { csrfToken: "c", initialSource: m.admin.appTemplates.editor.starter, target: CREATE }, m).tree);
      expect(out).toContain(m.admin.appTemplates.editor.syntaxOk);
    }
  });

  it("Validate posts {source} with the CSRF token and keeps the answer", async () => {
    answer(INVALID);
    const { tree, sets } = editor();
    await click(tree, t.editor.validate);
    expect(sent("/api/admin/app-templates/validate")).toEqual([
      { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": "csrf" }, body: { source: SOURCE } },
    ]);
    expect(sets).toContainEqual([1, INVALID]);
  });

  it("Validate: a refusal or a network failure is a sentence, not a result", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: "NOT_SUPPORTED" } }), { status: 422 }));
    let run = editor();
    await click(run.tree, t.editor.validate);
    expect(run.sets).toContainEqual([2, t.notAvailable]);
    fetchMock.mockRejectedValue(new Error("offline"));
    run = editor();
    await click(run.tree, t.editor.validate);
    expect(run.sets).toContainEqual([2, en.errors.generic]);
    expect(run.sets.some(([k, v]) => k === 1 && v !== null)).toBe(false);
  });

  it("an invalid answer lists every issue in a role=alert, and marks the located ones in the gutter", () => {
    const out = html(en, editor(VERSION, { 1: INVALID }).tree);
    expect(out).toMatch(/role="alert"[^>]*>[\s\S]*The template has errors:/);
    // The console's sentence of each code, not the API's English message.
    expect(out).toContain(`<li>Line 3, column 5 · services.web · IMAGE_DIGEST_REQUIRED · ${t.issues.IMAGE_DIGEST_REQUIRED}</li>`);
    expect(out).toContain(`<li>SPEC_INTERNAL · ${t.issues.SPEC_INTERNAL}</li>`);
    expect(out).not.toContain("no position");
    expect(out).toContain('data-error-line="3"');
    expect(out).not.toContain("<pre");
  });

  it("a valid answer shows the parameters (no secret value) and the preview as one string child", () => {
    const { tree } = editor(VERSION, { 1: VALID });
    const pres = els(tree).filter((e) => e.type === "pre");
    expect(pres).toHaveLength(1);
    expect(pres[0]!.props.children).toBe(JSON.stringify(PREVIEW, null, 2));
    const out = html(en, tree);
    expect(out).toMatch(/role="status"[^>]*>[\s\S]*The template is valid\./);
    expect(out).toContain(t.editor.previewHint);
    expect(out).toContain(">title<");
    expect(out).toContain(">Notes<");
    expect(out).toContain(t.editor.secretNoDefault);
    expect(out).toContain(t.editor.customerYes);
  });

  it("a generated secret says how the platform makes it and that the customer does not set it", () => {
    const generated: AppTemplateValidationDto = {
      ...VALID,
      parameters: [{ key: "db_password", label: "Database password", type: "secret", required: true, customer: false, generate: { kind: "password", length: 32 } }],
    };
    const out = html(en, editor(VERSION, { 1: generated }).tree);
    expect(out).toContain(format(t.editor.secretGenerated, { kind: "password", length: 32 }));
    expect(out).toContain(t.editor.customerNo);
    expect(out).not.toContain(t.editor.secretNoDefault);
  });

  it("initialResult is the verdict the page opens with: no Validate click, no request", () => {
    const seeded = callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target: CREATE, initialResult: VALID });
    expect(seeded.sets).toEqual([]);
    const out = html(en, seeded.tree);
    expect(out).toMatch(/role="status"[^>]*>[\s\S]*The template is valid\./);
    expect(out).toContain(">title<");
    expect(fetchMock).not.toHaveBeenCalled();
    // An invalid verdict opens on its issues; without the prop, or with null, the editor opens with no verdict.
    const refused = html(en, callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target: CREATE, initialResult: INVALID }).tree);
    expect(refused).toContain(appIssueText(t, INVALID.issues[0]!));
    for (const props of [{}, { initialResult: null }]) {
      const blank = html(en, callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target: CREATE, ...props }).tree);
      expect(blank).not.toContain("The template is valid.");
      expect(blank).not.toContain('role="alert"');
    }
  });

  it("an edit drops the result and the error", () => {
    const { tree, sets } = editor(VERSION, { 1: VALID });
    const code = els(tree).find((e) => e.props.id === "app-template-source")!;
    (code.props.onChange as (v: string) => void)("services: {}\n");
    expect(sets).toEqual(expect.arrayContaining([[0, "services: {}\n"], [1, null], [2, null]]));
  });

  it("create: validates, sends {slug, source} with a key and opens the new template", async () => {
    answer(VALID, [{ status: 201, body: { data: { id: "atpl_x" } } }]);
    await click(editor(CREATE, { 5: "notes" }).tree, t.editor.saveCreate);
    const [post] = sent("/api/admin/app-templates");
    expect(post!.body).toEqual({ slug: "notes", source: SOURCE });
    expect(post!.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(post!.headers["X-CSRF-Token"]).toBe("csrf");
    expect(router.push).toHaveBeenCalledWith("/admin/templates/apps/atpl_x");
  });

  it("create: an invalid source is not sent", async () => {
    answer(INVALID);
    const { tree, sets } = editor(CREATE, { 5: "notes" });
    await click(tree, t.editor.saveCreate);
    expect(sent("/api/admin/app-templates")).toEqual([]);
    expect(sets).toContainEqual([1, INVALID]);
  });

  describe("a save the parent holds back (saveBlockedReason, #49)", () => {
    const WHY = "Write a label the customer can read.";
    const holdBack = vi.fn((parameters: AppTemplateValidationDto["parameters"]) => (parameters.some((p) => p.key === "title") ? WHY : null));
    const withReason = (over: Record<number, unknown> = {}) =>
      callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target: CREATE, saveBlockedReason: holdBack }, en, { 5: "notes", ...over });
    beforeEach(() => {
      holdBack.mockClear();
    });

    it("a valid verdict the parent holds back says why and turns the create button off", () => {
      const out = html(en, withReason({ 1: VALID }).tree);
      expect(holdBack).toHaveBeenCalledWith(VALID.parameters);
      expect(out).toMatch(disabledButton(t.editor.saveCreate));
      expect(out).toMatch(new RegExp(`role="status"[^>]*><div[^>]*>${WHY}`));
    });

    it("a verdict the parent lets through, no verdict and an invalid one leave the button as it was, and ask nothing", () => {
      const open = { ...VALID, parameters: [VALID.parameters[1]!] };
      expect(html(en, withReason({ 1: open }).tree)).not.toMatch(disabledButton(t.editor.saveCreate));
      expect(html(en, withReason({ 1: open }).tree)).not.toContain(WHY);
      holdBack.mockClear();
      for (const result of [null, INVALID]) {
        const out = html(en, withReason({ 1: result }).tree);
        expect(out).not.toMatch(disabledButton(t.editor.saveCreate));
        expect(out).not.toContain(WHY);
      }
      expect(holdBack).not.toHaveBeenCalled();
    });

    it("an edit drops the verdict, so the button is on until the next check; that check decides, and a verdict held back is not saved", async () => {
      answer(VALID, [{ status: 201, body: { data: { id: "atpl_x" } } }]);
      const { tree, sets } = withReason();
      expect(html(en, tree)).not.toMatch(disabledButton(t.editor.saveCreate));
      await click(tree, t.editor.saveCreate);
      expect(sent("/api/admin/app-templates")).toEqual([]);
      expect(router.push).not.toHaveBeenCalled();
      expect(sets).toContainEqual([1, VALID]);
      expect(sets.at(-1)).toEqual([3, null]);
    });

    it("a verdict the parent lets through is saved as usual", async () => {
      const open = { ...VALID, parameters: [VALID.parameters[1]!] };
      answer(open, [{ status: 201, body: { data: { id: "atpl_x" } } }]);
      await click(withReason().tree, t.editor.saveCreate);
      expect(sent("/api/admin/app-templates")).toHaveLength(1);
      expect(router.push).toHaveBeenCalledWith("/admin/templates/apps/atpl_x");
    });
  });

  it("create: slug_taken is an error on the slug field; after a lost reply it says the save may have succeeded", async () => {
    answer(VALID, [refusal(409, "ALREADY_EXISTS", "slug_taken")]);
    let run = editor(CREATE, { 5: "notes" });
    await click(run.tree, t.editor.saveCreate);
    expect(run.sets).toContainEqual([2, t.reasons.slug_taken]);
    expect(router.push).not.toHaveBeenCalled();
    const out = html(en, editor(CREATE, { 2: t.reasons.slug_taken, 5: "notes" }).tree);
    expect(out).toMatch(/id="app-template-slug"[^>]*aria-invalid="true"/);
    // The error takes the place of the help: the field points at it alone, and it is announced.
    expect(out).toMatch(/id="app-template-slug"[^>]*aria-describedby="app-template-slug-error"/);
    expect(out).toMatch(new RegExp(`id="app-template-slug-error"[^>]*><span role="alert">${t.reasons.slug_taken}</span><`));
    expect(out).not.toContain('id="app-template-slug-hint"');
    expect(out.split(t.reasons.slug_taken)).toHaveLength(2);

    answer(VALID, [refusal(503, "SERVICE_UNAVAILABLE"), refusal(409, "ALREADY_EXISTS", "slug_taken")]);
    run = editor(CREATE, { 5: "notes" });
    await click(run.tree, t.editor.saveCreate);
    await click(run.tree, t.editor.saveCreate);
    expect(run.sets).toContainEqual([2, t.editor.createRetried]);
  });

  it("version: sends {source, makeDefault}, then opens the template and refreshes", async () => {
    answer(VALID, [created(true)]);
    await click(editor(VERSION, { 4: false }).tree, t.editor.save);
    expect(sent(VERSIONS_URL).map((s) => s.body)).toEqual([{ source: SOURCE, makeDefault: false }]);
    expect(router.push).toHaveBeenCalledWith("/admin/templates/apps/atpl_notes");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("version: created:false is the 'unchanged' notice and the page stays", async () => {
    answer(VALID, [created(false)]);
    const { tree, sets } = editor();
    await click(tree, t.editor.save);
    expect(sets).toContainEqual([6, true]);
    expect(router.push).not.toHaveBeenCalled();
    expect(html(en, editor(VERSION, { 6: true }).tree)).toMatch(new RegExp(`role="status"[^>]*>[\\s\\S]*${t.editor.unchanged}`));
  });

  it("version: the same key on a retry after a 5xx, a new key after a 4xx", async () => {
    answer(VALID, [refusal(503, "SERVICE_UNAVAILABLE"), refusal(409, "CONFLICT", "template_archived"), created(true)]);
    const { tree, sets } = editor();
    for (let i = 0; i < 3; i++) await click(tree, t.editor.save);
    const keys = sent(VERSIONS_URL).map((s) => s.headers["Idempotency-Key"]);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(sets).toContainEqual([2, t.reasons.template_archived]);
  });

  it("version: a VALIDATION_ERROR asks the server again, so the located issues show", async () => {
    answer(VALID, [refusal(400, "VALIDATION_ERROR")]);
    const { tree } = editor();
    await click(tree, t.editor.save);
    expect(sent("/api/admin/app-templates/validate")).toHaveLength(2);
  });

  it("speaks Italian", () => {
    const out = html(itMsgs, editor(CREATE, {}, itMsgs).tree);
    expect(out).toContain(itMsgs.admin.appTemplates.editor.saveCreate);
    expect(out).toContain(itMsgs.admin.appTemplates.editor.syntaxOk);
    expect(out).toContain(itMsgs.admin.appTemplates.editor.slugHint);
  });

  it("the editor files inject no markup and keep nothing in browser storage", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = path.resolve(__dirname, "../src");
    for (const f of [
      "components/admin/app-template-editor.tsx",
      "app/admin/templates/apps/new/page.tsx",
      "app/admin/templates/apps/[templateId]/edit/page.tsx",
    ]) {
      const text = fs.readFileSync(path.join(src, f), "utf8");
      expect(text, f).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML/);
      expect(text, f).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    }
  });
});

// ---------------------------------------------------------------- an edited source is not dropped without asking

const EDITED = `${SOURCE}# edited\n`;

// Like callHooks, but keeps the effects: `mount()` runs them as the browser would after the render and `unmount()` runs their cleanups.
function withEffects<P>(C: (p: P) => ReactNode, props: P, m: Messages = en, over: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const effects: Array<() => void | (() => void)> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in over ? over[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: (fn: () => void | (() => void)) => void effects.push(fn),
    useContext: () => ctx,
  };
  let tree: ReactNode;
  try {
    tree = C(props);
  } finally {
    internals.H = prev;
  }
  const cleanups: Array<() => void> = [];
  return {
    tree,
    sets,
    mount: () => {
      for (const fn of effects) {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
    },
    unmount: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

// The page's `window` and `document`, as far as the editor reaches them.
function browser() {
  const win = {
    location: { origin: "https://panel.example", href: "https://panel.example/admin/templates/apps/new" },
    confirm: vi.fn((_message: string) => true),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const doc = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  return { win, doc };
}
const listener = (target: { addEventListener: { mock: { calls: unknown[][] } } }, type: string) =>
  target.addEventListener.mock.calls.find((c) => c[0] === type)?.[1] as ((e: unknown) => void) | undefined;
const linkClick = (href = "/admin/templates") => ({
  defaultPrevented: false,
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  target: { closest: () => ({ hasAttribute: () => false, getAttribute: (name: string) => (name === "href" ? href : null) }) },
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});
const unloadEvent = () => ({ preventDefault: vi.fn(), returnValue: undefined as unknown });

describe("AppTemplateEditor: the form page layout (DESIGN.md, \"Form page\")", () => {
  const out = (target: AppEditorTarget = VERSION, over: Record<number, unknown> = {}, m: Messages = en) => html(m, editor(target, over, m).tree);

  it("is one column at the form width, with the sections 24 px apart", () => {
    expect(out()).toMatch(/^<div class="max-w-3xl space-y-6">/);
  });

  it("puts the help and the status under the code editor, in the caption size, and the error colour only for a problem", () => {
    const ok = out();
    expect(ok.indexOf("<textarea")).toBeLessThan(ok.indexOf('id="app-template-source-hint"'));
    expect(ok.indexOf('id="app-template-source-hint"')).toBeLessThan(ok.indexOf('id="app-template-source-status"'));
    expect(ok).toMatch(/id="app-template-source-hint" class="mt-1.5 text-caption text-muted"/);
    expect(ok).toMatch(/id="app-template-source-status" role="status" class="mt-1.5 text-caption text-muted"/);
    expect(ok).toMatch(/<label class="[^"]*mb-1.5[^"]*" for="app-template-source"/);
    const broken = out(VERSION, { 0: BROKEN });
    expect(broken).toMatch(/id="app-template-source-status" role="status" class="mt-1.5 text-caption text-down"/);
  });

  it("ends with Validate, then the primary Save, and neither carries an icon", () => {
    const form = out();
    const validate = form.indexOf(`>${t.editor.validate}</button>`);
    const save = form.indexOf(`>${t.editor.save}</button>`);
    expect(validate).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(validate);
    expect(form).not.toMatch(new RegExp(`<svg[^>]*>(?:(?!</button>).)*</svg>${t.editor.validate}`));
    expect(form).not.toMatch(new RegExp(`<svg[^>]*>(?:(?!</button>).)*</svg>${t.editor.save}<`));
  });

  it("shows a valid verdict as an ok alert and one Panel each for the parameters and the preview, the table in the first", () => {
    const form = out(VERSION, { 1: VALID });
    expect(form).toMatch(new RegExp(`role="status" class="[^"]*border-ok/30[^"]*"[^>]*>(?:<[^>]+>)*${t.editor.valid}`));
    expect(form).toMatch(new RegExp(`<h2[^>]*>${t.editor.parameters}</h2>`));
    expect(form).toMatch(new RegExp(`<h2[^>]*>${t.editor.preview}</h2>`));
    expect(form).not.toContain("<h3");
    expect(form.indexOf(t.editor.parameters)).toBeLessThan(form.indexOf("<table"));
    expect(form.indexOf("<table")).toBeLessThan(form.indexOf(t.editor.preview));
    expect(form).toContain(t.editor.previewHint);
  });

  it("keeps the parameter table to its key and the customer's choice on a phone", () => {
    const form = out(VERSION, { 1: VALID });
    const head = (label: string) => form.match(new RegExp(`<th [^>]*class="([^"]*)"[^>]*>${label}</th>`))?.[1] ?? "";
    expect(head(t.editor.paramKey)).not.toContain("hidden");
    expect(head(t.editor.paramCustomer)).not.toContain("hidden");
    expect(head(t.editor.paramLabel)).toContain("hidden sm:table-cell");
    expect(head(t.editor.paramType)).toContain("hidden sm:table-cell");
    expect(head(t.editor.paramDefault)).toContain("hidden md:table-cell");
  });

  it("shows an invalid verdict as a down alert with the issues, never as a heading", () => {
    const form = out(VERSION, { 1: INVALID });
    expect(form).toMatch(new RegExp(`role="alert" class="[^"]*border-down/30[^"]*"[^>]*>(?:<[^>]+>)*${t.editor.invalid}`));
    expect(form).not.toContain("<h3");
  });
});

describe("AppTemplateEditor: an edited source is not dropped without asking", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    router.push.mockReset();
    router.refresh.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const open = (props: { target?: AppEditorTarget; onDirtyChange?: (dirty: boolean) => void } = {}, over: Record<number, unknown> = {}) =>
    withEffects(AppTemplateEditor, { csrfToken: "csrf", initialSource: SOURCE, target: VERSION, ...props }, en, over);

  it("a source as it was opened is clean: the parent hears false and nothing listens", () => {
    const { win, doc } = browser();
    const onDirtyChange = vi.fn();
    open({ onDirtyChange }).mount();
    expect(onDirtyChange.mock.calls).toEqual([[false]]);
    expect(win.addEventListener).not.toHaveBeenCalled();
    expect(doc.addEventListener).not.toHaveBeenCalled();
  });

  it("an edited source is dirty: the parent hears true, closing the page warns and an in-app link asks first", () => {
    const { win, doc } = browser();
    const onDirtyChange = vi.fn();
    open({ onDirtyChange }, { 0: EDITED }).mount();
    expect(onDirtyChange.mock.calls).toEqual([[true]]);

    const unload = unloadEvent();
    listener(win, "beforeunload")!(unload);
    expect(unload.preventDefault).toHaveBeenCalledTimes(1);
    expect(unload.returnValue).toBe(t.editor.discard);

    expect(doc.addEventListener).toHaveBeenCalledWith("click", expect.any(Function), true);
    win.confirm.mockReturnValue(false);
    const declined = linkClick();
    listener(doc, "click")!(declined);
    expect(win.confirm).toHaveBeenCalledWith(t.editor.discard);
    expect(declined.preventDefault).toHaveBeenCalledTimes(1);
    expect(declined.stopPropagation).toHaveBeenCalledTimes(1);

    win.confirm.mockReturnValue(true);
    const accepted = linkClick();
    listener(doc, "click")!(accepted);
    expect(accepted.preventDefault).not.toHaveBeenCalled();
  });

  it("a link to this page with another query asks too; only the page's own anchor does not", () => {
    const { win, doc } = browser();
    open({}, { 0: EDITED }).mount();
    win.confirm.mockReturnValue(false);
    const other = linkClick("/admin/templates/apps/new?version=atv_other_1");
    listener(doc, "click")!(other);
    expect(other.preventDefault).toHaveBeenCalledTimes(1);
    const anchor = linkClick("/admin/templates/apps/new#source");
    listener(doc, "click")!(anchor);
    expect(anchor.preventDefault).not.toHaveBeenCalled();
  });

  it("both listeners are removed, and the parent hears false, when the editor goes", () => {
    const { win, doc } = browser();
    const onDirtyChange = vi.fn();
    const run = open({ onDirtyChange }, { 0: EDITED });
    run.mount();
    const unload = listener(win, "beforeunload")!;
    const click = listener(doc, "click")!;
    run.unmount();
    expect(win.removeEventListener).toHaveBeenCalledWith("beforeunload", unload);
    expect(doc.removeEventListener).toHaveBeenCalledWith("click", click, true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("without onDirtyChange the editor still guards the page", () => {
    const { win, doc } = browser();
    open({}, { 0: EDITED }).mount();
    expect(listener(win, "beforeunload")).toBeTypeOf("function");
    expect(listener(doc, "click")).toBeTypeOf("function");
  });

  it.each([
    ["create", CREATE, { 0: EDITED, 5: "notes" }, { status: 201, body: { data: { id: "atpl_x" } } }, "/admin/templates/apps/atpl_x"],
    ["version", VERSION, { 0: EDITED }, created(true), "/admin/templates/apps/atpl_notes"],
  ] as const)("%s: a save that succeeds never asks, and the flag is cleared before the page changes", async (_name, target, over, saved, to) => {
    const { win, doc } = browser();
    answer(VALID, [saved]);
    const onDirtyChange = vi.fn();
    const run = open({ target, onDirtyChange }, over);
    run.mount();
    await click(run.tree, target.kind === "create" ? t.editor.saveCreate : t.editor.save);
    expect(router.push).toHaveBeenCalledWith(to);
    expect(onDirtyChange.mock.calls).toEqual([[true], [false]]);
    expect(onDirtyChange.mock.invocationCallOrder[1]).toBeLessThan(router.push.mock.invocationCallOrder[0]!);
    // Whatever the page does next, the listeners left in place stay quiet.
    const unload = unloadEvent();
    listener(win, "beforeunload")!(unload);
    expect(unload.preventDefault).not.toHaveBeenCalled();
    listener(doc, "click")!(linkClick());
    expect(win.confirm).not.toHaveBeenCalled();
  });

  it("a save that stays on the page keeps asking (nothing new was stored)", async () => {
    const { win, doc } = browser();
    answer(VALID, [created(false)]);
    const onDirtyChange = vi.fn();
    const run = open({ onDirtyChange }, { 0: EDITED });
    run.mount();
    await click(run.tree, t.editor.save);
    expect(router.push).not.toHaveBeenCalled();
    expect(onDirtyChange.mock.calls).toEqual([[true]]);
    listener(doc, "click")!(linkClick());
    expect(win.confirm).toHaveBeenCalledWith(t.editor.discard);
  });

  it.each([
    ["the server refuses it", refusal(409, "CONFLICT", "template_archived")],
    ["the server cannot be reached", refusal(503, "SERVICE_UNAVAILABLE")],
  ])("a save that fails keeps the guard: %s", async (_name, refused) => {
    const { win, doc } = browser();
    answer(VALID, [refused]);
    const onDirtyChange = vi.fn();
    const run = open({ onDirtyChange }, { 0: EDITED });
    run.mount();
    await click(run.tree, t.editor.save);
    expect(router.push).not.toHaveBeenCalled();
    // Nothing was stored: the parent is not told otherwise, no listener goes, and both guards still ask.
    expect(onDirtyChange.mock.calls).toEqual([[true]]);
    expect(win.removeEventListener).not.toHaveBeenCalled();
    expect(doc.removeEventListener).not.toHaveBeenCalled();
    const unload = unloadEvent();
    listener(win, "beforeunload")!(unload);
    expect(unload.preventDefault).toHaveBeenCalledTimes(1);
    win.confirm.mockReturnValue(false);
    const link = linkClick();
    listener(doc, "click")!(link);
    expect(win.confirm).toHaveBeenCalledWith(t.editor.discard);
    expect(link.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("typed, then typed back to the opened source, is clean: both listeners are removed and the parent hears false", () => {
    const { win, doc } = browser();
    const onDirtyChange = vi.fn();
    const typed = open({ onDirtyChange }, { 0: EDITED });
    typed.mount();
    const unload = listener(win, "beforeunload")!;
    const guard = listener(doc, "click")!;
    // Typing the source back sets it and renders again: React cleans up the effects of the dirty render, then runs the clean one.
    (els(typed.tree).find((e) => e.props.id === "app-template-source")!.props.onChange as (v: string) => void)(SOURCE);
    expect(typed.sets).toContainEqual([0, SOURCE]);
    typed.unmount();
    open({ onDirtyChange }, { 0: SOURCE }).mount();
    expect(win.removeEventListener).toHaveBeenCalledWith("beforeunload", unload);
    expect(doc.removeEventListener).toHaveBeenCalledWith("click", guard, true);
    expect(win.addEventListener).toHaveBeenCalledTimes(1);
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

// ---------------------------------------------------------------- pages

describe("application template editor pages", () => {
  const version = (id: string, n: number, over: Partial<AdminAppTemplateVersionDto> = {}): AdminAppTemplateVersionDto =>
    ({
      id,
      templateId: "atpl_notes",
      versionNumber: n,
      specHash: "a".repeat(64),
      createdAt: NOW,
      source: `# notes v${n}\nservices: {}\n`,
      valid: true,
      issues: [],
      parameters: [],
      preview: null,
      ...over,
    }) as AdminAppTemplateVersionDto;
  const detail = (over: Partial<AdminAppTemplateDetailDto> = {}): AdminAppTemplateDetailDto =>
    ({
      id: "atpl_notes",
      slug: "notes",
      name: "Notes",
      category: "productivity",
      description: null,
      builtIn: false,
      enabled: true,
      archivedAt: null,
      state: "published",
      defaultVersionId: "atv_notes_2",
      defaultVersionNumber: 2,
      installations: 1,
      componentCount: 1,
      hasIngress: true,
      hasVolumes: false,
      updatedAt: NOW,
      createdAt: NOW,
      versions: [
        { id: "atv_notes_2", versionNumber: 2, specHash: "a".repeat(64), createdAt: NOW, installations: 1 },
        { id: "atv_notes_1", versionNumber: 1, specHash: "b".repeat(64), createdAt: NOW, installations: 0 },
      ],
      ...over,
    }) as AdminAppTemplateDetailDto;
  const envelope = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const failed = (status: number, code?: string) => ({ ok: false, status, data: null, error: code ? { error: { code } } : null });
  const route = (over: Record<string, unknown> = {}) => {
    const table: Record<string, unknown> = {
      "v1/me": envelope({ platformCapabilities: { applicationTemplatesAvailable: true } }),
      "v1/admin/app-templates/atpl_notes": envelope(detail()),
      "v1/admin/app-templates/atpl_notes/versions/atv_notes_2": envelope(version("atv_notes_2", 2)),
      "v1/admin/app-templates/atpl_notes/versions/atv_notes_1": envelope(version("atv_notes_1", 1)),
      ...over,
    };
    fetchUpstream.mockImplementation(async (path: string) => table[path] ?? failed(404));
  };
  const paths = () => fetchUpstream.mock.calls.map((c) => c[0]);
  const render = async (node: Promise<ReactElement>, m: Messages = en) => html(m, await node);
  const editPage = (query: { version?: string | string[] } = {}, templateId = "atpl_notes") =>
    EditAppTemplatePage({ params: Promise.resolve({ templateId }), searchParams: Promise.resolve(query) });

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
    await expect(NewAppTemplatePage()).rejects.toThrow("REDIRECT:/login");
    await expect(editPage()).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("new: the create editor seeded with the starter, after the capability read alone", async () => {
    const out = await render(NewAppTemplatePage());
    expect(paths()).toEqual(["v1/me"]);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${t.create}</h1>`));
    // A form page is a title and a subtitle: one sentence on what creating does, between the title and the form.
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(t.editor.newSubtitle));
    expect(out.indexOf(t.editor.newSubtitle)).toBeLessThan(out.indexOf('id="app-template-slug"'));
    for (const m of [en, itMsgs]) expect(m.admin.appTemplates.editor.newSubtitle.match(/[.!?]/g)).toHaveLength(1);
    // The page is the form's header and the form: no back link (the sidebar and the browser go back).
    expect(out).not.toContain(t.back);
    expect(out).toContain('id="app-template-slug"');
    expect(out).toContain("# HCP-STACK/v1");
    expect(out).toContain(t.editor.syntaxOk);
  });

  it("edit: loads the template and its default version, and seeds that source", async () => {
    const out = await render(editPage());
    expect(paths()).toEqual(["v1/me", "v1/admin/app-templates/atpl_notes", "v1/admin/app-templates/atpl_notes/versions/atv_notes_2"]);
    // The header is the site template's edit form: the title says saving makes a new version, the subtitle names the base.
    expect(out).toMatch(new RegExp(`<h1[^>]*>${format(en.admin.templates.editor.versionTitle, { name: "Notes" })}</h1>`));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(format(en.admin.templates.editor.baseVersion, { version: 2 })));
    expect(out.indexOf(format(en.admin.templates.editor.baseVersion, { version: 2 }))).toBeLessThan(out.indexOf("# notes v2"));
    expect(out).not.toContain(t.back);
    expect(out).toContain("# notes v2");
    expect(out).toContain(t.editor.makeDefault);
    expect(out).not.toContain('id="app-template-slug"');
    expect(out).not.toContain(t.editor.storedInvalid);
  });

  it("edit?version=: seeds the source of that version", async () => {
    const out = await render(editPage({ version: "atv_notes_1" }));
    expect(paths()).toEqual(["v1/me", "v1/admin/app-templates/atpl_notes", "v1/admin/app-templates/atpl_notes/versions/atv_notes_1"]);
    expect(out).toContain("# notes v1");
    expect(out).not.toContain("# notes v2");
  });

  it("edit: without a default version it starts from the newest one", async () => {
    route({ "v1/admin/app-templates/atpl_notes": envelope(detail({ defaultVersionId: null, defaultVersionNumber: null })) });
    await render(editPage({ version: ["x", "y"] }));
    expect(paths()).toEqual(["v1/me", "v1/admin/app-templates/atpl_notes", "v1/admin/app-templates/atpl_notes/versions/atv_notes_2"]);
  });

  it("edit: a stored version that no longer passes shows the warning and its issues above the editor", async () => {
    route({
      "v1/admin/app-templates/atpl_notes/versions/atv_notes_2": envelope(
        version("atv_notes_2", 2, { valid: false, issues: [issue({ line: 3, column: 5, path: "services.web" })] }),
      ),
    });
    const out = await render(editPage());
    expect(out).toContain(t.editor.storedInvalid);
    expect(out).toContain(`<li>Line 3, column 5 · services.web · IMAGE_DIGEST_REQUIRED · ${t.issues.IMAGE_DIGEST_REQUIRED}</li>`);
    expect(out.indexOf(t.editor.storedInvalid)).toBeLessThan(out.indexOf('id="app-template-source"'));
  });

  it("edit: an archived template opens read-only", async () => {
    route({ "v1/admin/app-templates/atpl_notes": envelope(detail({ archivedAt: NOW, enabled: false, state: "archived" })) });
    const out = await render(editPage());
    expect(out).toContain(t.editor.archived);
    expect(out).toMatch(/<textarea[^>]*readOnly=""/);
  });

  it("edit: a missing template is notFound(); a failed load is the load error; the flag off is the notice", async () => {
    await expect(editPage({}, "atpl_missing")).rejects.toThrow("NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);
    notFound.mockReset();

    route({ "v1/admin/app-templates/atpl_notes": failed(500) });
    expect(await render(editPage())).toContain(en.shell.loadErrorTitle);
    route({ "v1/admin/app-templates/atpl_notes/versions/atv_notes_2": failed(404) });
    expect(await render(editPage())).toContain(en.shell.loadErrorTitle);
    expect(notFound).not.toHaveBeenCalled();

    route({ "v1/admin/app-templates/atpl_notes": failed(422, "NOT_SUPPORTED") });
    const out = await render(editPage());
    expect(out).toContain(t.notAvailable);
    expect(out).not.toContain('id="app-template-source"');
  });

  it("edit: an id that is not one path segment is notFound() without a template read", async () => {
    await expect(editPage({}, "a/b")).rejects.toThrow("NOT_FOUND");
    expect(paths()).toEqual(["v1/me"]);
  });

  it.each([
    ["flag off", envelope({ platformCapabilities: { applicationTemplatesAvailable: false } })],
    ["flag absent", envelope({ platformCapabilities: {} })],
  ])("%s: both pages show the notice instead of the editor, after the capability read alone", async (_name, me) => {
    for (const page of [() => NewAppTemplatePage(), () => editPage()]) {
      fetchUpstream.mockClear();
      route({ "v1/me": me });
      const out = await render(page());
      expect(paths()).toEqual(["v1/me"]);
      expect(out).toContain(t.notAvailable);
      expect(out).toContain('role="status"');
      expect(out).not.toContain('id="app-template-source"');
      expect(out).not.toContain("<button");
    }
  });

  it.each([
    ["a 500", failed(500)],
    ["a 502", failed(502)],
    ["a 504", failed(504)],
  ])("/v1/me failing with %s: both pages say the read failed, not that the feature is off, and show no editor (issue #345)", async (_name, me) => {
    for (const page of [() => NewAppTemplatePage(), () => editPage()]) {
      fetchUpstream.mockClear();
      route({ "v1/me": me });
      const out = await render(page());
      expect(paths()).toEqual(["v1/me"]);
      expect(out).toContain(en.shell.loadErrorTitle);
      expect(out).not.toContain(t.notAvailable);
      expect(out).not.toContain('id="app-template-source"');
      expect(out).not.toContain("<button");
    }
    expect(notFound).not.toHaveBeenCalled();
  });

  it("a feature that is off, or a read that failed, still opens with the page's own header: the title, then the sentence", async () => {
    route({ "v1/me": envelope({ platformCapabilities: { applicationTemplatesAvailable: false } }) });
    const newOff = await render(NewAppTemplatePage());
    expect(newOff).toMatch(new RegExp(`<h1[^>]*>${t.create}</h1>`));
    expect(newOff.indexOf("</h1>")).toBeLessThan(newOff.indexOf(t.notAvailable));
    expect(newOff).toMatch(new RegExp(`role="status"[^>]*>(?:<[^>]+>)*${t.notAvailable}`));
    const editOff = await render(editPage());
    expect(editOff).toMatch(new RegExp(`<h1[^>]*>${t.title}</h1>`));
    expect(editOff.indexOf("</h1>")).toBeLessThan(editOff.indexOf(t.notAvailable));

    route({ "v1/me": failed(500) });
    for (const [out, title] of [
      [await render(NewAppTemplatePage()), t.create],
      [await render(editPage()), t.title],
    ] as const) {
      expect(out).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
      expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(en.shell.loadErrorTitle));
    }
  });

  it("titles the tab by the new page's title, and by the section for the record page", async () => {
    getRequestLocale.mockResolvedValue("en");
    expect(await newMetadata()).toEqual({ title: { absolute: `${en.admin.appTemplates.create} - Studio Rossi` } });
    expect(await editMetadata()).toEqual({ title: { absolute: `${en.admin.appTemplates.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await newMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.appTemplates.create} - Studio Rossi` } });
    expect(await editMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.appTemplates.title} - Studio Rossi` } });
  });

  it("both pages speak Italian", async () => {
    getRequestLocale.mockResolvedValue("it");
    expect(await render(NewAppTemplatePage(), itMsgs)).toContain(itMsgs.admin.appTemplates.create);
    expect(await render(NewAppTemplatePage(), itMsgs)).toContain(itMsgs.admin.appTemplates.editor.newSubtitle);
    const out = await render(editPage(), itMsgs);
    expect(out).toContain(itMsgs.admin.appTemplates.editor.save);
    expect(out).toContain(format(itMsgs.admin.templates.editor.versionTitle, { name: "Notes" }));
    expect(out).toContain(format(itMsgs.admin.templates.editor.baseVersion, { version: 2 }));
  });
});
