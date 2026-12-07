// The page parts of the redesign (DESIGN.md, "Components"): a page header, a panel, a task tile, a row of facts, an alert row,
// a keyboard key and a meter. Pages are composed from them, so each one's markup and classes are pinned here.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Cpu } from "lucide-react";
import { AlertRow } from "@/components/ui/alert-row";
import { Facts } from "@/components/ui/facts";
import { FOCUS_RING } from "@/components/ui/focus";
import { Kbd } from "@/components/ui/kbd";
import { Meter } from "@/components/ui/meter";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { TONES, type Tone } from "@/components/ui/status-pill";
import { TaskTile } from "@/components/ui/task-tile";
import { Toolbar } from "@/components/ui/toolbar";
import { attrOf, classesOf, classesOfText, openingTag, unescape } from "./markup-helpers";

const UI_DIR = path.resolve(__dirname, "../src/components/ui");
const source = (file: string) => fs.readFileSync(path.join(UI_DIR, file), "utf-8");

const render = (node: ReactNode) => renderToStaticMarkup(node as never);
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

/** A part that must keep its focus ring and never turn the outline off. */
function expectFocusRing(list: string[]) {
  for (const token of FOCUS_RING.split(" ")) expect(list, token).toContain(token);
  expect(list).not.toContain("outline-none");
}

describe("PageHeader", () => {
  const full = render(
    h(PageHeader, {
      title: "Hosts",
      subtitle: "The servers the panel runs on",
      status: h("span", { "data-testid": "pill" }, "Online"),
      actions: h("button", null, "Add"),
    }),
  );

  it("is a header that wraps, so the actions fall under the title on a phone", () => {
    const list = classesOf(full, "header");
    for (const token of ["flex", "flex-wrap", "items-start", "justify-between", "gap-4"]) expect(list, token).toContain(token);
  });

  it("puts the title in an h1 at the title size, with its weight beside it", () => {
    expect(full).toMatch(/<h1[^>]*>Hosts<\/h1>/);
    const list = classesOf(full, "h1");
    for (const token of ["text-title", "font-semibold", "text-foreground"]) expect(list, token).toContain(token);
  });

  it("puts the status beside the title, in the same row", () => {
    expect(full).toMatch(/<h1[^>]*>Hosts<\/h1><span data-testid="pill">Online<\/span>/);
  });

  it("puts the subtitle in a muted paragraph at the subtitle size", () => {
    expect(full).toMatch(/<p[^>]*>The servers the panel runs on<\/p>/);
    const list = classesOf(full, "p");
    for (const token of ["text-subtitle", "text-muted"]) expect(list, token).toContain(token);
  });

  it("gives the subtitle a measure of 68 characters and 6 px under the title", () => {
    const list = classesOf(full, "p");
    for (const token of ["mt-1.5", "max-w-[68ch]"]) expect(list, token).toContain(token);
    expect(list).not.toContain("mt-1");
  });

  it("puts the actions on the right, in a row that wraps", () => {
    const match = /<div class="([^"]*)"><button>Add<\/button><\/div>/.exec(full);
    expect(match, full).not.toBeNull();
    const list = match![1]!.split(/\s+/);
    for (const token of ["flex", "flex-wrap", "items-center", "gap-2"]) expect(list, token).toContain(token);
  });

  it("renders only the h1 without a subtitle, a status and actions", () => {
    const bare = render(h(PageHeader, { title: "Hosts" }));
    expect(bare.match(/<h1[ >]/g)).toHaveLength(1);
    expect(bare).not.toContain("<p");
    expect(bare).not.toContain("<button");
    expect(bare).not.toContain("gap-2");
    expect(bare.replace(/<[^>]+>/g, "")).toBe("Hosts");
  });

  it("keeps a title that is more than text", () => {
    expect(render(h(PageHeader, { title: h("em", null, "Example") }))).toMatch(/<h1[^>]*><em>Example<\/em><\/h1>/);
  });
});

