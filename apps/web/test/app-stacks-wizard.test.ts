import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_STACK_PROCESS_MARK_PATTERN,
  APP_STACK_PROCESS_MARKS,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_STACK_SECRET_MIN_LENGTH,
  type AppTemplateParameter,
  type CustomerAppTemplateDto,
} from "@hosting-panel/contracts";

const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn() }));
const fetchUpstream = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf" }) }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => router,
  useParams: () => ({}),
  usePathname: () => "/apps/new/atpl_notes",
}));

import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { format, type Messages } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import AppWizardPage from "@/app/(customer)/apps/new/[templateId]/page";
import { appStackRefusalText } from "@/components/app-stacks/app-stack-view";
import { RoutePasswordSuggest } from "@/components/app-stacks/route-password-suggest";
import { AppWizard, buildAppParameterEntries, buildDomainEntries, missingSecretKeys, wizardErrorView } from "@/components/app-stacks/app-wizard";

const NOW = "2026-11-22T10:00:00.000Z";
const ORG = "org_a1";
const PLANTED = "S3cr3t-planted";
const t = en.apps.wizard;

const PARAMS: CustomerAppTemplateDto["parameters"] = [
  { key: "title", label: "Board title", type: "string", default: "My notes", customer: true },
  { key: "port", label: "Listen port", type: "integer", min: 1024, max: 65535, default: 8080, customer: true },
  { key: "mode", label: "Mode", type: "enum", options: ["small", "large"], default: "small", customer: true },
  { key: "public", label: "Public board", type: "boolean", default: false, customer: true },
  { key: "admin_password", label: "Admin password", type: "secret", required: true, customer: true },
  { key: "api_token", label: "API token", type: "secret", required: false, customer: true },
  { key: "cache_size", label: "Cache size hidden", type: "size", default: "64m", customer: false },
];
const ENTRY: CustomerAppTemplateDto = {
  id: "atpl_notes",
  name: "Notes",
  description: "Shared notes for the team.",
  category: "content",
  versionId: "atv_notes_2",
  versionNumber: 2,
  componentCount: 2,
  cpuMilli: 500,
  memoryBytes: String(256 * 2 ** 20),
  volumeCount: 1,
  hasIngress: true,
  parameters: PARAMS,
  ingress: [
    { componentKey: "web", port: 8080 },
    { componentKey: "admin", port: 9000 },
  ],
  components: [
    { key: "admin", cpuMilli: 250, memoryBytes: String(128 * 2 ** 20) },
    { key: "web", cpuMilli: 250, memoryBytes: String(128 * 2 ** 20) },
  ],
};
const NO_SECRETS: CustomerAppTemplateDto = { ...ENTRY, parameters: PARAMS.filter((p) => p.type !== "secret") };

const html = (node: ReactNode, m: Messages = en) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node }))
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

