// The terminal drawn as a terminal (ADR-0046, DESIGN.md "Terminal"): the frame and its title bar, the coloured screen,
// the typed line with its cursor, the footer, and the classes a run may take. Behaviour (phases, writes, keys) is
// admin-terminal.test.ts and m5c-web-qa.test.ts.
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/admin/sites" }));

import { TerminalConsole, TerminalOutput, runClass } from "@/components/admin/terminal-console";
import { emptyText, feed, type TerminalStyle } from "@/lib/terminal-text";

const ROOT = path.join(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const SOURCE = read("src/components/admin/terminal-console.tsx");
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const SITE = { user: "www-data", place: "shop.example.com" };
const COMPONENT = { user: null, place: "web in notes" };
const SESSION = { sessionId: `term_${"ab".repeat(16)}`, openedAt: "2026-12-07T10:00:00Z", expiresAt: "2026-12-07T10:30:00Z" };

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }))
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"');

// Calls the console once with a stand-in hook dispatcher whose state is given by position: 0 phase, 1 code, 2 notice,
// 3 session, 4 text, 5 line, 6 input error, 7 reconnecting, 8 caret, 9 focused.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function consoleTree(m: Messages, props: { siteId: string } | { component: { stackId: string; componentKey: string } }, subject: typeof SITE | typeof COMPONENT, state: Record<number, unknown> = {}) {
  let s = 0;
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : typeof v === "function" ? (v as () => unknown)() : v, () => {}];
    },
    useRef: (v: unknown) => ({ current: v }),
    useCallback: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useContext: () => ctx,
    use: () => ctx,
    useId: () => "id",
  };
  try {
    return (TerminalConsole as (p: unknown) => ReactNode)({ ...props, csrfToken: "csrf", subject });
  } finally {
    internals.H = prev;
  }
}
const site = (m: Messages, state: Record<number, unknown> = {}) => html(m, consoleTree(m, { siteId: "s1" }, SITE, state));
const comp = (m: Messages, state: Record<number, unknown> = {}) => html(m, consoleTree(m, { component: { stackId: "stk_a1", componentKey: "web" } }, COMPONENT, state));
const out = (chunks: string[]) => chunks.reduce((t, c) => feed(t, c, false), emptyText());
const screen = (text = emptyText(), extra: Partial<React.ComponentProps<typeof TerminalOutput>> = {}) =>
  html(en, createElement(TerminalOutput, { text, label: "Output", ...extra }));