describe("Panel", () => {
  const panel = (props: object = {}) => render(h(Panel, { title: "Sites", ...props }, h("p", null, "Body")));
  const full = panel({ description: "Everything that is online", link: { href: "/sites", label: "All sites" } });

  it("is a section on a bordered surface at the large radius", () => {
    const list = classesOf(full, "section");
    for (const token of ["rounded-lg", "border", "bg-surface"]) expect(list, token).toContain(token);
  });

  it("is named by its h2: aria-labelledby is the h2's id", () => {
    const labelledBy = attrOf(full, "section", "aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(attrOf(full, "h2", "id")).toBe(labelledBy);
    expect(full).toMatch(/<h2[^>]*>Sites<\/h2>/);
  });

  it("gives two panels two different ids", () => {
    const both = render(createElement("div", null, h(Panel, { title: "A" }, "a"), h(Panel, { title: "B" }, "b")));
    const ids = [...both.matchAll(/<h2[^>]*\sid="([^"]*)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("has a header with a rule under it, holding the title and the description", () => {
    const header = full.slice(full.indexOf("<div"));
    const list = classesOf(header, "div");
    for (const token of ["flex", "flex-col", "items-start", "gap-4", "sm:flex-row", "border-b", "px-5", "py-3.5"]) {
      expect(list, token).toContain(token);
    }
  });

  it("stacks the header only below sm: the title, then the actions under it, so a phone never scrolls sideways", () => {
    const withActions = panel({ actions: h("button", { type: "button" }, "Add site"), link: { href: "/sites", label: "All sites" } });
    for (const markup of [full, withActions]) {
      const header = classesOf(markup.slice(markup.indexOf("<div")), "div");
      expect(header).toContain("flex-col");
      expect(header).toContain("sm:flex-row");
      // It does not wrap by itself: a wrapped header put the buttons under the title on a wide screen as well.
      expect(header).not.toContain("flex-wrap");
    }
  });

  it("from sm the title takes the room and the actions stay on its right, whole", () => {
    const withActions = panel({ description: "Everything that is online", actions: h("button", { type: "button" }, "Add site"), link: { href: "/sites", label: "All sites" } });
    const title = /<div class="([^"]*)"><h2/.exec(withActions)?.[1]?.split(/\s+/) ?? [];
    for (const token of ["min-w-0", "sm:flex-1"]) expect(title, token).toContain(token);
    const wrapper = /<div[^>]*>(?=<button)/.exec(withActions)?.[0] ?? "";
    for (const token of ["flex-wrap", "sm:shrink-0"]) expect(classesOf(wrapper, "div"), token).toContain(token);
    // With a link and no actions, the link is the one that does not shrink.
    expect(classesOf(full, "a")).toContain("sm:shrink-0");
  });

  it("sets the title at the section size with its weight beside it, and the description as a muted caption", () => {
    const title = classesOf(full, "h2");
    for (const token of ["text-section", "font-semibold", "text-foreground"]) expect(title, token).toContain(token);
    expect(full).toMatch(/<p[^>]*>Everything that is online<\/p>/);
    const description = classesOf(full, "p");
    for (const token of ["text-caption", "text-muted"]) expect(description, token).toContain(token);
  });

  it("links to one place, with the accent, the focus ring and no outline-none", () => {
    expect(attrOf(full, "a", "href")).toBe("/sites");
    expect(full).toMatch(/<a[^>]*>All sites<\/a>/);
    const list = classesOf(full, "a");
    for (const token of ["text-body", "font-medium", "text-accent", "hover:underline"]) expect(list, token).toContain(token);
    expectFocusRing(list);
  });

  it("with no children is its header alone: no body, and no rule under the header (it would double the section's edge)", () => {
    const bare = render(h(Panel, { title: "Sites", description: "Everything that is online" }));
    expect(bare).toMatch(/<section[^>]*><div class="[^"]*"><div class="min-w-0 sm:flex-1">/);
    expect(classesOf(bare.slice(bare.indexOf("<div")), "div")).not.toContain("border-b");
    expect(bare.match(/<div/g)).toHaveLength(2);
    for (const none of [null, undefined, false, ""]) {
      expect(render(h(Panel, { title: "Sites" }, none as never)), JSON.stringify(none)).not.toContain("border-b");
    }
    // A body, even a plain 0, keeps its rule and its wrapper.
    expect(render(h(Panel, { title: "Sites" }, 0 as never))).toContain("border-b");
    expect(full).toContain("border-b");
  });

  it("renders no link without one, and no description", () => {
    const bare = panel();
    expect(bare).not.toContain("<a");
    expect(bare).not.toContain("text-caption");
  });

  describe("with actions", () => {
    const button = h("button", { type: "button" }, "Add site");
    const withActions = panel({ description: "Everything that is online", actions: button });

    it("puts the actions on the right of the header, in a row 8 px apart", () => {
      const markup = withActions.slice(withActions.indexOf("<button") - 80);
      const wrapper = /<div[^>]*>(?=<button)/.exec(markup)?.[0] ?? "";
      expect(wrapper).not.toBe("");
      const list = classesOf(wrapper, "div");
      for (const token of ["flex", "items-center", "gap-2"]) expect(list, token).toContain(token);
      expect(withActions).toContain('<button type="button">Add site</button>');
    });

    it("centres the header on the line, so a 34 px button sits beside a one-line title", () => {
      const header = classesOf(withActions.slice(withActions.indexOf("<div")), "div");
      expect(header).toContain("sm:items-center");
      // Below sm the header is a column, and its rows start at the left.
      expect(header).toContain("items-start");
      for (const token of ["flex", "gap-4", "border-b", "px-5", "py-3.5"]) expect(header, token).toContain(token);
    });

    it("draws the actions before the link when there are both", () => {
      const both = panel({ actions: button, link: { href: "/sites", label: "All sites" } });
      expect(both.indexOf("Add site")).toBeGreaterThan(-1);
      expect(both.indexOf("Add site")).toBeLessThan(both.indexOf("All sites"));
    });

    it("draws neither a wrapper nor the centring without actions, or with actions that hold nothing", () => {
      for (const empty of [undefined, null, false, ""]) {
        const markup = panel({ actions: empty });
        const header = classesOf(markup.slice(markup.indexOf("<div")), "div");
        expect(header).toContain("items-start");
        expect(header).not.toContain("sm:items-center");
        expect(markup).not.toContain("gap-2");
      }
    });
  });

  it("leaves the body unpadded, so a table or facts reach the edges", () => {
    const body = full.slice(0, full.indexOf("<p>Body"));
    const bodyTag = body.slice(body.lastIndexOf("<div"));
    expect(bodyTag).toMatch(/^<div[^>]*>$/);
    expect(unescape(bodyTag).replace(/\[&_tr>:(?:first|last)-child\]:p[lr]-5/g, "")).not.toMatch(/class="[^"]*(?<![\w-])p[xytblr]?-\d/);
  });

  it("sits the first and the last cell of every table row 20 px from the edge, as a rule of its body", () => {
    const body = full.slice(0, full.indexOf("<p>Body"));
    const list = classesOf(body.slice(body.lastIndexOf("<div")) + "</div>", "div");
    expect(list).toContain("[&_tr>:first-child]:pl-5");
    expect(list).toContain("[&_tr>:last-child]:pr-5");
  });

  it("leaves the table's own cell padding alone: the rule belongs to the panel", () => {
    const table = fs.readFileSync(path.join(UI_DIR, "table.tsx"), "utf-8");
    expect(table).not.toContain("pl-5");
    expect(table).not.toContain("pr-5");
  });

  it("merges a caller's class last", () => {
    const list = classesOf(panel({ className: "mt-6" }), "section");
    expect(list).toContain("mt-6");
    expect(list).toContain("bg-surface");
  });
});