// Calls a client component once with stand-in hooks; `state` presets useState slots and `refs` useRef slots, by call order.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, state: Record<number, unknown> = {}, refs: Record<number, unknown> = {}, m: Messages = en) {
  let s = 0;
  let r = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => {
      const k = r++;
      return k in refs ? refs[k] : { current: v };
    },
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
  if (!React.isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : React.isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const click = (tree: ReactNode, label: string) => {
  const button = els(tree).find((e) => typeof e.props.onClick === "function" && textOf(e) === label);
  if (!button) throw new Error(`no button ${label}`);
  return (button.props.onClick as () => Promise<void> | void)();
};
const props = (entry: CustomerAppTemplateDto = ENTRY) => ({ orgId: ORG, csrfToken: "csrf", entry });
const wizard = (state: Record<number, unknown> = {}, refs: Record<number, unknown> = {}, entry = ENTRY, m: Messages = en) =>
  callHooks(AppWizard, props(entry), state, refs, m);
const secretsRef = (values: Record<string, string>) => ({ current: new Map(Object.entries(values)) });

const BASE = `/api/bff/orgs/${ORG}/app-stacks`;
/** `text`: a body that is not JSON; `cut`: the connection drops after the status line, so reading the body fails. */
type Answer = { status: number; body: unknown } | { status: number; text: string } | { status: number; cut: true } | "network";
const fetchMock = vi.fn();
/** Each URL answers with the next of its queue. */
function answer(byUrl: Record<string, Answer[]>) {
  fetchMock.mockImplementation(async (url: string) => {
    const a = byUrl[url]?.shift();
    if (!a) throw new Error(`unexpected ${url}`);
    if (a === "network") throw new TypeError("fetch failed");
    if ("text" in a) return new Response(a.text, { status: a.status, headers: { "Content-Type": "text/html" } });
    if ("cut" in a) return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: a.status });
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  });
}
const notJson = (status: number): Answer => ({ status, text: "<html><body>Created</body></html>" });
const cut = (status: number): Answer => ({ status, cut: true });
const calls = () =>
  fetchMock.mock.calls.map((c) => {
    const init = c[1] as RequestInit;
    return { url: c[0] as string, method: init.method, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
  });
const accepted = (status: number) => ({ status, body: { data: { stackId: "stk_a1", operationId: status === 202 ? "op_1" : null }, links: {} } });
const secretSaved = (key: string) => ({ status: 200, body: { data: { key, isSet: true, version: 1, setAt: NOW } } });
const refusal = (status: number, code: string, details: { field?: string; reason?: string; limit?: string }[] = []) => ({ status, body: { error: { code, message: "x", details } } });
/** What the BFF guard answers to a token that is not the session's any more, and the sentence each language gives it. */
const staleToken = refusal(403, "PERMISSION_DENIED", [{ field: "X-CSRF-Token", reason: "csrf_token_stale" }]);
const RELOAD = {
  en: "This page is out of date after a new sign-in. Reload it to continue.",
  it: "Questa pagina non è più aggiornata dopo un nuovo accesso. Ricaricala per continuare.",
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  mockData.getCustomerContext.mockResolvedValue({
    session: { csrfToken: "csrf", user: { name: "Someone" } },
    orgId: ORG,
    loadError: false,
    capabilities: { applicationStacksAvailable: true },
    support: null,
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("buildAppParameterEntries", () => {
  it("sends typed public values only, in source order: blank omitted, integers converted, booleans kept, secrets and hidden settings never", () => {
    expect(buildAppParameterEntries(PARAMS, {})).toEqual([]);
    const inputs = { title: "  ", port: "9000", mode: "large", public: false, admin_password: PLANTED, api_token: PLANTED, cache_size: "1g" };
    expect(buildAppParameterEntries(PARAMS, inputs)).toEqual([
      { key: "port", value: 9000 },
      { key: "mode", value: "large" },
      { key: "public", value: false },
    ]);
    expect(buildAppParameterEntries(PARAMS, { title: "Team board", port: "-42" })).toEqual([
      { key: "title", value: "Team board" },
      { key: "port", value: -42 },
    ]);
    for (const text of ["12.5", "1e3", "12345678901"]) expect(buildAppParameterEntries(PARAMS, { port: text })).toEqual([{ key: "port", value: text }]);
  });

  it("reads own keys only: a setting named constructor or __proto__ is never taken from the prototype", () => {
    const odd: AppTemplateParameter[] = [
      { key: "constructor", label: "A", type: "string", default: "", customer: true },
      { key: "__proto__", label: "B", type: "string", default: "", customer: true },
    ];
    expect(buildAppParameterEntries(odd, {})).toEqual([]);
    expect(buildAppParameterEntries(odd, JSON.parse('{"__proto__":"x","constructor":"y"}'))).toEqual([
      { key: "constructor", value: "y" },
      { key: "__proto__", value: "x" },
    ]);
  });
});

describe("missingSecretKeys and buildDomainEntries", () => {
  it("names the required private values not typed yet", () => {
    expect(missingSecretKeys(PARAMS, new Set())).toEqual(["admin_password"]);
    expect(missingSecretKeys(PARAMS, new Set(["admin_password"]))).toEqual([]);
    expect(missingSecretKeys(PARAMS, new Set(["api_token"]))).toEqual(["admin_password"]);
  });

  it("trims and lower-cases hostnames, drops blank rows and resolves the target index", () => {
    const rows = [
      { hostname: "  Notes.Example.TEST ", target: 1 },
      { hostname: "   ", target: 0 },
      { hostname: "b.example.test", target: 0 },
    ];
    expect(buildDomainEntries(rows, ENTRY.ingress)).toEqual([
      { hostname: "notes.example.test", componentKey: "admin", port: 9000, compression: true },
      { hostname: "b.example.test", componentKey: "web", port: 8080, compression: true },
    ]);
    expect(buildDomainEntries([], ENTRY.ingress)).toEqual([]);
  });
});

describe("wizardErrorView", () => {
  it("maps located refusals to their field and step; the first located field decides the step", () => {
    const param = wizardErrorView(en, "VALIDATION_ERROR", [{ field: "parameters.port", reason: "STACK_PARAMETER_INVALID" }]);
    expect(param).toEqual({
      error: en.apps.reasons.STACK_PARAMETER_INVALID,
      fieldErrors: { "param:port": en.apps.reasons.STACK_PARAMETER_INVALID },
      step: "configure",
    });
    expect(wizardErrorView(en, "ALREADY_EXISTS", [{ field: "name", reason: "name_taken" }])).toEqual({
      error: en.apps.reasons.name_taken,
      fieldErrors: { name: en.apps.reasons.name_taken },
      step: "configure",
    });
    const domain = wizardErrorView(en, "DOMAIN_CONFLICT", [{ field: "domains.1.hostname" }, { field: "name", reason: "name_taken" }]);
    expect(domain.step).toBe("domains");
    expect(domain.fieldErrors).toEqual({ "domain:1": en.apps.codes.DOMAIN_CONFLICT, name: en.apps.reasons.name_taken });
    expect(domain.error).toBe(en.apps.codes.DOMAIN_CONFLICT);
    const unlocated = wizardErrorView(itMsgs, "VALIDATION_ERROR", [
      { field: "templateVersionId", reason: "STACK_TEMPLATE_INVALID" },
      { field: "parameters.title", reason: "STACK_PARAMETER_INVALID" },
    ]);
    expect(unlocated.error).toBe(itMsgs.apps.reasons.STACK_TEMPLATE_INVALID);
    expect(unlocated.step).toBe("configure");
    expect(Object.keys(unlocated.fieldErrors)).toEqual(["param:title"]);
    expect(wizardErrorView(en, "QUOTA_EXCEEDED", [])).toEqual({ error: en.apps.codes.QUOTA_EXCEEDED, fieldErrors: {}, step: null });
    expect(wizardErrorView(en, "", []).error).toBe(en.errors.generic);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("an address held by someone else that names no row goes back to the addresses step with its sentence (%s)", (_l, m) => {
    expect(wizardErrorView(m, "DOMAIN_CONFLICT", [])).toEqual({ error: m.apps.codes.DOMAIN_CONFLICT, fieldErrors: {}, step: "domains" });
    expect(wizardErrorView(m, "CERTIFICATE_IN_USE", [{ field: "hostname" }])).toEqual({ error: m.apps.codes.CERTIFICATE_IN_USE, fieldErrors: {}, step: "domains" });
    expect(wizardErrorView(m, "DOMAIN_CONFLICT", [{ field: "name", reason: "name_taken" }]).step).toBe("configure");
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("a setting only the application decides reads as its own sentence on that field (%s)", (_l, m) => {
    const view = wizardErrorView(m, "VALIDATION_ERROR", [{ field: "parameters.port", reason: "PARAM_VALUE_NOT_CUSTOMER" }]);
    expect(view.fieldErrors).toEqual({ "param:port": m.apps.reasons.PARAM_VALUE_NOT_CUSTOMER });
    expect(view.error).toBe(m.apps.reasons.PARAM_VALUE_NOT_CUSTOMER);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("a key typed into a text setting reads as its own sentence on that field, and the banner stays generic (%s)", (_l, m) => {
    const message = "PARAM_VALUE_SECRET_LIKE: The value looks like a key or a token: give it as a private value, not as a setting.";
    const view = wizardErrorView(m, "VALIDATION_ERROR", [{ field: "parameters.greeting", message, reason: "STACK_PARAMETER_INVALID" }]);
    expect(view.fieldErrors).toEqual({ "param:greeting": m.apps.reasons.PARAM_VALUE_SECRET_LIKE });
    expect(view.error).toBe(m.apps.reasons.STACK_PARAMETER_INVALID);
    expect(view.step).toBe("configure");
    // Another refusal of a setting keeps the sentence of its reason, and so does a message that only mentions the code.
    const other = wizardErrorView(m, "VALIDATION_ERROR", [
      { field: "parameters.a", message: "PARAM_VALUE_BAD_TYPE: x", reason: "STACK_PARAMETER_INVALID" },
      { field: "parameters.b", message: "Not PARAM_VALUE_SECRET_LIKE: x", reason: "STACK_PARAMETER_INVALID" },
    ]);
    expect(other.fieldErrors).toEqual({ "param:a": m.apps.reasons.STACK_PARAMETER_INVALID, "param:b": m.apps.reasons.STACK_PARAMETER_INVALID });
  });
});

describe("AppWizard markup", () => {
  it("the steps are a numbered list with one current step, and the page has one h1, left-aligned at form width", () => {
    const out = html(wizard().tree);
    const list = out.match(/<ol[^>]*>.*?<\/ol>/)![0];
    expect(list).toContain(`aria-label="${en.apps.wizard.stepsLabel}"`);
    expect(list.match(/<li/g)!.length).toBeGreaterThan(1);
    expect(list.match(/aria-current="step"/g)).toHaveLength(1);
    expect([...list.matchAll(/<span aria-hidden="true"[^>]*>(\d|✓)<\/span>/g)].map((x) => x[1]).length).toBe(list.match(/<li/g)!.length);
    expect(out.match(/<h1/g)).toHaveLength(1);
    // the header keeps the page's width; only the form is limited (DESIGN.md, "Form page")
    expect(out).toMatch(/^<div class="space-y-6"><header[\s\S]*<\/header><div class="max-w-3xl space-y-6">/);
    expect(out).not.toContain("mx-auto");
  });

  it("configure: a labelled field per customer setting, write-only private inputs, never a hidden setting", () => {
    const out = html(wizard().tree);
    expect(out).toMatch(/aria-current="step"[^>]*><span[^>]*>\d<\/span><span>Configure/);
    expect(out).toMatch(/<section aria-labelledby="app-step-title"[^>]*><h2 id="app-step-title"[^>]*>Configure<\/h2>/);
    for (const id of ["app-name", ...PARAMS.filter((p) => p.customer).map((p) => `app-param-${p.key}`)]) {
      expect(out).toMatch(new RegExp(`<label[^>]*for="${id}"`));
      expect(out).toMatch(new RegExp(`id="${id}"[^>]*aria-describedby="${id}-note"`));
    }
    expect(out).toMatch(/id="app-name"[^>]*maxLength="64"/);
    expect(out).not.toContain("app-param-cache_size");
    expect(out).not.toContain("Cache size hidden");
    expect(out).toMatch(/<select[^>]*id="app-param-mode"/);
    expect(out).toMatch(/<input type="number"[^>]*id="app-param-port"[^>]*min="1024"[^>]*max="65535"/);
    expect(out).toMatch(/<input type="checkbox"[^>]*id="app-param-public"/);
    expect(out).toContain("Default: 8080");
    for (const key of ["admin_password", "api_token"]) {
      const input = out.match(new RegExp(`<input[^>]*id="app-param-${key}"[^>]*>`))![0];
      expect(input).toMatch(/type="password"/);
      expect(input).toMatch(/autoComplete="new-password"/i);
      expect(input).toMatch(/spellCheck="false"/i);
      expect(input).not.toMatch(/\svalue=/);
    }
    expect(out).toContain(t.secretHint);
    expect(out).not.toContain(t.secretKept);
    for (const key of ["admin_password", "api_token"]) expect(out).toMatch(new RegExp(`<input[^>]*id="app-param-${key}"[^>]*maxLength="16384"`));
  });

  it("configure: a field error is aria-invalid with its text; a private value typed before a step back is said to be kept", () => {
    const out = html(wizard({ 2: { port: "80" }, 3: ["admin_password"], 5: { "param:port": "Port out of range", name: t.required } }).tree);
    expect(out).toMatch(/id="app-param-port"[^>]*aria-invalid="true"/);
    expect(out).toMatch(/id="app-param-port-note"[^>]*>Port out of range</);
    expect(out).toMatch(/id="app-name"[^>]*aria-invalid="true"/);
    expect(out).toContain(t.secretKept);
  });

  it("typing a private value keeps it in the reference only, never in state", () => {
    const values = secretsRef({});
    const { tree, sets } = wizard({}, { 0: values });
    const input = els(tree).find((e) => e.props.id === "app-param-admin_password")!;
    (input.props.onChange as (e: unknown) => void)({ target: { value: PLANTED } });
    expect(values.current.get("admin_password")).toBe(PLANTED);
    expect(sets).toEqual([[3, ["admin_password"]]]);
    const after = wizard({ 3: ["admin_password"] }, { 0: values });
    const again = els(after.tree).find((e) => e.props.id === "app-param-admin_password")!;
    (again.props.onChange as (e: unknown) => void)({ target: { value: "" } });
    expect(values.current.has("admin_password")).toBe(false);
    expect(after.sets).toEqual([[3, []]]);
  });

  it("Next refuses a blank name and a missing required private value, else goes to Domains", () => {
    const blocked = wizard();
    click(blocked.tree, t.next);
    expect(blocked.sets).toEqual([[5, { name: t.required, "param:admin_password": t.required }]]);
    const ok = wizard({ 1: "team-notes", 3: ["admin_password"] });
    click(ok.tree, t.next);
    expect(ok.sets).toEqual([
      [5, {}],
      [0, "domains"],
    ]);
  });

  it("Next refuses a private value or a text setting that carries a platform process mark, and says why (ADR-0041)", () => {
    const values = secretsRef({ admin_password: "pw HP_TERMINAL_SESSION=term_", api_token: "APP_ENV=production\nPHP_CLI_SERVER_WORKERS=4\n" });
    const refused = wizard({ 1: "team-notes", 2: { title: "Board xHP_TASK_RUN=srun_1" }, 3: ["admin_password", "api_token"] }, { 0: values });
    click(refused.tree, t.next);
    expect(refused.sets).toEqual([[5, { "param:title": t.valueReserved, "param:admin_password": t.valueReserved }]]);
    expect(JSON.stringify(refused.sets)).not.toContain("term_");
    // The sentence names every mark, so it stays true when the list changes.
    // A customer page names no internal word of the panel (m5b-web-qa): the sentence says what to look for, not the marks.
    for (const m of [en, itMsgs]) {
      expect(m.apps.wizard.valueReserved).toContain("«HP_»");
      for (const mark of APP_STACK_PROCESS_MARKS) expect(m.apps.wizard.valueReserved).not.toContain(mark);
    }
  });

  it("Next refuses a private value shorter than the log reader masks and says so at its field (BUG-43)", () => {
    const short = "Zq9ab";
    expect(short).toHaveLength(APP_STACK_SECRET_MIN_LENGTH - 1);
    const values = secretsRef({ admin_password: short, api_token: `${short}c` });
    const refused = wizard({ 1: "team-notes", 3: ["admin_password", "api_token"] }, { 0: values });
    click(refused.tree, t.next);
    for (const m of [en, itMsgs]) expect(appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short")).toContain(String(APP_STACK_SECRET_MIN_LENGTH));
    expect(refused.sets).toEqual([[5, { "param:admin_password": appStackRefusalText(en, "VALIDATION_ERROR", "value_too_short") }]]);
    expect(JSON.stringify(refused.sets)).not.toContain(short);
  });

  it("Next accepts text that only looks like a mark: PHP settings, other HP_ text", () => {
    const values = secretsRef({ admin_password: "APP_ENV=production\nPHP_CLI_SERVER_WORKERS=4\n", api_token: "SHP_X=1 HP_HOME=/x" });
    for (const title of ["Corso PHP_8", "-d PHP_INI_SCAN_DIR=/x", "ends with HP_TERMINAL_"]) {
      const ok = wizard({ 1: "team-notes", 2: { title }, 3: ["admin_password", "api_token"] }, { 0: values });
      click(ok.tree, t.next);
      expect(ok.sets, title).toEqual([
        [5, {}],
        [0, "domains"],
      ]);
    }
  });

  it("domains: labelled hostname and target per row, a named remove button, blank rows dropped on Next", () => {
    const rows = [
      { hostname: "notes.example.test", target: 1 },
      { hostname: " ", target: 0 },
    ];
    const { tree, sets } = wizard({ 0: "domains", 4: rows, 5: { "domain:0": "Taken" } });
    const out = html(tree);
    expect(out).toContain(t.domainsHint);
    expect(out).toMatch(/<label[^>]*for="app-domain-0"[^>]*>Web address 1</);
    expect(out).toMatch(/id="app-domain-0"[^>]*inputMode="url"/i);
    expect(out).toMatch(/id="app-domain-0"[^>]*aria-invalid="true"/);
    expect(out).toContain("Taken");
    expect(out).toMatch(/<label[^>]*for="app-domain-0-target"/);
    expect(out).toContain("admin on port 9000");
    // the verbs of a repeated row take their icons, as the Templates forms do
    expect(out).toMatch(/<button[^>]*>(<svg[^>]*>.*?<\/svg>)Add an address</)
    expect(out).toMatch(/aria-label="Remove address 2"[^>]*>(<svg.*?<\/svg>)Remove</);
    click(tree, t.next);
    expect(sets).toContainEqual([4, [rows[0]]]);
    expect(sets).toContainEqual([0, "review"]);
    const single = html(wizard({ 0: "domains", 4: rows }, {}, { ...ENTRY, ingress: [ENTRY.ingress[0]!] }).tree);
    expect(single).not.toContain("app-domain-0-target");
    expect(html(wizard({ 0: "domains" }, {}, { ...ENTRY, ingress: [] }).tree)).toContain(t.noDomains);
  });

  it("Next on the addresses step checks each address like the server and names repeats; blank rows are skipped, the step stays", () => {
    const rows = [
      { hostname: "https://shop.example.com", target: 0 },
      { hostname: " ", target: 0 },
      { hostname: "Shop.example.com", target: 0 },
      { hostname: "shop.example.com.", target: 1 },
      { hostname: "shop", target: 0 },
    ];
    const { tree, sets } = wizard({ 0: "domains", 4: rows });
    click(tree, t.next);
    expect(sets).toEqual([[5, { "domain:0": t.domainInvalid, "domain:3": t.domainRepeated, "domain:4": t.domainInvalid }]]);
    const ok = wizard({ 0: "domains", 4: [{ hostname: " Shop.Example.com ", target: 0 }, { hostname: "", target: 0 }, { hostname: "bücher.example.test", target: 1 }] });
    click(ok.tree, t.next);
    expect(ok.sets).toContainEqual([5, {}]);
    expect(ok.sets).toContainEqual([0, "review"]);
  });

  it("review: values or defaults, «Set» for a typed private value, never the value itself, at any step", () => {
    const values = secretsRef({ admin_password: PLANTED });
    const state = { 1: "team-notes", 2: { port: "9000" }, 3: ["admin_password"], 4: [{ hostname: "Notes.example.test", target: 0 }] };
    const out = html(wizard({ ...state, 0: "review" }, { 0: values }).tree);
    expect(out).toContain("team-notes");
    expect(out).toContain("Notes, version 2");
    expect(out).toContain("9000");
    expect(out).toContain("Default: My notes");
    expect(out).toMatch(/Admin password<\/dt><dd[^>]*>Set</);
    expect(out).toMatch(/API token<\/dt><dd[^>]*>Not set</);
    expect(out).toContain("notes.example.test");
    expect(out).toContain("CPU 0.5 vCPU · Memory 256 MiB");
    expect(out).toContain(t.dataNote);
    expect(out).toContain(en.apps.wizard.backupNote);
    for (const step of ["configure", "domains", "review", "install"]) {
      for (const m of [en, itMsgs]) expect(html(wizard({ ...state, 0: step }, { 0: values }, ENTRY, m).tree, m)).not.toContain(PLANTED);
    }
  });
});

describe("AppWizard install", () => {
  const ready = { 0: "review", 1: " team-notes ", 2: { port: "9000" }, 3: ["admin_password", "api_token"], 4: [{ hostname: "Notes.Example.test", target: 0 }] };

  it("creates a draft without any private value, sends each one to its own route, then deploys and opens the application", async () => {
    answer({
      [BASE]: [accepted(201)],
      [`${BASE}/stk_a1/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")],
      [`${BASE}/stk_a1/deploy`]: [accepted(202)],
    });
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    const { tree, sets } = wizard(ready, { 0: values });
    await click(tree, t.install);
    const sent = calls();
    expect(sent.map((c) => c.url)).toEqual([BASE, `${BASE}/stk_a1/secrets`, `${BASE}/stk_a1/secrets`, `${BASE}/stk_a1/deploy`]);
    expect(sent[0]!.body).toEqual({
      templateVersionId: "atv_notes_2",
      name: "team-notes",
      parameters: [{ key: "port", value: 9000 }],
      domains: [{ hostname: "notes.example.test", componentKey: "web", port: 8080, compression: true }],
      deploy: false,
    });
    expect(sent[1]!.body).toEqual({ parameterKey: "admin_password", value: PLANTED });
    expect(sent[2]!.body).toEqual({ parameterKey: "api_token", value: `${PLANTED}-2` });
    expect(sent[3]!.body).toEqual({});
    for (const [i, c] of sent.entries()) {
      expect(c.method).toBe("POST");
      expect(c.headers["X-CSRF-Token"]).toBe("csrf");
      expect(c.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(c.url).not.toContain(PLANTED);
      if (i !== 1 && i !== 2) expect(JSON.stringify(c.body)).not.toContain(PLANTED);
    }
    expect(values.current.size).toBe(0);
    expect(sets).toContainEqual([8, "stk_a1"]);
    expect(sets).toContainEqual([3, []]);
    expect(JSON.stringify(sets)).not.toContain(PLANTED);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("without private values: one create with deploy:true, then the application page", async () => {
    answer({ [BASE]: [accepted(202)] });
    const { tree } = wizard({ ...ready, 3: [] }, {}, NO_SECRETS);
    await click(tree, t.install);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]!.body.deploy).toBe(true);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("a located 400 goes back to Configure with the field error; nothing else is sent", async () => {
    answer({ [BASE]: [refusal(400, "VALIDATION_ERROR", [{ field: "parameters.port", reason: "STACK_PARAMETER_INVALID" }])] });
    const { tree, sets } = wizard(ready, { 0: secretsRef({ admin_password: PLANTED }) });
    await click(tree, t.install);
    expect(calls()).toHaveLength(1);
    expect(sets).toContainEqual([5, { "param:port": en.apps.reasons.STACK_PARAMETER_INVALID }]);
    expect(sets).toContainEqual([0, "configure"]);
    expect(sets).toContainEqual([7, false]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("an address in use with no row named goes back to the addresses step with its sentence", async () => {
    answer({ [BASE]: [refusal(409, "DOMAIN_CONFLICT")] });
    const { tree, sets } = wizard({ ...ready, 3: [] }, {}, NO_SECRETS);
    await click(tree, t.install);
    expect(sets).toContainEqual([0, "domains"]);
    expect(sets).toContainEqual([6, en.apps.codes.DOMAIN_CONFLICT]);
    expect(sets).toContainEqual([7, false]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["en", "cpu_limit_reached", en],
    ["en", "memory_limit_reached", en],
    ["it", "cpu_limit_reached", itMsgs],
    ["it", "memory_limit_reached", itMsgs],
  ] as const)("a create refused for the processor or the memory of the plan shows its own sentence, not the generic limit (issue #151, %s %s)", async (_l, reason, m) => {
    answer({ [BASE]: [refusal(409, "QUOTA_EXCEEDED", [{ field: reason === "cpu_limit_reached" ? "cpuMilli" : "memoryBytes", reason }])] });
    const { tree, sets } = wizard({ ...ready, 3: [] }, {}, NO_SECRETS, m);
    await click(tree, m.apps.wizard.install);
    const shown = sets.find(([slot, v]) => slot === 6 && v !== null)?.[1];
    expect(shown).not.toBe(m.apps.codes.QUOTA_EXCEEDED);
    expect(shown).not.toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
    expect(shown).toBe(appStackRefusalText(m, "QUOTA_EXCEEDED", reason));
    expect(shown).toBe((m.apps.reasons as Record<string, string>)[reason]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("a create, a private value and a deploy refused for a token left over from an earlier sign-in say to reload the page, not that there is no permission (issue #180, %s)", async (l, m) => {
    answer({ [BASE]: [staleToken, accepted(201)], [`${BASE}/stk_a1/secrets`]: [staleToken], [`${BASE}/stk_a1/deploy`]: [staleToken] });
    const created = wizard({ ...ready, 3: [] }, {}, NO_SECRETS, m);
    await click(created.tree, m.apps.wizard.install);
    expect(created.sets).toContainEqual([6, RELOAD[l]]);
    expect(router.push).not.toHaveBeenCalled();

    const secret = wizard(ready, { 0: secretsRef({ admin_password: PLANTED }) }, ENTRY, m);
    await click(secret.tree, m.apps.wizard.install);
    expect(secret.sets).toContainEqual([5, { "param:admin_password": RELOAD[l] }]);

    const deploy = wizard({ ...ready, 0: "install", 3: [], 6: "x", 8: "stk_a1" }, {}, ENTRY, m);
    await click(deploy.tree, m.apps.wizard.retry);
    expect(deploy.sets).toContainEqual([6, RELOAD[l]]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("a refusal for lack of permission, with no reason or another one, still says so", async () => {
    answer({ [BASE]: [refusal(403, "PERMISSION_DENIED"), refusal(403, "PERMISSION_DENIED", [{ field: "x", reason: "protected" }])] });
    for (const m of [en, itMsgs]) {
      const { tree, sets } = wizard({ ...ready, 3: [] }, {}, NO_SECRETS, m);
      await click(tree, m.apps.wizard.install);
      expect(sets).toContainEqual([6, m.errors.PERMISSION_DENIED]);
      expect(sets.some(([, v]) => v === RELOAD.en || v === RELOAD.it)).toBe(false);
    }
  });

  it("keeps the create key after a lost reply or a 5xx, renews it after a 4xx", async () => {
    const keys = { current: {} as Record<string, string> };
    answer({ [BASE]: ["network", refusal(503, "UPSTREAM_UNAVAILABLE"), refusal(409, "ALREADY_EXISTS", [{ field: "name", reason: "name_taken" }]), accepted(202)] });
    const run = async () => {
      const { tree, sets } = wizard({ ...ready, 0: "install", 3: [], 6: "x" }, { 1: keys }, NO_SECRETS);
      await click(tree, t.retry);
      return sets;
    };
    expect(await run()).toContainEqual([6, t.createUnknown]);
    await run();
    expect(await run()).toContainEqual([5, { name: en.apps.reasons.name_taken }]);
    await run();
    const used = calls().map((c) => c.headers["Idempotency-Key"]);
    expect(used[1]).toBe(used[0]);
    expect(used[2]).toBe(used[0]);
    expect(used[3]).not.toBe(used[0]);
  });

  it("a private value that fails: the draft is kept, the error links to it, and a retry skips the create", async () => {
    answer({ [BASE]: [accepted(201)], [`${BASE}/stk_a1/secrets`]: [secretSaved("admin_password"), refusal(500, "INTERNAL")] });
    const values = secretsRef({ admin_password: PLANTED, api_token: "later" });
    const first = wizard(ready, { 0: values });
    await click(first.tree, t.install);
    expect(first.sets).toContainEqual([8, "stk_a1"]);
    expect(first.sets).toContainEqual([6, t.secretFailed]);
    expect(first.sets).toContainEqual([3, ["api_token"]]);
    expect(calls().map((c) => c.url)).not.toContain(`${BASE}/stk_a1/deploy`);
    expect([...values.current.keys()]).toEqual(["api_token"]);

    const failed = { ...ready, 0: "install", 3: ["api_token"], 6: t.secretFailed, 8: "stk_a1" };
    const out = html(wizard(failed, { 0: values }).tree);
    expect(out).toMatch(new RegExp(`role="alert"[^>]*>.*${t.secretFailed}`));
    expect(out).toMatch(/<a[^>]*href="\/apps\/stk_a1"[^>]*>(?:<svg.*?<\/svg>)?Open the application</);

    fetchMock.mockReset();
    answer({ [`${BASE}/stk_a1/secrets`]: [secretSaved("api_token")], [`${BASE}/stk_a1/deploy`]: [accepted(202)] });
    await click(wizard(failed, { 0: values }).tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([`${BASE}/stk_a1/secrets`, `${BASE}/stk_a1/deploy`]);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("a refused deploy says why and links to the draft", async () => {
    answer({ [`${BASE}/stk_a1/deploy`]: [refusal(400, "VALIDATION_ERROR", [{ reason: "STACK_SECRET_MISSING" }])] });
    const { tree, sets } = wizard({ ...ready, 0: "install", 3: [], 6: "x", 8: "stk_a1" });
    await click(tree, t.retry);
    expect(sets).toContainEqual([6, appStackRefusalText(en, "VALIDATION_ERROR", "STACK_SECRET_MISSING")]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("a draft whose version is no longer offered says to delete it and install again", async () => {
    answer({ [`${BASE}/stk_a1/deploy`]: [refusal(400, "VALIDATION_ERROR", [{ field: "templateVersionId", reason: "STACK_TEMPLATE_UNPUBLISHED" }])] });
    const { tree, sets } = wizard({ ...ready, 0: "install", 3: [], 6: "x", 8: "stk_a1" });
    await click(tree, t.retry);
    expect(sets).toContainEqual([6, en.apps.reasons.draftUnpublished]);
  });
});

/** What the customer can press or follow, in page order. */
const actions = (tree: ReactNode) => els(tree).filter((e) => typeof e.props.onClick === "function" || typeof e.props.href === "string").map(textOf);
const editable = (tree: ReactNode) => els(tree).filter((e) => typeof e.props.onChange === "function").map((e) => e.props.id);

describe("AppWizard of an application that opens its setup in the browser (#51)", () => {
  const WORDPRESS = APP_BUILT_IN_TEMPLATES.find((tpl) => tpl.slug === "wordpress-mariadb")!;
  const WP: CustomerAppTemplateDto = { ...NO_SECRETS, id: WORDPRESS.templateId, name: "WordPress", ingress: [{ componentKey: "wordpress", port: 80 }] };
  const named = { 1: "my-blog" };

  it("has no addresses step: Next from the settings goes to the review and Back from the review to the settings; the steps list leaves it out", () => {
    const forward = wizard(named, {}, WP);
    click(forward.tree, t.next);
    expect(forward.sets).toEqual([
      [5, {}],
      [0, "review"],
    ]);
    const back = wizard({ ...named, 0: "review" }, {}, WP);
    click(back.tree, t.back);
    expect(back.sets).toEqual([[0, "configure"]]);
    expect(html(wizard(named, {}, WP).tree)).not.toContain(t.step.domains);
    // Any other application keeps it.
    expect(html(wizard(named, {}, NO_SECRETS).tree)).toContain(t.step.domains);
    const other = wizard(named, {}, NO_SECRETS);
    click(other.tree, t.next);
    expect(other.sets).toContainEqual([0, "domains"]);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("the review says the address is added after the install, behind a password, and another application does not say it (%s)", (_l, m) => {
    const note = m.apps.wizard.addressAfterInstall;
    expect(note.length).toBeGreaterThan(40);
    expect(html(wizard({ ...named, 0: "review" }, {}, WP, m).tree, m)).toContain(note);
    expect(html(wizard({ ...named, 0: "review" }, {}, NO_SECRETS, m).tree, m)).not.toContain(note);
    expect(html(wizard({ ...named, 0: "configure" }, {}, WP, m).tree, m)).not.toContain(note);
  });

  it("installs with no address, whatever rows were typed before", async () => {
    answer({ [BASE]: [accepted(202)] });
    const { tree } = wizard({ ...named, 0: "review", 4: [{ hostname: "blog.example.test", target: 0 }] }, {}, WP);
    await click(tree, t.install);
    expect(calls()[0]!.body).toEqual({ templateVersionId: WP.versionId, name: "my-blog", parameters: [], domains: [], deploy: true });
  });
});

describe("AppWizard after the application is created", () => {
  const ready = { 0: "review", 1: " team-notes ", 2: { port: "9000" }, 3: ["admin_password", "api_token"], 4: [{ hostname: "Notes.Example.test", target: 0 }] };
  const AT = `${BASE}/stk_a1`;
  const hrefOf = (tree: ReactNode, label: string) => els(tree).find((e) => typeof e.props.href === "string" && textOf(e) === label)?.props.href;

  it("a private value lost to a server error: no way back to the earlier steps, the screen shows what was sent, Retry sends only what is left", async () => {
    answer({ [BASE]: [accepted(201)], [`${AT}/secrets`]: [refusal(503, "UPSTREAM_UNAVAILABLE")] });
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    const first = wizard(ready, { 0: values });
    await click(first.tree, t.install);
    expect(calls().map((c) => c.url)).toEqual([BASE, `${AT}/secrets`]);
    expect(calls()[0]!.body.name).toBe("team-notes");
    const lost = appStackRefusalText(en, "UPSTREAM_UNAVAILABLE");
    expect(first.sets).toContainEqual([8, "stk_a1"]);
    expect(first.sets).toContainEqual([6, t.secretFailed]);
    expect(first.sets.filter(([k]) => k === 0)).toEqual([[0, "install"]]);

    // An open earlier step would take a changed name into the summary and never send it: whatever step the state names, none opens.
    const failed = { ...ready, 0: "install", 5: { "param:admin_password": lost }, 6: t.secretFailed, 8: "stk_a1" };
    for (const step of ["install", "review", "domains", "configure"]) {
      const { tree } = wizard({ ...failed, 0: step }, { 0: values });
      expect(actions(tree), step).toEqual([t.openApp, t.retry]);
      expect(hrefOf(tree, t.openApp), step).toBe("/apps/stk_a1");
      expect(editable(tree), step).toEqual(["app-param-admin_password", "app-param-api_token"]);
      const out = html(tree);
      expect(out, step).toMatch(/aria-current="step"[^>]*><span[^>]*>\d<\/span><span>Install/);
      expect(out, step).toContain(t.created);
      expect(out, step).toMatch(/Application name<\/dt><dd[^>]*>team-notes</);
      expect(out, step).toMatch(/Listen port<\/dt><dd[^>]*>9000</);
      expect(out, step).toMatch(/<li>notes\.example\.test · web on port 8080<\/li>/);
      expect(out, step).toMatch(new RegExp(`Admin password</dt><dd[^>]*>${t.secretPending}<`));
      expect(out, step).toMatch(/id="app-param-admin_password"[^>]*aria-invalid="true"/);
      expect(out, step).toMatch(new RegExp(`id="app-param-admin_password-note"[^>]*>${lost}<`));
      expect(out, step).toMatch(new RegExp(`id="app-param-api_token-note"[^>]*>${t.secretHint} ${t.secretKept}<`));
      expect(out, step).not.toContain(PLANTED);
    }
    expect(first.sets).toContainEqual([5, { "param:admin_password": lost }]);

    fetchMock.mockReset();
    answer({ [`${AT}/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")], [`${AT}/deploy`]: [accepted(202)] });
    const retry = wizard(failed, { 0: values });
    await click(retry.tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([`${AT}/secrets`, `${AT}/secrets`, `${AT}/deploy`]);
    expect(calls().map((c) => c.body)).toEqual([{ parameterKey: "admin_password", value: PLANTED }, { parameterKey: "api_token", value: `${PLANTED}-2` }, {}]);
    expect(retry.sets).toContainEqual([9, ["admin_password", "api_token"]]);
    expect(values.current.size).toBe(0);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("a private value refused as too long: its field states the limit, the saved one reads «Saved» and is not sent again, Retry sends the value typed again", async () => {
    const tooLong = refusal(400, "VALIDATION_ERROR", [{ field: "value", reason: "value_too_long", limit: "environment" }]);
    answer({ [BASE]: [accepted(201)], [`${AT}/secrets`]: [secretSaved("admin_password"), tooLong] });
    const values = secretsRef({ admin_password: PLANTED, api_token: "x".repeat(5000) });
    const first = wizard(ready, { 0: values });
    await click(first.tree, t.install);
    const limit = format(en.apps.reasons.value_too_long, { max: APP_STACK_SECRET_ENV_LIMITS.secretBytes });
    expect(first.sets).toContainEqual([5, { "param:api_token": limit }]);
    expect(first.sets).toContainEqual([6, t.secretFailed]);
    expect(first.sets).toContainEqual([3, ["api_token"]]);
    expect(first.sets).toContainEqual([9, ["admin_password"]]);
    expect([...values.current.keys()]).toEqual(["api_token"]);

    const failed = { ...ready, 0: "install", 3: ["api_token"], 6: t.secretFailed, 8: "stk_a1", 9: ["admin_password"] };
    for (const m of [en, itMsgs]) {
      const text = appStackRefusalText(m, "VALIDATION_ERROR", "value_too_long");
      expect(text).toContain(String(APP_STACK_SECRET_ENV_LIMITS.secretBytes));
      const { tree } = wizard({ ...failed, 5: { "param:api_token": text }, 6: m.apps.wizard.secretFailed }, { 0: values }, ENTRY, m);
      expect(editable(tree)).toEqual(["app-param-api_token"]);
      const out = html(tree, m);
      expect(out).toMatch(new RegExp(`Admin password</dt><dd[^>]*>${m.apps.wizard.secretSaved}<`));
      expect(out).not.toContain(m.apps.wizard.required);
      expect(out).toMatch(/id="app-param-api_token"[^>]*aria-invalid="true"/);
      expect(out).toContain(`id="app-param-api_token-note" class="mt-1.5 text-caption text-down">${text}<`);
    }

    const retyped = { current: new Map<string, string>() };
    const again = wizard(failed, { 0: values, 2: retyped });
    const input = els(again.tree).find((e) => e.props.id === "app-param-api_token")!;
    (input.props.onChange as (e: unknown) => void)({ target: { value: "a shorter one" } });
    expect(again.sets).toEqual([]);
    expect(retyped.current.get("api_token")).toBe("a shorter one");
    fetchMock.mockReset();
    answer({ [`${AT}/secrets`]: [secretSaved("api_token")], [`${AT}/deploy`]: [accepted(202)] });
    await click(again.tree, t.retry);
    expect(calls().map((c) => c.body)).toEqual([{ parameterKey: "api_token", value: "a shorter one" }, {}]);
    expect(values.current.size).toBe(0);
    expect(retyped.current.size).toBe(0);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("a private value too long for what the store keeps names no number, one the application reads from its environment still names 4096 (issue #384)", async () => {
    for (const m of [en, itMsgs]) {
      const environment = format(m.apps.reasons.value_too_long, { max: APP_STACK_SECRET_ENV_LIMITS.secretBytes });
      const stored = m.apps.reasons.value_too_long_store;
      expect(stored).not.toMatch(/\d/);
      expect(environment).toContain(String(APP_STACK_SECRET_ENV_LIMITS.secretBytes));
      // A refusal that names no bound reads as the secrets panel reads it: no number.
      for (const [limit, text] of [["store", stored], ["environment", environment], [undefined, stored]] as const) {
        fetchMock.mockReset();
        answer({ [BASE]: [accepted(201)], [`${AT}/secrets`]: [refusal(400, "VALIDATION_ERROR", [{ field: "value", reason: "value_too_long", limit }])] });
        const values = secretsRef({ admin_password: "x".repeat(30_000), api_token: PLANTED });
        const first = wizard(ready, { 0: values }, ENTRY, m);
        await click(first.tree, m.apps.wizard.install);
        expect(first.sets, `${m === en ? "en" : "it"} ${String(limit)}`).toContainEqual([5, { "param:admin_password": text }]);
        expect(first.sets).toContainEqual([6, m.apps.wizard.secretFailed]);
        expect(calls().map((c) => c.url)).toEqual([BASE, `${AT}/secrets`]);
      }
    }
  });

  it("a field left empty keeps the value typed before; typing then clearing it goes back to that value", async () => {
    const values = secretsRef({ api_token: "kept" });
    const retyped = { current: new Map<string, string>() };
    const { tree } = wizard({ ...ready, 0: "install", 3: ["api_token"], 6: t.secretFailed, 8: "stk_a1", 9: ["admin_password"] }, { 0: values, 2: retyped });
    const input = els(tree).find((e) => e.props.id === "app-param-api_token")!;
    for (const value of ["k", "ke", "k", ""]) (input.props.onChange as (e: unknown) => void)({ target: { value } });
    answer({ [`${AT}/secrets`]: [secretSaved("api_token")], [`${AT}/deploy`]: [accepted(202)] });
    await click(tree, t.retry);
    expect(calls()[0]!.body).toEqual({ parameterKey: "api_token", value: "kept" });
  });

  it("a refused install after every value is saved: nothing is sent again but the install, the page says the application exists", async () => {
    answer({ [`${AT}/deploy`]: [refusal(409, "RESOURCE_LOCKED")] });
    const { tree, sets } = wizard({ ...ready, 0: "install", 3: [], 6: "x", 8: "stk_a1", 9: ["admin_password", "api_token"] });
    expect(editable(tree)).toEqual([]);
    const out = html(tree);
    expect(out).toMatch(new RegExp(`Admin password</dt><dd[^>]*>${t.secretSaved}<`));
    expect(out).toMatch(new RegExp(`API token</dt><dd[^>]*>${t.secretSaved}<`));
    expect(out).toContain(t.created);
    await click(tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([`${AT}/deploy`]);
    expect(sets).toContainEqual([6, en.apps.codes.RESOURCE_LOCKED]);
  });

  it("the install request keeps its key after a lost reply or a 5xx and gets a new one after a refusal", async () => {
    const keys = { current: {} as Record<string, string> };
    answer({ [`${AT}/deploy`]: ["network", refusal(503, "UPSTREAM_UNAVAILABLE"), refusal(409, "RESOURCE_LOCKED"), accepted(202)] });
    for (let i = 0; i < 4; i++) {
      const { tree } = wizard({ ...ready, 0: "install", 3: [], 6: "x", 8: "stk_a1", 9: ["admin_password", "api_token"] }, { 1: keys });
      await click(tree, t.retry);
    }
    expect(calls().map((c) => c.url)).toEqual(Array(4).fill(`${AT}/deploy`));
    const used = calls().map((c) => c.headers["Idempotency-Key"]);
    expect(used[1]).toBe(used[0]);
    expect(used[2]).toBe(used[0]);
    expect(used[3]).not.toBe(used[0]);
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it("a private value typed again with a text the panel keeps for itself is not sent: its field says why, as on the first step (ADR-0041)", async () => {
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    const retyped = { current: new Map<string, string>() };
    const state = { ...ready, 0: "install", 6: t.secretFailed, 8: "stk_a1" };
    const { tree, sets } = wizard(state, { 0: values, 2: retyped });
    const input = els(tree).find((e) => e.props.id === "app-param-api_token")!;
    (input.props.onChange as (e: unknown) => void)({ target: { value: "pw HP_TERMINAL_SESSION=term_" } });
    // What the web server answers for it: a refusal with no reason a page can show.
    answer({ [`${AT}/secrets`]: [secretSaved("admin_password"), refusal(400, "VALIDATION_ERROR")], [`${AT}/deploy`]: [accepted(202)] });
    await click(tree, t.retry);
    expect(calls()).toEqual([]);
    expect(sets).toContainEqual([5, { "param:api_token": t.valueReserved }]);
    expect(sets).toContainEqual([6, t.secretFailed]);
    expect(sets).toContainEqual([7, false]);
    expect(JSON.stringify(sets)).not.toContain("term_");
    expect(router.push).not.toHaveBeenCalled();
    const out = html(wizard({ ...state, 5: { "param:api_token": t.valueReserved } }, { 0: values, 2: retyped }).tree);
    expect(out).toContain(`id="app-param-api_token-note" class="mt-1.5 text-caption text-down">${t.valueReserved}<`);
    expect(actions(wizard(state, { 0: values, 2: retyped }).tree)).toEqual([t.openApp, t.retry]);
  });

  it("a private value typed again shorter than the log reader masks is not sent: its field says why, as on the first step (BUG-43)", async () => {
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    const retyped = { current: new Map<string, string>() };
    const state = { ...ready, 0: "install", 6: t.secretFailed, 8: "stk_a1" };
    const { tree, sets } = wizard(state, { 0: values, 2: retyped });
    const input = els(tree).find((e) => e.props.id === "app-param-api_token")!;
    (input.props.onChange as (e: unknown) => void)({ target: { value: "Zq9ab" } });
    answer({ [`${AT}/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")], [`${AT}/deploy`]: [accepted(202)] });
    await click(tree, t.retry);
    expect(calls()).toEqual([]);
    expect(sets).toContainEqual([5, { "param:api_token": appStackRefusalText(en, "VALIDATION_ERROR", "value_too_short") }]);
    expect(sets).toContainEqual([6, t.secretFailed]);
    expect(sets).toContainEqual([7, false]);
    expect(JSON.stringify(sets)).not.toContain("Zq9ab");
    expect(router.push).not.toHaveBeenCalled();
  });

  it("while a request runs the private values left cannot be typed into: a value typed meanwhile would be sent half-typed", () => {
    const state = { ...ready, 0: "install", 6: t.secretFailed, 8: "stk_a1" };
    const tag = (out: string, key: string) => out.match(new RegExp(`<input[^>]*id="app-param-${key}"[^>]*>`))![0];
    const running = html(wizard({ ...state, 6: null, 7: true }).tree);
    const idle = html(wizard(state).tree);
    for (const key of ["admin_password", "api_token"]) {
      expect(tag(running, key)).toMatch(/\sdisabled=""/);
      expect(tag(idle, key)).not.toMatch(/\sdisabled=""/);
    }
  });
});

describe("AppWizard when the create's outcome is unknown", () => {
  const ready = { 0: "review", 1: " team-notes ", 2: { port: "9000" }, 3: ["admin_password", "api_token"], 4: [{ hostname: "Notes.Example.test", target: 0 }] };
  const AT = `${BASE}/stk_a1`;
  /** The exact text each request carried. */
  const raw = () => fetchMock.mock.calls.map((c) => (c[1] as RequestInit).body);
  const keyOf = (i: number) => calls()[i]!.headers["Idempotency-Key"];

  it.each<[string, Answer]>([
    ["a lost reply", "network"],
    ["the panel's own timeout (504)", refusal(504, "INTERNAL_ERROR")],
    ["a reply that never came back (502)", refusal(502, "OPERATION_AMBIGUOUS")],
    ["a server error (500)", refusal(500, "INTERNAL")],
    ["a 201 whose body is not JSON", notJson(201)],
    ["a 201 whose body read breaks off", cut(201)],
  ])("%s closes every step: only Retry, with the text that says the panel does not know yet", async (_what, lost) => {
    const keys = { current: {} as Record<string, string> };
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    answer({ [BASE]: [lost] });
    const first = wizard(ready, { 0: values, 1: keys });
    await click(first.tree, t.install);
    const sent = calls()[0]!;
    expect(first.sets).toContainEqual([10, sent.body]);
    expect(first.sets).toContainEqual([6, t.createUnknown]);
    expect(first.sets).toContainEqual([7, false]);
    expect(first.sets.filter(([k]) => k === 0)).toEqual([[0, "install"]]);
    expect(first.sets.filter(([k]) => k === 5)).toEqual([[5, {}]]);
    expect(keys.current.create).toBe(sent.headers["Idempotency-Key"]);
    expect(JSON.stringify(first.sets)).not.toContain(PLANTED);

    // Whatever step the state names, none opens: a change there would go out under the same key.
    const unsure = { ...ready, 0: "install", 6: t.createUnknown, 10: sent.body };
    for (const step of ["install", "review", "domains", "configure"]) {
      for (const m of [en, itMsgs]) {
        const { tree } = wizard({ ...unsure, 0: step, 6: m.apps.wizard.createUnknown }, { 0: values }, ENTRY, m);
        // The list is where a create that did happen shows: the only way out the sentence points at.
        expect(actions(tree), step).toEqual([m.apps.wizard.appsLink, m.apps.wizard.retry]);
        expect(els(tree).find((e) => textOf(e) === m.apps.wizard.appsLink && typeof e.props.href === "string")?.props.href, step).toBe("/apps");
        expect(editable(tree), step).toEqual([]);
        const out = html(tree, m);
        expect(out, step).toMatch(new RegExp(`aria-current="step"[^>]*><span[^>]*>\\d</span><span>${m.apps.wizard.step.install}`));
        expect(out, step).toMatch(new RegExp(`role="alert"[^>]*>(<div[^>]*>)?<p>${m.apps.wizard.createUnknown}</p>`));
        expect(out, step).toMatch(new RegExp(`${m.apps.wizard.name}</dt><dd[^>]*>team-notes<`));
        expect(out, step).not.toContain(`>${m.apps.wizard.back}<`);
        expect(out, step).not.toContain(m.apps.wizard.created);
        expect(out, step).not.toContain(PLANTED);
      }
    }
  });

  it("Retry sends the same key with the very text of the first attempt, whatever the fields hold; the replay goes on to the private values and the install", async () => {
    const keys = { current: {} as Record<string, string> };
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    answer({
      [BASE]: [refusal(504, "INTERNAL_ERROR"), accepted(201)],
      [`${AT}/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")],
      [`${AT}/deploy`]: [accepted(202)],
    });
    const first = wizard(ready, { 0: values, 1: keys });
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    const changed = { 1: "other-notes", 2: { port: "9100" }, 4: [{ hostname: "other.example.test", target: 1 }] };
    const retry = wizard({ ...ready, ...changed, 0: "install", 6: t.createUnknown, 10: kept }, { 0: values, 1: keys });
    await click(retry.tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([BASE, BASE, `${AT}/secrets`, `${AT}/secrets`, `${AT}/deploy`]);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(raw()[1]).toBe(raw()[0]);
    expect(calls()[1]!.body).toMatchObject({ name: "team-notes", parameters: [{ key: "port", value: 9000 }], deploy: false });
    expect(calls().slice(2).map((c) => c.body)).toEqual([{ parameterKey: "admin_password", value: PLANTED }, { parameterKey: "api_token", value: `${PLANTED}-2` }, {}]);
    expect(retry.sets).toContainEqual([10, null]);
    expect(retry.sets).toContainEqual([8, "stk_a1"]);
    expect(values.current.size).toBe(0);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it.each<[string, Answer]>([
    ["is not JSON", notJson(201)],
    ["breaks off while it is read", cut(201)],
  ])("a 201 whose body %s is no known outcome: Retry sends the same key and the very text kept, and the replay goes on", async (_what, lost) => {
    const keys = { current: {} as Record<string, string> };
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    answer({
      [BASE]: [lost, accepted(201)],
      [`${AT}/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")],
      [`${AT}/deploy`]: [accepted(202)],
    });
    const first = wizard(ready, { 0: values, 1: keys });
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)?.[1];
    expect(kept).toEqual(calls()[0]!.body);
    expect(first.sets).toContainEqual([6, t.createUnknown]);
    expect(first.sets.filter(([k]) => k === 8)).toEqual([]);
    expect(keys.current.create).toBe(keyOf(0));
    expect(router.push).not.toHaveBeenCalled();

    const retry = wizard({ ...ready, 0: "install", 1: "other-notes", 6: t.createUnknown, 10: kept }, { 0: values, 1: keys });
    expect(editable(retry.tree)).toEqual([]);
    await click(retry.tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([BASE, BASE, `${AT}/secrets`, `${AT}/secrets`, `${AT}/deploy`]);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(raw()[1]).toBe(raw()[0]);
    expect(retry.sets).toContainEqual([8, "stk_a1"]);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it.each<[string, Answer, string]>([
    ["a role taken away (403)", refusal(403, "PERMISSION_DENIED"), en.errors.PERMISSION_DENIED],
    // A new sign-in in another tab leaves this page with a token of no use: the guard says so, and the page says to reload.
    // Reloading drops the kept key, so «trying again from this page is safe» no longer holds: its own sentence says to reload and look at the list.
    ["a token left over from an earlier sign-in (403)", staleToken, t.createStaleUnknown],
    // Signed out, every Retry here is refused: the sentence says to sign in again and look at the list.
    ["the session ended (401)", refusal(401, "UNAUTHENTICATED"), t.createSignedOut],
    ["a 401 whose body is not JSON", notJson(401), t.createSignedOut],
    // No sentence of their own here, only the generic one: the unknown one stays, it says more.
    ["a suspended account (403)", refusal(403, "ORGANIZATION_SUSPENDED"), en.errors.ORGANIZATION_SUSPENDED],
    // «Application not found» would say the create did not happen, which nobody knows.
    ["a membership removed (404)", refusal(404, "NOT_FOUND"), t.createUnknown],
    ["too many requests (429)", refusal(429, "RATE_LIMITED"), en.apps.codes.RATE_LIMITED],
    ["a 403 whose body is not JSON", notJson(403), t.createUnknown],
    // Only an application that holds the key answers this on a create: it may well exist, the list is where to look.
    ["a key already used for another request (409)", refusal(409, "IDEMPOTENCY_CONFLICT"), t.createUnknown],
  ])("a Retry answered by %s does not settle the create: the state, the key and the body stay, the answer's sentence shows, the next Retry sends the same", async (_what, said, text) => {
    const keys = { current: {} as Record<string, string> };
    const values = secretsRef({ admin_password: PLANTED, api_token: `${PLANTED}-2` });
    answer({
      [BASE]: ["network", said, accepted(201)],
      [`${AT}/secrets`]: [secretSaved("admin_password"), secretSaved("api_token")],
      [`${AT}/deploy`]: [accepted(202)],
    });
    const first = wizard(ready, { 0: values, 1: keys });
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    const unsure = { ...ready, 0: "install", 6: t.createUnknown, 10: kept };

    const again = wizard(unsure, { 0: values, 1: keys });
    await click(again.tree, t.retry);
    expect(again.sets.filter(([k]) => k === 10)).toEqual([[10, kept]]);
    expect(again.sets).toContainEqual([6, text]);
    expect(again.sets.filter(([k]) => k === 0 || k === 5 || k === 8)).toEqual([[5, {}]]);
    expect(keys.current.create).toBe(keyOf(0));

    // What that state offers: the list and Retry, no field, whatever step the state names.
    for (const step of ["install", "review", "configure"]) {
      const shown = wizard({ ...unsure, 0: step, 6: text }, { 0: values, 1: keys });
      expect(actions(shown.tree), step).toEqual([t.appsLink, t.retry]);
      expect(editable(shown.tree), step).toEqual([]);
      expect(html(shown.tree), step).toMatch(new RegExp(`role="alert"[^>]*>(<div[^>]*>)?<p>${text}</p>`));
    }

    const last = wizard({ ...unsure, 6: text }, { 0: values, 1: keys });
    await click(last.tree, t.retry);
    expect(calls().map((c) => c.url)).toEqual([BASE, BASE, BASE, `${AT}/secrets`, `${AT}/secrets`, `${AT}/deploy`]);
    expect([keyOf(1), keyOf(2)]).toEqual([keyOf(0), keyOf(0)]);
    expect([raw()[1], raw()[2]]).toEqual([raw()[0], raw()[0]]);
    expect(last.sets).toContainEqual([8, "stk_a1"]);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it.each([
    ["en", en, "Trying again from this page is safe"],
    ["it", itMsgs, "Riprovare da questa pagina è sicuro"],
  ] as const)("a Retry of an unknown create that meets a token left over from an earlier sign-in says to reload and look at the list, not that trying again here is safe (issue #180, %s)", async (_l, m, safe) => {
    const keys = { current: {} as Record<string, string> };
    answer({ [BASE]: ["network", staleToken] });
    const first = wizard(ready, { 0: secretsRef({ admin_password: PLANTED }), 1: keys }, ENTRY, m);
    await click(first.tree, m.apps.wizard.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    const again = wizard({ ...ready, 0: "install", 6: m.apps.wizard.createUnknown, 10: kept }, { 1: keys }, ENTRY, m);
    await click(again.tree, m.apps.wizard.retry);
    const shown = again.sets.filter(([k, v]) => k === 6 && v !== null).at(-1)![1] as string;
    expect(shown).toBe(m.apps.wizard.createStaleUnknown);
    expect(shown).toContain(`«${m.apps.wizard.appsLink}»`);
    expect(shown).not.toContain(safe);
    expect(again.sets.filter(([k]) => k === 10)).toEqual([[10, kept]]);
    expect(keys.current.create).toBe(keyOf(0));
  });

  it.each<[string, Answer, string]>([
    ["a refused setting (400)", refusal(400, "VALIDATION_ERROR", [{ field: "parameters.port", reason: "STACK_PARAMETER_INVALID" }]), "configure"],
    ["a version no longer offered (400)", refusal(400, "VALIDATION_ERROR", [{ field: "templateVersionId", reason: "STACK_TEMPLATE_UNPUBLISHED" }]), ""],
    ["an address in use (409)", refusal(409, "DOMAIN_CONFLICT"), "domains"],
    ["applications not offered on this server (422)", refusal(422, "NOT_SUPPORTED"), ""],
  ])("a Retry refused for %s settles the create: the state ends and the key is dropped", async (_what, said, step) => {
    const keys = { current: {} as Record<string, string> };
    answer({ [BASE]: ["network", said] });
    const first = wizard(ready, { 0: secretsRef({ admin_password: PLANTED }), 1: keys });
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    const again = wizard({ ...ready, 0: "install", 6: t.createUnknown, 10: kept }, { 1: keys });
    await click(again.tree, t.retry);
    expect(again.sets).toContainEqual([10, null]);
    expect(again.sets.filter(([k]) => k === 0)).toEqual(step ? [[0, step]] : []);
    expect(keys.current.create).toBeUndefined();
  });

  it("a first Install answered «key already used» (409) is settled like any other refusal: the key is dropped, no unknown state", async () => {
    const keys = { current: {} as Record<string, string> };
    answer({ [BASE]: [refusal(409, "IDEMPOTENCY_CONFLICT")] });
    const first = wizard(ready, { 0: secretsRef({ admin_password: PLANTED }), 1: keys });
    await click(first.tree, t.install);
    expect(first.sets.filter(([k]) => k === 10)).toEqual([[10, null]]);
    expect(first.sets).toContainEqual([6, en.apps.codes.IDEMPOTENCY_CONFLICT]);
    expect(keys.current.create).toBeUndefined();
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("signed out while the outcome is unknown, the sentence says to sign in again and open the list, whose link stays (%s)", (_l, m) => {
    const w = m.apps.wizard;
    expect(w.createSignedOut).toContain(`«${w.appsLink}»`);
    const { tree } = wizard({ ...ready, 0: "install", 6: w.createSignedOut, 10: { name: "team-notes" } }, {}, ENTRY, m);
    expect(actions(tree)).toEqual([w.appsLink, w.retry]);
    expect(html(tree, m)).toMatch(new RegExp(`role="alert"[^>]*>(<div[^>]*>)?<p>${w.createSignedOut}</p>`));
  });

  it("without private values the replay of a create sent to install opens the application page", async () => {
    const keys = { current: {} as Record<string, string> };
    answer({ [BASE]: ["network", accepted(202)] });
    const first = wizard({ ...ready, 3: [] }, { 1: keys }, NO_SECRETS);
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    expect(kept).toMatchObject({ deploy: true });
    await click(wizard({ ...ready, 0: "install", 1: "other-notes", 3: [], 6: t.createUnknown, 10: kept }, { 1: keys }, NO_SECRETS).tree, t.retry);
    expect(calls()).toHaveLength(2);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(raw()[1]).toBe(raw()[0]);
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });

  it("a Retry that ends unknown again stays closed under the same key; a refusal opens the steps with its reason and the next Install uses a new key", async () => {
    const keys = { current: {} as Record<string, string> };
    const values = secretsRef({ admin_password: PLANTED });
    answer({
      [BASE]: ["network", refusal(503, "UPSTREAM_UNAVAILABLE"), refusal(409, "ALREADY_EXISTS", [{ field: "name", reason: "name_taken" }]), accepted(201)],
      [`${AT}/secrets`]: [secretSaved("admin_password")],
      [`${AT}/deploy`]: [accepted(202)],
    });
    const first = wizard({ ...ready, 3: ["admin_password"] }, { 0: values, 1: keys });
    await click(first.tree, t.install);
    const kept = first.sets.find(([k]) => k === 10)![1];
    const unsure = { ...ready, 0: "install", 3: ["admin_password"], 6: t.createUnknown, 10: kept };

    const again = wizard(unsure, { 0: values, 1: keys });
    await click(again.tree, t.retry);
    expect(again.sets).toContainEqual([10, kept]);
    expect(again.sets).toContainEqual([6, t.createUnknown]);
    expect(again.sets.filter(([k]) => k === 10)).toEqual([[10, kept]]);

    const refused = wizard(unsure, { 0: values, 1: keys });
    await click(refused.tree, t.retry);
    expect(refused.sets).toContainEqual([10, null]);
    expect(refused.sets).toContainEqual([5, { name: en.apps.reasons.name_taken }]);
    expect(refused.sets).toContainEqual([6, en.apps.reasons.name_taken]);
    expect(refused.sets).toContainEqual([0, "configure"]);
    expect(keys.current.create).toBeUndefined();
    const open = wizard({ ...unsure, 0: "configure", 5: { name: en.apps.reasons.name_taken }, 6: en.apps.reasons.name_taken, 10: null }, { 0: values, 1: keys });
    expect(editable(open.tree)).toContain("app-name");
    expect(actions(open.tree)).toEqual([t.back, t.next]);

    const renamed = wizard({ ...ready, 1: "team-notes-2", 3: ["admin_password"] }, { 0: values, 1: keys });
    await click(renamed.tree, t.install);
    expect(calls().map((c) => c.url)).toEqual([BASE, BASE, BASE, BASE, `${AT}/secrets`, `${AT}/deploy`]);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).toBe(keyOf(0));
    expect(keyOf(3)).not.toBe(keyOf(0));
    expect(raw()[2]).toBe(raw()[0]);
    expect(calls()[3]!.body.name).toBe("team-notes-2");
    expect(router.push).toHaveBeenCalledWith("/apps/stk_a1");
  });
});

describe("AppWizard of a built-in database (#68)", () => {
  // A database's password is one the customer sets: the install form offers to suggest it, the same way the address forms do (#347).
  const DATABASE: CustomerAppTemplateDto = {
    ...ENTRY,
    id: "atpl_mariadb",
    name: "Database MariaDB",
    category: "database",
    hasIngress: false,
    ingress: [],
    componentCount: 1,
    components: [{ key: "mariadb", cpuMilli: 500, memoryBytes: String(256 * 2 ** 20) }],
    parameters: [
      { key: "database_password", label: "Database password", type: "secret", required: true, customer: true },
      { key: "admin_password", label: "Administrator password", type: "secret", required: true, customer: true },
    ],
  };
  const suggestions = (tree: ReactNode) => els(tree).filter((e) => e.type === RoutePasswordSuggest);
  /** A stand-in for the password field of the page: what the suggestion writes into. */
  const field = () => ({ value: "", type: "password" });

  it("every private value of a database is offered a suggestion beside its field, with the line that says to copy it now", () => {
    const { tree } = wizard({}, {}, DATABASE);
    const found = suggestions(tree);
    expect(found.map((e) => e.props.id)).toEqual(["app-param-database_password", "app-param-admin_password"]);
    // Each field has its own reference, so a suggestion lands in its own field only.
    const refs = found.map((e) => e.props.fieldRef);
    expect(refs[0]).not.toBe(refs[1]);
    for (const [i, key] of ["database_password", "admin_password"].entries()) {
      const input = els(tree).find((e) => e.props.id === `app-param-${key}`)!;
      expect(input.props.ref).toBe(refs[i]);
      expect(input.props.type).toBe("password");
    }
    const out = html(tree);
    for (const key of ["database_password", "admin_password"]) {
      expect(out).toContain(`id="app-param-${key}-suggest"`);
      expect(out).toMatch(new RegExp(`id="app-param-${key}-note"[^>]*>${t.databaseSecretHint}<`));
      expect(out).toMatch(new RegExp(`aria-describedby="app-param-${key}-note"`));
    }
    expect(out.match(new RegExp(`>${en.apps.domains.options.suggest}<`, "g"))).toHaveLength(2);
    // Two password fields, so each pair of buttons names its own field (a screen reader tells them apart).
    for (const e of found) expect(e.props.fieldLabel).toBe(els(tree).find((x) => x.props.htmlFor === e.props.id)!.props.children);
    expect(new Set(found.map((e) => e.props.fieldLabel)).size).toBe(2);
    expect(t.databaseSecretHint).toMatch(/cannot show|can't show/);
    expect(t.databaseSecretHint).toMatch(/copy/i);
    expect(t.databaseSecretHint).not.toBe(t.secretHint);
    // A private value typed before a step back keeps its «kept» sentence after the new line.
    expect(html(wizard({ 3: ["database_password"] }, {}, DATABASE).tree)).toContain(`${t.databaseSecretHint} ${t.secretKept}`);
  });

  it("the other applications keep the sentence they had and offer no suggestion", () => {
    const { tree } = wizard();
    expect(suggestions(tree)).toEqual([]);
    const out = html(tree);
    expect(out).not.toContain(en.apps.domains.options.suggest);
    expect(out).not.toContain(t.databaseSecretHint);
    expect(out).toMatch(new RegExp(`id="app-param-admin_password-note"[^>]*>${t.secretHint}<`));
    for (const key of ["admin_password", "api_token"]) {
      expect(els(tree).find((e) => e.props.id === `app-param-${key}`)!.props.ref).toBeUndefined();
    }
  });

  it("a suggestion is written into its field and into the reference of private values, never into state", () => {
    const values = secretsRef({});
    const { tree, sets } = wizard({}, { 0: values }, DATABASE);
    const [first, second] = suggestions(tree);
    // The real component, called once with stand-in hooks: its button writes the password into the field the wizard gave it.
    const box = field();
    (first!.props.fieldRef as { current: unknown }).current = box;
    const own = callHooks(RoutePasswordSuggest as (p: Record<string, unknown>) => ReactNode, first!.props, {}, {}, en);
    const suggest = els(own.tree).find((e) => e.props.id === "app-param-database_password-suggest")!;
    (suggest.props.onClick as () => void)();
    expect(box.value).toMatch(/^[A-HJ-NP-Za-km-z2-9]{20}$/);
    expect(box.type).toBe("text");
    expect(values.current.get("database_password")).toBe(box.value);
    expect(values.current.has("admin_password")).toBe(false);
    expect(sets).toEqual([[3, ["database_password"]]]);
    expect(JSON.stringify(sets)).not.toContain(box.value);

    // The other field is suggested its own password; the first one is not touched.
    const other = field();
    (second!.props.fieldRef as { current: unknown }).current = other;
    const again = callHooks(RoutePasswordSuggest as (p: Record<string, unknown>) => ReactNode, second!.props, {}, {}, en);
    (els(again.tree).find((e) => e.props.id === "app-param-admin_password-suggest")!.props.onClick as () => void)();
    expect(other.value).toMatch(/^[A-HJ-NP-Za-km-z2-9]{20}$/);
    expect(other.value).not.toBe(box.value);
    expect(values.current.get("admin_password")).toBe(other.value);
    expect(values.current.get("database_password")).toBe(box.value);
    // A suggestion is a password like any typed one: the length and mark checks of Next apply, and it passes them.
    expect(box.value.length).toBeGreaterThanOrEqual(APP_STACK_SECRET_MIN_LENGTH);
    expect(box.value).not.toMatch(APP_STACK_PROCESS_MARK_PATTERN);
  });

  it("a password suggested for a private value left to type again goes into the values typed again, as a typed one", () => {
    const retyped = { current: new Map<string, string>() };
    const values = secretsRef({ database_password: "kept-before" });
    const state = { 0: "install", 1: "orders-db", 3: ["database_password", "admin_password"], 6: t.secretFailed, 8: "stk_a1", 9: ["admin_password"] };
    const { tree, sets } = wizard(state, { 0: values, 2: retyped }, DATABASE);
    const [only] = suggestions(tree);
    expect(only!.props.id).toBe("app-param-database_password");
    const box = field();
    (only!.props.fieldRef as { current: unknown }).current = box;
    // The suggestion component writes the password into the field, then calls onSuggest with the field's value.
    box.value = "Qk7mP3xT9wRz4vNc8bHs";
    (only!.props.onSuggest as () => void)();
    expect(retyped.current.get("database_password")).toBe("Qk7mP3xT9wRz4vNc8bHs");
    expect(values.current.get("database_password")).toBe("kept-before");
    expect(sets).toEqual([]);
  });

  it("a suggestion cannot be asked for while a request runs", () => {
    const { tree } = wizard({ 0: "install", 3: ["database_password", "admin_password"], 7: true, 8: "stk_a1" }, {}, DATABASE);
    for (const e of suggestions(tree)) expect(e.props.busy).toBe(true);
    expect(suggestions(wizard({}, {}, DATABASE).tree).map((e) => e.props.busy)).toEqual([false, false]);
  });

  it("the sentences exist in both languages, with the same keys, and the Italian one is Italian", () => {
    for (const key of ["databaseSecretHint", "databaseSecretSuggested"] as const) {
      expect(en.apps.wizard[key], key).toMatch(/\S/);
      expect(itMsgs.apps.wizard[key], key).toMatch(/\S/);
      expect(itMsgs.apps.wizard[key], key).not.toBe(en.apps.wizard[key]);
    }
    expect(itMsgs.apps.wizard.databaseSecretHint).toMatch(/copia/i);
    const out = html(wizard({}, {}, DATABASE, itMsgs).tree, itMsgs);
    expect(out).toContain(itMsgs.apps.wizard.databaseSecretHint);
    expect(out).toContain(itMsgs.apps.domains.options.suggest);
    expect(out).not.toContain(en.apps.wizard.databaseSecretHint);
  });
});

describe("wizard page", () => {
  const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const fail = (status: number, code: string) => ({ ok: false, status, error: { error: { code } } });
  const page = () => AppWizardPage({ params: Promise.resolve({ templateId: "atpl_notes" }) });

  it("reads the catalog entry of the customer's account and renders the wizard", async () => {
    fetchUpstream.mockResolvedValue(ok(ENTRY));
    const out = html(await page());
    expect(fetchUpstream.mock.calls.map(([p]) => p)).toEqual([`v1/organizations/${ORG}/app-templates/atpl_notes`]);
    expect(out).toContain('id="app-name"');
  });

  it("404 → notFound, 422 NOT_SUPPORTED → notice, other errors → load error, flag off → notice and no read", async () => {
    fetchUpstream.mockResolvedValue(fail(404, "NOT_FOUND"));
    await expect(page()).rejects.toThrow("NEXT_NOT_FOUND");
    fetchUpstream.mockResolvedValue(fail(422, "NOT_SUPPORTED"));
    expect(html(await page())).toContain(en.apps.unavailable.off);
    fetchUpstream.mockResolvedValue(fail(500, "INTERNAL"));
    expect(html(await page())).toContain(en.shell.loadErrorTitle);
    expect(html(await page())).toMatch(new RegExp(`<h1[^>]*>${en.apps.catalog.title}</h1>`));
    fetchUpstream.mockClear();
    mockData.getCustomerContext.mockResolvedValue({ session: { csrfToken: "csrf" }, orgId: ORG, loadError: false, capabilities: null, support: null });
    expect(html(await page())).toContain(en.apps.unavailable.off);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a failed session read is the load error, not the «off» notice; an id that is not one path segment is not found; neither reads", async () => {
    mockData.getCustomerContext.mockResolvedValue({ session: { csrfToken: "csrf" }, orgId: null, loadError: true, capabilities: null, support: null });
    const h = html(await page());
    expect(h).toContain(en.shell.loadErrorTitle);
    expect(h).not.toContain(en.apps.unavailable.off);
    mockData.getCustomerContext.mockResolvedValue({ session: { csrfToken: "csrf" }, orgId: ORG, loadError: false, capabilities: { applicationStacksAvailable: true }, support: null });
    for (const templateId of ["..", ".", "a/b"])
      await expect(AppWizardPage({ params: Promise.resolve({ templateId }) }), templateId).rejects.toThrow("NEXT_NOT_FOUND");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("browser storage", () => {
  it("no customer application file touches localStorage, sessionStorage or cookies", () => {
    const src = path.resolve(__dirname, "../src");
    const files = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const all = ["components/app-stacks", "app/(customer)/apps"].flatMap((d) => files(path.join(src, d)));
    expect(all.map((f) => path.relative(src, f))).toContain("components/app-stacks/app-wizard.tsx");
    for (const f of all) expect(fs.readFileSync(f, "utf-8"), f).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
  });
});
