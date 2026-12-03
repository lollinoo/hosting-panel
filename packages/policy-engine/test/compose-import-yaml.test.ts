/**
 * Compose importer (ADR-0036 §2.8) on the YAML a Compose file may use and a template may not: anchors, aliases, the merge
 * key and block scalars. A file that uses them imports to the draft its written-out twin imports to; a file that expands
 * to more than the reader allows is refused with one line, in bounded time; the three fixtures of the other tests import
 * to exactly the drafts and reports they imported to before the reader changed.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTemplateYaml } from "@hosting-panel/contracts";
import { validateAppTemplateSource } from "../src/app-template-validation.js";
import { COMPOSE_IMPORT_CODES, importComposeToAppTemplate, listComposeImages, type ComposeImportResult } from "../src/compose-import.js";

const IMAGE = "registry.example.invalid/acme/web:1.0";
const digest = (n: number): string => `sha256:${n.toString(16).padStart(2, "0").repeat(32)}`;
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/compose-import/${name}`, import.meta.url), "utf8");

const file = (...lines: string[]): string => `${lines.join("\n")}\n`;
const serviceLines = (name: string, ...lines: string[]): string[] => [`  ${name}:`, `    image: ${IMAGE}`, ...lines.map((line) => `    ${line}`)];
/** A file with one service, `web`. */
const web = (...lines: string[]): string => file("services:", ...serviceLines("web", ...lines));

/** The digest of the n-th listed image is `digest(n)`: the same file always gets the same pins. */
const run = (compose: string): ComposeImportResult =>
  importComposeToAppTemplate({ compose, digests: new Map(listComposeImages(compose).map((image, index) => [image, digest(index + 1)])) });

const notes = (result: ComposeImportResult): string[] => result.report.map((note) => `${note.level} ${note.code} ${note.path}`);
const refusals = (result: ComposeImportResult): string[] => notes(result).filter((note) => note.startsWith("refused "));
const messageOf = (result: ComposeImportResult, code: string): string => result.report.find((note) => note.code === code)?.message ?? "";

function sourceOf(result: ComposeImportResult): string {
  if (!result.ok) throw new Error(`refused: ${notes(result).join("; ")}`);
  expect(validateAppTemplateSource(result.source).ok).toBe(true);
  expect(parseTemplateYaml(result.source).ok).toBe(true);
  return result.source;
}

function expectRefused(result: ComposeImportResult, ...expected: string[]): void {
  expect(result.ok).toBe(false);
  expect("source" in result).toBe(false);
  expect(refusals(result)).toEqual(expected);
  const codes: readonly string[] = COMPOSE_IMPORT_CODES;
  for (const note of result.report) {
    expect(codes).toContain(note.code);
    expect(note.message).toMatch(/^[\x20-\x7e]+$/);
  }
}