describe("TaskTile", () => {
  const tile = render(h(TaskTile, { href: "/admin/hosts", icon: Cpu, title: "Add a host", description: "Connect a server" }));

  it("is a link on a bordered surface that lifts on hover", () => {
    expect(attrOf(tile, "a", "href")).toBe("/admin/hosts");
    const list = classesOf(tile, "a");
    const tokens = [
      "flex", "items-start", "gap-3", "rounded-lg", "border", "bg-surface", "p-4", "transition-colors",
      "hover:border-border-strong", "hover:bg-hover",
    ];
    for (const token of tokens) expect(list, token).toContain(token);
  });

  it("takes the focus ring and never turns the outline off", () => {
    expectFocusRing(classesOf(tile, "a"));
  });

  it("shows the icon bare in the accent, hidden from a screen reader, with no ground of its own", () => {
    const icon = classesOf(tile, "svg");
    for (const token of ["size-5", "shrink-0", "text-accent"]) expect(icon, token).toContain(token);
    expect(attrOf(tile, "svg", "aria-hidden")).toBe("true");
    expect(tile).not.toContain("bg-accent-soft");
    expect(tile).not.toContain("size-8");
  });

  it("names the task in a semibold body line and says what it does in a muted caption", () => {
    const title = classesOfText(tile, "span", "Add a host");
    for (const token of ["text-body", "font-semibold", "text-foreground"]) expect(title, token).toContain(token);
    expect(title).not.toContain("font-medium");
    const description = classesOfText(tile, "span", "Connect a server");
    for (const token of ["text-caption", "text-muted"]) expect(description, token).toContain(token);
  });
});

