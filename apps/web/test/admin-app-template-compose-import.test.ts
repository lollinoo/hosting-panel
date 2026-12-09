import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APP_TEMPLATE_LIMITS, type AppStackPreview, type AppTemplateValidationDto, type ComposeImportDto, type ComposeImportNoteDto } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();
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
  useRouter: () => router,
  usePathname: () => "/admin/templates/apps/import",
}));

import ImportAppTemplatePage, { generateMetadata } from "@/app/admin/templates/apps/import/page";
import {
  AppTemplateComposeImport,
  ComposeParameters,
  canApplyCompose,
  canImportCompose,
  composeDraftCategory,
  composeDraftLabels,
  composeImportBody,
  composeImportRefusalText,
  composeNoteText,
  composeOverrides,
  composeParameterRows,
  composeRawLabelKeys,
  composeReportGroups,
  composeTooLarge,
} from "@/components/admin/app-template-compose-import";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";
import { NativeSelect } from "@/components/ui/native-select";

const IMPORT_URL = "/api/admin/app-templates/import-compose";
const COMPOSE = "services:\n  web:\n    image: nginx:1.27\n";
const DRAFT = "# HCP-STACK/v2\nx-hp-stack:\n  schemaVersion: 2\n  name: Notes\nservices:\n  web:\n    expose:\n      - 8080\n";
const t = en.admin.appTemplates;
const i = t.importer;
// The sentences that name the source's limit hold a placeholder, filled in from the contracts (#487).
const KIB = { sourceKiB: APP_TEMPLATE_LIMITS.sourceBytes / 1024 };

const note = (level: ComposeImportNoteDto["level"], code: string, path = "", message = "msg"): ComposeImportNoteDto => ({ level, code, path, message });
const REPORT: ComposeImportNoteDto[] = [
  note("info", "IMAGE_DIGEST_KEPT", "services.db.image", "kept"),
  note("changed", "IMAGE_PINNED", "services.web.image", "pinned"),
  note("dropped", "KEY_DROPPED", "services.web.restart", "left out"),
  note("changed", "SECRET_GENERATED", "services.db.environment.DB_PASSWORD", "generated"),
];
const PREVIEW = { components: [{ key: "web", profile: "standard" }], volumes: [], ingress: [] } as unknown as AppStackPreview;
const VALID: AppTemplateValidationDto = {
  valid: true,
  issues: [],
  parameters: [
    { key: "db_password", label: "Database password", type: "secret", required: true, customer: false, generate: { kind: "password", length: 32 } },
  ],
  preview: PREVIEW,
};
// A generated secret, a plain value and a secret the customer already types: the three kinds of row the step shows.
const PARAMETERS = [
  ...VALID.parameters,
  { key: "title", label: "TITLE", type: "string", default: "Notes", customer: true },
  { key: "root_password", label: "ROOT_PASSWORD", type: "secret", required: true, customer: true, generate: null },
] as AppTemplateValidationDto["parameters"];
const INVALID: AppTemplateValidationDto = {
  valid: false,
  issues: [{ path: "services.web.image", code: "IMAGE_DIGEST_REQUIRED", reason: "STACK_IMAGE_NOT_ALLOWED", message: "no digest" }],
  parameters: [],
  preview: null,
};
const DRAFTED: ComposeImportDto = { source: DRAFT, report: REPORT, validation: VALID };
const WITH_PARAMETERS: ComposeImportDto = { ...DRAFTED, validation: { ...VALID, parameters: PARAMETERS } };
const REFUSED: ComposeImportDto = {
  source: null,
  report: [note("changed", "IMAGE_PINNED", "services.db.image", "pinned"), note("refused", "IMAGE_UNRESOLVED", "services.web.image", "The registry does not know this image.")],
  validation: null,
};

