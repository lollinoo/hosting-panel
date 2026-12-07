// LinkTabs (DESIGN.md, "Tabs"): tabs that are pages of one thing, each with its own URL. They look exactly like the Tabs
// primitive, because they share its two class strings, and they mark the page the person is on with aria-current.
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FOCUS_RING } from "@/components/ui/focus";
import { LinkTabs, Tabs, TabsList, TabsTrigger, tabsListClass, tabsTriggerClass } from "@/components/ui/tabs";
import { attrOf, classesOf, unescape } from "./markup-helpers";

const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

const ITEMS = [
  { href: "/admin/backups?tab=destinations", label: "Destinations", current: false },
  { href: "/admin/backups?tab=policy", label: "Rules", current: true },
  { href: "/admin/backups?tab=recovery", label: "Server lost", current: false },
];

const markup = renderToStaticMarkup(h(LinkTabs, { label: "Backup sections", items: ITEMS }));
const links = [...markup.matchAll(/<a\s[^>]*>.*?<\/a>/g)].map((m) => m[0]);
const tokens = (classes: string) => classes.split(/\s+/).filter(Boolean);

describe("LinkTabs", () => {
  it("is a navigation landmark with a name", () => {
    expect(markup).toMatch(/^<nav[\s>]/);
    expect(attrOf(markup, "nav", "aria-label")).toBe("Backup sections");
  });

  it("is a link per tab, in order, each to its own URL, with its label", () => {
    expect(links).toHaveLength(3);
    expect(links.map((l) => unescape(attrOf(l, "a", "href")!))).toEqual(ITEMS.map((i) => i.href));
    expect(links.map((l) => l.replace(/<[^>]+>/g, ""))).toEqual(["Destinations", "Rules", "Server lost"]);
  });

  it("marks the current page, and only that one, with aria-current", () => {
    expect(links.map((l) => attrOf(l, "a", "aria-current"))).toEqual([undefined, "page", undefined]);
  });

  it("is not a tablist: the links are the navigation, not Radix tabs", () => {
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain('role="tab"');
  });

  it("takes the list's classes, which are the Tabs list's, so it is the same strip", () => {
    const list = classesOf(markup, "nav");
    for (const token of tokens(tabsListClass)) expect(list, token).toContain(token);
  });

  it("takes the trigger's classes on every link", () => {
    for (const link of links) {
      const list = classesOf(link, "a");
      for (const token of tokens(tabsTriggerClass)) expect(list, token).toContain(token);
    }
  });

  it("looks active through aria-current, as a Radix trigger does through its state", () => {
    for (const link of links) {
      const list = classesOf(link, "a");
      for (const token of [
        "aria-[current=page]:bg-surface",
        "aria-[current=page]:border-control-border",
        "aria-[current=page]:text-foreground",
      ]) {
        expect(list, token).toContain(token);
      }
    }
  });

  it("keeps the focus ring for something people click", () => {
    for (const link of links) {
      const list = classesOf(link, "a");
      for (const token of FOCUS_RING.split(" ")) expect(list, token).toContain(token);
      expect(list).not.toContain("outline-none");
    }
  });

  it("takes the caller's classes beside its own", () => {
    const own = renderToStaticMarkup(h(LinkTabs, { label: "Sections", items: ITEMS, className: "mb-4" }));
    const list = classesOf(own, "nav");
    expect(list).toContain("mb-4");
    expect(list).toContain("bg-background");
  });
});

describe("the two class strings the Tabs primitive and LinkTabs share", () => {
  const radix = renderToStaticMarkup(
    h(Tabs, { defaultValue: "a" }, h(TabsList, null, h(TabsTrigger, { value: "a" }, "A"))),
  );
  const tagWith = (needle: string) => [...radix.matchAll(/<[a-z]+[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(needle))!;

  it("are the ones TabsList and TabsTrigger draw", () => {
    const list = classesOf(tagWith('role="tablist"'), "div");
    for (const token of tokens(tabsListClass)) expect(list, token).toContain(token);
    const trigger = classesOf(tagWith('role="tab"'), "button");
    for (const token of tokens(tabsTriggerClass)) expect(trigger, token).toContain(token);
  });

  it("keep the chip look and the pinned pieces of it", () => {
    expect(tabsListClass).toContain("bg-background p-1");
    expect(tabsTriggerClass).toContain("data-[state=active]:bg-surface ");
    expect(tabsTriggerClass).toContain("border-transparent");
  });
});
