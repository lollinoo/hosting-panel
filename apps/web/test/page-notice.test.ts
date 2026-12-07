import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: typeof en, node: React.ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node }));

/** The static markup escapes an apostrophe. */
const escaped = (text: string) => text.replaceAll("'", "&#x27;");

describe("FeatureOff", () => {
  it.each(locales)("%s: the page's header first, then the sentence as a warn alert announced as a status", (_l, m) => {
    const out = html(m, createElement(FeatureOff, { title: m.admin.appTemplates.create, children: m.admin.appTemplates.notAvailable }));
    expect(out).toMatch(new RegExp(`<h1[^>]*>${m.admin.appTemplates.create}</h1>`));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(m.admin.appTemplates.notAvailable));
    expect(out).toMatch(new RegExp(`<div[^>]*role="status"[^>]*>(?:<[^>]+>)*${m.admin.appTemplates.notAvailable}`));
    expect(out).toContain("text-warn");
  });

  it("draws no control of the page: no button, no link, one heading", () => {
    const out = html(en, createElement(FeatureOff, { title: "Templates", children: en.admin.appTemplates.notAvailable }));
    expect(out).not.toContain("<button");
    expect(out).not.toContain("<a ");
    expect(out.match(/<h1/g)).toHaveLength(1);
  });
});

describe("PageLoadError", () => {
  it.each(locales)("%s: the page's header first, then the load error", (_l, m) => {
    const out = html(m, createElement(PageLoadError, { title: m.admin.appTemplates.title, m }));
    expect(out).toMatch(new RegExp(`<h1[^>]*>${m.admin.appTemplates.title}</h1>`));
    expect(out.indexOf("</h1>")).toBeLessThan(out.indexOf(escaped(m.shell.loadErrorTitle)));
    expect(out).toContain(escaped(m.shell.loadErrorBody));
  });
});
