import { describe, expect, it } from "vitest";
import { appStackDisplayText } from "../src/index.js";

describe("appStackDisplayText", () => {
  it.each([
    ["an override", "a\u202Ebc", "abc"],
    ["every embedding and override", "\u202Aa\u202Bb\u202Cc\u202Dd\u202Ee", "abcde"],
    ["every isolate", "\u2066a\u2067b\u2068c\u2069d", "abcd"],
    ["the marks", "a\u200Eb\u200Fc\u061Cd", "abcd"],
    ["a control character", "a\u0000b\u001b[31mred\u0007 \u007f\u0085end", "ab[31mred end"],
    ["a line break inside a line", "x\ry\nz", "xyz"],
    ["an unpaired surrogate", "lone \ud83d here", "lone  here"],
  ])("removes %s", (_name, text, expected) => {
    expect(appStackDisplayText(text)).toBe(expected);
  });

  it("keeps a tab, and text that needs neither a control nor a direction character", () => {
    for (const text of ["", "col1\tcol2", "plain line", "è é ü ñ ç ø", "مرحبا بالعالم", "שלום עולם", "日本語 한국어", "mixed: abc مرحبا 123"]) {
      expect(appStackDisplayText(text)).toBe(text);
    }
  });

  it("keeps the joiners, so an emoji sequence and a joined script are unchanged", () => {
    for (const text of ["👨\u200D👩\u200D👧 family", "🏳️\u200D🌈 flag", "می\u200Cخواهم"]) {
      expect(appStackDisplayText(text)).toBe(text);
    }
    expect(appStackDisplayText("pair 😀 stays")).toBe("pair 😀 stays");
  });

  it("is a pure function of its text: the same answer twice, and nothing to remove on a cleaned text", () => {
    const text = "a\u202Eb\u0001c\td";
    expect(appStackDisplayText(text)).toBe("abc\td");
    expect(appStackDisplayText(text)).toBe("abc\td");
    expect(appStackDisplayText(appStackDisplayText(text))).toBe("abc\td");
  });
});
