// How the dialog moves (DESIGN.md, "Dialog" and "The shell", "Search"): only for a person who has not asked for less motion,
// and the search grows in place with a fade and a zoom, with no slide from the centring offsets.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";

// Radix renders its portal only in a browser, so the parts are plain elements here (as in ui-dialog-close.test.ts): this test
// is about the classes the dialog writes, not about Radix. The root renders its children whether it is open or not.
vi.mock("radix-ui", async () => {
  const { createElement: h, forwardRef } = await import("react");
  const part = (name: string, tag: string) => {
    const C = forwardRef<HTMLElement, { children?: unknown }>((props, ref) => h(tag, { ...(props as object), ref, "data-part": name }));
    C.displayName = name;
    return C;
  };
  const Root = ({ children }: { children?: unknown }) => children;
  const Portal = ({ children }: { children?: unknown }) => children;
  return {
    Dialog: {
      Root,
      Trigger: part("Trigger", "button"),
      Portal,
      Close: part("Close", "button"),
      Overlay: part("Overlay", "div"),
      Content: part("Content", "div"),
      Title: part("Title", "h2"),
      Description: part("Description", "p"),
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { Dialog, DialogContent } from "@/components/ui/dialog";
import { SearchProvider } from "@/components/layout/search";

const ANIMATION = /(?:^|:)(?:animate-(?:in|out)|fade-(?:in|out)|zoom-(?:in|out)|slide-(?:in|out))/;
const unescape = (value: string) => value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const wrap = (node: unknown) => renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: node as never }));

/** The classes of the element a mocked Radix part became. */
function classesOfPart(markup: string, name: string): string[] {
  const tag = new RegExp(`<[a-z0-9]+ [^>]*data-part="${name}"[^>]*>`).exec(markup);
  expect(tag, `${name} in ${markup}`).not.toBeNull();
  const cls = /\sclass="([^"]*)"/.exec(tag![0]);
  expect(cls, name).not.toBeNull();
  return unescape(cls![1]!).split(/\s+/);
}

/** Every class that moves something, as written: with its variants in front. */
const moving = (classes: string[]) => classes.filter((c) => ANIMATION.test(c));

const dialog = (props: object | null) => wrap(createElement(Dialog, { open: true }, createElement(DialogContent, props, createElement("p", null, "body"))));

describe("the dialog's motion", () => {
  it("moves the overlay only when motion is welcome", () => {
    const overlay = classesOfPart(dialog(null), "Overlay");
    expect(moving(overlay).length).toBeGreaterThan(0);
    for (const c of moving(overlay)) expect(c, c).toMatch(/^motion-safe:/);
    expect(overlay).toContain("motion-safe:data-[state=open]:fade-in-0");
    expect(overlay).toContain("motion-safe:data-[state=closed]:fade-out-0");
  });

  it("moves the content only when motion is welcome: fade, zoom and slide all sit under motion-safe", () => {
    const content = classesOfPart(dialog(null), "Content");
    for (const c of moving(content)) expect(c, c).toMatch(/^motion-safe:/);
    for (const c of ["animate-in", "animate-out", "fade-in-0", "fade-out-0", "zoom-in-95", "zoom-out-95", "slide-in-from-left-1/2", "slide-in-from-top-[48%]", "slide-out-to-left-1/2", "slide-out-to-top-[48%]"]) {
      expect(content.some((x) => x.startsWith("motion-safe:") && x.endsWith(c)), c).toBe(true);
    }
    expect(content).toContain("duration-200");
  });

  it("leaves the slide out of a dialog that asks for the zoom, and keeps the fade and the zoom", () => {
    const content = classesOfPart(dialog({ motion: "zoom" }), "Content");
    expect(content.filter((c) => /slide-/.test(c))).toEqual([]);
    for (const c of moving(content)) expect(c, c).toMatch(/^motion-safe:/);
    for (const c of ["animate-in", "animate-out", "fade-in-0", "fade-out-0", "zoom-in-95", "zoom-out-95"]) expect(content.some((x) => x.endsWith(c)), c).toBe(true);
  });

  it("does not pass the motion on to the DOM", () => {
    expect(dialog({ motion: "zoom" })).not.toMatch(/motion="/);
  });

  it("is a dialog that slides when it is not told otherwise, as before", () => {
    expect(classesOfPart(dialog(null), "Content").some((c) => c.includes("slide-in-from-left-1/2"))).toBe(true);
  });
});

describe("the search's dialog", () => {
  const search = wrap(createElement(SearchProvider, { items: [], children: null }));

  it("grows in place: a fade and a zoom, and no slide in or out", () => {
    const content = classesOfPart(search, "Content");
    expect(content.filter((c) => /slide-(?:in|out)/.test(c))).toEqual([]);
    expect(content.some((c) => c.endsWith("zoom-in-95"))).toBe(true);
    expect(content.some((c) => c.endsWith("fade-in-0"))).toBe(true);
    for (const c of moving(content)) expect(c, c).toMatch(/^motion-safe:/);
  });

  it("still sits 12vh from the top, which is why it must not slide from the centring offsets", () => {
    expect(classesOfPart(search, "Content")).toEqual(expect.arrayContaining(["top-[12vh]", "translate-y-0"]));
  });
});
