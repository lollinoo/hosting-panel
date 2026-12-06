// The three states of the redesign (DESIGN.md, "States"): empty, loading and error. Pages compose them, and `LoadError`, the
// panel's shared "could not load" notice, already is the error state, so each one's markup and classes are pinned here.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inbox } from "lucide-react";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { LoadError } from "@/components/shared/load-error";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const SRC_DIR = path.resolve(__dirname, "../src/components");
const source = (file: string) => fs.readFileSync(path.join(SRC_DIR, file), "utf-8");

/** A class attribute as React writes it into markup: `&`, `<`, `>` and quotes arrive as entities, so read them back. */
const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** The first opening `<tag ...>` in the markup. */
function openingTag(markup: string, tag: string): string {
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*>`).exec(markup);
  expect(match, `${tag} in ${markup}`).not.toBeNull();
  return match![0];
}

/** The classes of the first `<tag>` in the markup, as a list, so `toContain` matches whole classes and not pieces of one. */
function classesOf(markup: string, tag: string): string[] {
  const match = /\sclass="([^"]*)"/.exec(openingTag(markup, tag));
  expect(match, `class of ${tag} in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

/** The value of an attribute on the first `<tag>`. */
function attrOf(markup: string, tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(openingTag(markup, tag))?.[1];
}

/** Text as React writes it into markup. */
const escapeText = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

/** The classes of the `<tag>` that holds exactly this text, so a test reads the title and the body by what they say. */
function classesOfText(markup: string, tag: string, text: string): string[] {
  const written = escapeText(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*\\sclass="([^"]*)"[^>]*>${written}</${tag}>`).exec(markup);
  expect(match, `<${tag}> holding "${text}" in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

const render = (node: ReactNode) => renderToStaticMarkup(node as never);
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

/** What the empty and the error state share: the centred block, with the title and the body inside it. */
function expectCentredBlock(markup: string, title: string, body: string) {
  const root = classesOf(markup, "div");
  const tokens = ["flex", "flex-col", "items-center", "gap-1", "rounded-lg", "border", "px-6", "py-10", "text-center", "bg-surface"];
  for (const token of tokens) expect(root, token).toContain(token);

  // The title is a paragraph, not a heading: the state sits in a panel whose heading level it cannot know.
  expect(markup).not.toMatch(/<h[1-6][\s>]/);
  const titleClasses = classesOfText(markup, "p", title);
  for (const token of ["text-section", "font-semibold", "text-foreground"]) expect(titleClasses, token).toContain(token);

  const bodyClasses = classesOfText(markup, "p", body);
  for (const token of ["max-w-prose", "text-body", "text-muted"]) expect(bodyClasses, token).toContain(token);
}

describe("EmptyState", () => {
  const empty = (props: object = {}) => render(h(EmptyState, { title: "No sites yet", body: "Create the first one.", ...props }));

  it("is a dashed block on the surface, with the title and the body", () => {
    const markup = empty();
    expectCentredBlock(markup, "No sites yet", "Create the first one.");
    expect(classesOf(markup, "div")).toContain("border-dashed");
  });

  it("is not an alert: it announces nothing", () => {
    expect(empty()).not.toContain("role=");
  });

  it("renders no chip without an icon", () => {
    const markup = empty();
    expect(markup).not.toContain("<svg");
    expect(markup).not.toContain("rounded-full");
    expect(markup).not.toContain("size-9");
  });

  it("holds the caller's icon in a quiet chip, hidden from a screen reader", () => {
    const markup = empty({ icon: Inbox });
    const chip = classesOf(markup, "span");
    const tokens = ["mb-2", "flex", "size-9", "items-center", "justify-center", "rounded-full", "bg-idle-bg", "text-idle"];
    for (const token of tokens) expect(chip, token).toContain(token);
    expect(attrOf(markup, "svg", "aria-hidden")).toBe("true");
    expect(classesOf(markup, "svg")).toContain("size-4");
  });

  it("renders only the title when there is no body", () => {
    const markup = render(h(EmptyState, { title: "No sites yet" }));
    expect(markup.match(/<p[ >]/g)).toHaveLength(1);
    expect(markup).toContain("No sites yet");
  });

  it("puts the action under the text, with room above it", () => {
    const markup = empty({ action: h("button", null, "Create a site") });
    const action = /<div class="([^"]*)"><button>Create a site<\/button><\/div>/.exec(markup);
    expect(action, markup).not.toBeNull();
    expect(action![1]!.split(/\s+/)).toContain("mt-3");
  });

  it("renders no action wrapper without an action", () => {
    expect(empty()).not.toContain("mt-3");
  });

  it("keeps a title that is more than text", () => {
    expect(render(h(EmptyState, { title: h("em", null, "Nothing") }))).toMatch(/<p[^>]*><em>Nothing<\/em><\/p>/);
  });
});

describe("LoadingState", () => {
  const loading = render(h(LoadingState, { label: "Loading sites" }));

  it("is a polite status, so a screen reader hears it without being interrupted", () => {
    expect(attrOf(loading, "div", "role")).toBe("status");
    expect(attrOf(loading, "div", "aria-live")).toBe("polite");
  });

  it("is not a box: a centred row with room, no border and no ground", () => {
    const root = classesOf(loading, "div");
    for (const token of ["flex", "items-center", "justify-center", "gap-2", "px-6", "py-10", "text-body", "text-muted"]) {
      expect(root, token).toContain(token);
    }
    for (const token of ["border", "rounded-lg", "bg-surface"]) expect(root, token).not.toContain(token);
  });

  it("draws a busy ring that turns, and stands still for a person who asked for less motion", () => {
    const ring = classesOf(loading, "span");
    const tokens = ["size-3.5", "animate-spin", "rounded-full", "border-2", "border-busy", "border-t-transparent", "motion-reduce:animate-none"];
    for (const token of tokens) expect(ring, token).toContain(token);
    expect(attrOf(loading, "span", "aria-hidden")).toBe("true");
  });

  it("puts the ring before the label, and the label is there as text", () => {
    expect(loading).toMatch(/<span[^>]*aria-hidden="true"[^>]*><\/span>Loading sites<\/div>$/);
  });
});

describe("ErrorState", () => {
  const failed = (props: object = {}) => render(h(ErrorState, { title: "We could not load this", body: "Reload the page.", ...props }));

  it("is an alert, a solid block on the surface, with the title and the body", () => {
    const markup = failed();
    expect(attrOf(markup, "div", "role")).toBe("alert");
    expectCentredBlock(markup, "We could not load this", "Reload the page.");
    expect(classesOf(markup, "div")).not.toContain("border-dashed");
  });

  it("always shows the alert icon in a chip of the down tone, hidden from a screen reader", () => {
    const markup = failed();
    const chip = classesOf(markup, "span");
    const tokens = ["mb-2", "flex", "size-9", "items-center", "justify-center", "rounded-full", "bg-down-bg", "text-down"];
    for (const token of tokens) expect(chip, token).toContain(token);
    expect(attrOf(markup, "svg", "aria-hidden")).toBe("true");
    expect(classesOf(markup, "svg")).toContain("size-4");
    expect(classesOf(markup, "svg")).toContain("lucide-circle-alert");
  });

  it("puts the action under the text, with room above it", () => {
    const markup = failed({ action: h("button", null, "Reload") });
    const action = /<div class="([^"]*)"><button>Reload<\/button><\/div>/.exec(markup);
    expect(action, markup).not.toBeNull();
    expect(action![1]!.split(/\s+/)).toContain("mt-3");
  });

  it("renders no action wrapper without an action", () => {
    expect(failed()).not.toContain("mt-3");
  });
});

describe("LoadError", () => {
  it.each([
    ["it", itMsgs],
    ["en", en],
  ] as const)("is the error state, saying in %s what went wrong and what to do", (_locale, m) => {
    const markup = render(h(LoadError, { m }));
    expect(attrOf(markup, "div", "role")).toBe("alert");
    expectCentredBlock(markup, m.shell.loadErrorTitle, m.shell.loadErrorBody);
    expect(classesOf(markup, "span")).toContain("bg-down-bg");
  });

  it.each([
    ["it", itMsgs],
    ["en", en],
  ] as const)("keeps no shadow, no large radius, no card ground and no heading in %s", (_locale, m) => {
    const markup = render(h(LoadError, { m }));
    expect(markup).not.toMatch(/(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/);
    expect(markup).not.toContain("rounded-xl");
    expect(markup).not.toContain("bg-card");
    expect(markup).not.toMatch(/<h[1-6][\s>]/);
  });

  it("is only the error state: the file draws no box of its own", () => {
    const text = source("shared/load-error.tsx");
    expect(text).toContain("ErrorState");
    expect(text).not.toMatch(/(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/);
    expect(text).not.toContain("rounded-xl");
  });
});

describe("the states file", () => {
  const SIZE_UTILITY = /(?<![\w-])text-(?:xs|sm|\[\d+px\])(?![\w-])/;
  const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
  const text = source("ui/states.tsx");

  it("uses the type scale, names no shadow and keeps the outline on", () => {
    expect(text).not.toMatch(SIZE_UTILITY);
    expect(text).not.toMatch(SHADOW);
    expect(text).not.toContain("outline-none");
  });

  it("is a server component: no client directive", () => {
    expect(text).not.toMatch(/^\s*["']use client["']/m);
  });
});
