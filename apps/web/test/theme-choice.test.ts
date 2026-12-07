import { expect, it } from "vitest";
import { applyTheme, resolveTheme, THEME_CHOICES, themeCookie } from "@/theme/theme";

it.each(THEME_CHOICES)("keeps %s", (v) => expect(resolveTheme(v)).toBe(v));

it.each([undefined, null, "", "DARK", "auto", "dark ", "light;dark", '"><script>'])("reads %j as system", (v) => {
  expect(resolveTheme(v)).toBe("system");
});

it("writes a year-long cookie for the whole panel", () => {
  expect(themeCookie("dark")).toBe("hp_theme=dark; path=/; max-age=31536000; samesite=lax");
});

it("applies a choice to the open page at once", () => {
  const doc = { cookie: "", documentElement: { dataset: {} as DOMStringMap } };
  applyTheme("light", doc);
  expect(doc.cookie).toBe(themeCookie("light"));
  expect(doc.documentElement.dataset.theme).toBe("light");
});

it("leaves the accent the layout wrote on the page alone, whatever the choice", () => {
  for (const choice of THEME_CHOICES) {
    const doc = { cookie: "", documentElement: { dataset: { theme: "system", accent: "teal" } as DOMStringMap } };
    applyTheme(choice, doc);
    expect(doc.documentElement.dataset.theme).toBe(choice);
    expect(doc.documentElement.dataset.accent).toBe("teal");
  }
});