describe("the frame and its title bar", () => {
  it.each(locales)("is one section named after the place, and holds everything the console shows (%s)", (_l, m) => {
    for (const state of [{}, { 0: "open", 3: SESSION }, { 0: "ended", 2: "x" }]) {
      const page = site(m, state);
      expect(page.match(/<section /g)).toHaveLength(1);
      expect(page).toContain(`<section aria-label="${format(m.admin.terminal.frameLabel, { place: SITE.place })}"`);
      expect(page.endsWith("</section>")).toBe(true);
    }
  });

  it.each(locales)("names who and where for a site, and only where for a component (%s)", (_l, m) => {
    expect(site(m)).toContain(`>${format(m.admin.terminal.subject, SITE)}</span>`);
    const inComponent = comp(m);
    expect(inComponent).toContain(`<span class="min-w-0 break-all text-term-dim">${COMPONENT.place}</span>`);
    expect(inComponent).toContain(`aria-label="${format(m.admin.terminal.frameLabel, { place: COMPONENT.place })}"`);
  });

  it.each(locales)("says the state in a word and a dot: green, yellow, and dim twice (%s)", (_l, m) => {
    const t = m.admin.terminal.state;
    const word = (page: string) => /<span role="status" class="([^"]+)">([^<]+)<\/span>/.exec(page)?.slice(1);
    const dot = (page: string) => /<span aria-hidden="true" class="size-2 rounded-full ([^"]+)"><\/span>/.exec(page)?.[1];
    const open = { 0: "open", 3: SESSION };
    expect(word(site(m, open))).toEqual(["text-term-2", t.connected]);
    expect(dot(site(m, open))).toBe("bg-term-2");
    expect(word(site(m, { ...open, 7: true }))).toEqual(["text-term-3", t.reconnecting]);
    expect(dot(site(m, { ...open, 7: true }))).toBe("bg-term-3");
    expect(word(site(m))).toEqual(["text-term-dim", t.notConnected]);
    expect(word(site(m, { 0: "opening" }))).toEqual(["text-term-dim", t.notConnected]);
    expect(word(site(m, { 0: "ended" }))).toEqual(["text-term-dim", t.ended]);
    expect(dot(site(m, { 0: "ended" }))).toBe("bg-term-dim");
    // A state is a word as well as a colour: the words differ.
    expect(new Set(Object.values(t)).size).toBe(4);
  });

  it.each(locales)("holds the time the session ends and the three buttons only while it is open (%s)", (_l, m) => {
    const t = m.admin.terminal;
    const open = site(m, { 0: "open", 3: SESSION });
    expect(open).toMatch(new RegExp(`<span class="text-term-dim">${t.endsAt.split("{")[0]!.trim()}`));
    expect(open).toMatch(new RegExp(`<button type="button" aria-label="${t.ctrlCLabel}"[^>]*>${t.ctrlC}</button>`));
    expect(open).toMatch(new RegExp(`<button type="button" aria-label="${t.ctrlDLabel}"[^>]*>${t.ctrlD}</button>`));
    expect(open).toMatch(new RegExp(`<button type="button"[^>]*text-term-1[^>]*>${t.close}</button>`));
    expect(open.match(/<button /g)).toHaveLength(3);
    for (const page of [site(m), site(m, { 0: "ended" })]) {
      expect(page).not.toContain(`aria-label="${t.ctrlCLabel}"`);
      expect(page).not.toContain(`>${t.close}</button>`);
      expect(page).not.toContain(`<span class="text-term-dim">${t.endsAt.split("{")[0]!.trim()}`);
      expect(page.match(/<button /g)).toHaveLength(1); // the one that opens a session
    }
  });

  it("wraps at a narrow width: the bar's items flow onto more lines and the place breaks anywhere", () => {
    const open = site(en, { 0: "open", 3: SESSION });
    expect(open).toContain("flex flex-wrap items-center");
    expect(open).toContain("min-w-0 break-all");
    expect(open).toMatch(/<span class="flex flex-wrap gap-1\.5">/);
  });

  it.each(locales)("draws the frame dark in both themes, in the mockup's type, and the footer as a bar like the title bar (%s)", (_l, m) => {
    const page = site(m, { 0: "open", 3: SESSION });
    const frame = /<section [^>]*class="([^"]+)"/.exec(page)![1]!.split(" ");
    // color-scheme dark, so the scrollbars are dark under a light page too.
    expect(frame).toContain("scheme-dark");
    expect(frame).toContain("text-[13.5px]");
    expect(frame).toContain("leading-[1.55]");
    // The footer is the last block of the frame and has the title bar's ground.
    const footer = /<div class="([^"]*)"><p id="terminal-input-hint">/.exec(page)![1]!.split(" ");
    expect(footer).toEqual(expect.arrayContaining(["border-t", "border-term-border", "bg-term-chrome", "text-xs", "text-term-dim"]));
    const title = /<div class="([^"]*bg-term-chrome[^"]*)"><span class="inline-flex/.exec(page)![1]!.split(" ");
    expect(title).toContain("bg-term-chrome");
    // The sentence that says why a session ended is in that bar too, as the alert.
    const ended = site(m, { 0: "ended", 3: SESSION, 2: m.admin.terminal.ended.closed });
    expect(ended).toMatch(new RegExp(`<div class="[^"]*bg-term-chrome[^"]*"><p role="alert" class="text-term-1">${m.admin.terminal.ended.closed}</p></div></section>$`));
  });

  it("gives a focus outline to the frame when anything inside it has focus, and to each control", () => {
    expect(SOURCE).toContain("focus-within:outline-2");
    expect(SOURCE).toContain("focus-within:outline-term-4");
    // Inside the frame's edge, so it lies on the chrome and the ground in both themes and never on the page (1.93:1 in the light theme).
    expect(SOURCE).toContain("focus-within:-outline-offset-2");
    expect(SOURCE).not.toMatch(/(?<!-)focus-within:outline-offset/);
    const buttons = SOURCE.match(/const BUTTON = "([^"]+)"/)![1]!;
    expect(buttons).toContain("focus-visible:outline-2");
    // The code field and its button have a visible focus too.
    expect(SOURCE.match(/focus-visible:outline-2/g)!.length).toBeGreaterThanOrEqual(3);
  });
});

