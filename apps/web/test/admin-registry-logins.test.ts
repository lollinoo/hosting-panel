import * as React from "react";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegistryLoginDto } from "@hosting-panel/contracts";

const keyedSend = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const getServerSession = vi.hoisted(() => vi.fn());
const getRequestLocale = vi.hoisted(() => vi.fn());
const redirect = vi.hoisted(() => vi.fn());
const fetchLogins = vi.hoisted(() => vi.fn());
const fetchMe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/admin/registry-logins",
  redirect: (...a: unknown[]) => redirect(...a),
}));
vi.mock("@/lib/branding", () => ({ getBranding: async () => ({ name: "Studio Rossi", accent: "blue" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...a: unknown[]) => getRequestLocale(...a) }));
vi.mock("@/lib/server-api", () => ({
  fetchServerAdminRegistryLogins: (...a: unknown[]) => fetchLogins(...a),
  fetchServerMe: (...a: unknown[]) => fetchMe(...a),
}));
// Radix renders its content through a portal, which static markup skips: a stand-in that honours `open`.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? children : null),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import AdminRegistryLoginsPage, { generateMetadata } from "@/app/admin/registry-logins/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { RowActionsItem } from "@/components/ui/row-actions";
import {
  AddLoginForm,
  RegistryLogins,
  RemoveLoginDialog,
  ReplaceLoginDialog,
  TestLoginDialog,
  loginRequest,
  registryLoginErrorText,
  removeBodyText,
} from "@/components/admin/registry-logins";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const NOW = "2026-12-01T10:00:00.000Z";
const ID1 = `rlg_${"a".repeat(32)}`;
const ID2 = `rlg_${"b".repeat(32)}`;
const TOKEN = "ghp_SECRET-token-value-1234567890";
const BASE = "/api/admin/registry-logins";
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const login = (over: Partial<RegistryLoginDto> = {}): RegistryLoginDto => ({
  id: ID1,
  host: "ghcr.io",
  username: "deploy-bot",
  tokenSet: true,
  publishedTemplateVersions: 0,
  updatedAt: NOW,
  ...over,
});
const LOGINS = { logins: [login(), login({ id: ID2, host: "registry.example.com", username: "ci", publishedTemplateVersions: 3 })] };

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
type Effect = () => void | (() => void);
/** Calls a component once with stand-in hooks; `state` overrides the initial value of a useState slot, `refs` keeps useRef slots across calls. */
function callHooks<P, R>(C: (p: P) => R, props: P, m: Messages = en, state: Record<number, unknown> = {}, refs: Array<{ current: unknown }> = []) {
  let s = 0;
  let r = 0;
  const sets: Array<[number, unknown]> = [];
  const effects: Effect[] = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => (refs[r++] ??= { current: v }),
    useEffect: (f: Effect) => void effects.push(f),
    useContext: () => ctx,
  };
  try {
    return { out: C(props), sets, effects };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
/** Elements of a tree; a closed dialog hides its content. */
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const e = node as El;
  if (e.type === Dialog && !e.props.open) return [e];
  return [e, ...els(e.props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const button = (tree: unknown, text: string) => els(tree).find((e) => e.type === Button && textOf(e) === text);
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const wrap = (m: Messages, child: ReactElement) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const event = () => ({ preventDefault() {} });
const call = async (fn: unknown, ...a: unknown[]) => (fn as (...x: unknown[]) => Promise<void> | void)(...a);
/** A refs array holding RegistryLogins's four useRef slots: keys, busy, replace username, replace token. */
const loginRefs = (username = "deploy-bot", token = "") => {
  const refs: Array<{ current: unknown }> = [];
  refs[2] = { current: { value: username } };
  refs[3] = { current: { value: token } };
  return refs;
};
const props = (over: Record<string, unknown> = {}) => ({ csrfToken: "csrf", initial: LOGINS, ...over });
const openDialog = (kind: "replace" | "test" | "remove", l: RegistryLoginDto = login()) => ({ 3: { kind, login: l } });

beforeEach(() => {
  keyedSend.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
  getServerSession.mockReset();
  getRequestLocale.mockReset();
  redirect.mockReset();
  fetchLogins.mockReset();
  fetchMe.mockReset();
  redirect.mockImplementation((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  });
  getServerSession.mockResolvedValue({
    accessToken: "tok",
    csrfToken: "csrf",
    user: { id: "u1", email: "admin@example.test", name: "Admin", isServerAdmin: true, mustChangePassword: false, locale: "en" },
  });
  getRequestLocale.mockResolvedValue("en");
  fetchLogins.mockResolvedValue(LOGINS);
  fetchMe.mockResolvedValue({ platformCapabilities: { applicationTemplatesAvailable: true } });
});
afterEach(() => vi.unstubAllGlobals());

describe("loginRequest", () => {
  it("each action is one write to the proxy with its own key name", () => {
    expect(loginRequest({ kind: "add", host: "ghcr.io", username: "bot", token: "t" })).toEqual({
      name: "add",
      method: "POST",
      url: BASE,
      body: { host: "ghcr.io", username: "bot", token: "t" },
    });
    expect(loginRequest({ kind: "replace", id: ID1, username: "bot2", token: "t2" })).toEqual({
      name: `replace:${ID1}`,
      method: "PUT",
      url: `${BASE}/${ID1}`,
      body: { username: "bot2", token: "t2" },
    });
    expect(loginRequest({ kind: "test", id: ID1, image: "ghcr.io/acme/app:1.0" })).toEqual({
      name: `test:${ID1}`,
      method: "POST",
      url: `${BASE}/${ID1}/test`,
      body: { image: "ghcr.io/acme/app:1.0" },
    });
  });

  it("a removal sends an empty JSON object: the proxy asks every keyed write for a body", () => {
    expect(loginRequest({ kind: "remove", id: ID2 })).toEqual({ name: `remove:${ID2}`, method: "DELETE", url: `${BASE}/${ID2}`, body: {} });
  });

  it("an id is encoded into the path, and the token is only ever in the body of an add or a replace", () => {
    expect(loginRequest({ kind: "remove", id: "a/../b" }).url).toBe(`${BASE}/a%2F..%2Fb`);
    for (const a of [loginRequest({ kind: "remove", id: ID1 }), loginRequest({ kind: "test", id: ID1, image: "ghcr.io/a/b:1" })]) {
      expect(JSON.stringify(a)).not.toContain("token");
    }
  });
});

describe("registryLoginErrorText", () => {
  const cases: Array<[string, { code: string; field?: string; reason?: string }, (m: Messages) => string]> = [
    ["a lost answer", { code: "" }, (m) => m.admin.registryLogins.errors.lost],
    ["a second login for a host", { code: "ALREADY_EXISTS", field: "host" }, (m) => m.admin.registryLogins.errors.exists],
    ["a login that is gone", { code: "NOT_FOUND" }, (m) => m.admin.registryLogins.errors.gone],
    ["applications off", { code: "NOT_SUPPORTED" }, (m) => m.admin.registryLogins.errors.notSupported],
    ["the executor cannot answer", { code: "DOCKER_ENGINE_UNAVAILABLE" }, (m) => m.admin.registryLogins.errors.lookupFailed],
    ["a bad host", { code: "VALIDATION_ERROR", field: "host" }, (m) => m.admin.registryLogins.errors.host],
    ["a bad username", { code: "VALIDATION_ERROR", field: "username" }, (m) => m.admin.registryLogins.errors.credentials],
    ["a bad token", { code: "VALIDATION_ERROR", field: "token" }, (m) => m.admin.registryLogins.errors.credentials],
    ["an invalid image", { code: "VALIDATION_ERROR", field: "image", reason: "invalid" }, (m) => m.admin.registryLogins.errors.imageInvalid],
    ["an image on a registry that is not public", { code: "VALIDATION_ERROR", field: "image", reason: "registry_not_public" }, (m) => m.admin.registryLogins.errors.imageNotPublic],
    ["an image of another registry", { code: "VALIDATION_ERROR", field: "image", reason: "host_mismatch" }, (m) => m.admin.registryLogins.errors.imageOtherRegistry],
    ["a refused CSRF token", { code: "PERMISSION_DENIED" }, (m) => m.errors.PERMISSION_DENIED],
  ];

  it.each(locales)("says what happened, in words of its own, with no placeholder left (%s)", (_l, m) => {
    const seen = new Set<string>();
    for (const [name, failure, want] of cases) {
      const text = registryLoginErrorText(m, failure);
      expect(text, name).toBe(want(m));
      expect(text, name).not.toMatch(/[{}]|undefined|\bnull\b/);
      seen.add(text);
    }
    // A bad username and a bad token share one sentence; every other case has its own.
    expect(seen.size).toBe(cases.length - 1);
  });

  it("an unknown code falls back to the shared sentence of the code", () => {
    expect(registryLoginErrorText(en, { code: "INTERNAL_ERROR" })).toBe(en.errors.INTERNAL_ERROR);
  });
});

describe("removeBodyText", () => {
  it.each(locales)("tells how many published template versions name the host, and says nothing about a count of none (%s)", (_l, m) => {
    const t = m.admin.registryLogins.remove;
    expect(removeBodyText(m, { host: "ghcr.io", publishedTemplateVersions: 0 })).toBe(t.body);
    expect(removeBodyText(m, { host: "ghcr.io", publishedTemplateVersions: 1 })).toBe(format(t.bodyInUseOne, { host: "ghcr.io" }));
    const many = removeBodyText(m, { host: "ghcr.io", publishedTemplateVersions: 7 });
    expect(many).toBe(format(t.bodyInUse, { count: 7, host: "ghcr.io" }));
    expect(many).toContain("7");
    expect(many).toContain("ghcr.io");
    for (const text of [t.body, many, removeBodyText(m, { host: "ghcr.io", publishedTemplateVersions: 1 })]) expect(text).not.toMatch(/[{}]/);
  });
});

describe("the list", () => {
  it.each(locales)("shows each login with its registry, username, a token-set badge, its template versions and its date (%s)", (_l, m) => {
    const markup = wrap(m, createElement(RegistryLogins, props()));
    const t = m.admin.registryLogins;
    expect(markup).toContain(t.saved);
    for (const heading of Object.values(t.columns)) expect(markup).toContain(`>${heading}<`);
    expect(markup).toContain(">ghcr.io<");
    expect(markup).toContain(">registry.example.com<");
    expect(markup).toContain(">deploy-bot<");
    expect(markup).toContain(">ci<");
    expect(markup.match(new RegExp(`>${t.tokenSet}<`, "g"))).toHaveLength(2);
    expect(markup).toContain(">3<");
    expect(markup).toContain("2026");
    // One menu per row, named by its registry; its items are in the closed menu.
    expect(markup).toContain(`aria-label="${format(t.actionsFor, { host: "ghcr.io" })}"`);
    expect(markup).toContain(`aria-label="${format(t.actionsFor, { host: "registry.example.com" })}"`);
    expect(markup).not.toContain(`>${t.remove.button}<`);
    expect(markup).not.toMatch(/[{}]|undefined/);
  });

  it.each(locales)("an empty list says so and keeps the form to add one (%s)", (_l, m) => {
    const markup = wrap(m, createElement(RegistryLogins, props({ initial: { logins: [] } })));
    expect(markup).toContain(m.admin.registryLogins.empty);
    expect(markup).not.toContain("<table");
    expect(markup).toContain(m.admin.registryLogins.add.submit);
  });

  it("never renders the token, whatever the page was handed", () => {
    const leaky = { logins: [{ ...login(), token: TOKEN, encryptedToken: TOKEN }] } as never;
    for (const m of [en, itMsgs]) {
      expect(wrap(m, createElement(RegistryLogins, props({ initial: leaky })))).not.toContain(TOKEN);
    }
  });

  it("the token fields are password inputs with no value, and the dialogs start with an empty token", () => {
    const form = wrap(en, createElement(AddLoginForm, { busy: false, disabled: false, error: null, onAdd: async () => true }));
    expect(form).toMatch(/<input[^>]*id="registry-login-token"[^>]*type="password"|<input[^>]*type="password"[^>]*id="registry-login-token"/);
    const replace = wrap(
      en,
      createElement(ReplaceLoginDialog, {
        login: login(),
        busy: false,
        error: null,
        usernameRef: { current: null },
        tokenRef: { current: null },
        onSubmit: () => {},
        onClose: () => {},
      }),
    );
    const tokenInput = replace.match(/<input[^>]*id="registry-replace-token"[^>]*>/)![0];
    expect(tokenInput).toContain('type="password"');
    expect(tokenInput).not.toMatch(/\bvalue=|defaultvalue=/i);
    expect(replace).toContain('value="deploy-bot"');
  });

  it("the token is never held in a state slot or a controlled input", () => {
    const source = readFileSync(resolve(__dirname, "../src/components/admin/registry-logins.tsx"), "utf8");
    expect(source).not.toMatch(/\[\s*\w*(token|password|secret)\w*\s*,\s*set\w+\s*\]\s*=\s*useState/i);
    const passwordInputs = source.match(/<Input\b[^>]*?type="password"[\s\S]*?\/>/g) ?? [];
    expect(passwordInputs).toHaveLength(2);
    for (const input of passwordInputs) expect(input).not.toMatch(/\bvalue=|defaultValue=|onChange=/);
    expect(source).not.toMatch(/localStorage|sessionStorage|console\./);
  });
});

describe("adding a login", () => {
  const form = (onAdd = vi.fn(async () => true)) => ({ busy: false, disabled: false, error: null, onAdd });
  const fields = (username: string, token: string) => [{ current: { value: username } }, { current: { value: token } }];

  it.each(locales)("sends the trimmed host and the typed username and token, then empties the form (%s)", async (_l, m) => {
    const f = form();
    const refs = fields("deploy-bot", TOKEN);
    const { out, sets } = callHooks(AddLoginForm, f, m, { 0: "  ghcr.io  " }, refs);
    await call(els(out).find((e) => e.type === "form")!.props.onSubmit, event());
    expect(f.onAdd).toHaveBeenCalledWith({ host: "ghcr.io", username: "deploy-bot", token: TOKEN });
    expect(sets).toContainEqual([0, ""]);
    expect((refs[0]!.current as { value: string }).value).toBe("");
    expect((refs[1]!.current as { value: string }).value).toBe("");
  });

  it("a refused add keeps what was typed, so the next send is one click", async () => {
    const f = form(vi.fn(async () => false));
    const refs = fields("deploy-bot", TOKEN);
    const { out, sets } = callHooks(AddLoginForm, f, en, { 0: "ghcr.io" }, refs);
    await call(els(out).find((e) => e.type === "form")!.props.onSubmit, event());
    expect(f.onAdd).toHaveBeenCalledTimes(1);
    expect(sets).not.toContainEqual([0, ""]);
    expect((refs[1]!.current as { value: string }).value).toBe(TOKEN);
  });

  it.each(locales)("a missing host, username or token is told before anything is sent (%s)", async (_l, m) => {
    for (const [host, username, token, want] of [
      ["", "bot", "t", m.admin.registryLogins.errors.host],
      ["ghcr.io", "", "t", m.admin.registryLogins.errors.credentials],
      ["ghcr.io", "bot", "", m.admin.registryLogins.errors.credentials],
      ["ghcr.io", "  ", "t", m.admin.registryLogins.errors.credentials],
    ] as const) {
      const f = form();
      const { out, sets } = callHooks(AddLoginForm, f, m, { 0: host }, fields(username, token));
      await call(els(out).find((e) => e.type === "form")!.props.onSubmit, event());
      expect(f.onAdd).not.toHaveBeenCalled();
      expect(sets).toContainEqual([1, want]);
    }
  });

  it("through the page: one POST to the proxy with the add key, then the list is read again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: login() } });
    const fetchMock = vi.fn(async () => respond(200, { data: { logins: [login()] } }));
    vi.stubGlobal("fetch", fetchMock);
    const refs = loginRefs();
    const { out, sets } = callHooks(RegistryLogins, props(), en, {}, refs);
    const add = els(out).find((e) => e.type === AddLoginForm)!;
    expect(await call(add.props.onAdd, { host: "ghcr.io", username: "bot", token: TOKEN })).toBe(true);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    const [keys, csrf, name, method, url, body] = keyedSend.mock.calls[0]!;
    expect(keys).toBe(refs[0]!.current);
    expect([csrf, name, method, url]).toEqual(["csrf", "add", "POST", BASE]);
    expect(body).toEqual({ host: "ghcr.io", username: "bot", token: TOKEN });
    expect(sets).toContainEqual([2, en.admin.registryLogins.add.done]);
    expect(fetchMock).toHaveBeenCalledWith(BASE, expect.anything());
    expect(sets).toContainEqual([0, { logins: [login()] }]);
  });

  it.each(locales)("the API's refusals read as sentences, and none repeats the token (%s)", async (_l, m) => {
    for (const [refusal, want] of [
      [{ ok: false, code: "ALREADY_EXISTS", field: "host" }, m.admin.registryLogins.errors.exists],
      [{ ok: false, code: "VALIDATION_ERROR", field: "host" }, m.admin.registryLogins.errors.host],
      [{ ok: false, code: "" }, m.admin.registryLogins.errors.lost],
    ] as const) {
      keyedSend.mockResolvedValue(refusal);
      const { out, sets } = callHooks(RegistryLogins, props(), m, {}, loginRefs());
      const add = els(out).find((e) => e.type === AddLoginForm)!;
      expect(await call(add.props.onAdd, { host: "ghcr.io", username: "bot", token: TOKEN })).toBe(false);
      expect(sets).toContainEqual([5, want]);
      expect(JSON.stringify(sets)).not.toContain(TOKEN);
    }
  });

  it("an add retried after a lost answer is refused as already there: the sentence stays and the list is read again", async () => {
    keyedSend.mockResolvedValue({ ok: false, code: "ALREADY_EXISTS", field: "host" });
    const fetchMock = vi.fn(async () => respond(200, { data: { logins: [login()] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { out, sets } = callHooks(RegistryLogins, props(), en, {}, loginRefs());
    const add = els(out).find((e) => e.type === AddLoginForm)!;
    expect(await call(add.props.onAdd, { host: "ghcr.io", username: "bot", token: TOKEN })).toBe(false);
    expect(sets).toContainEqual([5, en.admin.registryLogins.errors.exists]);
    expect(sets).not.toContainEqual([2, en.admin.registryLogins.add.done]);
    expect(fetchMock).toHaveBeenCalledWith(BASE, expect.anything());
    expect(sets).toContainEqual([0, { logins: [login()] }]);
  });

  it("a refusal that says nothing about the list does not read it again", async () => {
    const fetchMock = vi.fn(async () => respond(200, { data: LOGINS }));
    vi.stubGlobal("fetch", fetchMock);
    for (const refusal of [{ ok: false, code: "VALIDATION_ERROR", field: "host" }, { ok: false, code: "" }]) {
      keyedSend.mockResolvedValue(refusal);
      const { out } = callHooks(RegistryLogins, props(), en, {}, loginRefs());
      await call(els(out).find((e) => e.type === AddLoginForm)!.props.onAdd, { host: "ghcr.io", username: "bot", token: "t" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a reload that cannot be read asks the server for the page again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: login() } });
    vi.stubGlobal("fetch", vi.fn(async () => respond(502, null)));
    const { out } = callHooks(RegistryLogins, props(), en, {}, loginRefs());
    await call(els(out).find((e) => e.type === AddLoginForm)!.props.onAdd, { host: "ghcr.io", username: "bot", token: "t" });
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("one write at a time: a second action while one runs sends nothing", async () => {
    const refs = loginRefs();
    refs[1] = { current: true };
    const { out } = callHooks(RegistryLogins, props(), en, {}, refs);
    expect(await call(els(out).find((e) => e.type === AddLoginForm)!.props.onAdd, { host: "ghcr.io", username: "bot", token: "t" })).toBe(false);
    expect(keyedSend).not.toHaveBeenCalled();
  });
});

describe("replacing a login", () => {
  const submit = async (refs: Array<{ current: unknown }>, state = openDialog("replace")) => {
    const { out, sets } = callHooks(RegistryLogins, props(), en, state, refs);
    const dialog = els(out).find((e) => e.type === ReplaceLoginDialog)!;
    await call(dialog.props.onSubmit, event());
    return { sets, dialog };
  };

  it("opens from the row's button, with the dialog empty of errors and of a test result", () => {
    const { out, sets } = callHooks(RegistryLogins, props(), en, {}, loginRefs());
    const open = els(out).find((e) => e.type === RowActionsItem && textOf(e) === en.admin.registryLogins.replace.button)!;
    void call(open.props.onSelect);
    expect(sets).toContainEqual([3, { kind: "replace", login: LOGINS.logins[0] }]);
    expect(sets).toContainEqual([4, null]);
    expect(sets).toContainEqual([7, null]);
  });

  it("the dialog gets the login that was chosen and no other", () => {
    const { out } = callHooks(RegistryLogins, props(), en, openDialog("replace", LOGINS.logins[1]), loginRefs());
    expect(els(out).find((e) => e.type === ReplaceLoginDialog)!.props.login).toEqual(LOGINS.logins[1]);
    expect(els(out).find((e) => e.type === TestLoginDialog)!.props.login).toBeNull();
    expect(els(out).find((e) => e.type === RemoveLoginDialog)!.props.login).toBeNull();
  });

  it("one PUT with the typed username and token; the token field is emptied and the dialog closes", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: login() } });
    vi.stubGlobal("fetch", vi.fn(async () => respond(200, { data: LOGINS })));
    const refs = loginRefs("deploy-bot-2", TOKEN);
    const { sets } = await submit(refs);
    const [, csrf, name, method, url, body] = keyedSend.mock.calls[0]!;
    expect([csrf, name, method, url]).toEqual(["csrf", `replace:${ID1}`, "PUT", `${BASE}/${ID1}`]);
    expect(body).toEqual({ username: "deploy-bot-2", token: TOKEN });
    expect((refs[3]!.current as { value: string }).value).toBe("");
    expect(sets).toContainEqual([3, null]);
    expect(sets).toContainEqual([2, en.admin.registryLogins.replace.done]);
  });

  it("a refusal or a lost answer keeps the token typed, for the next send under the same key", async () => {
    for (const refusal of [{ ok: false, code: "" }, { ok: false, code: "NOT_FOUND" }]) {
      keyedSend.mockResolvedValue(refusal);
      const refs = loginRefs("deploy-bot", TOKEN);
      const { sets } = await submit(refs);
      expect((refs[3]!.current as { value: string }).value).toBe(TOKEN);
      expect(sets).not.toContainEqual([3, null]);
      expect(sets.some(([slot, v]) => slot === 4 && typeof v === "string" && v.length > 0)).toBe(true);
      expect(JSON.stringify(sets)).not.toContain(TOKEN);
    }
  });

  it("an empty username or token is told before anything is sent", async () => {
    for (const [username, token] of [["", "t"], ["bot", ""], ["bot", "   "]] as const) {
      const { sets } = await submit(loginRefs(username, token));
      expect(sets).toContainEqual([4, en.admin.registryLogins.errors.credentials]);
    }
    expect(keyedSend).not.toHaveBeenCalled();
  });
});

describe("testing a login", () => {
  const IMAGE = "ghcr.io/acme/app:1.4";
  const submit = async (m: Messages = en) => {
    const { out, sets } = callHooks(RegistryLogins, props(), m, { ...openDialog("test"), 6: IMAGE }, loginRefs());
    const dialog = els(out).find((e) => e.type === TestLoginDialog)!;
    await call(dialog.props.onSubmit, event());
    return { sets, dialog };
  };

  it("one POST with the image only: the credentials stay on the server", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { ok: true, digest: `sha256:${"c".repeat(64)}` } } });
    const { sets } = await submit();
    const [, csrf, name, method, url, body] = keyedSend.mock.calls[0]!;
    expect([csrf, name, method, url]).toEqual(["csrf", `test:${ID1}`, "POST", `${BASE}/${ID1}/test`]);
    expect(body).toEqual({ image: IMAGE });
    expect(sets).toContainEqual([7, { ok: true, digest: `sha256:${"c".repeat(64)}` }]);
  });

  it("a registry that says no is an answer, not a failure", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { ok: false, digest: null } } });
    const { sets } = await submit();
    expect(sets).toContainEqual([7, { ok: false, digest: null }]);
    expect(sets.some(([slot, v]) => slot === 4 && typeof v === "string")).toBe(false);
  });

  it.each(locales)("a refusal of the image or of the lookup is told in a sentence (%s)", async (_l, m) => {
    for (const [refusal, want] of [
      [{ ok: false, code: "VALIDATION_ERROR", field: "image", reason: "host_mismatch" }, m.admin.registryLogins.errors.imageOtherRegistry],
      [{ ok: false, code: "VALIDATION_ERROR", field: "image", reason: "invalid" }, m.admin.registryLogins.errors.imageInvalid],
      [{ ok: false, code: "DOCKER_ENGINE_UNAVAILABLE" }, m.admin.registryLogins.errors.lookupFailed],
      [{ ok: false, code: "NOT_SUPPORTED" }, m.admin.registryLogins.errors.notSupported],
    ] as const) {
      keyedSend.mockResolvedValue(refusal);
      const { sets } = await submit(m);
      expect(sets).toContainEqual([4, want]);
    }
  });

  it("an answer that is not the shape of a result is a lost answer, never a green result", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { ok: "yes" } } });
    const { sets } = await submit();
    expect(sets).toContainEqual([4, en.admin.registryLogins.errors.lost]);
    // The slot is only reset to none: no result is shown.
    expect(sets.filter(([slot, v]) => slot === 7 && v !== null)).toEqual([]);
  });

  it.each(locales)("the dialog shows the digest on success, the refusal copy otherwise, and cannot send an empty image (%s)", (_l, m) => {
    const t = m.admin.registryLogins.test;
    const base = { login: login(), busy: false, error: null, image: "ghcr.io/a/b:1", result: null, onImage: () => {}, onSubmit: () => {}, onClose: () => {} };
    const ok = wrap(m, createElement(TestLoginDialog, { ...base, result: { ok: true, digest: `sha256:${"c".repeat(64)}` } }));
    expect(ok).toContain(t.ok);
    expect(ok).toContain(format(t.digest, { digest: `sha256:${"c".repeat(64)}` }));
    const no = wrap(m, createElement(TestLoginDialog, { ...base, result: { ok: false, digest: null } }));
    expect(no).toContain(t.notOk);
    expect(no).not.toContain(t.ok);
    expect(wrap(m, createElement(TestLoginDialog, { ...base, login: null }))).toBe("");
    const hint = wrap(m, createElement(TestLoginDialog, base));
    expect(hint).toContain(format(t.imageHint, { host: "ghcr.io" }));
    expect(hint).not.toMatch(/[{}]/);
    const empty = callHooks(TestLoginDialog, { ...base, image: "  " }, m).out;
    expect(button(empty, t.submit)!.props.disabled).toBe(true);
    const busy = callHooks(TestLoginDialog, { ...base, busy: true }, m).out;
    expect(button(busy, t.testing)!.props.disabled).toBe(true);
  });
});

