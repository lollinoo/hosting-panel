// LogView (DESIGN.md "LogView"): the terminal's screen without a session, so a log looks the same wherever it is shown.
// The look is the terminal's palette and nothing else; the behaviour is a name, the lines, an empty text and an optional
// title bar. The terminal's own look is terminal-console-look.test.ts.
import fs from "node:fs";
import path from "node:path";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogView, type LogViewProps } from "@/components/ui/log-view";
import { classesOf, classesOfText, unescape } from "./markup-helpers";

const SOURCE = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/log-view.tsx"), "utf-8");

const render = (node: ReactNode) => renderToStaticMarkup(node as never);
const view = (props: Partial<LogViewProps> = {}) =>
  render(createElement(LogView as ComponentType<LogViewProps>, { label: "Visits", lines: [], ...props }));

// The screen is the one div that is a region; the frame is the first div.
const screenTag = (html: string) => /<div[^>]*role="region"[^>]*>/.exec(html)?.[0] ?? "";
const screenClasses = (html: string) => unescape(/\sclass="([^"]*)"/.exec(screenTag(html))?.[1] ?? "").split(/\s+/);

describe("LogView", () => {
  describe("its name", () => {
    it("names the screen with the label, as a region the keyboard can reach", () => {
      const screen = screenTag(view({ label: "Update lines", lines: ["one"] }));
      expect(screen).toContain('aria-label="Update lines"');
      expect(screen).toContain('tabindex="0"');
    });

    it("has one region, with or without a title bar", () => {
      expect(view().match(/role="region"/g)).toHaveLength(1);
      expect(view({ title: "Visits", meta: "3 lines" }).match(/role="region"/g)).toHaveLength(1);
    });
  });

  describe("its lines", () => {
    it("draws each line in a div of its own, in the order given", () => {
      const html = view({ lines: ["first", "second", "third"] });
      expect(html).toMatch(/<div>first<\/div><div>second<\/div><div>third<\/div>/);
    });

    it("keeps a line that is more than text, so a caller can dim a time stamp", () => {
      const stamped = [createElement("span", { className: "text-term-dim" }, "10:00 "), "GET /"];
      const html = view({ lines: [createElement("span", null, ...stamped), "plain"] });
      expect(html).toContain('<div><span><span class="text-term-dim">10:00 </span>GET /</span></div><div>plain</div>');
    });

    it("draws a line with nothing in it as a space, so it keeps its height", () => {
      expect(view({ lines: ["a", "", "b"] })).toContain("<div>a</div><div> </div><div>b</div>");
    });

    it("reads a line as text: markup in it is escaped, never drawn", () => {
      const html = view({ lines: ['<script>alert("x")</script>'] });
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");
    });

    it("never takes a class from what a line says", () => {
      const html = view({ lines: ["text-term-1 bg-red-500 \u001b[31mred\u001b[0m"] });
      expect(html.match(/class="/g)).toHaveLength(2); // the frame and the screen
      expect(html).toContain("<div>text-term-1 bg-red-500 \u001b[31mred\u001b[0m</div>");
    });
  });

  describe("its empty text", () => {
    it("says it in the dim colour when there is no line", () => {
      const html = view({ empty: "No lines yet." });
      expect(classesOfText(html, "p", "No lines yet.")).toContain("text-term-dim");
    });

    it("says nothing when there are lines", () => {
      expect(view({ lines: ["a"], empty: "No lines yet." })).not.toContain("No lines yet.");
    });

    it("draws an empty screen, and no paragraph, when there is neither a line nor a text", () => {
      const html = view();
      expect(html).not.toContain("<p");
      expect(html).toMatch(/role="region"[^>]*><\/div>/);
    });
  });

  describe("its title bar", () => {
    it("is not drawn without a title or a meta", () => {
      const html = view({ lines: ["a"] });
      expect(html).not.toContain("bg-term-chrome");
      expect(html).not.toContain("border-b");
    });

    it("holds the title when one is given, on the terminal's chrome, over an edge", () => {
      const html = view({ title: "Visits" });
      const bar = /<div class="([^"]*bg-term-chrome[^"]*)"><span[^>]*>Visits<\/span>/.exec(html);
      expect(bar, html).not.toBeNull();
      const list = bar![1]!.split(" ");
      for (const token of ["flex", "flex-wrap", "items-center", "border-b", "border-term-border", "bg-term-chrome"]) expect(list, token).toContain(token);
    });

    it("holds a meta in the dim colour, with or without a title", () => {
      const both = view({ title: "Visits", meta: "200 lines" });
      expect(classesOfText(both, "span", "200 lines")).toContain("text-term-dim");
      const alone = view({ meta: "200 lines" });
      expect(alone).toContain("bg-term-chrome");
      expect(classesOfText(alone, "span", "200 lines")).toContain("text-term-dim");
    });

    it("draws a title of 0 and keeps the bar off for an empty string", () => {
      expect(view({ title: 0 })).toContain("bg-term-chrome");
      expect(view({ title: "" })).not.toContain("bg-term-chrome");
    });
  });

  describe("its look", () => {
    it("is the terminal's frame: dark in both themes, mono, the panels' radius", () => {
      const html = view({ lines: ["a"] });
      const frame = classesOf(html, "div");
      for (const token of [
        "scheme-dark",
        "overflow-hidden",
        "rounded-lg",
        "border",
        "border-term-border",
        "bg-term-ground",
        "font-mono",
        "text-[13px]",
        "leading-[1.55]",
        "text-term-text",
      ]) {
        expect(frame, token).toContain(token);
      }
    });

    it("scrolls the screen on its own, at 24 em and 36 em from lg, and never over 70 % of the viewport", () => {
      const screen = screenClasses(view({ lines: ["a"] }));
      for (const token of ["overflow-auto", "max-h-[min(24em,70vh)]", "lg:max-h-[min(36em,70vh)]"]) expect(screen, token).toContain(token);
    });

    it("wraps a long line at any character, so a log never widens the page", () => {
      const screen = screenClasses(view({ lines: ["a"] }));
      for (const token of ["whitespace-pre-wrap", "break-all", "p-3"]) expect(screen, token).toContain(token);
    });

    it("draws the focus ring on the frame, inside its edge, and none of its own on the screen", () => {
      const html = view({ lines: ["a"] });
      const frame = classesOf(html, "div");
      for (const token of ["focus-within:outline-2", "focus-within:-outline-offset-2", "focus-within:outline-term-4"]) expect(frame, token).toContain(token);
      const screen = screenClasses(html);
      expect(screen).toContain("focus-visible:outline-none");
      // Not outline-none alone: the frame's ring is the one a visitor sees.
      expect(frame).not.toContain("outline-none");
    });

    it("stands the screen 1 px in from the frame's sides, so the ring keeps its inner pixel", () => {
      const screen = screenClasses(view({ lines: ["a"] }));
      expect(screen).toContain("relative");
      expect(screen).toContain("mx-px");
    });

    it("merges a caller's class last", () => {
      expect(classesOf(view({ className: "lg:col-span-2" }), "div")).toContain("lg:col-span-2");
    });
  });

  describe("its colours", () => {
    const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    it("come from the terminal palette: no theme colour, so the frame is the same in light and dark", () => {
      // A theme token (bg-surface, text-foreground, border-border, text-muted...) would follow the theme.
      const theme = /(?<![\w-])(?:[\w[\]=&/.-]+:)*(?:bg|text|border(?:-[trblxy])?|outline|divide|ring)-(?:background|foreground|surface(?:-2)?|border(?:-soft|-strong)?|muted(?:-2)?|text-2|accent(?:-soft)?|hover|ok|warn|down|busy|idle|input|control-border|primary|secondary|destructive)(?![\w-])/;
      expect(code).not.toMatch(theme);
      expect(code).not.toContain("dark:");
    });

    it("name only palette tokens for colour", () => {
      const named = [...code.matchAll(/(?<![\w-])(?:[\w[\]=&/.:-]+:)*((?:bg|text|border|outline)-term-[\w-]+)/g)].map((m) => m[1]);
      expect(new Set(named)).toEqual(
        new Set(["bg-term-ground", "text-term-text", "border-term-border", "bg-term-chrome", "text-term-dim", "outline-term-4"]),
      );
    });

    it("hold no raw colour: no hex, no colour function, no Tailwind palette name", () => {
      expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}(?![\w-])/);
      expect(code).not.toMatch(/\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/);
      expect(code).not.toMatch(
        /(?:bg|text|border|ring|outline|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|(?:bg|text|border)-(?:black|white)(?![\w-])/,
      );
    });

    it("hold no state of its own: a server component", () => {
      expect(SOURCE).not.toMatch(/^["']use client["']/m);
      expect(code).not.toMatch(/\buse(?:State|Effect|Ref|Id|Memo|Callback)\b/);
    });
  });
});