describe("the screen", () => {
  it("draws a run in its colour, bold as a weight, and dim over any colour", () => {
    const text = out(["plain \x1b[32mgreen\x1b[0m \x1b[1;31mbold red\x1b[0m \x1b[91mbright\x1b[0m \x1b[2;34mdim blue\x1b[0m\n", "\x1b[33mrest"]);
    const page = screen(text);
    expect(page).toContain('<span>plain </span>');
    expect(page).toContain('<span class="text-term-2">green</span>');
    expect(page).toContain('<span class="text-term-1 font-bold">bold red</span>');
    expect(page).toContain('<span class="text-term-9">bright</span>');
    expect(page).toContain('<span class="text-term-dim">dim blue</span>');
    // The line in progress is drawn the same way, outside the log.
    expect(page).toMatch(/<\/div><div><span class="text-term-3">rest<\/span><\/div>/);
    expect(page.indexOf("green")).toBeLessThan(page.indexOf('role="log"') + page.slice(page.indexOf('role="log"')).indexOf("</div></div>"));
  });

  it("takes a class from the fixed list and from nothing the shell printed", () => {
    const style = (fg: number | null, bold = false, dim = false): TerminalStyle => ({ fg, bold, dim });
    expect(runClass(style(null))).toBeUndefined();
    expect(runClass(style(null, true))).toBe("font-bold");
    expect(runClass(style(5))).toBe("text-term-5");
    expect(runClass(style(5, true))).toBe("text-term-5 font-bold");
    expect(runClass(style(5, false, true))).toBe("text-term-dim");
    expect(runClass(style(5, true, true))).toBe("text-term-dim font-bold");
    for (let n = 0; n < 16; n++) {
      expect(runClass(style(n))).toBe(`text-term-${n}`);
      // Tailwind finds a class only where it is written out in full: every one of the 16 is, in a literal.
      expect(SOURCE).toContain(`"text-term-${n}"`);
    }
    // No class is built from a value: there is no template string or concatenation in what makes the classes.
    const maker = SOURCE.slice(SOURCE.indexOf("const FG_CLASS"), SOURCE.indexOf("const runSpans"));
    expect(maker).not.toContain("${");
    expect(maker).not.toMatch(/text-term-["'`]\s*\+/);
  });

  it("is text nodes only: what the shell printed that looks like markup or a class is shown as text", () => {
    const page = screen(out(['\x1b[31m<img src=x onerror=alert(1)> " class="text-term-9"\x1b[0m text-term-14\n']));
    expect(page).toContain('<span class="text-term-1">&lt;img src=x onerror=alert(1)&gt; &quot; class=&quot;text-term-9&quot;</span>'.replaceAll("&quot;", '"'));
    expect(page).not.toContain("<img");
    expect(page.match(/class="text-term-9"/g)).toHaveLength(1); // the text itself, and no class
    expect(page.match(/<span class="text-term-9"/)).toBeNull();
  });

  it("keeps the log polite and the line in progress and the typed line out of it", () => {
    const page = screen(out(["one\ntwo"]), { mirror: { line: "ls", caret: null, focused: true } });
    const log = /<div role="log"[^>]*>([\s\S]*?)<\/div><\/div>/.exec(page)![1]!;
    expect(log).toContain("one");
    expect(log).not.toContain("two");
    expect(log).not.toContain("ls");
    expect(page).toContain("two");
  });

  it("starts with the connected line in the dim colour, and keeps it out of what the shell printed", () => {
    expect(screen(emptyText(), { head: "Connected at 10:00." })).toContain('<div class="text-term-dim">Connected at 10:00.</div>');
    expect(screen()).not.toContain("text-term-dim");
  });

  it("is on the terminal's own ground and text, scrolls, and takes the keyboard", () => {
    const page = screen();
    const screenClass = /<div tabindex="0" role="region" aria-label="Output" class="([^"]+)"/.exec(page)![1]!.split(" ");
    for (const c of ["bg-term-ground", "text-term-text", "overflow-auto", "max-h-[70vh]"]) expect(screenClass).toContain(c);
    expect(page).toContain("whitespace-pre-wrap break-all");
  });

  it("stands 1 px in from the frame's edge, so the frame's own ground shows beside it and the focus ring stays 2 px wide", () => {
    // The screen is `relative`, so the browser paints it after the frame's focus outline; its ground would cover the ring's inner pixel.
    const screenClass = /<div tabindex="0" role="region" aria-label="Output" class="([^"]+)"/.exec(screen())![1]!.split(" ");
    expect(screenClass).toContain("relative");
    expect(screenClass).toContain("mx-px");
    // The gap shows the terminal's ground only because the frame is on it.
    const frameClass = /<section [^>]*class="([^"]+)"/.exec(site(en, { 0: "open", 3: SESSION }))![1]!.split(" ");
    expect(frameClass).toContain("bg-term-ground");
  });

  it.each(locales)("tells that output was dropped, under the screen (%s)", (_l, m) => {
    const page = site(m, { 0: "open", 3: SESSION, 4: { ...emptyText(), dropped: true } });
    expect(page).toContain(m.admin.terminal.dropped);
    expect(page.indexOf(m.admin.terminal.dropped)).toBeGreaterThan(page.indexOf('role="region"'));
  });
});

