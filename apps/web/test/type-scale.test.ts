import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cn } from "@/lib/utils";

const css = fs.readFileSync(path.resolve(__dirname, "..", "src/app/globals.css"), "utf-8");

/** The type scale of DESIGN.md: size, line height, and the weight and letter spacing the role carries (if any). */
const SCALE = {
  title: { size: "1.625rem", lineHeight: "2rem", weight: "600", letterSpacing: "-0.01em" },
  subtitle: { size: "0.90625rem", lineHeight: "1.375rem" },
  section: { size: "0.9375rem", lineHeight: "1.375rem", weight: "600" },
  body: { size: "0.875rem", lineHeight: "1.25rem" },
  table: { size: "0.84375rem", lineHeight: "1.25rem" },
  caption: { size: "0.78125rem", lineHeight: "1.125rem" },
  label: { size: "0.75rem", lineHeight: "1rem", weight: "500" },
} as const;

type Role = { size: string; lineHeight: string; weight?: string; letterSpacing?: string };

/** Every `--text-<name>` size the `@theme` block declares, read from the file: a `--text-<name>--…` modifier is not a name. */
const DECLARED_NAMES = [...(/@theme\s*\{([^}]*)\}/.exec(css)?.[1] ?? "").matchAll(/--text-([a-z][a-z0-9]*)\s*:/g)].map((m) => m[1]!);

/** The value a `--prop: value;` declaration gives in globals.css, or undefined when it is not declared. */
function declared(prop: string): string | undefined {
  const escaped = prop.replace(/[-]/g, "\\-");
  return new RegExp(`(?:^|[\\s{;])${escaped}\\s*:\\s*([^;}]+);`).exec(css)?.[1]?.trim();
}

describe("the type scale in globals.css", () => {
  it.each(Object.entries(SCALE) as [string, Role][])("text-%s carries its size, line height, weight and letter spacing", (name, role) => {
    expect(declared(`--text-${name}`), "size").toBe(role.size);
    expect(declared(`--text-${name}--line-height`), "line height").toBe(role.lineHeight);
    expect(declared(`--text-${name}--font-weight`), "weight").toBe(role.weight);
    expect(declared(`--text-${name}--letter-spacing`), "letter spacing").toBe(role.letterSpacing);
  });

  it("declares exactly the names of the scale: a size added to globals.css without a row here is not pinned", () => {
    expect([...DECLARED_NAMES].sort()).toEqual(Object.keys(SCALE).sort());
  });

  it("declares the scale in @theme, so Tailwind generates the text-<name> classes", () => {
    const theme = /@theme\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    for (const name of Object.keys(SCALE)) expect(theme, name).toContain(`--text-${name}:`);
  });
});

describe("cn", () => {
  it("keeps a size and a colour together: text-section is a size, not a colour", () => {
    expect(cn("text-section", "text-muted")).toBe("text-section text-muted");
  });

  it("lets a scale size replace a default Tailwind size", () => {
    expect(cn("text-sm", "text-body")).toBe("text-body");
  });

  it("lets one scale size replace another", () => {
    expect(cn("text-title", "text-label")).toBe("text-label");
  });

  it.each(DECLARED_NAMES)("knows text-%s as a size, so every name in globals.css is in the list cn is built with", (name) => {
    expect(cn(`text-${name}`, "text-muted")).toBe(`text-${name} text-muted`);
    expect(cn("text-sm", `text-${name}`)).toBe(`text-${name}`);
  });
});