describe("removing a login", () => {
  const confirm = async (state = openDialog("remove")) => {
    const refs = loginRefs();
    const { out, sets } = callHooks(RegistryLogins, props(), en, state, refs);
    await call(els(out).find((e) => e.type === RemoveLoginDialog)!.props.onConfirm);
    return { sets };
  };

  it("one DELETE with an empty object, then the dialog closes and the list is read again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { id: ID1, host: "ghcr.io", publishedTemplateVersions: 2 } } });
    const fetchMock = vi.fn(async () => respond(200, { data: { logins: [LOGINS.logins[1]] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = await confirm();
    const [, csrf, name, method, url, body] = keyedSend.mock.calls[0]!;
    expect([csrf, name, method, url]).toEqual(["csrf", `remove:${ID1}`, "DELETE", `${BASE}/${ID1}`]);
    expect(body).toEqual({});
    expect(sets).toContainEqual([3, null]);
    expect(sets).toContainEqual([2, en.admin.registryLogins.remove.done]);
    expect(sets).toContainEqual([0, { logins: [LOGINS.logins[1]] }]);
  });

  it("a removal retried after a lost answer is refused as not found: it counts as done, the dialog closes and the list is read again", async () => {
    keyedSend.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    const fetchMock = vi.fn(async () => respond(200, { data: { logins: [LOGINS.logins[1]] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = await confirm();
    expect(sets).toContainEqual([3, null]);
    expect(sets).toContainEqual([2, en.admin.registryLogins.remove.done]);
    expect(sets).not.toContainEqual([4, en.admin.registryLogins.errors.gone]);
    expect(fetchMock).toHaveBeenCalledWith(BASE, expect.anything());
    expect(sets).toContainEqual([0, { logins: [LOGINS.logins[1]] }]);
  });

  it("any other refusal of a removal keeps the dialog open on its reason and reads nothing", async () => {
    const fetchMock = vi.fn(async () => respond(200, { data: LOGINS }));
    vi.stubGlobal("fetch", fetchMock);
    keyedSend.mockResolvedValue({ ok: false, code: "" });
    const { sets } = await confirm();
    expect(sets).toContainEqual([4, en.admin.registryLogins.errors.lost]);
    expect(sets).not.toContainEqual([3, null]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(locales)("the confirmation names the registry and counts the published template versions that use it (%s)", (_l, m) => {
    const t = m.admin.registryLogins.remove;
    const dialog = (l: RegistryLoginDto | null, busy = false) => ({ login: l, busy, error: null, onConfirm: () => {}, onClose: () => {} });
    const none = wrap(m, createElement(RemoveLoginDialog, dialog(login())));
    expect(none).toContain(format(t.title, { host: "ghcr.io" }));
    expect(none).toContain(t.body);
    const some = wrap(m, createElement(RemoveLoginDialog, dialog(login({ publishedTemplateVersions: 4 }))));
    expect(some).toContain(format(t.bodyInUse, { count: 4, host: "ghcr.io" }));
    expect(some).not.toContain(t.body);
    const one = wrap(m, createElement(RemoveLoginDialog, dialog(login({ publishedTemplateVersions: 1 }))));
    expect(one).toContain(format(t.bodyInUseOne, { host: "ghcr.io" }));
    expect(wrap(m, createElement(RemoveLoginDialog, dialog(null)))).toBe("");
    // The destructive button confirms; cancel closes; nothing can be sent twice while one is running.
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const open = callHooks(RemoveLoginDialog, { ...dialog(login()), onConfirm, onClose }, m).out;
    expect(button(open, t.confirm)!.props.variant).toBe("destructive");
    (button(open, t.confirm)!.props.onClick as () => void)();
    (button(open, t.cancel)!.props.onClick as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    const busy = callHooks(RemoveLoginDialog, dialog(login(), true), m).out;
    expect(button(busy, t.confirm)!.props.disabled).toBe(true);
    expect(button(busy, t.cancel)!.props.disabled).toBe(true);
  });
});

describe("the page", () => {
  it("names its tab with the page title", async () => {
    getRequestLocale.mockResolvedValue("en");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${en.admin.registryLogins.title} - Studio Rossi` } });
    getRequestLocale.mockResolvedValue("it");
    expect(await generateMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.registryLogins.title} - Studio Rossi` } });
  });

  it("sends a visitor with no session to the sign-in page, before reading anything", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(AdminRegistryLoginsPage()).rejects.toThrow("REDIRECT:/login");
    expect(fetchLogins).not.toHaveBeenCalled();
  });

  it.each(locales)("hands the list and the session's CSRF token to the client component (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    const tree = await AdminRegistryLoginsPage();
    const list = els(tree).find((e) => e.type === RegistryLogins)!;
    expect(list.props.csrfToken).toBe("csrf");
    expect(list.props.initial).toEqual(LOGINS);
    const header = els(tree).find((e) => e.type === PageHeader)!;
    expect(header.props.title).toBe(m.admin.registryLogins.title);
    expect(header.props.subtitle).toBe(m.admin.registryLogins.subtitle);
  });

  it.each(locales)("a server without application templates shows the notice and reads no list, so no form is offered (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    for (const capabilities of [{ applicationTemplatesAvailable: false }, {}]) {
      fetchMe.mockResolvedValue({ platformCapabilities: capabilities });
      const tree = await AdminRegistryLoginsPage();
      expect(fetchLogins).not.toHaveBeenCalled();
      expect(els(tree).some((e) => e.type === RegistryLogins)).toBe(false);
      // The page is still named (its header and tab), then one status sentence.
      const markup = wrap(m, tree as ReactElement);
      expect(markup).toContain(`<h1`);
      expect(markup).toContain(m.admin.registryLogins.title);
      expect(markup).toContain('role="status"');
      expect(markup).toContain(m.admin.appTemplates.notAvailable);
      expect(markup).not.toContain(m.admin.registryLogins.loadFailed);
    }
  });

  it.each(locales)("an account that cannot be read is a load error, not a server without applications (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    fetchMe.mockResolvedValue(null);
    const markup = wrap(m, (await AdminRegistryLoginsPage()) as ReactElement);
    expect(markup).toContain(m.shell.loadErrorTitle);
    expect(markup).toContain(m.admin.registryLogins.title);
    expect(markup).not.toContain(m.admin.appTemplates.notAvailable);
    expect(fetchLogins).not.toHaveBeenCalled();
  });

  it.each(locales)("a list that cannot be read shows one alert and no form that would write blind (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    fetchLogins.mockResolvedValue(null);
    const tree = await AdminRegistryLoginsPage();
    expect(els(tree).some((e) => e.type === RegistryLogins)).toBe(false);
    const alert = els(tree).find((e) => e.type === Alert)!;
    expect(alert.props.role).toBe("alert");
    expect(textOf(alert)).toBe(m.admin.registryLogins.loadFailed);
  });

  it.each(locales)("reads the list once and renders the whole page without a token anywhere in it (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    fetchLogins.mockResolvedValue({ logins: [{ ...login(), token: TOKEN, encryptedToken: TOKEN }] });
    const markup = wrap(m, (await AdminRegistryLoginsPage()) as ReactElement);
    expect(fetchLogins).toHaveBeenCalledTimes(1);
    expect(markup).toContain(m.admin.registryLogins.title);
    expect(markup).toContain(">ghcr.io<");
    expect(markup).not.toContain(TOKEN);
  });
});

describe("the administration menu", () => {
  it.each(locales)("lists the registry logins right after the templates, with its own label, where application templates are on (%s)", (_l, m) => {
    const markup = wrap(m, createElement(SidebarNav, { applicationTemplatesAvailable: true }));
    const hrefs = [...markup.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(hrefs.indexOf("/admin/registry-logins")).toBe(hrefs.indexOf("/admin/templates") + 1);
    expect(markup).toContain(`>${m.admin.nav.registryLogins}<`);
  });

  it.each(locales)("has no registry logins entry where application templates are off, or when the server did not say (%s)", (_l, m) => {
    for (const markup of [
      wrap(m, createElement(SidebarNav, { applicationTemplatesAvailable: false })),
      wrap(m, createElement(SidebarNav)),
    ]) {
      expect(markup).not.toContain("/admin/registry-logins");
      expect(markup).not.toContain(`>${m.admin.nav.registryLogins}<`);
      // The rest of the menu is whole.
      expect(markup).toContain('href="/admin/templates"');
      expect(markup).toContain('href="/admin/certificates"');
    }
  });

  it("is named in both languages, in words of its own", () => {
    expect(en.admin.nav.registryLogins).not.toBe(itMsgs.admin.nav.registryLogins);
  });
});