describe("the typed line and its cursor", () => {
  const typed = (line: string, caret: number | null, focused: boolean) => screen(emptyText(), { mirror: { line, caret, focused } });
  const FOCUSED = "bg-term-text text-term-ground animate-term-blink motion-reduce:animate-none";
  const BLURRED = "outline outline-1 -outline-offset-1 outline-term-text";

  it("is hidden from a screen reader, which reads the input", () => {
    expect(typed("ls", null, true)).toContain('<span aria-hidden="true">ls<span');
  });

  it("puts a solid blinking block at the end of the line, over a space, while the input has focus", () => {
    expect(typed("echo hi", null, true)).toContain(`<span aria-hidden="true">echo hi<span class="${FOCUSED}">\u00a0</span></span>`);
  });

  it("puts the block over the character at the caret, and keeps the rest after it", () => {
    expect(typed("echo hi", 4, true)).toContain(`<span aria-hidden="true">echo<span class="${FOCUSED}"> </span>hi</span>`);
    expect(typed("echo hi", 0, true)).toContain(`<span aria-hidden="true"><span class="${FOCUSED}">e</span>cho hi</span>`);
    expect(typed("echo hi", 6, true)).toContain(`echo h<span class="${FOCUSED}">i</span></span>`);
    expect(typed("echo hi", 7, true)).toContain(`echo hi<span class="${FOCUSED}">\u00a0</span>`);
  });

  it("keeps a character outside the BMP whole under the block, and a caret outside the line at its edge", () => {
    expect(typed("a\u{1F600}b", 1, true)).toContain(`a<span class="${FOCUSED}">\u{1F600}</span>b</span>`);
    expect(typed("ab", 99, true)).toContain(`ab<span class="${FOCUSED}">\u00a0</span>`);
    expect(typed("ab", -3, true)).toContain(`<span class="${FOCUSED}">a</span>b`);
  });

  it("shows an outline, not a block, and no blink while the input has no focus", () => {
    const page = typed("ls", 1, false);
    expect(page).toContain(`l<span class="${BLURRED}">s</span>`);
    expect(page).not.toContain("animate-term-blink");
  });

  it("shows text as text", () => {
    expect(typed("<b>&", null, true)).toContain("&lt;b&gt;&amp;");
  });

  it("stops blinking when the visitor asks for less motion, and the blink is a step, not a fade", () => {
    expect(SOURCE).toContain("motion-reduce:animate-none");
    const css = read("src/app/globals.css");
    expect(css).toMatch(/--animate-term-blink:\s*term-blink 1\.1s steps\(1\) infinite;/);
    expect(css).toMatch(/@keyframes term-blink\s*\{\s*50%\s*\{\s*opacity:\s*0;\s*\}\s*\}/);
    // Nothing else in the console moves.
    expect(SOURCE).not.toMatch(/transition|animate-(?!term-blink|none)/);
  });
});

