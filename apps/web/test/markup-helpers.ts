// Readers of the markup `renderToStaticMarkup` writes, shared by the UI kit tests (`ui-*.test.ts`) so that every one of them
// parses a class attribute and an opening tag the same way. Not a test file: vitest collects only `*.test.ts`.
import { expect } from "vitest";

/** A class attribute as React writes it into markup: `&`, `<`, `>` and quotes arrive as entities, so read them back. */
export const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** The first opening `<tag ...>` in the markup. */
export function openingTag(markup: string, tag: string): string {
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*>`).exec(markup);
  expect(match, `${tag} in ${markup}`).not.toBeNull();
  return match![0];
}

/** The classes of the first `<tag>` in the markup, as a list, so `toContain` matches whole classes and not pieces of one. */
export function classesOf(markup: string, tag: string): string[] {
  const match = /\sclass="([^"]*)"/.exec(openingTag(markup, tag));
  expect(match, `class of ${tag} in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

/** The value of an attribute on the first `<tag>`. */
export function attrOf(markup: string, tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(openingTag(markup, tag))?.[1];
}

/** Text as React writes it into markup. */
const escapeText = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

/** The classes of the `<tag>` that holds exactly this text, so a test reads the title and the body by what they say. */
export function classesOfText(markup: string, tag: string, text: string): string[] {
  const written = escapeText(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*\\sclass="([^"]*)"[^>]*>${written}</${tag}>`).exec(markup);
  expect(match, `<${tag}> holding "${text}" in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}