describe("Facts", () => {
  const three = render(
    h(Facts, {
      items: [
        { label: "Sites", value: "12", context: "2 stopped" },
        { label: "Disk", value: "48%" },
        { label: "Uptime", value: "31 days", context: "since the last restart" },
      ],
    }),
  );

  it("is a definition list that is a column on a phone and a row from sm up, with soft rules between", () => {
    const list = classesOf(three, "dl");
    const tokens = ["flex", "flex-col", "divide-y", "divide-border-soft", "sm:flex-row", "sm:divide-x", "sm:divide-y-0"];
    for (const token of tokens) expect(list, token).toContain(token);
  });

  it("renders one dt per item", () => {
    expect(three.match(/<dt[ >]/g)).toHaveLength(3);
  });

  it("gives each item an equal share and room inside", () => {
    const item = classesOf(three.slice(three.indexOf("<div")), "div");
    for (const token of ["min-w-0", "flex-1", "px-5", "py-4"]) expect(item, token).toContain(token);
  });

  it("sets the label small, in muted-2, with its weight beside the size", () => {
    const list = classesOf(three, "dt");
    for (const token of ["text-label", "font-medium", "text-muted-2"]) expect(list, token).toContain(token);
  });

  it("sets the value at the section size, with its weight beside it", () => {
    const first = three.slice(three.indexOf("</dt>") + 5);
    expect(first).toMatch(/^<dd[^>]*>12<\/dd>/);
    const list = classesOf(first, "dd");
    for (const token of ["mt-1", "text-section", "font-semibold", "text-foreground"]) expect(list, token).toContain(token);
  });

  it("sets the context as a muted caption under the value", () => {
    const context = three.slice(three.indexOf("<dd", three.indexOf("<dd") + 3));
    expect(context).toMatch(/^<dd[^>]*>2 stopped<\/dd>/);
    const list = classesOf(context, "dd");
    for (const token of ["mt-0.5", "text-caption", "text-muted"]) expect(list, token).toContain(token);
  });

  it("renders one dd for an item without context, and two for an item with it", () => {
    const without = render(h(Facts, { items: [{ label: "Disk", value: "48%" }] }));
    expect(without.match(/<dd[ >]/g)).toHaveLength(1);
    expect(three.match(/<dd[ >]/g)).toHaveLength(5);
  });

  it("renders no items for an empty list", () => {
    const empty = render(h(Facts, { items: [] }));
    expect(empty).not.toContain("<dt");
    expect(empty).not.toContain("<div");
  });
});

describe("AlertRow", () => {
  const row = (props: object = {}, tone: Tone = "warn") =>
    render(h(AlertRow, { tone, status: "Attention", ...props }, "The disk is nearly full."));

  it("is a row that wraps, so the link falls under the sentence on a phone", () => {
    const list = classesOf(row(), "div");
    for (const token of ["flex", "flex-wrap", "gap-x-3", "gap-y-1", "px-5", "py-3"]) expect(list, token).toContain(token);
  });

  it("keeps the pill and the link on the first line of a sentence that wraps", () => {
    const list = classesOf(row(), "div");
    expect(list).toContain("items-start");
    expect(list).not.toContain("items-center");
  });

  it.each(TONES)("shows a %s status pill holding the status word", (tone) => {
    const markup = row({}, tone);
    expect(attrOf(markup, "span", "data-tone")).toBe(tone);
    expect(markup).toMatch(new RegExp(`<span[^>]*data-tone="${tone}"[^>]*>.*Attention</span>`));
  });

  it("puts the sentence in a paragraph that takes the room left", () => {
    expect(row()).toMatch(/<p[^>]*>The disk is nearly full\.<\/p>/);
    const list = classesOf(row(), "p");
    for (const token of ["min-w-0", "flex-1", "text-body", "text-foreground"]) expect(list, token).toContain(token);
  });

  it("puts the action to the right, as a link with the focus ring and no outline-none", () => {
    const markup = row({ action: { href: "/admin/health", label: "Open health" } });
    expect(attrOf(markup, "a", "href")).toBe("/admin/health");
    expect(markup).toMatch(/<a[^>]*>Open health<\/a>/);
    const list = classesOf(markup, "a");
    for (const token of ["ml-auto", "text-body", "font-medium", "text-accent", "hover:underline"]) expect(list, token).toContain(token);
    expectFocusRing(list);
  });

  it("renders no link without an action", () => {
    expect(row()).not.toContain("<a");
  });
});