const wrap = (m: Messages, node: ReactNode) => createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node });
const html = (m: Messages, node: ReactNode) =>
  renderToStaticMarkup(wrap(m, node)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const disabledButton = (label: string) => new RegExp(`<button[^>]*\\sdisabled=""[^>]*>(?:<svg[^>]*>.*?</svg>)?[^<]*${label}`);

// Calls the client component once with stand-in hooks; `over` forces the value of a state slot (by call order):
// 0 compose, 1 name, 2 category, 3 busy, 4 error, 5 answer.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
// `refs` forces the first value of a ref (by call order: 0 edited, 1 the labels the importer wrote, 2 the choices applied), and `made` returns them.
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages = en, over: Record<number, unknown> = {}, refs: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const made: Array<{ current: unknown }> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in over ? over[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => {
      const ref = { current: made.length in refs ? refs[made.length] : v };
      made.push(ref);
      return ref;
    },
    useEffect: () => {},
    useContext: () => ctx,
  };
  try {
    return { tree: C(props), sets, made };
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
  return (button.props.onClick as () => Promise<void> | void)();
};
const importer = (over: Record<number, unknown> = {}, m: Messages = en, refs: Record<number, unknown> = {}) =>
  callHooks(AppTemplateComposeImport, { csrfToken: "csrf" }, m, over, refs);

const fetchMock = vi.fn();
const answer = (status: number, body: unknown) =>
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const refusal = (code: string, reason?: string) => ({ error: { code, message: "x", details: reason ? [{ message: "x", reason }] : [] } });

// ---------------------------------------------------------------- pure helpers

describe("the report of an import", () => {
  it("a note reads path, code and message; a note about the whole file has no path", () => {
    expect(composeNoteText(note("changed", "IMAGE_PINNED", "services.web.image", "pinned"))).toBe("services.web.image · IMAGE_PINNED · pinned");
    expect(composeNoteText(note("info", "REPORT_TRUNCATED", "", "12 more"))).toBe("REPORT_TRUNCATED · 12 more");
  });

  it("groups by level, most serious first, each level in the importer's order, and leaves an empty level out", () => {
    const groups = composeReportGroups([...REPORT, note("refused", "IMAGE_UNRESOLVED", "services.x.image")]);
    expect(groups.map((g) => [g.level, g.notes.map((n) => n.code)])).toEqual([
      ["refused", ["IMAGE_UNRESOLVED"]],
      ["dropped", ["KEY_DROPPED"]],
      ["changed", ["IMAGE_PINNED", "SECRET_GENERATED"]],
      ["info", ["IMAGE_DIGEST_KEPT"]],
    ]);
    expect(composeReportGroups(REPORT).map((g) => g.level)).toEqual(["dropped", "changed", "info"]);
    expect(composeReportGroups([])).toEqual([]);
  });
});

describe("what can be imported", () => {
  it("the file is bounded at 64 KiB of UTF-8, like the API's contract", () => {
    expect(composeTooLarge("x".repeat(65_536))).toBe(false);
    expect(composeTooLarge("x".repeat(65_537))).toBe(true);
    expect(composeTooLarge("è".repeat(32_768))).toBe(false);
    expect(composeTooLarge("è".repeat(32_769))).toBe(true);
  });

  it("needs a non-blank file within the bound, and no request out", () => {
    expect(canImportCompose({ compose: COMPOSE, busy: false })).toBe(true);
    expect(canImportCompose({ compose: COMPOSE, busy: true })).toBe(false);
    expect(canImportCompose({ compose: "", busy: false })).toBe(false);
    expect(canImportCompose({ compose: " \n\t ", busy: false })).toBe(false);
    expect(canImportCompose({ compose: "x".repeat(65_537), busy: false })).toBe(false);
  });

  it("sends the file as pasted; a blank name and the «from the file» category are not sent", () => {
    expect(composeImportBody({ compose: COMPOSE, name: "", category: "" })).toEqual({ compose: COMPOSE });
    expect(composeImportBody({ compose: COMPOSE, name: "  \t ", category: "" })).toEqual({ compose: COMPOSE });
    expect(composeImportBody({ compose: COMPOSE, name: "  My\nnotes ", category: "productivity" })).toEqual({
      compose: COMPOSE,
      name: "My notes",
      category: "productivity",
    });
    expect(Object.keys(composeImportBody({ compose: COMPOSE, name: "", category: "" }))).toEqual(["compose"]);
  });

  it("sends the administrator's choices about the parameters only when there are some (#49)", () => {
    const parameters = [{ key: "db_password", label: "Database password", filledBy: "customer" as const }];
    expect(composeImportBody({ compose: COMPOSE, name: "", category: "", parameters })).toEqual({ compose: COMPOSE, parameters });
    expect(Object.keys(composeImportBody({ compose: COMPOSE, name: "", category: "", parameters: [] }))).toEqual(["compose"]);
    expect(Object.keys(composeImportBody({ compose: COMPOSE, name: "", category: "", parameters: undefined }))).toEqual(["compose"]);
  });
});

describe("the choices about the parameters of a draft (#49)", () => {
  const rows = composeParameterRows(PARAMETERS);

  it("a row per parameter: its label, and for a secret who fills it in (a plain parameter has no choice)", () => {
    expect(rows).toEqual([
      { key: "db_password", label: "Database password", filledBy: "platform" },
      { key: "title", label: "TITLE", filledBy: null },
      { key: "root_password", label: "ROOT_PASSWORD", filledBy: "customer" },
    ]);
    expect(composeParameterRows([])).toEqual([]);
  });

  it("the overrides carry the label (control characters become spaces, the ends are trimmed) and the choice of a secret", () => {
    expect(composeOverrides(rows)).toEqual([
      { key: "db_password", label: "Database password", filledBy: "platform" },
      { key: "title", label: "TITLE" },
      { key: "root_password", label: "ROOT_PASSWORD", filledBy: "customer" },
    ]);
    expect(composeOverrides([{ key: "title", label: "  My\ttitle \n", filledBy: null }])).toEqual([{ key: "title", label: "My title" }]);
  });

  it("Apply needs a label in every row and no request out", () => {
    expect(canApplyCompose(rows)).toBe(true);
    expect(canApplyCompose([])).toBe(false);
    expect(canApplyCompose([...rows, { key: "x", label: " \t ", filledBy: null }])).toBe(false);
    expect(canApplyCompose([{ key: "x", label: "", filledBy: "platform" }])).toBe(false);
  });

  it("the parameters whose label is still one the importer wrote, by key", () => {
    const raw = new Set(["Database password", "ROOT_PASSWORD"]);
    expect(composeRawLabelKeys(raw, PARAMETERS)).toEqual(["db_password", "root_password"]);
    expect(composeRawLabelKeys(new Set(["TITLE"]), PARAMETERS)).toEqual(["title"]);
    expect(composeRawLabelKeys(new Set(), PARAMETERS)).toEqual([]);
    expect(composeRawLabelKeys(raw, [])).toEqual([]);
  });

  it("the category of a draft is read from its source", () => {
    expect(composeDraftCategory(DRAFT.replace("name: Notes\n", 'name: Notes\n  category: "mycat"\n'))).toBe("mycat");
    expect(composeDraftCategory(DRAFT)).toBeNull();
    expect(composeDraftCategory('x-hp-stack:\n  category: 7\n')).toBeNull();
    expect(composeDraftCategory("services: [unclosed")).toBeNull();
    expect(composeDraftCategory("")).toBeNull();
  });

  it("the labels of a draft are read from its source, valid or not", () => {
    const source = (labels: string[]) =>
      `x-hp-stack:\n  schemaVersion: 2\nx-hp-parameters:\n${labels.map((l, n) => `  - key: "p${n}"\n    label: "${l}"\n    type: string\n`).join("")}services: {}\n`;
    expect(composeDraftLabels(source(["DB_PASSWORD", "TITLE"]))).toEqual(["DB_PASSWORD", "TITLE"]);
    expect(composeDraftLabels(DRAFT)).toEqual([]);
    expect(composeDraftLabels("services: [unclosed")).toEqual([]);
    expect(composeDraftLabels("")).toEqual([]);
  });
});

describe("why an import gave no report", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("says the lookup failed, that no answer came, or the application reason (%s)", (_l, m) => {
    const texts = m.admin.appTemplates;
    expect(composeImportRefusalText(m, 503, "DOCKER_ENGINE_UNAVAILABLE")).toBe(texts.importer.lookupFailed);
    expect(composeImportRefusalText(m, 504, "INTERNAL_ERROR")).toBe(texts.importer.noAnswer);
    expect(composeImportRefusalText(m, 502, "OPERATION_AMBIGUOUS")).toBe(texts.importer.noAnswer);
    expect(composeImportRefusalText(m, 422, "NOT_SUPPORTED")).toBe(texts.notAvailable);
    expect(composeImportRefusalText(m, 500, "INTERNAL_ERROR")).toBe(m.errors.INTERNAL_ERROR);
    expect(composeImportRefusalText(m, 400, "VALIDATION_ERROR")).toBe(m.errors.VALIDATION_ERROR);
    expect(composeImportRefusalText(m, 403, "")).toBe(m.errors.generic);
  });

  it("the texts that say nothing was saved say so in both languages", () => {
    for (const key of ["lookupFailed", "noAnswer"] as const) {
      expect(en.admin.appTemplates.importer[key]).toMatch(/Nothing was saved/);
      expect(itMsgs.admin.appTemplates.importer[key]).toMatch(/Non è stato salvato nulla/);
    }
  });
});