describe("the console inside the frame", () => {
  it.each(locales)("holds the code field, its limits and its button before a session, and no screen (%s)", (_l, m) => {
    const page = site(m);
    const frame = page.slice(page.indexOf("<section"));
    for (const id of ['id="terminal-code"', 'id="terminal-code-hint"', 'for="terminal-code"', 'type="submit"']) expect(frame).toContain(id);
    expect(frame).toContain(m.admin.terminal.limits);
    // The limits line says what is logged too, so it keeps a reading measure.
    expect(frame).toContain('class="max-w-[80ch] text-term-dim"');
    expect(frame).not.toContain('role="region"');
    expect(frame).not.toContain('id="terminal-input"');
  });

  it.each(locales)("holds the screen, the typed line's input and the hints while open, and no code field (%s)", (_l, m) => {
    const page = site(m, { 0: "open", 3: SESSION, 5: "ls" });
    expect(page).toContain('role="region"');
    expect(page).toContain('id="terminal-input"');
    expect(page).toContain('class="sr-only text-base"'); // 16px, so a phone does not zoom in on it
    expect(page).not.toContain('id="terminal-code"');
    expect(page).toContain(`<p id="terminal-input-hint">${m.admin.terminal.hintKeys} ${m.admin.terminal.hintLine}</p>`);
    // The first line of the screen says when the session began and when it ends by itself, in the dim colour.
    expect(page).toContain(`<div class="text-term-dim">${m.admin.terminal.connectedAt.split("{")[0]!.trim()}`);
  });

  it.each(locales)("keeps the screen and offers the code again once it has ended (%s)", (_l, m) => {
    const page = site(m, { 0: "ended", 3: SESSION, 4: out(["bye\n"]), 2: m.admin.terminal.ended.closed });
    expect(page).toContain("bye");
    expect(page).toContain('id="terminal-code"');
    expect(page).not.toContain('id="terminal-input"');
  });

  it.each(locales)("says a problem in the footer, as an alert in red, in place of the hints (%s)", (_l, m) => {
    const t = m.admin.terminal;
    const refused = site(m, { 2: t.errors.TOTP_INVALID });
    expect(refused).toContain(`<p role="alert" class="text-term-1">${t.errors.TOTP_INVALID}</p>`);
    expect(refused).not.toContain(t.hintKeys);
    expect(refused.lastIndexOf('role="alert"')).toBeGreaterThan(refused.lastIndexOf('id="terminal-code"'));
    // A refused line wins over an older notice, and says itself where the hints were.
    const failed = site(m, { 0: "open", 3: SESSION, 2: t.errors.TOTP_INVALID, 6: t.writeFailed });
    expect(failed).toContain(`<p role="alert" class="text-term-1">${t.writeFailed}</p>`);
    expect(failed).not.toContain(t.errors.TOTP_INVALID);
    expect(failed.match(/role="alert"/g)).toHaveLength(1);
    // And the input is no longer described by the hints that are gone.
    expect(failed).not.toContain("terminal-input-hint");
  });

  it("says the same in a component, with the component's limits", () => {
    for (const [, m] of locales) {
      const page = comp(m);
      expect(page).toContain(m.admin.appStack.terminal.limits);
      expect(page).not.toContain(m.admin.terminal.limits);
      expect(page).toContain('id="terminal-code"');
    }
  });

  it("opens no second place for the intro: it is above the frame, on the page", () => {
    for (const [, m] of locales) {
      expect(site(m)).not.toContain(m.admin.terminal.intro);
      expect(comp(m)).not.toContain(m.admin.appStack.terminal.intro);
    }
  });
});

describe("the sources", () => {
  it("write no colour: the console uses the terminal's tokens and nothing else", () => {
    expect(SOURCE).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(|oklch\(/);
    expect(SOURCE).not.toMatch(/\b(?:bg|text|border|outline|ring)-(?:red|green|blue|yellow|gray|slate|zinc|neutral|black|white)\b/);
  });

  it("have no handler that puts a shell's text where it runs", () => {
    expect(SOURCE).not.toContain("dangerouslySetInnerHTML");
    expect(SOURCE).not.toMatch(/innerHTML|insertAdjacentHTML|\beval\(/);
  });
});