describe("Kbd", () => {
  const key = render(h(Kbd, null, "Esc"));

  it("is a kbd holding the key", () => {
    expect(key).toMatch(/^<kbd[^>]*>Esc<\/kbd>$/);
  });

  it("is a small mono chip on surface-2 with a strong edge, with its weight beside the size", () => {
    const list = classesOf(key, "kbd");
    const tokens = [
      "inline-flex", "h-5", "min-w-5", "items-center", "justify-center", "rounded-sm", "border", "border-border-strong",
      "bg-surface-2", "px-1", "font-mono", "text-label", "font-medium", "text-text-2",
    ];
    for (const token of tokens) expect(list, token).toContain(token);
  });

  it("merges a caller's class last", () => {
    const list = classesOf(render(h(Kbd, { className: "px-2" }, "Ctrl")), "kbd");
    expect(list).toContain("px-2");
    expect(list).not.toContain("px-1");
  });
});

describe("Meter", () => {
  const meter = (props: object) => render(h(Meter, { label: "Disk", ...props } as never));
  /** The opening tag of the track, which is the div that carries `role="meter"`. */
  const trackTag = (markup: string) => {
    const tag = /<div[^>]*role="meter"[^>]*>/.exec(markup)?.[0];
    expect(tag, markup).toBeDefined();
    return tag!;
  };
  const classesIn = (tag: string) => unescape(/\sclass="([^"]*)"/.exec(tag)![1]!).split(/\s+/);
  /** The classes of the fill: the div inside the track. */
  const fillClasses = (markup: string) => {
    const afterTrack = markup.slice(markup.indexOf(trackTag(markup)) + trackTag(markup).length);
    return classesOf(afterTrack, "div");
  };

  it("is a row holding a track and the percent", () => {
    const list = classesOf(meter({ value: 50 }), "div");
    for (const token of ["flex", "items-center", "gap-3"]) expect(list, token).toContain(token);
  });

  it("names its track a meter between 0 and 100, with the value for a screen reader", () => {
    const tag = trackTag(meter({ value: 50, label: "Docker data" }));
    expect(tag).toContain('aria-label="Docker data"');
    expect(tag).toContain('aria-valuemin="0"');
    expect(tag).toContain('aria-valuemax="100"');
    expect(tag).toContain('aria-valuenow="50"');
    expect(tag).toContain('aria-valuetext="50%"');
  });

  it("is a thin rounded track on the idle ground", () => {
    const list = classesIn(trackTag(meter({ value: 50 })));
    for (const token of ["h-1.5", "flex-1", "overflow-hidden", "rounded-full", "bg-idle-bg"]) expect(list, token).toContain(token);
  });

  it("draws the fill as wide as the value", () => {
    expect(meter({ value: 42 })).toContain('style="width:42%"');
  });

  it("writes the percent after the track, small, muted and in figures of one width", () => {
    const markup = meter({ value: 42 });
    expect(markup).toMatch(/<span[^>]*>42%<\/span><\/div>$/);
    const list = classesOf(markup, "span");
    for (const token of ["w-10", "text-right", "text-caption", "tabular-nums", "text-muted"]) expect(list, token).toContain(token);
  });

  // [value, aria-valuenow, fill]
  const CASES: [number, number, string][] = [
    [150, 100, "bg-down"],
    [-5, 0, "bg-muted-2"],
    [Number.NaN, 0, "bg-muted-2"],
    [79, 79, "bg-muted-2"],
    [80, 80, "bg-warn"],
    [89.6, 90, "bg-down"],
    [90, 90, "bg-down"],
  ];
  it.each(CASES)("reads %s as %s%% and fills it with %s", (value, now, colour) => {
    const markup = meter({ value });
    expect(trackTag(markup)).toContain(`aria-valuenow="${now}"`);
    expect(trackTag(markup)).toContain(`aria-valuetext="${now}%"`);
    expect(markup).toContain(`style="width:${now}%"`);
    expect(markup).toContain(`>${now}%</span>`);
    const list = fillClasses(markup);
    expect(list).toContain(colour);
    for (const other of ["bg-down", "bg-warn", "bg-muted-2"].filter((c) => c !== colour)) expect(list, other).not.toContain(other);
  });

  it("moves its thresholds with warnAt and downAt", () => {
    expect(fillClasses(meter({ value: 60, warnAt: 50 }))).toContain("bg-warn");
    expect(fillClasses(meter({ value: 60, warnAt: 50, downAt: 60 }))).toContain("bg-down");
    expect(fillClasses(meter({ value: 60 }))).toContain("bg-muted-2");
  });

  it("keeps the value for a screen reader and drops the text when showValue is false", () => {
    const markup = meter({ value: 42, showValue: false });
    expect(markup).not.toContain("<span");
    expect(markup).not.toContain(">42%<");
    expect(trackTag(markup)).toContain('aria-valuenow="42"');
    expect(trackTag(markup)).toContain('aria-valuetext="42%"');
    expect(markup).toContain('style="width:42%"');
  });

  it("shows the text by default", () => {
    expect(meter({ value: 42 })).toContain(">42%</span>");
    expect(meter({ value: 42, showValue: true })).toContain(">42%</span>");
  });

  it("never uses the accent or the busy tone, which are for choices and for work under way", () => {
    const markup = meter({ value: 95 });
    expect(markup).not.toMatch(/(?:^|[\s:"])bg-(?:primary|accent|busy)\b/);
  });
});

describe("a part keeps a number 0 and drops what is empty (m31)", () => {
  it("shows a subtitle and actions that are the number 0, and none that are null, false or empty", () => {
    const zero = render(h(PageHeader, { title: "Hosts", subtitle: 0, actions: 0 }));
    expect(zero).toMatch(/<p[^>]*>0<\/p>/);
    expect(zero).toMatch(/<div class="[^"]*flex-wrap[^"]*">0<\/div>/);
    for (const empty of [null, undefined, false, ""]) {
      const bare = render(h(PageHeader, { title: "Hosts", subtitle: empty as never, actions: empty as never }));
      expect(bare, JSON.stringify(empty)).not.toContain("<p");
      expect(bare, JSON.stringify(empty)).not.toContain("gap-2");
    }
  });

  it("shows a panel description that is the number 0, and none that is empty", () => {
    expect(render(h(Panel, { title: "Sites", description: 0 }, "Body"))).toMatch(/<p class="text-caption text-muted">0<\/p>/);
    for (const empty of [null, undefined, false, ""]) {
      expect(render(h(Panel, { title: "Sites", description: empty as never }, "Body")), JSON.stringify(empty)).not.toContain("<p");
    }
  });

  it("shows a fact's context that is the number 0, and none that is empty", () => {
    expect(render(h(Facts, { items: [{ label: "Stopped", value: "3", context: 0 }] }))).toMatch(/<dd[^>]*>0<\/dd>/);
    for (const empty of [null, undefined, false, ""]) {
      const one = render(h(Facts, { items: [{ label: "Stopped", value: "3", context: empty as never }] }));
      expect(one.match(/<dd[ >]/g), JSON.stringify(empty)).toHaveLength(1);
    }
  });
});

describe("the page part files", () => {
  const FILES = ["page-header.tsx", "panel.tsx", "task-tile.tsx", "facts.tsx", "alert-row.tsx", "kbd.tsx", "meter.tsx"];
  const SIZE_UTILITY = /(?<![\w-])text-(?:xs|sm|\[\d+px\])(?![\w-])/;
  const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;

  it.each(FILES)("%s uses the type scale, names no shadow and keeps the outline on", (file) => {
    const text = source(file);
    expect(text).not.toMatch(SIZE_UTILITY);
    expect(text).not.toMatch(SHADOW);
    expect(text).not.toContain("outline-none");
  });

  it.each(FILES)("%s is a server component: no client directive", (file) => {
    expect(source(file)).not.toMatch(/^\s*["']use client["']/m);
  });
});

describe("Toolbar", () => {
  const bar = (props: object = {}) => render(h(Toolbar, props, h("input", { "aria-label": "Search" }), h("button", null, "Filter")));

  it("is a div that wraps its controls on one line, centred, 8 px apart", () => {
    const list = classesOf(bar(), "div");
    for (const token of ["flex", "flex-wrap", "items-center", "gap-2"]) expect(list, token).toContain(token);
  });

  it("has no role: a toolbar role would promise arrow-key moves between the controls, which it does not give", () => {
    expect(openingTag(bar(), "div")).not.toContain("role=");
  });

  it("holds the controls as the caller wrote them, with a caller's class after its own", () => {
    const markup = bar({ className: "mb-4" });
    expect(markup).toContain('<button>Filter</button>');
    expect(classesOf(markup, "div")).toContain("mb-4");
    expect(classesOf(markup, "div")).toContain("flex-wrap");
  });

  it("sets no height of its own: the 34 px belongs to the controls", () => {
    expect(source("toolbar.tsx")).not.toMatch(/(?<![\w-])(?:min-|max-)?h-/);
  });
});
