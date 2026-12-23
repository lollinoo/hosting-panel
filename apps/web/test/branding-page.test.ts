// The Branding page (DESIGN.md, "Branding"): the administrator names the panel and picks its accent, and sees both in a
// light and a dark box as they choose. The page and the markup are rendered for real; the form's hooks are stand-ins, so a
// test types, presses a key and submits by calling the handlers the form gave its elements, then renders again.
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Check } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRANDING_ACCENT_KEYS, BRANDING_NAME_MAX, DEFAULT_ADMIN_BRANDING, DEFAULT_BRANDING, type CustomerBrandingEditorDto, type OwnerBrandingEditorDto } from "@hosting-panel/contracts";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const session = vi.hoisted(() => ({ current: null as unknown }));
const stored = vi.hoisted(() => ({ current: null as unknown }));
const mailRelay = vi.hoisted(() => ({ current: { configured: true, applied: true } as unknown }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const customerEditor = vi.hoisted(() => vi.fn());
const ownerEditor = vi.hoisted(() => vi.fn());
const ownerContext = vi.hoisted(() => vi.fn());
vi.mock("@/app/(customer)/sites/data", () => ({ getCustomerContext: ownerContext }));
const panelName = vi.hoisted(() => ({ current: "Studio Rossi" }));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async () => ({ ok: true, status: 200, data: { data: { name: panelName.current, accent: "blue" } } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => session.current }));
vi.mock("@/lib/server-api", () => ({
  serverGet: customerEditor,
  fetchServerOwnerBranding: ownerEditor,
  fetchServerAdminBranding: async () => stored.current,
  fetchServerAdminMailRelay: async () => mailRelay.current,
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => { throw new Error("NOT_FOUND"); },
  useRouter: () => router,
  usePathname: () => "/admin/branding",
  useParams: () => ({}),
}));

import AccountBrandingPage from "@/app/(customer)/account/branding/page";
import { BrandingAssetsPanel } from "@/components/admin/branding-assets-panel";
import { BrandingDomainPanel } from "@/components/admin/branding-domain-panel";
import { ToggleSwitch } from "@/components/ui/switch";
import AdminBrandingPage, { generateMetadata } from "@/app/admin/branding/page";
import { BrandingEmailPanel } from "@/components/admin/branding-email-panel";
import { BrandingForm, accentIndexAfterKey, nameProblem } from "@/components/admin/branding-form";
import { BrandingLoginPreview } from "@/components/admin/branding-login-preview";
import { BrandingPreview } from "@/components/admin/branding-preview";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorMessage, format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { brandMark } from "@/lib/initials";

const ADMIN = { csrfToken: "csrf", user: { email: "admin@example.com" } };
const STORED = { name: "Hosting Panel", accent: "blue" } as const;
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const markup = (m: Messages, child: ReactNode) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const e = node as El;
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

/**
 * Calls a component with stand-in hooks whose state survives from one render to the next, like a mounted component's.
 * `render()` returns the element tree for the state as it is now.
 */
function mount<P>(C: (p: P) => unknown, props: P, m: Messages = en) {
  const slots: { v: unknown }[] = [];
  const refs: { current: unknown }[] = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  return {
    render(): El {
      let s = 0;
      let r = 0;
      let id = 0;
      const prev = internals.H;
      internals.H = {
        useState: (init: unknown) => {
          const slot = (slots[s] ??= { v: typeof init === "function" ? (init as () => unknown)() : init });
          s++;
          return [slot.v, (x: unknown) => void (slot.v = typeof x === "function" ? (x as (p: unknown) => unknown)(slot.v) : x)];
        },
        useRef: (v: unknown) => (refs[r++] ??= { current: v }),
        useMemo: (compute: () => unknown) => compute(),
        useId: () => `id${id++}`,
        useEffect: () => {},
        useContext: () => ctx,
      };
      try {
        return C(props) as El;
      } finally {
        internals.H = prev;
      }
    },
  };
}

const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fetchMock = vi.fn();
const event = () => ({ preventDefault: vi.fn() });

/** The form as a person meets it: the elements to type into, press and submit, found again after each render. */
function form(m: Messages = en, initial: { name: string; accent: string } = STORED) {
  const mounted = mount(BrandingForm, { csrfToken: "csrf", initial: initial as never }, m);
  let tree = mounted.render();
  const find = (pick: (e: El) => boolean) => els(tree).find(pick)!;
  return {
    get tree() {
      return tree;
    },
    render: () => (tree = mounted.render()),
    input: () => find((e) => e.type === Input),
    save: () => find((e) => e.type === Button && e.props.type === "submit"),
    form: () => find((e) => e.type === "form"),
    radios: () => els(tree).filter((e) => e.props.role === "radio"),
    group: () => find((e) => e.props.role === "radiogroup"),
    status: () => els(tree).find((e) => e.type === Alert && e.props.role === "status"),
    problem: () => els(tree).find((e) => e.type === Alert && e.props.role === "alert"),
    preview: () => find((e) => e.type === BrandingPreview),
    type(value: string) {
      (this.input().props.onChange as (e: unknown) => void)({ target: { value } });
      return this.render();
    },
    choose(i: number) {
      (this.radios()[i]!.props.onClick as () => void)();
      return this.render();
    },
    async submit() {
      const e = event();
      await (this.form().props.onSubmit as (e: unknown) => Promise<void>)(e);
      this.render();
      return e;
    },
  };
}

beforeEach(() => {
  locale.current = "en";
  session.current = ADMIN;
  stored.current = { name: "Studio Rossi", accent: "teal" };
  router.refresh.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the page", () => {
  it("renders the 3-tab Branding workspace and preview for an administrator", async () => {
    const words = {
      en: ["Branding", "Identity & Look", "Sign-in & Footer", "Email & Templates", "Panel name", "Shown in the browser tab and on the sign-in pages; its initials mark the sidebar. Up to 40 characters.", "Accent colour", "Blue (default)", "Teal", "Violet", "Rose", "Light", "Dark", "Save"],
      it: ["Marchio", "Identità e Aspetto", "Accesso e Footer", "Email e Template", "Nome del pannello", "Compare nella scheda del browser e nelle pagine di accesso; nella barra laterale compaiono le sue iniziali. Fino a 40 caratteri.", "Colore d'accento", "Blu (predefinito)", "Verde acqua", "Viola", "Rosa", "Chiaro", "Scuro", "Salva"],
    };
    for (const [code, m] of locales) {
      locale.current = code;
      const h = markup(m, await AdminBrandingPage());
      expect(h).toContain("<h1");
      expect(h.match(/<h1/g)).toHaveLength(1);
      expect(h).toContain("Studio Rossi");
      expect(h).toContain(m.admin.branding.accents.teal);
      expect(h).toContain(m.admin.branding.previewTitle);
      for (const w of words[code]) expect(h, `${code}: ${w}`).toContain(w);
      expect(h).toContain(`maxLength="${BRANDING_NAME_MAX}"`);
      expect(h).toContain('role="radiogroup"');
      expect(h).toContain('value="Studio Rossi"');
    }
  });

  it("shows the stored choice: the stored accent in the form, and the stored name in both preview boxes", async () => {
    const h = markup(en, await AdminBrandingPage());
    expect(h.match(/data-theme="light" data-accent="teal"[^>]*role="group"|role="group"[^>]*data-theme="light"[^>]*data-accent="teal"/g)).toHaveLength(1);
    expect(h.match(/>Studio Rossi<\/span>/g)!.length).toBeGreaterThanOrEqual(2);
    expect(h).toMatch(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>(?:(?!<\/button>)[\s\S])*Teal/);
    expect(h.match(/aria-checked="true"/g)).toHaveLength(1);
  });

  it("sends a visitor with no session to the sign-in page", async () => {
    session.current = null;
    await expect(AdminBrandingPage()).rejects.toThrow("REDIRECT /login");
  });

  it("says so, with no form, when the stored choice cannot be read", async () => {
    for (const [code, m] of locales) {
      locale.current = code;
      stored.current = null;
      const h = markup(m, await AdminBrandingPage());
      expect(h).toContain('role="alert"');
      expect(h).toContain(m.errors.generic);
      expect(h).not.toContain("<form");
    }
  });

  it("titles the tab Branding, or Marchio, then the panel's name", async () => {
    expect(await generateMetadata()).toEqual({ title: { absolute: "Branding - Studio Rossi" } });
    locale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Marchio - Studio Rossi" } });
  });
});

describe("the name field", () => {
  it("is the stored name, limited to 40 characters, labelled, and described by its help", () => {
    const f = form();
    const input = f.input().props;
    expect(input.value).toBe("Hosting Panel");
    expect(input.maxLength).toBe(40);
    expect(input.maxLength).toBe(BRANDING_NAME_MAX);
    const h = markup(en, f.tree);
    expect(h).toMatch(new RegExp(`<label[^>]*for="${input.id}"[^>]*>Panel name</label>`));
    expect(String(input["aria-describedby"])).toContain("id");
    expect(h).toContain(en.admin.branding.nameHelp);
    expect(input["aria-invalid"]).toBeFalsy();
  });

  it("judges a name by the rules of the API", () => {
    expect(nameProblem("Studio Rossi")).toBeNull();
    expect(nameProblem("a".repeat(40))).toBeNull();
    expect(nameProblem(` ${"a".repeat(40)} `)).toBeNull();
    expect(nameProblem("Caffè \u{1F680}")).toBeNull();
    for (const empty of ["", "   ", "\t"]) expect(nameProblem(empty), JSON.stringify(empty)).toBe("required");
    expect(nameProblem("a".repeat(41))).toBe("tooLong");
    for (const bad of ["a\u0007b", "a‮b", "a⁧b", "a\nb"]) expect(nameProblem(bad), JSON.stringify(bad)).toBe("notShown");
  });

  it("shows the inline error for a bad name and sends nothing", async () => {
    for (const [name, key] of [
      ["", "required"],
      ["   ", "required"],
      ["a".repeat(41), "tooLong"],
      ["a‮b", "notShown"],
    ] as const) {
      for (const [, m] of locales) {
        const f = form(m);
        f.type(name);
        const e = await f.submit();
        expect(e.preventDefault, JSON.stringify(name)).toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        const text = format((m.admin.branding.nameErrors as Record<string, string>)[key]!, { max: BRANDING_NAME_MAX });
        const h = markup(m, f.tree);
        expect(h).toContain(text);
        const input = f.input().props;
        expect(input["aria-invalid"]).toBe(true);
        expect(String(input["aria-describedby"])).toContain(String(els(f.tree).find((x) => textOf(x) === text)!.props.id));
        expect(f.status()).toBeUndefined();
        expect(router.refresh).not.toHaveBeenCalled();
      }
    }
  });

  // Focus stays on the Save button otherwise, and a screen reader says nothing of the new error (WCAG 4.1.3). Moving it to
  // the field makes the reader announce the field with "invalid" and its error as the description.
  it("moves the focus to the name field when Save refuses the name, every time it does", async () => {
    const f = form();
    const focus = vi.fn();
    (f.input().props.ref as { current: unknown }).current = { focus };
    f.type("");
    await f.submit();
    expect(focus).toHaveBeenCalledTimes(1);
    await f.submit();
    expect(focus).toHaveBeenCalledTimes(2);
    f.type("a".repeat(41));
    await f.submit();
    expect(focus).toHaveBeenCalledTimes(3);
  });

  // Enter in the name field refuses with the focus already there, so focus() says nothing and the reader depends on the
  // error line. A live region that is already in the page when its text arrives is announced; one inserted with its text
  // in it is often not (WCAG 4.1.3). So the line is always rendered, empty, and only its text changes.
  it("keeps the error line in the page as a polite live region before the refusal, and it holds the error after", async () => {
    for (const [, m] of locales) {
      const f = form(m);
      const regions = () => els(f.tree).filter((e) => e.props["aria-live"] === "polite");
      expect(regions()).toHaveLength(1);
      const before = regions()[0]!;
      expect(textOf(before)).toBe("");
      expect(String(f.input().props["aria-describedby"])).not.toContain(String(before.props.id));
      f.type("");
      await f.submit();
      expect(regions()).toHaveLength(1);
      const after = regions()[0]!;
      expect(after.props.id).toBe(before.props.id);
      expect(after.type).toBe(before.type);
      expect(textOf(after)).toBe(format(m.admin.branding.nameErrors.required, { max: BRANDING_NAME_MAX }));
      expect(String(f.input().props["aria-describedby"])).toContain(String(after.props.id));
      f.type("S");
      expect(regions()).toHaveLength(1);
      expect(textOf(regions()[0])).toBe("");
    }
  });

  it("leaves the focus where it is when the name is fine, and when nothing was typed yet", async () => {
    const f = form();
    const focus = vi.fn();
    (f.input().props.ref as { current: unknown }).current = { focus };
    fetchMock.mockResolvedValue(respond(200, { data: { name: "Studio Rossi", accent: "blue" } }));
    f.type("Studio Rossi");
    expect(focus).not.toHaveBeenCalled();
    await f.submit();
    expect(focus).not.toHaveBeenCalled();
  });

  it("takes the error away once the name is typed again", async () => {
    const f = form();
    f.type("");
    await f.submit();
    expect(markup(en, f.tree)).toContain(en.admin.branding.nameErrors.required);
    f.type("S");
    expect(markup(en, f.tree)).not.toContain(en.admin.branding.nameErrors.required);
    expect(f.input().props["aria-invalid"]).toBeFalsy();
  });
});

describe("the accent radiogroup", () => {
  it("is a radiogroup named Accent colour, with the four swatches in the theme's order, named in both languages", () => {
    const names = {
      en: ["Blue (default)", "Teal", "Violet", "Rose"],
      it: ["Blu (predefinito)", "Verde acqua", "Viola", "Rosa"],
    };
    for (const [code, m] of locales) {
      const f = form(m);
      const group = f.group().props;
      const label = els(f.tree).find((e) => e.props.id === group["aria-labelledby"])!;
      expect(textOf(label)).toBe(code === "en" ? "Accent colour" : "Colore d'accento");
      expect(f.radios().map((r) => textOf(r))).toEqual(names[code]);
      expect(BRANDING_ACCENT_KEYS).toEqual(["blue", "teal", "violet", "rose"]);
      expect(Object.keys(m.admin.branding.accents)).toEqual([...BRANDING_ACCENT_KEYS]);
    }
  });

  it("marks the checked swatch by more than its colour: a check, and it alone is a tab stop", () => {
    const f = form(en, { name: "Rossi", accent: "violet" });
    const radios = f.radios();
    expect(radios.map((r) => r.props["aria-checked"])).toEqual([false, false, true, false]);
    expect(radios.map((r) => r.props.tabIndex)).toEqual([-1, -1, 0, -1]);
    expect(radios.map((r) => els(r).some((e) => e.type === Check))).toEqual([false, false, true, false]);
    expect(radios.map((r) => String(r.props.className).includes("border-foreground"))).toEqual([false, false, true, false]);
  });

  it("shows each swatch in its light colour and its dark colour", () => {
    const radios = form().radios();
    BRANDING_ACCENT_KEYS.forEach((key, i) => {
      const pair = els(radios[i]).filter((e) => e.props["data-accent"] === key);
      expect(pair.map((e) => e.props["data-theme"]), key).toEqual(["light", "dark"]);
      for (const half of pair) expect(String(half.props.className)).toContain("bg-accent");
    });
  });

  it("chooses a swatch when it is clicked, or pressed with Space or Enter", () => {
    const f = form();
    f.choose(3);
    expect(f.radios().map((r) => r.props["aria-checked"])).toEqual([false, false, false, true]);
    expect(f.preview().props.accent).toBe("rose");
  });

  it("moves between the swatches with the arrow keys, Home and End, and moves the focus with the choice", () => {
    const f = form();
    const focus = BRANDING_ACCENT_KEYS.map(() => vi.fn());
    const register = () => f.radios().forEach((r, i) => (r.props.ref as (el: unknown) => void)({ focus: focus[i] }));
    register();
    const press = (i: number, key: string) => {
      const e = { key, preventDefault: vi.fn() };
      (f.radios()[i]!.props.onKeyDown as (e: unknown) => void)(e);
      f.render();
      register();
      return e;
    };
    const checked = () => f.radios().findIndex((r) => r.props["aria-checked"] === true);

    expect(press(0, "ArrowRight").preventDefault).toHaveBeenCalled();
    expect(checked()).toBe(1);
    expect(focus[1]).toHaveBeenCalledTimes(1);
    press(1, "ArrowDown");
    expect(checked()).toBe(2);
    press(2, "ArrowLeft");
    expect(checked()).toBe(1);
    press(1, "ArrowUp");
    expect(checked()).toBe(0);
    press(0, "ArrowLeft");
    expect(checked(), "wraps to the last").toBe(3);
    press(3, "ArrowRight");
    expect(checked(), "wraps to the first").toBe(0);
    press(0, "End");
    expect(checked()).toBe(3);
    press(3, "Home");
    expect(checked()).toBe(0);
    expect(f.preview().props.accent).toBe("blue");
    expect(focus.map((f) => f.mock.calls.length)).toEqual([3, 2, 1, 2]);
  });

  it("leaves every other key alone, so Tab still leaves the group", () => {
    const f = form();
    for (const key of ["Tab", "Enter", " ", "a", "Escape", "Shift"]) {
      const e = { key, preventDefault: vi.fn() };
      (f.radios()[0]!.props.onKeyDown as (e: unknown) => void)(e);
      expect(e.preventDefault, key).not.toHaveBeenCalled();
    }
    f.render();
    expect(f.radios().map((r) => r.props["aria-checked"])).toEqual([true, false, false, false]);
  });

  it("works out the index a key leads to", () => {
    expect(accentIndexAfterKey("ArrowRight", 0, 4)).toBe(1);
    expect(accentIndexAfterKey("ArrowDown", 3, 4)).toBe(0);
    expect(accentIndexAfterKey("ArrowLeft", 0, 4)).toBe(3);
    expect(accentIndexAfterKey("ArrowUp", 2, 4)).toBe(1);
    expect(accentIndexAfterKey("Home", 2, 4)).toBe(0);
    expect(accentIndexAfterKey("End", 1, 4)).toBe(3);
    for (const key of ["Tab", "Enter", " ", "PageDown", "a"]) expect(accentIndexAfterKey(key, 1, 4), key).toBeNull();
  });
});

describe("the preview", () => {
  const boxes = (name: string, accent: string, m: Messages = en) => {
    const tree = mount(BrandingPreview, { name, accent: accent as never }, m).render();
    return els(tree).filter((e) => e.props["data-theme"] !== undefined && e.props.role === "group");
  };

  it("is two boxes, Light then Dark, each setting data-theme and data-accent", () => {
    for (const [, m] of locales) {
      const [light, dark, ...rest] = boxes("Studio Rossi", "violet", m);
      expect(rest).toEqual([]);
      expect([light!.props["data-theme"], dark!.props["data-theme"]]).toEqual(["light", "dark"]);
      expect([light!.props["data-accent"], dark!.props["data-accent"]]).toEqual(["violet", "violet"]);
      expect(textOf(light)).toContain(m.admin.branding.previewLight);
      expect(textOf(dark)).toContain(m.admin.branding.previewDark);
    }
  });

  it("shows in each box the mark and the name, an active sidebar row, a primary button and a link", () => {
    for (const [, m] of locales) {
      const h = markup(m, createElement(BrandingPreview, { name: "Studio Rossi", accent: "teal" }));
      expect(h).toContain(`>${brandMark("Studio Rossi")}</span>`);
      for (const box of boxes("Studio Rossi", "teal", m)) {
        const all = els(box);
        const text = textOf(box);
        expect(text).toContain("Studio Rossi");
        const row = all.find((e) => textOf(e) === m.admin.nav.branding && String(e.props.className).includes("bg-accent-soft"));
        expect(String(row!.props.className)).toContain("text-accent");
        const button = all.find((e) => textOf(e) === m.admin.branding.previewButton)!;
        expect(String(button.props.className)).toContain("bg-accent");
        expect(String(button.props.className)).toContain("text-on-accent");
        const link = all.find((e) => textOf(e) === m.admin.branding.previewLink)!;
        expect(String(link.props.className)).toContain("text-accent");
      }
    }
  });

  it("follows the name as it is typed, and the accent as it is chosen", () => {
    const f = form();
    expect(f.preview().props).toMatchObject({ name: "Hosting Panel", accent: "blue" });
    f.type("  Studio Rossi ");
    f.choose(2);
    expect(f.preview().props).toMatchObject({ name: "Studio Rossi", accent: "violet" });
    const h = markup(en, f.tree);
    expect(h.match(/data-accent="violet"/g)!.length).toBeGreaterThanOrEqual(2 + 2);
    expect(h).toContain(">SR<");
  });

  it("is a picture: nothing in it can take the focus or be followed", () => {
    for (const [, m] of locales) {
      const h = markup(m, createElement(BrandingPreview, { name: "Rossi", accent: "rose" }));
      expect(h).not.toMatch(/<(a|button|input)\b/);
      expect(h).not.toContain("tabindex");
      expect(h).not.toContain("href=");
    }
  });

  it("sits side by side from md and stacked on a phone", () => {
    const h = markup(en, createElement(BrandingPreview, { name: "Rossi", accent: "rose" }));
    expect(h).toMatch(/class="[^"]*\bgrid\b[^"]*\bmd:grid-cols-2\b/);
  });

  it("carries a name that is long or holds markup as text only", () => {
    const h = markup(en, createElement(BrandingPreview, { name: '<img src=x onerror="1">', accent: "blue" }));
    expect(h).not.toContain("<img");
    expect(h).toContain("&lt;img");
  });
});

describe("saving", () => {
  it("is off while nothing has changed, and on once the name or the accent differs", () => {
    const f = form();
    expect(f.save().props.disabled).toBe(true);
    f.type("Studio Rossi");
    expect(f.save().props.disabled).toBe(false);
    f.type("Hosting Panel");
    expect(f.save().props.disabled).toBe(true);
    f.type("  Hosting Panel  ");
    expect(f.save().props.disabled, "spaces around the same name are no change").toBe(true);
    f.choose(1);
    expect(f.save().props.disabled).toBe(false);
    f.choose(0);
    expect(f.save().props.disabled).toBe(true);
  });

  it("sends the trimmed name and the accent as a PATCH with the CSRF token, then says so and refreshes", async () => {
    for (const [, m] of locales) {
      fetchMock.mockReset();
      router.refresh.mockReset();
      fetchMock.mockResolvedValue(respond(200, { data: { name: "Studio Rossi", accent: "teal" } }));
      const f = form(m);
      f.type("  Studio Rossi  ");
      f.choose(1);
      const e = await f.submit();
      expect(e.preventDefault).toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("/api/admin/branding");
      expect(init.method).toBe("PATCH");
      expect(init.headers).toEqual({ "Content-Type": "application/json", "X-CSRF-Token": "csrf" });
      expect(JSON.parse(init.body)).toMatchObject({
        name: "Studio Rossi",
        accent: "teal",
        hideNameWithLogo: false,
        links: DEFAULT_ADMIN_BRANDING.links,
        email: DEFAULT_ADMIN_BRANDING.email,
      });

      expect(textOf(f.status())).toBe(m.admin.branding.saved);
      expect(f.problem()).toBeUndefined();
      expect(router.refresh).toHaveBeenCalledTimes(1);
      expect(f.input().props.value).toBe("Studio Rossi");
      expect(f.save().props.disabled, "what was saved is the new baseline").toBe(true);
    }
    expect(en.admin.branding.saved).toBe("Branding saved");
    expect(itMsgs.admin.branding.saved).toBe("Marchio salvato");
  });

  it("takes the notice away when the choice changes again", async () => {
    fetchMock.mockResolvedValue(respond(200, { data: { name: "Studio Rossi", accent: "blue" } }));
    const f = form();
    f.type("Studio Rossi");
    await f.submit();
    expect(f.status()).toBeDefined();
    f.type("Studio Rossi 2");
    expect(f.status()).toBeUndefined();
  });

  it("is off, and says it is saving, while the request runs; a second submit sends nothing", async () => {
    let finish!: (r: unknown) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const f = form();
    f.type("Studio Rossi");
    const first = (f.form().props.onSubmit as (e: unknown) => Promise<void>)(event());
    f.render();
    expect(f.save().props.disabled).toBe(true);
    expect(textOf(f.save())).toBe(en.admin.branding.saving);
    await (f.form().props.onSubmit as (e: unknown) => Promise<void>)(event());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(respond(200, { data: { name: "Studio Rossi", accent: "blue" } }));
    await first;
    f.render();
    expect(textOf(f.save())).toBe(en.admin.branding.save);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows the console's usual error text for the API's refusal, and does not refresh", async () => {
    for (const [, m] of locales) {
      for (const [status, code] of [
        [403, "PERMISSION_DENIED"],
        [401, "UNAUTHENTICATED"],
        [500, "INTERNAL_ERROR"],
        [400, "VALIDATION_ERROR"],
      ] as const) {
        router.refresh.mockReset();
        fetchMock.mockReset();
        fetchMock.mockResolvedValue(respond(status, { error: { code, message: "x", details: [] } }));
        const f = form(m);
        f.type("Studio Rossi");
        await f.submit();
        expect(textOf(f.problem()), `${status} ${code}`).toBe(errorMessage(m, code));
        expect(f.status()).toBeUndefined();
        expect(router.refresh).not.toHaveBeenCalled();
        expect(f.save().props.disabled, "the choice is still unsaved").toBe(false);
        expect(f.input().props.value).toBe("Studio Rossi");
      }
    }
  });

  it("tells a stale CSRF token from a lack of permission, and a failed request from both", async () => {
    fetchMock.mockResolvedValue(
      respond(403, { error: { code: "PERMISSION_DENIED", message: "x", details: [{ reason: "csrf_token_stale" }] } }),
    );
    const stale = form();
    stale.type("Studio Rossi");
    await stale.submit();
    expect(textOf(stale.problem())).toBe(en.errors.csrfStale);

    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const down = form();
    down.type("Studio Rossi");
    await down.submit();
    expect(textOf(down.problem())).toBe(en.errors.generic);
    expect(down.save().props.disabled).toBe(false);
  });

  it("takes an earlier error away when the next save goes through", async () => {
    fetchMock.mockResolvedValueOnce(respond(500, { error: { code: "INTERNAL_ERROR", message: "x", details: [] } }));
    fetchMock.mockResolvedValueOnce(respond(200, { data: { name: "Studio Rossi", accent: "blue" } }));
    const f = form();
    f.type("Studio Rossi");
    await f.submit();
    expect(f.problem()).toBeDefined();
    await f.submit();
    expect(f.problem()).toBeUndefined();
    expect(f.status()).toBeDefined();
  });
});

describe("the copy", () => {
  it("has the same keys in Italian and English", () => {
    const keys = (o: unknown, p = ""): string[] =>
      typeof o === "object" && o !== null
        ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`))
        : [p.slice(0, -1)];
    expect(keys(itMsgs.admin.branding).sort()).toEqual(keys(en.admin.branding).sort());
  });

  it("says in the help text the limit that the field and the API hold", () => {
    for (const m of [en, itMsgs]) expect(m.admin.branding.nameHelp).toContain(String(BRANDING_NAME_MAX));
  });

  // The name is in the tab and on the sign-in pages; the sidebar shows only its initials, and the name itself is for a
  // screen reader, so the help must not say the sidebar shows the name.
  it("says in the help text where the name shows, and that only its initials mark the sidebar", () => {
    expect(en.admin.branding.nameHelp).toBe(
      "Shown in the browser tab and on the sign-in pages; its initials mark the sidebar. Up to 40 characters.",
    );
    expect(itMsgs.admin.branding.nameHelp).toBe(
      "Compare nella scheda del browser e nelle pagine di accesso; nella barra laterale compaiono le sue iniziali. Fino a 40 caratteri.",
    );
  });

  it("names the page in the navigation in both languages", () => {
    expect(en.admin.nav.branding).toBe("Branding");
    expect(itMsgs.admin.nav.branding).toBe("Marchio");
  });
});

describe("enriched branding previews", () => {
  it.each([["customer", "/sites"], ["server", "/admin/health"]] as const)("previews %s notification links", (audience, path) => {
    const panel = mount(BrandingEmailPanel, {
      ...DEFAULT_ADMIN_BRANDING, csrfToken: "csrf", audience, onEmailChange: vi.fn(),
      hasUnsavedChanges: false, mailConfigured: true, adminEmail: "admin@rossi.test",
    });
    const kind = els(panel.render()).find((e) => String(e.props.id).endsWith("-prev-kind"))!;
    (kind.props.onChange as (e: unknown) => void)({ target: { value: "notification" } });
    expect(els(panel.render()).find((e) => e.type === "iframe")!.props.srcDoc).toContain("https://panel.example.test" + path);
  });

  it.each([
    ["email_confirmation", "emailConfirmation", "/confirm-email#test-preview"],
    ["email_approval", "emailApproval", "/account"],
    ["email_changed", "emailChanged", "/login"],
  ] as const)("edits, previews, tests and resets %s", (kind, key, path) => {
    const props: React.ComponentProps<typeof BrandingEmailPanel> = {
      ...DEFAULT_ADMIN_BRANDING,
      csrfToken: "csrf",
      onEmailChange: (email) => { props.email = email; },
      hasUnsavedChanges: false,
      mailConfigured: true,
      adminEmail: "admin@rossi.test",
    };
    const panel = mount(BrandingEmailPanel, props);
    const find = (pick: (e: El) => boolean) => els(panel.render()).find(pick)!;
    const change = (suffix: string, value: string) => {
      const control = find((e) => String(e.props.id).endsWith(suffix));
      (control.props.onChange as (e: unknown) => void)({ target: { value } });
    };
    const click = (label: string) => {
      const button = find((e) => e.type === Button && textOf(e).trim() === label);
      (button.props.onClick as () => void)();
    };
    expect(find((e) => e.type === "option" && e.props.value === kind).props.children).toBe(en.admin.branding.templateKinds[kind]);
    change("-templateKind", kind);
    change("-templateLocale", "en");
    change("-template-subject", "Subject {{panel_name}}");
    expect(props.email.templates[key].subject).toEqual({ en: "Subject {{panel_name}}", it: null });
    const html = find((e) => e.type === "iframe").props.srcDoc;
    expect(html).toContain("Subject Hosting Panel");
    expect(html).toContain("https://panel.example.test" + path);
    expect(textOf(panel.render()).includes("{{expiry_minutes}}")).toBe(kind !== "email_changed");
    fetchMock.mockResolvedValue(respond(200, { data: { outcome: "sent" } }));
    click(en.admin.branding.testEmailSend);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ to: props.adminEmail, kind, locale: "en" });
    click(en.admin.branding.resetTemplateDefaults);
    expect(props.email).toEqual(DEFAULT_ADMIN_BRANDING.email);
  });

  it.each(locales)("previews all sign-in copy in %s even with identity-only access", (code, preview) => {
    const outer = code === "en" ? itMsgs : en;
    const branding = {
      ...DEFAULT_BRANDING,
      links: { ...DEFAULT_BRANDING.links, supportUrl: "https://help.example.com" },
      loginTagline: { it: "Sito italiano", en: "English site" },
    };
    const owner: OwnerBrandingEditorDto = {
      revision: 1, delegation: { identity: true, access: false }, overrides: [], ownerFields: [],
      branding, global: DEFAULT_BRANDING,
    };
    const f = mount(BrandingForm, { csrfToken: "csrf", orgId: "org_1", editor: owner, initial: branding }, outer);
    const language = code === "it" ? outer.admin.branding.localeIt : outer.admin.branding.localeEn;
    const control = els(f.render()).find((e) => e.type === Button && textOf(e) === language)!;
    (control.props.onClick as () => void)();
    const h = markup(outer, f.render());
    expect(h).toContain(outer.admin.branding.tabs.identity);
    expect(h).not.toContain(outer.admin.branding.tabs.login);
    expect(h).toContain(branding.loginTagline[code]);
    expect(h).toContain(preview.admin.branding.loginPreviewCardTitle);
    expect(h).toContain(preview.admin.branding.loginPreviewButton);
    expect(h).toContain(preview.shell.brandingLinks.support);
  });

  it("renders BrandingLoginPreview with tagline and institutional links without interactive controls", () => {
    const h = markup(
      en,
      createElement(BrandingLoginPreview, {
        name: "Studio Rossi",
        accent: "teal",
        assets: DEFAULT_ADMIN_BRANDING.assets,
        hideNameWithLogo: false,
        loginTagline: { it: "Portale IT", en: "Managed Hosting" },
        footerText: { it: "© Studio Rossi", en: null },
        links: {
          supportEmail: "help@rossi.test",
          supportUrl: "https://support.rossi.test",
          websiteUrl: "https://rossi.test",
          privacyUrl: null,
          termsUrl: null,
        },
        locale: "en",
      }),
    );
    expect(h).toContain("Managed Hosting");
    expect(h).toContain("© Studio Rossi");
    expect(h).toContain("help@rossi.test");
    expect(h).not.toMatch(/<(a|button|input)\b/);
  });

  it("renders BrandingEmailPanel with sandboxed HTML iframe preview, placeholders, and mail relay link when unconfigured", () => {
    const h = markup(
      itMsgs,
      createElement(BrandingEmailPanel, {
        csrfToken: "csrf",
        name: "Studio Rossi",
        accent: "teal",
        assets: DEFAULT_ADMIN_BRANDING.assets,
        footerText: { it: "© Studio Rossi", en: null },
        links: DEFAULT_ADMIN_BRANDING.links,
        email: DEFAULT_ADMIN_BRANDING.email,
        onEmailChange: () => {},
        hasUnsavedChanges: true,
        mailConfigured: false,
        adminEmail: "admin@rossi.test",
      }),
    );
    expect(h).toContain('sandbox=""');
    expect(h).toContain("{{panel_name}}");
    expect(h).toContain("{{expiry_minutes}}");
    expect(h).toContain("/admin/mail");
    expect(h).toContain(itMsgs.admin.branding.testEmailUnsavedWarning);
  });
});

describe("customer branding", () => {
  const orgId = "org_alfa";
  const revision = 4;
  const owner: OwnerBrandingEditorDto = {
    revision, delegation: { identity: true, access: false }, overrides: ["name"], ownerFields: ["name"],
    branding: { ...DEFAULT_BRANDING, name: "Alfa" }, global: DEFAULT_BRANDING,
  };
  const editor: CustomerBrandingEditorDto = {
    ...owner, branding: { ...DEFAULT_ADMIN_BRANDING, ...owner.branding },
    approved: DEFAULT_ADMIN_BRANDING, global: DEFAULT_ADMIN_BRANDING,
  };
  const domain = {
    hostname: "panel.alfa.it", txtName: "_hp-verify.panel.alfa.it", txtValue: "example-proof", target: "192.0.2.1",
    status: "pending" as const, problem: "ownership" as const, checkedAt: null, expiresAt: null,
  };
  const mountEditor = (data: typeof owner | typeof editor) => mount(BrandingForm, {
    csrfToken: "csrf", orgId, editor: data, initial: data.branding,
  });
  const click = (tree: El, label: string) => {
    const control = els(tree).find((el) => el.type === Button && el.props["aria-label"] === label)!;
    (control.props.onClick as () => void)();
  };
  const submit = async (tree: El) => (tree.props.onSubmit as (e: unknown) => Promise<void>)(event());

  it("chooses a customer from the admin scope or a direct link and shows DNS diagnostics", async () => {
    const customers = [{ id: orgId, name: "Alfa S.r.l." }, { id: "org_beta", name: "Beta" }];
    customerEditor.mockImplementation(async (path: string) => ({
      ok: true, data: path.endsWith("/customers") ? customers : path.endsWith("/domain") ? domain : editor,
    }));
    const picker = markup(en, await AdminBrandingPage({ searchParams: Promise.resolve({ scope: "customer" }) }));
    expect(picker).toContain('value="org_alfa"');
    expect(picker).toContain('value="org_beta"');
    expect(picker).not.toContain('role="radiogroup"');
    const page = await AdminBrandingPage({ searchParams: Promise.resolve({ orgId, tab: "domain" }) });
    const h = markup(en, page);
    for (const word of [domain.txtName, domain.txtValue, domain.target, en.admin.branding.domain.problem.ownership,
      en.admin.branding.delegationTitle, en.admin.branding.permissions, en.admin.branding.save]) expect(h).toContain(word);
    expect(h).toContain("flex-wrap");
    expect(h).toContain("Alfa S.r.l.");
    for (const [, m] of locales) expect(format(m.admin.branding.customerHelp, { name: customers[0]!.name })).not.toContain("..");
    expect(customerEditor).toHaveBeenCalledWith("v1/admin/branding/customers/org_alfa");
    expect(customerEditor).toHaveBeenCalledWith("v1/admin/branding/customers/org_alfa/domain");
    customerEditor.mockClear();
    const invalid = markup(en, await AdminBrandingPage({ searchParams: Promise.resolve({ orgId: "../other" }) }));
    expect(invalid).toContain('role="alert"');
    expect(customerEditor.mock.calls).toEqual([["v1/admin/branding/customers"]]);
  });

  it("keeps the editor heading and reports a failed account or editor read until recovery", async () => {
    ownerEditor.mockResolvedValue({ ok: false, outcome: "error", status: 503 });
    for (const loadError of [true, false]) {
      ownerContext.mockResolvedValue({ session: ADMIN, loadError, owner: !loadError, orgId: loadError ? null : orgId });
      const h = markup(en, await AccountBrandingPage());
      expect(h).toContain(en.admin.branding.title);
      expect(h).toContain(en.shell.loadErrorTitle);
      expect(h).not.toContain("<form");
    }
    ownerEditor.mockResolvedValue({ ok: true, data: owner });
    expect(markup(en, await AccountBrandingPage())).toContain("<form");
  });

  it("exposes only the delegated sections to the active owner and refuses a missing grant", async () => {
    ownerContext.mockResolvedValue({ session: ADMIN, orgId, orgName: "Alfa", owner: true });
    const t = en.admin.branding;
    for (const identity of [true, false]) {
      ownerEditor.mockResolvedValue({ ok: true, data: { ...owner, delegation: { identity, access: !identity } } });
      const h = markup(en, await AccountBrandingPage());
      expect(ownerEditor).toHaveBeenCalledWith(orgId);
      expect(h).toContain(identity ? t.tabs.identity : t.tabs.login);
      expect(h).not.toContain(identity ? t.tabs.login : t.tabs.identity);
      expect(h).toContain(t.loginPreviewTitle);
      expect(h).toContain(t.previewTitle);
      for (const text of [t.tabs.email, t.permissions, t.approve, t.testEmailSend]) expect(h).not.toContain(text);
    }
    for (const status of [403, 404]) {
      ownerEditor.mockResolvedValue({ ok: false, outcome: status === 404 ? "notFound" : "error", status });
      await expect(AccountBrandingPage()).rejects.toThrow("NOT_FOUND");
    }
    ownerEditor.mockResolvedValue({ ok: true, data: { ...owner, delegation: { identity: false, access: false } } });
    await expect(AccountBrandingPage()).rejects.toThrow("NOT_FOUND");
    ownerContext.mockResolvedValue({ session: ADMIN, orgId, owner: false });
    await expect(AccountBrandingPage()).rejects.toThrow("NOT_FOUND");
  });

  it("saves only changes and inheritance, with the original revision, after previewing a local asset", async () => {
    const f = mountEditor(owner);
    click(f.render(), `${en.admin.branding.inherit} · ${en.admin.branding.nameLabel}`);
    const assetPanel = els(f.render()).find((el) => el.type === BrandingAssetsPanel)!;
    const assets = mount(BrandingAssetsPanel, assetPanel.props as React.ComponentProps<typeof BrandingAssetsPanel>);
    const input = els(assets.render()).find((el) => el.props.type === "file")!;
    const dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL1TwAAAABJRU5ErkJggg==";
    const file = new File([Buffer.from(dataBase64, "base64")], "alfa.png", { type: "image/png" });
    (input.props.onChange as (e: unknown) => void)({ target: { files: [file] } });
    await vi.waitFor(() => expect(markup(en, f.render())).toContain(`data:image/png;base64,${dataBase64}`));
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(respond(403, { error: { code: "PERMISSION_DENIED" } }));
    await submit(f.render());
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/bff/orgs/org_alfa/branding/editor");
    expect(JSON.parse(options.body)).toEqual({ revision, inherit: ["name"], assets: { logo_light: { dataBase64 } } });
    expect(markup(en, f.render())).toContain(en.errors.PERMISSION_DENIED);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("keeps owner changes out of the email preview until approved and submits independent permission changes", async () => {
    const f = mountEditor(editor);
    const email = () => els(f.render()).find((el) => el.type === BrandingEmailPanel)!.props;
    expect(email().name).toBe(DEFAULT_ADMIN_BRANDING.name);
    expect(email().endpoint).toBe("/api/admin/branding/customers/org_alfa");
    click(f.render(), `${en.admin.branding.approve} · ${en.admin.branding.nameLabel}`);
    expect(email().name).toBe("Alfa");
    const toggle = els(f.render()).find((el) => el.type === ToggleSwitch && el.props.label === en.admin.branding.tabs.identity)!;
    (toggle.props.onChange as (value: boolean) => void)(false);
    click(f.render(), `${en.admin.branding.hide} · ${en.admin.branding.websiteUrlLabel}`);
    const delegation = { identity: false, access: false };
    fetchMock.mockResolvedValue(respond(200, { data: { ...editor, revision: 5, delegation, ownerFields: [], approved: editor.branding } }));
    await submit(f.render());
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/admin/branding/customers/org_alfa");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      revision, approve: ["name"], delegation, fields: { "links.websiteUrl": null },
    });
    expect(markup(en, f.render())).toContain(en.admin.branding.saved);
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("restores one localized email field without resetting the other locale", async () => {
    const branding = structuredClone(editor.branding);
    branding.email.templates.passwordReset.subject = { it: "Uno", en: "One" };
    const f = mountEditor({ ...editor, branding, overrides: ["email.templates.passwordReset.subject.it"] });
    const panel = () => mount(BrandingEmailPanel, els(f.render()).find((el) => el.type === BrandingEmailPanel)!.props as React.ComponentProps<typeof BrandingEmailPanel>);
    click(panel().render(), `${en.admin.branding.inherit} · ${en.admin.branding.templateSubjectLabel}`);
    expect((els(f.render()).find((el) => el.type === BrandingEmailPanel)!.props.email as typeof branding.email)
      .templates.passwordReset.subject).toEqual({ it: null, en: "One" });
    fetchMock.mockResolvedValue(respond(409, { error: { code: "RESOURCE_LOCKED" } }));
    await submit(f.render());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision, inherit: ["email.templates.passwordReset.subject.it"] });
    expect(markup(en, f.render())).toContain(en.admin.branding.conflict);
  });

  it.each(locales)("inherits both languages of the selected template, including hidden fields (%s)", async (_, m) => {
    const t = m.admin.branding;
    const global = structuredClone(editor.global);
    global.email.templates.passwordReset.intro.it = "Benvenuto";
    const branding = structuredClone(editor.branding);
    branding.email.templates.passwordReset.intro.hidden = ["it"];
    branding.email.templates.passwordReset.outro.en = "Custom closing note";
    branding.email.templates.notification.intro.en = "Keep this";
    const inherit = ["email.templates.passwordReset.intro.it", "email.templates.passwordReset.outro.en"];
    const data = { ...editor, branding, approved: branding, global, overrides: [...inherit, "email.templates.notification.intro.en"] };
    const f = mount(BrandingForm, { csrfToken: "csrf", orgId, editor: data, initial: branding }, m);
    const panel = () => mount(BrandingEmailPanel,
      els(f.render()).find((el) => el.type === BrandingEmailPanel)!.props as React.ComponentProps<typeof BrandingEmailPanel>, m).render();
    for (const label of [t.templateSubjectLabel, t.templateCtaLabel]) {
      expect(els(panel()).some((el) => el.props["aria-label"] === `${t.hide} · ${label}`)).toBe(false);
      click(panel(), `${t.useDefault} · ${label}`);
    }
    expect(textOf(panel())).toContain(t.defaultValue);
    click(panel(), `${t.hide} · ${t.templateOutroLabel}`);
    const reset = els(panel()).find((el) => el.type === Button && textOf(el) === t.inheritTemplate)!;
    (reset.props.onClick as () => void)();
    expect(els(panel()).find((el) => el.type === "iframe")!.props.srcDoc).toContain("Benvenuto");
    fetchMock.mockResolvedValue(respond(409, { error: { code: "RESOURCE_LOCKED" } }));
    await submit(f.render());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision, inherit });
  });

  it("rechecks the selected domain independently of the branding draft", async () => {
    const onChange = vi.fn();
    const endpoint = "/api/admin/branding/customers/org_alfa";
    const panel = mount(BrandingDomainPanel, { initial: domain, onChange, endpoint, csrfToken: "csrf" });
    const active = { ...domain, status: "active", problem: null };
    fetchMock.mockResolvedValue(respond(200, { data: active }));
    const verify = els(panel.render()).find((el) => el.type === Button && textOf(el) === en.admin.branding.domain.verify)!;
    (verify.props.onClick as () => void)();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(active));
    expect(fetchMock).toHaveBeenCalledWith(`${endpoint}/domain/verify`, expect.objectContaining({ method: "POST" }));
  });
});