// ---------------------------------------------------------------- the component

describe("AppTemplateComposeImport", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    router.push.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("first shows the file field with its hint, the optional name and category, and a disabled Import", () => {
    const { tree } = importer();
    const out = html(en, tree);
    expect(out).toMatch(/<label[^>]*for="compose-import-file"/);
    expect(out).toContain(format(i.composeHint, KIB));
    expect(out).toMatch(/id="compose-import-name"[^>]*maxLength="80"/);
    expect(out).toContain(i.nameHint);
    expect(out).toMatch(disabledButton(i.run));
    expect(out).not.toContain(i.runningHint);
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain('id="app-template-source"');
    const file = els(tree).find((e) => e.props.id === "compose-import-file")!;
    expect(file.props).toMatchObject({ value: "", label: i.compose, describedBy: "compose-import-file-hint", readOnly: false });
    // The help is under the editor, in the caption size.
    expect(out).toMatch(new RegExp(`id="compose-import-file-hint" class="mt-1.5 text-caption text-muted">`));
  });

  describe("the form page layout (DESIGN.md, \"Form page\")", () => {
    it("is one panel at the form width: the editor, then the name and the category in one row, then the button", () => {
      const out = html(en, importer().tree);
      expect(out).toMatch(/^<div class="max-w-3xl space-y-6"><section/);
      expect(out.match(/<section/g)).toHaveLength(1);
      expect(out).toMatch(new RegExp(`<h2[^>]*>${i.compose}</h2>`));
      const at = ['id="compose-import-file"', 'id="compose-import-name"', 'id="compose-import-category"', `>${i.run}</button>`].map((x) => out.indexOf(x));
      expect(at.every((x) => x > 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(out).toContain("sm:grid-cols-(--field-row-columns)");
    });

    it("ends with the one button on the right, with no icon, and the note about saving on the left", () => {
      const out = html(en, importer({ 0: COMPOSE }).tree);
      expect(out).toMatch(new RegExp(`<div class="flex flex-wrap items-center justify-end gap-3"><p class="mr-auto text-caption text-muted">${i.introNote}</p><p role="status"[^>]*></p><button[^>]*>${i.run}</button></div>`));
    });

    it("keeps the label of the editor for a screen reader, the panel's title being the visible one", () => {
      expect(html(en, importer().tree)).toMatch(/<label class="[^"]*sr-only[^"]*" for="compose-import-file">/);
    });

    it("says the name's help under it, the category being a select of the panel's own", () => {
      const out = html(en, importer().tree);
      expect(out).toMatch(new RegExp(`id="compose-import-name-hint" class="mt-1.5 text-caption text-muted">${i.nameHint}<`));
      expect(out).toMatch(/<select [^>]*id="compose-import-category"/);
      expect(out).toMatch(/<select [^>]*class="[^"]*appearance-none/);
      expect(out).not.toMatch(/text-sm|text-destructive|muted-foreground|bg-transparent px-3 text-sm/);
    });

    it("lays a draft out as alerts and panels at the same width, with the report and the parameters as panels", () => {
      const out = html(en, importer({ 0: COMPOSE, 5: WITH_PARAMETERS }).tree);
      expect(out).toMatch(/^<div class="max-w-3xl space-y-6">/);
      expect(out).toMatch(new RegExp(`<h2[^>]*>${i.report}</h2>`));
      expect(out).toMatch(new RegExp(`<h2[^>]*>${i.parameters}</h2>`));
      // The ready draft is good news, the one that does not pass the checks a warning.
      expect(out).toMatch(/role="status" class="[^"]*border-ok\/30/);
      expect(html(en, importer({ 0: COMPOSE, 5: { ...DRAFTED, validation: INVALID } }).tree)).toMatch(/role="status" class="[^"]*border-warn\/30/);
      // The step's one button is at its end, on the right.
      expect(out).toMatch(new RegExp(`<div class="flex justify-end border-t px-5 py-3"><button[^>]*>${i.apply}</button></div>`));
    });

    it("keeps the refusals in the error colour under the form", () => {
      const out = html(en, importer({ 0: COMPOSE, 5: REFUSED }).tree);
      expect(out).toMatch(/role="alert" class="[^"]*border-down\/30/);
      expect(out.indexOf('id="compose-import-file"')).toBeLessThan(out.indexOf(i.refused));
    });
  });

  it("the category is «from the file» unless the administrator picks one of the known ones", () => {
    const select = els(importer().tree).find((e) => e.props.id === "compose-import-category")!;
    expect(select.type).toBe(NativeSelect);
    expect(select.props.value).toBe("");
    const options = els(select.props.children).filter((e) => e.type === "option");
    expect(options.map((o) => [o.props.value, textOf(o)])).toEqual([["", i.categoryFromFile], ...Object.entries(t.category)]);
  });

  it("a file over the bound says so and cannot be imported", () => {
    const { tree } = importer({ 0: "x".repeat(65_537) });
    const out = html(en, tree);
    // The error takes the help's place, in the error colour, and is what the editor is described by.
    expect(out).toMatch(new RegExp(`id="compose-import-file-error"[^>]*role="alert"[^>]*>${format(i.tooLarge, KIB)}`));
    expect(out).toContain('class="mt-1.5 text-caption text-down"');
    expect(out).not.toContain('id="compose-import-file-hint"');
    expect(out).toMatch(disabledButton(i.run));
    expect(els(tree).find((e) => e.props.id === "compose-import-file")!.props.describedBy).toBe("compose-import-file-error");
  });

  it("while the request is out the fields are locked and the page says why it takes time", () => {
    const { tree } = importer({ 0: COMPOSE, 3: true });
    const out = html(en, tree);
    expect(out).toMatch(disabledButton(i.running));
    expect(out).toMatch(new RegExp(`role="status"[^>]*>${i.runningHint}`));
    const all = els(tree);
    expect(all.find((e) => e.props.id === "compose-import-file")!.props.readOnly).toBe(true);
    expect(all.find((e) => e.props.id === "compose-import-name")!.props.disabled).toBe(true);
    expect(all.find((e) => e.props.id === "compose-import-category")!.props.disabled).toBe(true);
  });

  it("Import posts the file with the CSRF token and no Idempotency-Key, and keeps the answer", async () => {
    answer(200, { data: DRAFTED });
    const { tree, sets } = importer({ 0: COMPOSE, 1: " Notes ", 2: "productivity" });
    await click(tree, i.run);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(IMPORT_URL);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json", "X-CSRF-Token": "csrf" });
    expect(JSON.parse(init.body as string)).toEqual({ compose: COMPOSE, name: "Notes", category: "productivity" });
    expect(sets).toEqual([[3, true], [4, null], [5, null], [5, DRAFTED], [3, false]]);
  });

  it.each([
    [503, refusal("DOCKER_ENGINE_UNAVAILABLE"), i.lookupFailed],
    [504, refusal("INTERNAL_ERROR"), i.noAnswer],
    [502, refusal("OPERATION_AMBIGUOUS"), i.noAnswer],
    [422, refusal("NOT_SUPPORTED", "STACK_UNSUPPORTED_FEATURE"), t.reasons.STACK_UNSUPPORTED_FEATURE],
    [403, refusal("PERMISSION_DENIED"), en.errors.PERMISSION_DENIED],
    [500, "not json", en.errors.generic],
    [200, { data: null }, en.errors.generic],
  ])("a %i answer keeps no report and says why", async (status, body, text) => {
    fetchMock.mockImplementation(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
    const { tree, sets } = importer({ 0: COMPOSE });
    await click(tree, i.run);
    expect(sets).toContainEqual([4, text]);
    expect(sets.some(([k, v]) => k === 5 && v !== null)).toBe(false);
    expect(sets.at(-1)).toEqual([3, false]);
  });

  it("a request that never reaches the server says the generic error and unlocks the form", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const { tree, sets } = importer({ 0: COMPOSE });
    await click(tree, i.run);
    expect(sets).toContainEqual([4, en.errors.generic]);
    expect(sets.at(-1)).toEqual([3, false]);
  });

  it("an error is shown in a role=alert under the form", () => {
    const out = html(en, importer({ 0: COMPOSE, 4: i.lookupFailed }).tree);
    expect(out).toMatch(new RegExp(`role="alert"[^>]*>[\\s\\S]*${i.lookupFailed}`));
    expect(out).not.toContain(i.refused);
  });

  it("a refused file keeps the form, lists the report with the refusals first and says what to do", () => {
    const { tree } = importer({ 0: COMPOSE, 5: REFUSED });
    const out = html(en, tree);
    expect(out).toMatch(new RegExp(`role="alert"[^>]*>[\\s\\S]*${i.refused}`));
    expect(out).toContain("<li>services.web.image · IMAGE_UNRESOLVED · The registry does not know this image.</li>");
    expect(out).toContain("<li>services.db.image · IMAGE_PINNED · pinned</li>");
    expect(out.indexOf(format(i.level.refused, { n: 1 }))).toBeGreaterThan(-1);
    expect(out.indexOf(format(i.level.refused, { n: 1 }))).toBeLessThan(out.indexOf(format(i.level.changed, { n: 1 })));
    expect(out).toContain(i.refusedHint);
    expect(out).toContain('id="compose-import-file"');
    expect(out).not.toContain('id="app-template-source"');
    expect(out).not.toContain(i.again);
  });

  it("an edit of the file drops the report and the error", () => {
    const { tree, sets } = importer({ 0: COMPOSE, 4: "old", 5: REFUSED });
    const file = els(tree).find((e) => e.props.id === "compose-import-file")!;
    (file.props.onChange as (v: string) => void)("services: {}\n");
    expect(sets).toEqual([[0, "services: {}\n"], [5, null], [4, null]]);
  });

  it("a draft continues in the template editor, seeded with the source and the server's verdict on it", () => {
    const { tree } = importer({ 0: COMPOSE, 5: DRAFTED });
    const editor = els(tree).find((e) => e.type === AppTemplateEditor)!;
    expect(editor.props).toEqual({
      csrfToken: "csrf",
      target: { kind: "create" },
      initialSource: DRAFT,
      initialResult: VALID,
      onDirtyChange: expect.any(Function),
      saveBlockedReason: expect.any(Function),
    });
    const out = html(en, tree);
    expect(out).toMatch(new RegExp(`role="status"[^>]*>[\\s\\S]*${i.draftReady}`));
    expect(out).not.toContain(i.draftInvalid);
    expect(out).toMatch(new RegExp(`<h2[^>]*>${i.report}</h2>`));
    expect(out).toMatch(new RegExp(`<h2[^>]*id="compose-import-draft"[^>]*>${i.draft}</h2>`));
    // The report, most serious first.
    const order = [format(i.level.dropped, { n: 1 }), format(i.level.changed, { n: 2 }), format(i.level.info, { n: 1 })].map((text) => out.indexOf(text));
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain("<li>services.db.environment.DB_PASSWORD · SECRET_GENERATED · generated</li>");
    expect(out).not.toContain(format(i.level.refused, { n: 0 }));
    // The editor: the draft, its verdict without a click, the slug and the create button.
    expect(out).toContain("# HCP-STACK/v2");
    expect(out).toContain(t.editor.valid);
    expect(out).toContain(format(t.editor.secretGenerated, { kind: "password", length: 32 }));
    expect(out).toContain('id="app-template-slug"');
    expect(out).toContain(t.editor.saveCreate);
    // The import form is gone, and nothing was sent.
    expect(out).not.toContain('id="compose-import-file"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a draft that does not pass the checks says so and shows the issues in the editor", () => {
    const out = html(en, importer({ 0: COMPOSE, 5: { ...DRAFTED, validation: INVALID } }).tree);
    expect(out).toContain(i.draftInvalid);
    expect(out).not.toContain(i.draftReady);
    // The console's sentence of the code (#458), not the API's English message.
    expect(out).toContain(`<li>services.web.image · IMAGE_DIGEST_REQUIRED · ${t.issues.IMAGE_DIGEST_REQUIRED}</li>`);
    expect(out).not.toContain("no digest");
    expect(out).not.toContain(t.editor.valid);
  });

  it("a draft with an empty report shows no report section", () => {
    const out = html(en, importer({ 5: { ...DRAFTED, report: [] } }).tree);
    expect(out).not.toContain('id="compose-import-report"');
    expect(out).toContain('id="compose-import-draft"');
  });

  describe("the Parameters step (#49)", () => {
    const confirm = vi.fn((_message: string) => true);
    beforeEach(() => {
      confirm.mockReset();
      confirm.mockReturnValue(true);
      vi.stubGlobal("window", { confirm });
    });
    const step = (over: Record<number, unknown> = {}, m: Messages = en, onApply: (overrides: unknown) => void = vi.fn()) => ({
      onApply,
      ...callHooks(ComposeParameters, { parameters: PARAMETERS, onApply }, m, over),
    });
    const field = (tree: ReactNode, label: string) => els(tree).find((e) => e.props["aria-label"] === label);
    const rows = composeParameterRows(PARAMETERS);

    it("lists every parameter between the report and the draft: its key, an editable label and, for a secret, who fills it in", () => {
      const { tree } = importer({ 0: COMPOSE, 5: WITH_PARAMETERS });
      const step = els(tree).find((e) => e.type === ComposeParameters)!;
      expect(step.props).toEqual({ parameters: PARAMETERS, onApply: expect.any(Function) });
      const out = html(en, tree);
      expect(out).toMatch(new RegExp(`<h2[^>]*>${i.parameters}</h2>`));
      expect(out).toContain(i.parametersHint);
      // The key is a column of its own, kept off a phone: the label's input is named by it.
      for (const key of ["db_password", "title", "root_password"]) expect(out).toMatch(new RegExp(`<td class="[^"]*hidden[^"]*font-mono[^"]*sm:table-cell[^"]*">${key}</td>`));
      expect(out.indexOf(`>${i.report}</h2>`)).toBeLessThan(out.indexOf(`>${i.parameters}</h2>`));
      expect(out.indexOf(`>${i.parameters}</h2>`)).toBeLessThan(out.indexOf('id="compose-import-draft"'));
    });

    it("on a phone the key shows under the label's input, so every row names its parameter; from sm the column does", () => {
      const out = html(en, importer({ 0: COMPOSE, 5: WITH_PARAMETERS }).tree);
      for (const key of ["db_password", "title", "root_password"]) {
        const line = out.match(new RegExp(`<p class="([^"]*)">${key}</p>`));
        expect(line, key).not.toBeNull();
        const tokens = line![1]!.split(/\s+/);
        for (const token of ["font-mono", "text-caption", "text-muted", "sm:hidden"]) expect(tokens, key).toContain(token);
        // under the input of its own row, before the next cell
        const cell = out.slice(out.indexOf(`aria-label="${format(i.labelOf, { key })}"`));
        expect(cell.indexOf(`>${key}</p>`)).toBeGreaterThan(0);
        expect(cell.indexOf(`>${key}</p>`)).toBeLessThan(cell.indexOf("</td>"));
      }
    });

    it("a draft without a parameter, or without a verdict, has no step", () => {
      for (const validation of [{ ...VALID, parameters: [] }, INVALID, null]) {
        const { tree } = importer({ 5: { ...DRAFTED, validation } });
        expect(els(tree).some((e) => e.type === ComposeParameters)).toBe(false);
        expect(html(en, tree)).not.toContain(`>${i.parameters}</h2>`);
      }
    });

    it("a label is an input holding the current label, bounded like the template's; a secret has the two ways to fill it in", () => {
      const { tree } = step();
      const label = field(tree, format(i.labelOf, { key: "db_password" }))!;
      expect(label.props).toMatchObject({ value: "Database password", maxLength: 80 });
      expect(field(tree, format(i.labelOf, { key: "title" }))!.props.value).toBe("TITLE");
      const choice = field(tree, format(i.filledByOf, { key: "db_password" }))!;
      expect(choice.type).toBe(NativeSelect);
      expect(choice.props.value).toBe("platform");
      expect(els(choice.props.children).filter((e) => e.type === "option").map((o) => [o.props.value, textOf(o)])).toEqual([
        ["platform", i.filledByPlatform],
        ["customer", i.filledByCustomer],
      ]);
      expect(field(tree, format(i.filledByOf, { key: "root_password" }))!.props.value).toBe("customer");
      // A plain parameter has no choice: the row says it is not a secret.
      expect(field(tree, format(i.filledByOf, { key: "title" }))).toBeUndefined();
      expect(html(en, tree)).toContain(i.notSecret);
    });

    it("typing a label and picking who fills a secret in change that row alone", () => {
      const { tree, sets } = step();
      (field(tree, format(i.labelOf, { key: "title" }))!.props.onChange as (ev: unknown) => void)({ target: { value: "Site title" } });
      (field(tree, format(i.filledByOf, { key: "db_password" }))!.props.onChange as (ev: unknown) => void)({ target: { value: "customer" } });
      expect(sets).toEqual([
        [0, [rows[0], { ...rows[1], label: "Site title" }, rows[2]]],
        [0, [{ ...rows[0], filledBy: "customer" }, rows[1], rows[2]]],
      ]);
    });

    it("Apply hands the choices to the page; it is off while a label is blank", () => {
      const edited = [{ ...rows[0], filledBy: "customer" as const }, { ...rows[1], label: " Site title " }, rows[2]];
      const { tree, onApply } = step({ 0: edited });
      void click(tree, i.apply);
      expect(onApply).toHaveBeenCalledWith([
        { key: "db_password", label: "Database password", filledBy: "customer" },
        { key: "title", label: "Site title" },
        { key: "root_password", label: "ROOT_PASSWORD", filledBy: "customer" },
      ]);
      expect(html(en, step({ 0: edited }).tree)).not.toMatch(disabledButton(i.apply));
      expect(html(en, step({ 0: [{ ...rows[0], label: "  " }, rows[1], rows[2]] }).tree)).toMatch(disabledButton(i.apply));
    });

    it("Apply imports the file again with the choices, the name and the category, and keeps the answer", async () => {
      answer(200, { data: WITH_PARAMETERS });
      const { tree, sets } = importer({ 0: COMPOSE, 1: " Notes ", 2: "productivity", 5: WITH_PARAMETERS });
      const overrides = composeOverrides(composeParameterRows(PARAMETERS));
      await (els(tree).find((e) => e.type === ComposeParameters)!.props.onApply as (o: unknown) => Promise<void>)(overrides);
      expect(confirm).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(IMPORT_URL);
      expect(JSON.parse(init.body as string)).toEqual({ compose: COMPOSE, name: "Notes", category: "productivity", parameters: overrides });
      expect(sets).toEqual([[3, true], [4, null], [5, null], [5, WITH_PARAMETERS], [3, false]]);
    });

    it("Apply replaces the draft, so an edited draft asks first and «no» sends nothing", async () => {
      const apply = async (tree: ReactNode) =>
        (els(tree).find((e) => e.type === ComposeParameters)!.props.onApply as (o: unknown) => Promise<void>)([{ key: "title", label: "Title" }]);
      answer(200, { data: WITH_PARAMETERS });
      confirm.mockReturnValue(false);
      const { tree, sets } = importer({ 0: COMPOSE, 5: WITH_PARAMETERS });
      (els(tree).find((e) => e.type === AppTemplateEditor)!.props.onDirtyChange as (dirty: boolean) => void)(true);
      await apply(tree);
      expect(confirm).toHaveBeenCalledWith(t.editor.discard);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sets).toEqual([]);
      confirm.mockReturnValue(true);
      await apply(tree);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sets.at(-1)).toEqual([3, false]);
    });

    // The label of a parameter the customer must not read is the name of a variable of the file, as the importer wrote it.
    const SOURCE_WITH_LABELS =
      'x-hp-stack:\n  schemaVersion: 2\nx-hp-parameters:\n  - key: "db_password"\n    label: "DB_PASSWORD"\n    type: string\n  - key: "title"\n    label: "TITLE"\n    type: string\nservices: {}\n';

    it("the first import remembers the labels the importer wrote; a later Apply keeps them", async () => {
      answer(200, { data: { ...WITH_PARAMETERS, source: SOURCE_WITH_LABELS } });
      const first = importer({ 0: COMPOSE });
      await click(first.tree, i.run);
      expect(first.made[1]!.current).toEqual(new Set(["DB_PASSWORD", "TITLE"]));
      const later = importer({ 0: COMPOSE, 5: WITH_PARAMETERS }, en, { 1: new Set(["DB_PASSWORD"]) });
      await (els(later.tree).find((e) => e.type === ComposeParameters)!.props.onApply as (o: unknown) => Promise<void>)([{ key: "title", label: "Title" }]);
      expect(later.made[1]!.current).toEqual(new Set(["DB_PASSWORD"]));
    });

    it("the editor is told to hold the save back while a parameter still has one of those labels, and says which", () => {
      const reason = (raw: string[], parameters = PARAMETERS) =>
        (els(importer({ 5: WITH_PARAMETERS }, en, { 1: new Set(raw) }).tree).find((e) => e.type === AppTemplateEditor)!.props.saveBlockedReason as (p: unknown) => string | null)(parameters);
      expect(reason(["Database password", "TITLE"])).toBe(format(i.rawLabels, { keys: "db_password, title" }));
      expect(reason(["Database password"])).toBe(format(i.rawLabels, { keys: "db_password" }));
      expect(reason(["DB_PASSWORD"])).toBeNull();
      expect(reason([])).toBeNull();
    });

    it("speaks Italian, with the same texts in both languages", () => {
      const it_ = itMsgs.admin.appTemplates.importer;
      const out = html(itMsgs, step({}, itMsgs).tree);
      for (const text of [it_.parameters, it_.parametersHint, it_.filledByPlatform, it_.filledByCustomer, it_.notSecret, it_.apply]) expect(out).toContain(text);
      expect(out).toContain(format(it_.labelOf, { key: "db_password" }));
    });
  });

  describe("the category warning (#49)", () => {
    const confirm = vi.fn((_message: string) => true);
    beforeEach(() => {
      confirm.mockReset();
      confirm.mockReturnValue(true);
      vi.stubGlobal("window", { confirm });
    });
    const withCategory = (category: string): ComposeImportDto => ({ ...DRAFTED, source: DRAFT.replace("name: Notes\n", `name: Notes\n  category: "${category}"\n`) });
    const UNKNOWN = withCategory("mycat");
    const field = (tree: ReactNode) => els(tree).find((e) => e.props.id === "compose-import-draft-category")!;

    it("a category the panel has no name for says so beside the draft, with the select of the known ones and the way to import again", () => {
      const { tree } = importer({ 0: COMPOSE, 5: UNKNOWN });
      const out = html(en, tree);
      expect(out).toContain(format(i.categoryUnknown, { category: "mycat" }));
      expect(out).toMatch(new RegExp(`<label[^>]*for="compose-import-draft-category"[^>]*>${i.category}</label>`));
      const select = field(tree);
      expect(select.type).toBe(NativeSelect);
      expect(select.props.value).toBe("");
      expect(els(select.props.children).filter((e) => e.type === "option").map((o) => [o.props.value, textOf(o)])).toEqual([
        ["", i.categoryChoose],
        ...Object.entries(t.category),
      ]);
      // Nothing to import again with until one is picked.
      expect(out).toMatch(disabledButton(i.categoryAgain));
      expect(html(en, importer({ 0: COMPOSE, 2: "productivity", 5: UNKNOWN }).tree)).not.toMatch(disabledButton(i.categoryAgain));
    });

    it("a known category, or none, has no warning", () => {
      for (const known of Object.keys(t.category)) {
        const out = html(en, importer({ 5: withCategory(known) }).tree);
        expect(out).not.toContain('id="compose-import-draft-category"');
      }
      expect(html(en, importer({ 5: DRAFTED }).tree)).not.toContain('id="compose-import-draft-category"');
      expect(html(en, importer({ 5: { ...DRAFTED, source: "services: [unclosed" } }).tree)).not.toContain('id="compose-import-draft-category"');
    });

    it("picking a category is the category of the form", () => {
      const { tree, sets } = importer({ 0: COMPOSE, 5: UNKNOWN });
      (field(tree).props.onChange as (ev: unknown) => void)({ target: { value: "productivity" } });
      expect(sets).toEqual([[2, "productivity"]]);
    });

    it("Import again sends the file with that category and the choices already applied, and keeps the answer", async () => {
      answer(200, { data: DRAFTED });
      const applied = [{ key: "db_password", label: "Database password", filledBy: "customer" }];
      const { tree, sets } = importer({ 0: COMPOSE, 1: "Notes", 2: "productivity", 5: UNKNOWN }, en, { 2: applied });
      await click(tree, i.categoryAgain);
      expect(confirm).not.toHaveBeenCalled();
      expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({
        compose: COMPOSE,
        name: "Notes",
        category: "productivity",
        parameters: applied,
      });
      expect(sets).toEqual([[3, true], [4, null], [5, null], [5, DRAFTED], [3, false]]);
    });

    it("Import again replaces the draft, so an edited draft asks first and «no» sends nothing", async () => {
      answer(200, { data: DRAFTED });
      confirm.mockReturnValue(false);
      const { tree, sets } = importer({ 0: COMPOSE, 2: "productivity", 5: UNKNOWN });
      (els(tree).find((e) => e.type === AppTemplateEditor)!.props.onDirtyChange as (dirty: boolean) => void)(true);
      await click(tree, i.categoryAgain);
      expect(confirm).toHaveBeenCalledWith(t.editor.discard);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sets).toEqual([]);
    });

    it("speaks Italian", () => {
      const it_ = itMsgs.admin.appTemplates.importer;
      const out = html(itMsgs, importer({ 5: UNKNOWN }, itMsgs).tree);
      expect(out).toContain(format(it_.categoryUnknown, { category: "mycat" }));
      for (const text of [it_.category, it_.categoryChoose, it_.categoryAgain]) expect(out).toContain(text);
    });
  });

  describe("«Import another file»", () => {
    const confirm = vi.fn((_message: string) => true);
    beforeEach(() => {
      confirm.mockReset();
      confirm.mockReturnValue(true);
      vi.stubGlobal("window", { confirm });
    });
    // What the editor tells its parent when the source differs from the one it was opened with.
    const edited = (tree: ReactNode, dirty = true) =>
      (els(tree).find((e) => e.type === AppTemplateEditor)!.props.onDirtyChange as ((dirty: boolean) => void) | undefined)?.(dirty);

    it("an untouched draft goes back at once, to the form which kept the pasted file", () => {
      const { tree, sets } = importer({ 0: COMPOSE, 5: DRAFTED });
      void click(tree, i.again);
      expect(confirm).not.toHaveBeenCalled();
      expect(sets).toEqual([[5, null]]);
      const back = importer({ 0: COMPOSE });
      expect(els(back.tree).find((e) => e.props.id === "compose-import-file")!.props.value).toBe(COMPOSE);
    });

    it("an edited draft asks first; «no» keeps the editor and its source exactly as they are", () => {
      confirm.mockReturnValue(false);
      const { tree, sets } = importer({ 0: COMPOSE, 5: DRAFTED });
      edited(tree);
      void click(tree, i.again);
      expect(confirm).toHaveBeenCalledWith(t.editor.discard);
      expect(sets).toEqual([]);
      const editor = els(tree).find((e) => e.type === AppTemplateEditor)!;
      expect(editor.props).toMatchObject({ initialSource: DRAFT, initialResult: VALID });
    });

    it("an edited draft is dropped when the administrator says yes", () => {
      const { tree, sets } = importer({ 0: COMPOSE, 5: DRAFTED });
      edited(tree);
      void click(tree, i.again);
      expect(confirm).toHaveBeenCalledWith(t.editor.discard);
      expect(sets).toEqual([[5, null]]);
    });

    it("a draft edited back to how it was, or gone from the page, asks nothing", () => {
      const { tree, sets } = importer({ 0: COMPOSE, 5: DRAFTED });
      edited(tree);
      edited(tree, false);
      void click(tree, i.again);
      expect(confirm).not.toHaveBeenCalled();
      expect(sets).toEqual([[5, null]]);
    });

    it("asks in the administrator's language", () => {
      const { tree } = importer({ 0: COMPOSE, 5: DRAFTED }, itMsgs);
      edited(tree);
      void click(tree, itMsgs.admin.appTemplates.importer.again);
      expect(confirm).toHaveBeenCalledWith(itMsgs.admin.appTemplates.editor.discard);
    });
  });

  it("speaks Italian", () => {
    const it_ = itMsgs.admin.appTemplates.importer;
    const form = html(itMsgs, importer({}, itMsgs).tree);
    for (const text of [it_.compose, format(it_.composeHint, KIB), it_.name, it_.categoryFromFile, it_.run]) expect(form).toContain(text);
    const draft = html(itMsgs, importer({ 5: DRAFTED }, itMsgs).tree);
    for (const text of [it_.draftReady, it_.report, it_.again, it_.draft, format(it_.level.changed, { n: 2 })]) expect(draft).toContain(text);
  });

  it("both languages have the same importer texts, each level with its count", () => {
    const keys = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [k] : keys(v as object).map((x) => `${k}.${x}`)));
    expect(keys(en.admin.appTemplates.importer)).toEqual(keys(itMsgs.admin.appTemplates.importer));
    for (const m of [en, itMsgs]) {
      expect(Object.keys(m.admin.appTemplates.importer.level).sort()).toEqual(["changed", "dropped", "info", "refused"]);
      for (const text of Object.values(m.admin.appTemplates.importer.level)) expect(text).toContain("{n}");
    }
  });
});