describe("anchors, aliases and merge keys", () => {
  const anchored = fixture("anchors-merge-blocks.yml");
  const writtenOut = fixture("anchors-merge-blocks-written-out.yml");

  it("import to the draft of the file written out, and to the same report but for the dropped anchor block", () => {
    const withAnchors = run(anchored);
    const twin = run(writtenOut);
    expect(sourceOf(withAnchors)).toBe(sourceOf(twin));
    expect(notes(withAnchors).filter((note) => note !== "dropped KEY_DROPPED x-common")).toEqual(notes(twin));
    expect(notes(withAnchors)).toContain("dropped KEY_DROPPED x-common");
    expect(withAnchors.report.filter((note) => note.path !== "x-common")).toEqual(twin.report);
  });

  it("list the images of the expanded file, each once", () => {
    expect(listComposeImages(anchored)).toEqual(["ghcr.io/example/tracker:2.4", "postgres:16"]);
    expect(listComposeImages(anchored)).toEqual(listComposeImages(writtenOut));
  });

  it("let a key the service writes win over the one a merge brings in", () => {
    const source = sourceOf(run(anchored));
    // web writes LOG_LEVEL itself, worker takes the shared one.
    expect(source).toMatch(/- name: "LOG_LEVEL"\n\s+value: "debug"/);
    expect(source).toMatch(/- name: "LOG_LEVEL"\n\s+value: "info"/);
  });

  it("expand an alias into a value of its own, in a block or after a merge key", () => {
    const result = run(
      file(
        "x-env: &env",
        "  A: one",
        "services:",
        ...serviceLines("web", "environment: *env"),
        ...serviceLines("worker", "environment:", "  <<: *env", "  B: two"),
      ),
    );
    const twin = run(
      file("services:", ...serviceLines("web", "environment:", "  A: one"), ...serviceLines("worker", "environment:", "  A: one", "  B: two")),
    );
    expect(sourceOf(result)).toBe(sourceOf(twin));
  });

  it("take the merge keys of a list in order: the first mapping wins over the next one", () => {
    const merged = run(
      file("x-a: &a", "  K: first", "x-b: &b", "  K: second", "  L: other", "services:", ...serviceLines("web", "environment:", "  <<: [*a, *b]")),
    );
    const twin = run(web("environment:", "  K: first", "  L: other"));
    expect(sourceOf(merged)).toBe(sourceOf(twin));
  });

  it.each([
    ["an alias whose anchor is not written", file("services:", ...serviceLines("web"), "  worker: *base"), "ALIAS"],
    ["an alias to an anchor that is not complete yet", file("services:", "  web: &base", `    image: ${IMAGE}`, "    labels: *base"), "ALIAS"],
    [
      "an alias inside the value of an anchor of its own name, when an earlier anchor has the name",
      file("x-a: &base", "  K: v", "services:", "  web: &base", `    image: ${IMAGE}`, "    labels: *base"),
      "ALIAS",
    ],
    [
      "an anchor inside the value of an anchor of its own name",
      file("x-a: &base", "  K: &base v", "services:", ...serviceLines("web")),
      "ANCHOR",
    ],
    ["a merge of a text", web("environment:", "  <<: text"), "MERGE_KEY"],
    ["a merge of a list with a text in it", file("x-a: &a", "  K: v", "services:", ...serviceLines("web", "environment:", "  <<: [*a, text]")), "MERGE_KEY"],
    ["a tag", web("command: !reset []"), "TAG"],
  ])("refuse %s with the code and the place the reader gives", (_title, compose, code) => {
    expect(listComposeImages(compose)).toEqual([]);
    const result = run(compose);
    expectRefused(result, "refused YAML_UNREADABLE ");
    expect(messageOf(result, "YAML_UNREADABLE")).toMatch(new RegExp(`^The file is not YAML the importer can read \\(${code} at line \\d+, column \\d+\\)\\.`));
  });

  it("say what an alias, an anchor, a merge key and a block scalar are when the file gets one wrong", () => {
    const say = (compose: string): string => messageOf(run(compose), "YAML_UNREADABLE");
    expect(say(file("services:", ...serviceLines("web"), "  worker: *base"))).toContain("An alias is '*name'");
    expect(say(web("labels: &"))).toContain("An anchor is '&name'");
    expect(say(web("environment:", "  <<: text"))).toContain("A merge key is a plain '<<'");
    expect(say(web("command: |text", "  serve"))).toContain("A block scalar is '|' or '>'");
    expect(say(web("command: !reset []"))).toContain("Tags are not supported.");
  });
});

describe("block scalars", () => {
  it.each([
    ["folded, stripped", ["command: >-", "  serve", "  --port 80"]],
    ["folded, clipped", ["command: >", "  serve --port 80"]],
    ["folded, over two lines, clipped", ["command: >", "  serve", "  --port 80"]],
    ["folded, with an indentation digit", ["command: >-4", "    serve", "    --port 80"]],
    ["folded, kept, with a trailing blank line", ["command: >+", "  serve --port 80", ""]],
  ])("import a command that is %s as the line written out", (_title, lines) => {
    const result = run(web(...lines));
    const twin = run(web("command: serve --port 80"));
    expect(sourceOf(result)).toBe(sourceOf(twin));
    expect(notes(result)).toEqual(notes(twin));
  });

  it("import a folded value of the environment as the value written out", () => {
    const result = run(web("environment:", "  GREETING: >-", "    hello", "    world"));
    expect(sourceOf(result)).toBe(sourceOf(run(web("environment:", "  GREETING: hello world"))));
  });

  it("import the text of a literal line that ends the value, and refuse what carries a line break", () => {
    const stripped = run(web("environment:", "  GREETING: |-", "    hello world"));
    expect(sourceOf(stripped)).toBe(sourceOf(run(web("environment:", "  GREETING: hello world"))));
    // The text of a literal `|` ends with a line break: a template cannot carry it, so the variable is dropped and said so.
    const kept = run(web("environment:", "  GREETING: |", "    hello", "    world", "  OTHER: fine"));
    expect(sourceOf(kept)).toBe(sourceOf(run(web("environment:", "  OTHER: fine"))));
    expect(notes(kept)).toContain("dropped ENV_VALUE_DROPPED services.web.environment.GREETING");
  });

  it("refuse a literal command of several lines: it is not one line of plain words", () => {
    const result = run(web("command: |", "  serve", "  --port 80"));
    expectRefused(result, "refused COMMAND_REFUSED services.web.command");
  });

  it.each([
    ["a header with text after it", web("command: |text", "  serve")],
    ["a header with a digit of 0", web("command: |0", "  serve")],
    ["a block scalar in a flow collection", web("environment: {A: |}")],
    ["a root block scalar", "|\n  services:\n"],
  ])("refuse %s", (_title, compose) => {
    expectRefused(run(compose), "refused YAML_UNREADABLE ");
  });
});

