import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const FONT_DIR = resolve(__dirname, "../src/fonts");
const FONTS_TS = resolve(__dirname, "../src/app/fonts.ts");
const GLOBALS_CSS = resolve(__dirname, "../src/app/globals.css");

const FONTS = [
  ["instrument-sans/InstrumentSans-Variable.woff2", "aa72922aafcc0dc18f36ec1d805b0212057dabe8b9d5b8b57f67035aea1b826d"],
  ["jetbrains-mono/JetBrainsMono-Variable.woff2", "31ec365b93e4bad6f202ce23352a56d01ca4462b2afc782ed2cf6fa42ca9ac0e"],
] as const;

it.each(FONTS)("%s is the pinned upstream woff2", (file, sha) => {
  const buf = readFileSync(join(FONT_DIR, file));
  expect(buf.subarray(0, 4).toString("latin1")).toBe("wOF2");
  expect(createHash("sha256").update(buf).digest("hex")).toBe(sha);
  expect(readFileSync(join(FONT_DIR, "README.md"), "utf8")).toContain(sha);
});

it.each(["instrument-sans", "jetbrains-mono"])("%s carries its licence", (dir) => {
  expect(readFileSync(join(FONT_DIR, dir, "OFL.txt"), "utf8")).toContain("SIL Open Font License, Version 1.1");
});

it.each([
  ["sans", "--font-sans"],
  ["mono", "--font-mono"],
] as const)("globals.css reads the variable that fonts.ts declares for %s", (name, themeVar) => {
  const declared = new Map(
    [...readFileSync(FONTS_TS, "utf8").matchAll(/export const (\w+) = localFont\(\{[^}]*?variable: "(--[\w-]+)"/g)].map((m) => [m[1], m[2]]),
  );
  const variable = declared.get(name);
  expect(variable, `fonts.ts declares no ${name} font`).toMatch(/^--font-/);
  // The fallback list sits inside var(), where it is used when the variable is not set.
  expect(readFileSync(GLOBALS_CSS, "utf8")).toContain(`${themeVar}: var(${variable}, `);
});