// ---------------------------------------------------------------- the page

describe("the Compose import page", () => {
  const me = (on: boolean) => ({ ok: true, status: 200, data: { data: { platformCapabilities: { applicationTemplatesAvailable: on } } } });
  const render = async (m: Messages = en) => html(m, await ImportAppTemplatePage());

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
    fetchUpstream.mockImplementation(async () => me(true));
  });

  it("redirects to /login without a session, before any upstream call", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(ImportAppTemplatePage()).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("shows the title, what the import does and the form, after the capability read alone", async () => {
    const out = await render();
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual(["v1/me"]);
    expect(out.match(/<h1/g)).toHaveLength(1);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${i.title}</h1>`));
    expect(out).toContain(i.subtitle);
    // The header has no way back (the tabs and the sidebar are the way); the form says what an import does not do.
    expect(out).not.toContain('href="/admin/templates"');
    expect(out).not.toContain(t.back);
    expect(out).toContain(i.introNote);
    expect(out).toContain('id="compose-import-file"');
    expect(out).toMatch(disabledButton(i.run));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf('id="compose-import-file"'));
  });

  it("says what the page does in one sentence, in both languages, and keeps the note about saving apart", () => {
    for (const messages of [en, itMsgs]) {
      const importer = messages.admin.appTemplates.importer;
      expect(importer.subtitle.match(/[.!?]/g)).toHaveLength(1);
      expect(importer.subtitle).not.toContain(importer.introNote);
      expect(importer.introNote.length).toBeGreaterThan(0);
    }
  });

  it("titles the tab by the page's title, then the panel's name", async () => {
    getRequestLocale.mockResolvedValue("en");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${i.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.appTemplates.importer.title} - Studio Rossi` } });
  });

  it.each([
    ["the flag is off", () => fetchUpstream.mockImplementation(async () => me(false))],
  ])("says the feature is not active and shows no form when %s", async (_name, arrange) => {
    arrange();
    const out = await render();
    expect(out).toMatch(new RegExp(`role="status"[^>]*>[\\s\\S]*${t.notAvailable.replace(/[()]/g, "\\$&")}`));
    // The page's own header comes first, then the sentence.
    expect(out).toMatch(new RegExp(`<h1[^>]*>${i.title}</h1>`));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(t.notAvailable));
    expect(out).not.toContain("<textarea");
    expect(out).not.toContain(`>${i.run}</button>`);
  });

  it.each([500, 502, 504])("says the read failed, not that the feature is off, when the capability read answers %s (issue #345)", async (status) => {
    fetchUpstream.mockImplementation(async () => ({ ok: false, status, data: null, error: null }));
    const out = await render();
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual(["v1/me"]);
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).toMatch(new RegExp(`<h1[^>]*>${i.title}</h1>`));
    expect(out).not.toContain(t.notAvailable);
    expect(out).not.toContain("<textarea");
    expect(out).not.toContain(`>${i.run}</button>`);
  });

  it("speaks Italian", async () => {
    getRequestLocale.mockResolvedValue("it");
    const out = await render(itMsgs);
    expect(out).toContain(itMsgs.admin.appTemplates.importer.title);
    expect(out).toContain(itMsgs.admin.appTemplates.importer.subtitle);
  });
});
