import { TERMINAL_PROMPT_NAME_PATTERN } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { componentPromptName, promptSlug, sitePromptName } from "../src/terminal/terminal-prompt-name.js";

// ADR-0046: what the prompt of a terminal calls the place, built from names an administrator or a customer chose.

describe("promptSlug", () => {
  it.each([
    ["Shop app", "shop-app"],
    ["Caffè", "caffe"],
    ["Ünïcode Straße", "unicode-stra-e"],
    ["  spaced   out  ", "spaced-out"],
    ["a.b-c", "a.b-c"],
    ["--lead and trail--", "lead-and-trail"],
    ["..dots..", "dots"],
    ["a/b\\c$(id)", "a-b-c-id"],
    ["\x1b[31mred", "31mred"],
    ["日本語", ""],
    ["!!! ???", ""],
    ["", ""],
  ])("turns %j into %j", (text, slug) => {
    expect(promptSlug(text)).toBe(slug);
  });

  it("cuts to 63 characters and trims again after the cut", () => {
    expect(promptSlug("a".repeat(100))).toBe("a".repeat(63));
    expect(promptSlug(`${"a".repeat(62)}-${"b".repeat(10)}`)).toBe("a".repeat(62));
    expect(promptSlug(`${"a".repeat(61)}.-x`)).toBe("a".repeat(61));
  });

  it("only gives back what the executor accepts, or nothing", () => {
    for (const text of ["Shop app", "Caffè", "a;b", "`id`", "${HOME}", "x\ny", "a".repeat(500), "日本語", "💥 boom", "\u0000‮"]) {
      const slug = promptSlug(text);
      expect(slug === "" || TERMINAL_PROMPT_NAME_PATTERN.test(slug), JSON.stringify(text)).toBe(true);
    }
  });
});

describe("sitePromptName", () => {
  it("is the primary address, lowercased", () => {
    expect(sitePromptName("shop.example.com", "Shop")).toBe("shop.example.com");
    expect(sitePromptName("Shop.Example.COM", "Shop")).toBe("shop.example.com");
  });

  it("writes an internationalised address in its ASCII form", () => {
    expect(sitePromptName("café.example", "Shop")).toBe("xn--caf-dma.example");
  });

  it("falls back to the site's name when there is no address or the address is not one", () => {
    expect(sitePromptName(null, "Shop app")).toBe("shop-app");
    expect(sitePromptName("", "Caffè")).toBe("caffe");
    expect(sitePromptName("not a host", "Shop app")).toBe("shop-app");
    expect(sitePromptName("$(id).example", "Shop app")).toBe("shop-app");
  });

  it("is `site` when neither gives a name", () => {
    expect(sitePromptName(null, "!!!")).toBe("site");
    expect(sitePromptName(null, "")).toBe("site");
    expect(sitePromptName("", "日本語")).toBe("site");
  });

  it("always gives a name the executor accepts", () => {
    for (const [host, name] of [
      ["shop.example.com", "x"], ["café.example", "x"], [null, "Shop"], [null, "日本語"], ["a b", "$(id)"], [`${"a".repeat(300)}.example`, "x"], ["\x1b[31m.example", "x"],
    ] as const) {
      expect(sitePromptName(host, name), `${String(host)} ${name}`).toMatch(TERMINAL_PROMPT_NAME_PATTERN);
    }
  });
});

describe("componentPromptName", () => {
  it("is the component's key, a dot and the application's name as a slug", () => {
    expect(componentPromptName("web", "Shop app")).toBe("web.shop-app");
    expect(componentPromptName("worker", "Caffè")).toBe("worker.caffe");
  });

  it("is the key alone when the name has nothing to give", () => {
    expect(componentPromptName("web", "!!!")).toBe("web");
    expect(componentPromptName("db", "日本語")).toBe("db");
  });

  it("gives a name the executor accepts", () => {
    expect(componentPromptName("web", "a".repeat(500))).toMatch(TERMINAL_PROMPT_NAME_PATTERN);
    expect(componentPromptName("web", "$(id) `x`")).toMatch(TERMINAL_PROMPT_NAME_PATTERN);
  });
});