describe("a file that expands to more than the reader allows", () => {
  /** A file whose services each name an anchor that holds `width` aliases to the one before: it expands to width**levels. */
  const bomb = (levels: number, width: number): string => {
    const lines = ["x-l0: &l0 [x, x, x, x, x, x, x, x, x, x]"];
    for (let level = 1; level <= levels; level++) lines.push(`x-l${level}: &l${level} [${Array.from({ length: width }, () => `*l${level - 1}`).join(", ")}]`);
    lines.push(...web(`labels: *l${levels}`).split("\n"));
    return `${lines.join("\n")}\n`;
  };

  it("refuses an alias bomb with one line, in a short time and without a draft", () => {
    const started = performance.now();
    const compose = bomb(12, 10);
    expect(compose.length).toBeLessThan(65_536);
    const result = run(compose);
    expect(performance.now() - started).toBeLessThan(2000);
    expectRefused(result, "refused YAML_EXPANSION_TOO_LARGE ");
    expect(messageOf(result, "YAML_EXPANSION_TOO_LARGE")).toMatch(/^The anchors and aliases expand to more than 4096 values or are used more than 256 times \(line \d+, column \d+\)\./);
    expect(listComposeImages(compose)).toEqual([]);
  });

  it("refuses more than 256 uses of aliases, however small their values", () => {
    const uses = (count: number): string => file("x-a: &a x", "services:", ...serviceLines("web", "labels:", ...Array.from({ length: count }, (_, i) => `  k${i}: *a`)));
    expect(run(uses(256)).ok).toBe(true);
    expectRefused(run(uses(257)), "refused YAML_EXPANSION_TOO_LARGE ");
  });

  it("refuses a merge bomb the same way", () => {
    const lines = ["x-m0: &m0", ...Array.from({ length: 40 }, (_, i) => `  a${i}: x`)];
    for (let level = 1; level <= 6; level++) lines.push(`x-m${level}: &m${level}`, `  <<: [${Array.from({ length: 8 }, () => `*m${level - 1}`).join(", ")}]`, `  own${level}: x`);
    lines.push(...web("labels: *m6").split("\n"));
    expectRefused(run(`${lines.join("\n")}\n`), "refused YAML_EXPANSION_TOO_LARGE ");
  });

  it("refuses an expanded file nested deeper than the reader follows, as any file nested that deep", () => {
    const lines = ["x-deep: &deep", "  a: {b: {c: {d: {e: {f: {g: {h: {i: {j: x}}}}}}}}}", "services:", "  web:", `    image: ${IMAGE}`, "    labels:", "      l1:", "        l2:", "          l3:", "            l4:", "              l5:", "                l6: *deep"];
    const result = run(`${lines.join("\n")}\n`);
    expectRefused(result, "refused YAML_UNREADABLE ");
    expect(messageOf(result, "YAML_UNREADABLE")).toContain("(TOO_DEEP at line ");
  });
});

describe("the three fixtures every other test imports", () => {
  const golden = JSON.parse(fixture("golden.json")) as Record<string, { images: string[]; result: unknown }>;

  it.each(Object.keys(golden))("%s imports to the draft and the report it imported to before anchors were read", (name) => {
    const compose = fixture(`${name}.yml`);
    const images = listComposeImages(compose);
    const result = importComposeToAppTemplate({ compose, digests: new Map(images.map((image, index) => [image, digest(index + 1)])) });
    expect({ images, result: JSON.parse(JSON.stringify(result)) }).toEqual(golden[name]);
  });

  // The import page sends its overrides as a list, empty when the administrator changed nothing (#49): the same draft.
  it.each(Object.keys(golden))("%s imports to the same draft with an empty list of overrides", (name) => {
    const compose = fixture(`${name}.yml`);
    const images = listComposeImages(compose);
    const result = importComposeToAppTemplate({ compose, parameters: [], digests: new Map(images.map((image, index) => [image, digest(index + 1)])) });
    expect({ images, result: JSON.parse(JSON.stringify(result)) }).toEqual(golden[name]);
  });
});
