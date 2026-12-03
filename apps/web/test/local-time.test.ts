import * as React from "react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocalTime, formatTime, zoneName } from "@/components/shared/local-time";

// 2026-11-22 10:00 UTC is 11:00 in Rome (CET, UTC+1) and 05:00 in New York (EST, UTC-5).
const NOW = "2026-11-22T10:00:00.000Z";
const SUMMER = "2026-07-22T10:00:00.000Z";

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
/** Calls the component once with stand-in hooks; `mounted` is what its first useState slot holds. */
function callHooks<P>(C: (p: P) => ReactNode, props: P, mounted: boolean) {
  const sets: unknown[] = [];
  const effects: Array<() => unknown> = [];
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => [mounted ? true : v, (x: unknown) => void sets.push(x)],
    useEffect: (f: () => unknown) => void effects.push(f),
  };
  try {
    return { out: C(props), sets, effects };
  } finally {
    internals.H = prev;
  }
}
const text = (node: unknown) => renderToStaticMarkup(node as never);

describe("formatTime", () => {
  it("writes the date, the time and the zone's short name", () => {
    expect(formatTime(NOW, "en", "UTC")).toBe("Nov 22, 2026, 10:00 AM UTC");
    expect(formatTime(NOW, "it", "UTC")).toBe("22 nov 2026, 10:00 UTC");
    expect(formatTime(NOW, "it", "Europe/Rome")).toBe("22 nov 2026, 11:00 CET");
    expect(formatTime(NOW, "en", "America/New_York")).toBe("Nov 22, 2026, 5:00 AM EST");
  });

  it("follows daylight saving: the same zone has a different name and offset in summer", () => {
    expect(formatTime(SUMMER, "it", "Europe/Rome")).toBe("22 lug 2026, 12:00 CEST");
  });

  it("keeps a value that is not a time as it is instead of throwing", () => {
    expect(formatTime("not a time", "en", "UTC")).toBe("not a time");
  });

  it("with timeOnly leaves the date out, keeps the seconds and still names the zone", () => {
    expect(formatTime(NOW, "en", "UTC", true)).toBe("10:00:00 AM UTC");
    expect(formatTime(NOW, "it", "Europe/Rome", true)).toBe("11:00:00 CET");
  });
});

describe("zoneName", () => {
  it("is the short name of the zone at that instant", () => {
    expect(zoneName(NOW, "it", "Europe/Rome")).toBe("CET");
    expect(zoneName(SUMMER, "it", "Europe/Rome")).toBe("CEST");
    expect(zoneName(NOW, "en", "UTC")).toBe("UTC");
    expect(zoneName("nope", "en", "UTC")).toBe("");
  });
});

describe("LocalTime", () => {
  it("before it is mounted shows UTC and says so, whatever zone the reader has", () => {
    const { out, effects } = callHooks(LocalTime, { iso: NOW, locale: "it" as const, zone: "Europe/Rome" }, false);
    expect(text(out)).toBe(`<time dateTime="${NOW}">22 nov 2026, 10:00 UTC</time>`);
    // the effect is what moves it to the reader's zone
    expect(effects).toHaveLength(1);
  });

  it("once mounted shows the reader's zone with its short name", () => {
    const { out } = callHooks(LocalTime, { iso: NOW, locale: "it" as const, zone: "Europe/Rome" }, true);
    expect(text(out)).toBe(`<time dateTime="${NOW}">22 nov 2026, 11:00 CET</time>`);
    expect(text(callHooks(LocalTime, { iso: NOW, locale: "en" as const, zone: "America/New_York" }, true).out)).toBe(
      `<time dateTime="${NOW}">Nov 22, 2026, 5:00 AM EST</time>`,
    );
  });

  it("a time-only time and a class stay on the same element", () => {
    const { out } = callHooks(LocalTime, { iso: NOW, locale: "it" as const, zone: "Europe/Rome", timeOnly: true, className: "dim" }, true);
    expect(text(out)).toBe(`<time dateTime="${NOW}" class="dim">11:00:00 CET</time>`);
  });

  it("the effect marks the page as mounted", () => {
    const { sets, effects } = callHooks(LocalTime, { iso: NOW, locale: "en" as const }, false);
    effects[0]!();
    expect(sets).toEqual([true]);
  });

  it("puts the time inside a sentence that stays within the same element", () => {
    const { out } = callHooks(LocalTime, { iso: NOW, locale: "en" as const, sentence: "Last check: {time}", zone: "Europe/Rome" }, false);
    expect(text(out)).toBe(`<time dateTime="${NOW}">Last check: Nov 22, 2026, 10:00 AM UTC</time>`);
  });

  it("renders the same text on the server as in the browser's first render", () => {
    const server = renderToStaticMarkup(createElement(LocalTime, { iso: NOW, locale: "it" }));
    expect(server).toBe(`<time dateTime="${NOW}">22 nov 2026, 10:00 UTC</time>`);
  });
});
