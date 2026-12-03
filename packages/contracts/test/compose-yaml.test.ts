/**
 * `parseComposeYaml`: the template reader's subset plus what a Compose file uses on top of it (anchors and aliases,
 * the merge key `<<`, block scalars). The template source keeps the strict reader, which refuses all of those; the
 * importer is the only caller of this one. The expectations of the block scalars are what PyYAML reads from the same
 * text (the reference every Compose tool agrees with).
 */
import { describe, expect, it } from "vitest";
import {
  YAML_ERROR_CODES,
  YAML_MAX_DEPTH,
  YAML_MAX_NODES,
  parseComposeYaml,
  parseTemplateYaml,
  type YamlValue,
} from "../src/site-templates/yaml-subset.js";

const MAX_ALIAS_USES = 256;

function ok(source: string): YamlValue {
  const result = parseComposeYaml(source);
  if (!result.ok) throw new Error(`expected ok, got ${result.errors[0].code} at ${result.errors[0].line}:${result.errors[0].column} (${result.errors[0].message})`);
  return result.value;
}

function err(source: string) {
  const result = parseComposeYaml(source);
  if (result.ok) throw new Error(`expected an error, got ${JSON.stringify(result.value)}`);
  return result.errors[0];
}

/** The error as `CODE line:column`, the way the importer shows it. */
const where = (source: string): string => {
  const error = err(source);
  return `${error.code} ${error.line}:${error.column}`;
};

describe("the template reader keeps refusing what only a Compose file may use", () => {
  it.each([
    ["an anchor", "a: &x 1\n", "ANCHOR"],
    ["an alias", "a: *x\n", "ALIAS"],
    ["a merge key", "a:\n  <<: 1\n", "MERGE_KEY"],
    ["a literal block scalar", "a: |\n  x\n", "BLOCK_SCALAR"],
    ["a folded block scalar", "a: >-\n  x\n", "BLOCK_SCALAR"],
    ["an anchor with its alias", "a: &x [1]\nb: *x\n", "ANCHOR"],
    ["a merge key from an anchor", "x-base: &base {a: 1}\nb:\n  <<: *base\n", "ANCHOR"],
  ])("refuses %s", (_title, source, code) => {
    const result = parseTemplateYaml(source);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0].code).toBe(code);
  });

  it("does not widen the codes the template validators list", () => {
    expect(YAML_ERROR_CODES).toHaveLength(25);
    expect(YAML_ERROR_CODES).not.toContain("EXPANSION_TOO_LARGE");
  });
});

describe("parseComposeYaml reads a plain document exactly as the template reader does", () => {
  it.each([
    ["a mapping with scalars", "a: 1\nb: text\nc: true\nd:\ne: null\nf: '8.4'\n"],
    ["nested collections", "services:\n  web:\n    image: x\n    ports:\n      - 80\n      - 443\n    labels: {a: b, c: [1, 2]}\n"],
    ["a sequence of mappings", "- name: a\n  value: 1\n- name: b\n  value: 2\n"],
    ["quoted strings and comments", "a: \"x\\ny\" # note\nb: 'it''s'\n# c\n"],
    ["a bare start marker", "---\na: 1\n"],
    ["an empty document", ""],
    ["a flow document", '{"services": {"web": {"image": "x"}}}'],
  ])("%s", (_title, source) => {
    const strict = parseTemplateYaml(source);
    const compose = parseComposeYaml(source);
    expect(strict.ok && compose.ok).toBe(true);
    if (strict.ok && compose.ok) {
      expect(compose.value).toEqual(strict.value);
      for (const path of [["a"], ["services", "web", "image"], ["services", "web", "ports", 1], [0, "value"]] as const) {
        expect(compose.locate(path, "key")).toEqual(strict.locate(path, "key"));
        expect(compose.locate(path, "value")).toEqual(strict.locate(path, "value"));
      }
    }
  });

  it.each([
    ["a tab as indentation", "a:\n\tb: 1\n"],
    ["a duplicate key", "a: 1\na: 2\n"],
    ["a second document", "a: 1\n---\nb: 2\n"],
    ["a flow collection as a key", "{[a]: 1}"],
    ["a plain scalar over two lines", "a: one\n  two\n"],
    ["an unterminated string", 'a: "x\n'],
    ["a key called __proto__", "__proto__: 1\n"],
    ["a key over 128 characters", `${"k".repeat(129)}: 1\n`],
  ])("refuses %s with the same error", (_title, source) => {
    const strict = parseTemplateYaml(source);
    expect(strict.ok).toBe(false);
    expect(parseComposeYaml(source)).toEqual(strict);
  });

  it.each([
    ["a tag", "a: !reset 1\n", "TAG 1:4"],
    ["the tag of a Compose override", "services:\n  web:\n    ports: !override\n      - 80\n", "TAG 3:12"],
    ["a standard tag", "a: !!str 1\n", "TAG 1:4"],
    ["a complex key", "? a\n: 1\n", "COMPLEX_KEY 1:1"],
    ["a directive", "%YAML 1.2\n---\na: 1\n", "DIRECTIVE 1:1"],
    ["a second document", "a: 1\n---\nb: 2\n", "MULTI_DOCUMENT 2:1"],
    ["a flow collection as a key", "{[a]: 1}", "FLOW_SYNTAX 1:2"],
  ])("keeps refusing %s", (_title, source, expected) => {
    expect(where(source)).toBe(expected);
  });

  it("is bounded by the same size", () => {
    expect(err(`a: "${"x".repeat(70_000)}"\n`).code).toBe("TOO_LARGE");
  });
});

describe("anchors and aliases", () => {
  it("expand to the same value as the file written out", () => {
    const anchored = ok(
      [
        "x-base: &base",
        "  image: app:1",
        "  restart: always",
        "  ports: [80, 443]",
        "services:",
        "  web: *base",
        "  worker:",
        "    image: &image worker:2",
        "    again: *image",
        "list:",
        "  - &item one",
        "  - *item",
        "flow: [*item, {k: *image}]",
        "",
      ].join("\n"),
    );
    expect(anchored).toEqual({
      "x-base": { image: "app:1", restart: "always", ports: [80, 443] },
      services: { web: { image: "app:1", restart: "always", ports: [80, 443] }, worker: { image: "worker:2", again: "worker:2" } },
      list: ["one", "one"],
      flow: ["one", { k: "worker:2" }],
    });
  });

  it("take an anchor on its own line before a block, and an alias on its own line", () => {
    expect(ok("a: &x\n  b: 1\n  c:\n    - 2\nd:\n  *x\ne:\n  - &y\n    f: 1\n  - *y\n")).toEqual({
      a: { b: 1, c: [2] },
      d: { b: 1, c: [2] },
      e: [{ f: 1 }, { f: 1 }],
    });
  });

  it("anchor a scalar of each kind, an empty value and a block scalar", () => {
    expect(ok("a: &n 12\nb: &t true\nc: &q 'x y'\nd: &z\ne: &b |\n  text\nf: [*n, *t, *q, *z, *b]\n")).toEqual({
      a: 12,
      b: true,
      c: "x y",
      d: null,
      e: "text\n",
      f: [12, true, "x y", null, "text\n"],
    });
  });

  it("copy deeply: a copy shares nothing with its anchor or with another copy", () => {
    const value = ok("a: &x {k: [1, 2]}\nb: *x\nc: *x\n") as { a: { k: number[] }; b: { k: number[] }; c: { k: number[] } };
    expect(value.b).toEqual(value.a);
    expect(value.b).not.toBe(value.a);
    expect(value.c).not.toBe(value.b);
    expect(value.b.k).not.toBe(value.a.k);
    value.b.k.push(3);
    expect(value.a.k).toEqual([1, 2]);
    expect(value.c.k).toEqual([1, 2]);
  });

  it("let an anchor be defined again: an alias names the latest one before it", () => {
    expect(ok("a: &x 1\nb: *x\nc: &x 2\nd: *x\n")).toEqual({ a: 1, b: 1, c: 2, d: 2 });
  });

  it("let a complete anchor be defined again, whatever the value: the later definition wins for the aliases after it", () => {
    expect(ok("a: &x\n  b: 1\nc: &x 2\nd: *x\n")).toEqual({ a: { b: 1 }, c: 2, d: 2 });
    expect(ok("a: &x 1\nb: &x [3]\nc: *x\nd: &x {e: 4}\nf: *x\n")).toEqual({ a: 1, b: [3], c: [3], d: { e: 4 }, f: { e: 4 } });
    expect(ok("a: &x 1\nb: &y\n  c: *x\nd: &x 2\ne: *x\nf: *y\n")).toEqual({ a: 1, b: { c: 1 }, d: 2, e: 2, f: { c: 1 } });
  });

  it("keeps an anchor of a name open only while its value is read: the name is free for the next one, even inside a sibling", () => {
    // The outer x closes at the end of its value, so a sibling after it may use the name, and its alias reads the new one.
    expect(ok("a: &x\n  b: 1\nc:\n  d: &x 2\n  e: *x\nf: *x\n")).toEqual({ a: { b: 1 }, c: { d: 2, e: 2 }, f: 2 });
    // An anchor of another name inside the open one is fine, and an alias to it, too.
    expect(ok("a: &x\n  b: &y 1\n  c: *y\nd: *x\n")).toEqual({ a: { b: 1, c: 1 }, d: { b: 1, c: 1 } });
  });

  it("treat a comment after an alias or an anchor as a comment", () => {
    expect(ok("a: &x 1 # one\nb: *x # again\nc: &y # block next\n  d: 1\n")).toEqual({ a: 1, b: 1, c: { d: 1 } });
  });

  it("accept names of letters, digits and _ - . up to 64 characters", () => {
    const name = `${"a".repeat(30)}_B-9.z`;
    expect(ok(`a: &${name} 1\nb: *${name}\n`)).toEqual({ a: 1, b: 1 });
    expect(ok(`a: &${"n".repeat(64)} 1\nb: *${"n".repeat(64)}\n`)).toEqual({ a: 1, b: 1 });
  });

  it.each([
    ["an alias with no anchor", "a: *x\n", "ALIAS 1:4"],
    ["an alias before its anchor", "a: *x\nb: &x 1\n", "ALIAS 1:4"],
    ["an alias with no name", "a: *\n", "ALIAS 1:4"],
    ["an alias inside the node of its own anchor", "a: &x\n  b: *x\n", "ALIAS 2:6"],
    ["an alias inside the flow collection of its own anchor", "a: &x [1, *x]\n", "ALIAS 1:11"],
    ["an alias in a mapping that is a part of its own anchor", "a: &x\n  b:\n    c: *x\n", "ALIAS 3:8"],
    // The name of an anchor that is still open is not the name of the one before it: the value that is being read cannot hold it.
    ["an alias of an open anchor whose name an earlier, complete anchor has", "a: &x 1\nb: &x\n  c: *x\n", "ALIAS 3:6"],
    ["an alias of an open anchor in a flow collection, with an earlier anchor of the name", "a: &x 1\nb: &x [1, *x]\n", "ALIAS 2:11"],
    ["an alias of an open anchor, deeper, with an earlier anchor of the name", "a: &x 1\nb: &x\n  c:\n    - *x\n", "ALIAS 4:7"],
    ["an alias of an open anchor in a merge key, with an earlier anchor of the name", "a: &x {k: 1}\nb: &x\n  <<: *x\n", "ALIAS 3:7"],
    ["an anchor that names an open one, inside its value", "a: &x\n  b: &x 1\nc: *x\n", "ANCHOR 2:6"],
    ["an anchor that names an open one, in a list inside its value", "a: &x\n  - &x 1\n", "ANCHOR 2:5"],
    ["an anchor that names an open one, deeper, with an earlier anchor of the name", "a: &x 1\nb: &x\n  c:\n    d: &x 2\n", "ANCHOR 4:8"],
    ["an anchor with no name", "a: &\n  b: 1\n", "ANCHOR 1:4"],
    ["an anchor name with another character", "a: &x@y 1\n", "ANCHOR 1:4"],
    ["an anchor name over 64 characters", `a: &${"n".repeat(65)} 1\n`, "ANCHOR 1:4"],
    ["an alias name over 64 characters", `a: &x 1\nb: *${"n".repeat(65)}\n`, "ALIAS 2:4"],
    ["an alias with an anchor", "a: &x 1\nb: &y *x\n", "ALIAS 2:7"],
    ["an anchor with an anchor", "a: &x &y 1\n", "ANCHOR 1:7"],
    ["text after an alias", "a: &x 1\nb: *x y\n", "TRAILING_CONTENT 2:7"],
    ["an alias used as a key", "a: &x 1\n*x : 2\n", "UNEXPECTED_CHARACTER 2:1"],
    ["an anchor on a key", "&x a: 1\n", "ANCHOR 1:1"],
    ["an anchor on the key of a sequence entry", "- &x a: 1\n", "ANCHOR 1:3"],
    ["an anchor inside a flow collection", "a: [&x 1]\n", "ANCHOR 1:5"],
    ["an anchor on the document", "&x\na: 1\n", "ANCHOR 1:1"],
    ["a flow mapping key that is an alias", "a: &x k\nb: {*x : 1}\n", "ALIAS 2:5"],
  ])("refuse %s", (_title, source, expected) => {
    expect(where(source)).toBe(expected);
  });

  it("let an alias in a flow collection name an anchor defined before it", () => {
    expect(ok("a: &x 1\nb: [*x, *x]\nc: {k: *x}\n")).toEqual({ a: 1, b: [1, 1], c: { k: 1 } });
  });
});

describe("the merge key", () => {
  it("merges one mapping, and the file's own keys win whatever their place", () => {
    expect(ok("base: &d {a: 1, b: 2}\nx:\n  <<: *d\n  b: 20\n  c: 30\ny:\n  b: 20\n  <<: *d\n")).toEqual({
      base: { a: 1, b: 2 },
      x: { a: 1, b: 20, c: 30 },
      y: { b: 20, a: 1 },
    });
  });

  it("merges a list of mappings, and an earlier one wins over a later one", () => {
    const value = ok("one: &one {a: 1, b: 1}\ntwo: &two {b: 2, c: 2}\nx:\n  <<: [*one, *two]\n  d: 4\ny:\n  <<:\n    - *two\n    - *one\n");
    expect(value).toEqual({
      one: { a: 1, b: 1 },
      two: { b: 2, c: 2 },
      x: { a: 1, b: 1, c: 2, d: 4 },
      y: { b: 2, c: 2, a: 1 },
    });
  });

  it("puts the merged keys where the merge key stands", () => {
    const value = ok("d: &d {m: 1, n: 2}\nx:\n  a: 1\n  <<: *d\n  z: 3\n") as { x: Record<string, number> };
    expect(Object.keys(value.x)).toEqual(["a", "m", "n", "z"]);
    const first = ok("d: &d {m: 1, n: 2}\nx:\n  <<: *d\n  a: 1\n") as { x: Record<string, number> };
    expect(Object.keys(first.x)).toEqual(["m", "n", "a"]);
    const overridden = ok("d: &d {m: 1, n: 2}\nx:\n  <<: *d\n  m: 5\n") as { x: Record<string, number> };
    expect(overridden.x).toEqual({ n: 2, m: 5 });
    expect(Object.keys(overridden.x)).toEqual(["n", "m"]);
  });

  it("merges a mapping written in place, in block or flow style", () => {
    expect(ok("x:\n  <<: {a: 1}\n  b: 2\ny:\n  <<:\n    a: 1\n  b: 2\nz: {<<: {a: 1}, b: 2}\n")).toEqual({
      x: { a: 1, b: 2 },
      y: { a: 1, b: 2 },
      z: { a: 1, b: 2 },
    });
  });

  it("merges nothing for an empty list, and a mapping that itself used a merge", () => {
    expect(ok("a:\n  <<: []\n  b: 1\n")).toEqual({ a: { b: 1 } });
    expect(ok("p: &p {a: 1}\nq: &q\n  <<: *p\n  b: 2\nr:\n  <<: *q\n  c: 3\n")).toEqual({
      p: { a: 1 },
      q: { a: 1, b: 2 },
      r: { a: 1, b: 2, c: 3 },
    });
  });

  it("takes the merged values as copies", () => {
    const value = ok("d: &d {k: [1]}\nx:\n  <<: *d\ny:\n  <<: *d\n") as { d: { k: number[] }; x: { k: number[] }; y: { k: number[] } };
    expect(value.x.k).toEqual([1]);
    expect(value.x.k).not.toBe(value.d.k);
    expect(value.y.k).not.toBe(value.x.k);
  });

  it("reads the merge key as a key of the file for its path and place", () => {
    const result = parseComposeYaml("d: &d {a: 1}\nx:\n  <<: *d\n  b: 2\n");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.locate(["x", "b"], "key")).toEqual({ line: 4, column: 3 });
      expect(result.locate(["x", "<<"], "key")).toEqual({ line: 3, column: 3 });
      // A key that came from a merge has no place of its own: its mapping stands for it.
      expect(result.locate(["x", "a"], "key")).toEqual({ line: 2, column: 1 });
    }
  });

  it.each([
    ["a scalar", "d: &d 1\nx:\n  <<: *d\n", "MERGE_KEY 3:3"],
    ["a string", "x:\n  <<: text\n", "MERGE_KEY 2:3"],
    ["a number", "x:\n  <<: 1\n", "MERGE_KEY 2:3"],
    ["nothing", "x:\n  <<:\n  a: 1\n", "MERGE_KEY 2:3"],
    ["null", "x:\n  <<: null\n", "MERGE_KEY 2:3"],
    ["a list with a scalar in it", "d: &d {a: 1}\nx:\n  <<: [*d, 3]\n", "MERGE_KEY 3:3"],
    ["a list of lists", "d: &d {a: 1}\nx:\n  <<: [[*d]]\n", "MERGE_KEY 3:3"],
    ["a sequence with an alias to a list", "d: &d [1]\nx:\n  <<: *d\n", "MERGE_KEY 3:3"],
    ["a merge key twice in a mapping", "d: &d {a: 1}\nx:\n  <<: *d\n  <<: *d\n", "DUPLICATE_KEY 4:3"],
    ["a quoted merge key", 'd: &d {a: 1}\nx:\n  "<<": *d\n', "MERGE_KEY 3:3"],
  ])("refuses a merge of %s", (_title, source, expected) => {
    expect(where(source)).toBe(expected);
  });

  it("cannot bring in a key called __proto__, and leaves the prototypes alone", () => {
    expect(where('d: &d {"__proto__": {"polluted": true}}\n')).toBe("FORBIDDEN_KEY 1:8");
    expect(where('x:\n  <<: {"__proto__": 1}\n')).toBe("FORBIDDEN_KEY 2:8");
    const value = ok("d: &d {constructor: 1, toString: 2, hasOwnProperty: 3}\nx:\n  <<: *d\n  valueOf: 4\n") as { x: Record<string, unknown> };
    expect(Object.keys(value.x)).toEqual(["constructor", "toString", "hasOwnProperty", "valueOf"]);
    expect(Object.getPrototypeOf(value.x)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("block scalars", () => {
  it.each<[title: string, source: string, expected: YamlValue]>([
    ["a literal", "a: |\n  one\n  two\n", { a: "one\ntwo\n" }],
    ["a literal, stripped", "a: |-\n  one\n  two\n", { a: "one\ntwo" }],
    ["a literal, kept", "a: |+\n  one\n  two\n\n\nb: 1\n", { a: "one\ntwo\n\n\n", b: 1 }],
    ["a literal, clipped before blank lines", "a: |\n  one\n\n\nb: 1\n", { a: "one\n", b: 1 }],
    ["a literal at the end of a file with no newline", "a: |\n  one\n  two", { a: "one\ntwo" }],
    ["a kept literal at the end of a file with no newline", "a: |+\n  one", { a: "one" }],
    ["a folded scalar", "a: >\n  one\n  two\n\n  three\n   more\n  four\n", { a: "one two\nthree\n more\nfour\n" }],
    ["a folded scalar, stripped", "a: >-\n  one\n  two\n", { a: "one two" }],
    ["a folded scalar, kept", "a: >+\n  one\n  two\n\n\nb: 1\n", { a: "one two\n\n\n", b: 1 }],
    ["a folded scalar with two blank lines inside", "a: >\n  one\n\n\n  two\n", { a: "one\n\ntwo\n" }],
    ["a folded scalar with one blank line inside", "a: >\n  x\n\n  y\n", { a: "x\ny\n" }],
    ["a folded scalar with a more indented line", "a: >\n  one\n    indented\n  two\n", { a: "one\n  indented\ntwo\n" }],
    ["trailing blank lines of a folded scalar, clipped", "a: >\n  x\n\n\n", { a: "x\n" }],
    ["an indentation digit", "a: |2\n    two spaces kept\n  x\n", { a: "  two spaces kept\nx\n" }],
    ["an indentation digit and stripping, in both orders", "a: |2-\n    x\nb: |-2\n    y\n", { a: "  x", b: "  y" }],
    ["an indentation digit on a sequence entry", "- |1\n  explicit\n- b\n", [" explicit\n", "b"]],
    ["no text, clipped", "a: |\nb: 1\n", { a: "", b: 1 }],
    ["no text, kept", "a: |+\n\n\nb: 1\n", { a: "\n\n", b: 1 }],
    ["blank lines before the text", "a: |\n\n  x\n", { a: "\nx\n" }],
    ["a line of spaces before the text", "a: |\n  \n  x\n", { a: "\nx\n" }],
    ["a comment after the header", "a: | # note\n  x\n", { a: "x\n" }],
    ["text that looks like a comment and a mapping", "a: |\n  # not a comment\n  k: v\n", { a: "# not a comment\nk: v\n" }],
    ["a sequence of block scalars", "- |\n  one\n  two\n- >-\n  a\n  b\n- last\n", ["one\ntwo\n", "a b", "last"]],
    ["a block scalar deep in a mapping", "s:\n  w:\n    c: >-\n      run\n      it\n    d: 1\n", { s: { w: { c: "run it", d: 1 } } }],
    ["a number as text", "a: |-\n  123\n", { a: "123" }],
    ["a line of spaces longer than the indentation", "a: |\n  x\n    \n  y\n", { a: "x\n  \ny\n" }],
    ["a kept line of spaces longer than the indentation", "a: |+\n  x\n    \nb: 1\n", { a: "x\n  \n", b: 1 }],
    ["a comment less indented than the text", "a: |\n  x\n# c\nb: 1\n", { a: "x\n", b: 1 }],
    ["tabs inside the text", "a: |\n  x\ty\n  \tz\n", { a: "x\ty\n\tz\n" }],
  ])("reads %s", (_title, source, expected) => {
    expect(ok(source)).toEqual(expected);
  });

  it("reads a block scalar under a list entry, an anchor, a sequence at the key's indentation and a list of lists", () => {
    expect(ok("a: &t |\n  one\nb: *t\n")).toEqual({ a: "one\n", b: "one\n" });
    expect(ok("a:\n- |\n  one\n- >\n  two\n")).toEqual({ a: ["one\n", "two\n"] });
    expect(ok("a:\n  - k: |\n      one\n    l: >-\n      two\n      three\n  - |-\n    four\n")).toEqual({
      a: [{ k: "one\n", l: "two three" }, "four"],
    });
  });

  it("ends a block scalar at the first less indented line that is not blank, and then goes on", () => {
    expect(ok("a:\n  b: |\n    x\n  c: 1\nd: 2\n")).toEqual({ a: { b: "x\n", c: 1 }, d: 2 });
  });

  it("keeps a document that ends in a block scalar well formed, with or without a final newline", () => {
    expect(ok("a: |\n  x\n\n\n")).toEqual({ a: "x\n" });
    expect(ok("a: |+\n  x\n\n\n")).toEqual({ a: "x\n\n\n" });
    expect(ok("a: >-\n  x\n  y")).toEqual({ a: "x y" });
  });

  it("places the scalar at its header, and its parent at the key", () => {
    const result = parseComposeYaml("a: |\n  x\nb: 1\n");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.locate(["a"], "key")).toEqual({ line: 1, column: 1 });
      expect(result.locate(["a"], "value")).toEqual({ line: 1, column: 4 });
      expect(result.locate(["b"], "key")).toEqual({ line: 3, column: 1 });
    }
  });

  it.each([
    ["a header with text after it", "a: |text\n  x\n", "BLOCK_SCALAR 1:5"],
    ["an indentation digit of 0", "a: |0\n  x\n", "BLOCK_SCALAR 1:5"],
    ["two chomping indicators", "a: |+-\n  x\n", "BLOCK_SCALAR 1:6"],
    ["two indentation digits", "a: |12\n  x\n", "BLOCK_SCALAR 1:6"],
    ["a comment with no space before it", "a: |#c\n  x\n", "BLOCK_SCALAR 1:5"],
    ["a header with an alias after it", "a: | *x\n  x\n", "BLOCK_SCALAR 1:6"],
    ["a line less indented than the first one, still part of the mapping", "a: >\n   x\n  y\n", "BAD_INDENT 3:3"],
    ["a blank line longer than the text that follows", "a: |\n     \n  x\n", "BLOCK_SCALAR 2:1"],
    ["a tab as indentation of a blank line", "a: |\n  x\n \t\nb: 1\n", "TAB_INDENT 3:2"],
    ["a block scalar as the document", "|\n x\n", "BLOCK_SCALAR 1:1"],
    ["a block scalar in a flow collection", "a: [|]\n", "BLOCK_SCALAR 1:5"],
    ["a block scalar header after a tag", "a: !!str |\n  x\n", "TAG 1:4"],
    ["a control character in the text", "a: |\n  x\u0001y\n", "CONTROL_CHARACTER 2:4"],
  ])("refuses %s", (_title, source, expected) => {
    expect(where(source)).toBe(expected);
  });

  it("ends a scalar whose indentation digit puts the text deeper than a line that is still deeper than its key", () => {
    // `|2` under a key at column 3 puts the text at column 6; a line at column 4 ends the scalar and is not aligned with its siblings.
    expect(where("x:\n  a: |2\n   b\n")).toBe("BAD_INDENT 3:4");
  });
});

describe("what a file may expand to", () => {
  const scalars = (n: number): string => `[${Array.from({ length: n }, () => "x").join(", ")}]`;

  it("counts every value and key after the expansion against the same node bound", () => {
    // An anchored list of 62 scalars is 63 nodes. The root list is 1, the anchored list 63, and each alias 63: 1 + 63 * 65 = 4096.
    const source = (uses: number): string => `- &b ${scalars(62)}\n${"- *b\n".repeat(uses)}`;
    expect((ok(source(64)) as unknown[]).length).toBe(65);
    const over = err(source(65));
    expect(over.code).toBe("EXPANSION_TOO_LARGE");
    expect(over.line).toBe(66);
    expect(over.column).toBe(3);
    expect(YAML_MAX_NODES).toBe(4096);
  });

  it("allows 256 alias uses and refuses the 257th, however small the value", () => {
    const source = (uses: number): string => `a: &s x\nl:\n${"  - *s\n".repeat(uses)}`;
    expect(((ok(source(MAX_ALIAS_USES)) as { l: unknown[] }).l).length).toBe(MAX_ALIAS_USES);
    const over = err(source(MAX_ALIAS_USES + 1));
    expect(over.code).toBe("EXPANSION_TOO_LARGE");
    expect(over.line).toBe(MAX_ALIAS_USES + 3);
  });

  it("counts the aliases of a merge key, a flow collection and a block scalar as uses", () => {
    const merges = `d: &d {a: 1}\nx:\n  <<: [${Array.from({ length: MAX_ALIAS_USES + 1 }, () => "*d").join(", ")}]\n`;
    expect(err(merges).code).toBe("EXPANSION_TOO_LARGE");
    const flow = `a: &s x\nl: [${Array.from({ length: MAX_ALIAS_USES + 1 }, () => "*s").join(", ")}]\n`;
    expect(err(flow).code).toBe("EXPANSION_TOO_LARGE");
  });

  it("refuses a nest of aliases that would expand to billions of values, quickly and without building it", () => {
    const levels = ["a0: &a0 [x, x, x, x, x, x, x, x, x, x]"];
    for (let level = 1; level <= 12; level++) levels.push(`a${level}: &a${level} [${Array.from({ length: 10 }, () => `*a${level - 1}`).join(", ")}]`);
    const started = performance.now();
    const error = err(`${levels.join("\n")}\n`);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(error.code).toBe("EXPANSION_TOO_LARGE");
    expect(error.line).toBe(4);
  });

  it("refuses a bomb written as merge keys too", () => {
    const levels = ["a0: &a0 {k: 1}"];
    for (let level = 1; level <= 40; level++) levels.push(`a${level}: &a${level}\n  <<: [*a${level - 1}, *a${level - 1}]\n  m${level}: [x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x, x]`);
    expect(err(`${levels.join("\n")}\n`).code).toBe("EXPANSION_TOO_LARGE");
  });

  it("holds the depth of an expanded file to the depth bound", () => {
    const nest = (depth: number): string => `${"[".repeat(depth)}x${"]".repeat(depth)}`;
    // An anchored value 10 levels deep used under 6 levels of collections is 16 deep; under 7 it is 17.
    expect(ok(`a: &d ${nest(10)}\nb:\n  c:\n    d:\n      e:\n        f:\n          g: *d\n`)).toBeTruthy();
    const deeper = err(`a: &d ${nest(10)}\nb:\n  c:\n    d:\n      e:\n        f:\n          g:\n            h: *d\n`);
    expect(deeper.code).toBe("TOO_DEEP");
    expect(deeper.line).toBe(8);
    expect(YAML_MAX_DEPTH).toBe(16);
  });

  it("keeps the bound of a file with no alias exact", () => {
    // 4095 plain values and one key are exactly the bound; the reader refuses the next one as it always did.
    const values = Array.from({ length: 4094 }, () => "- x").join("\n");
    expect(Array.isArray(ok(`${values}\n`))).toBe(true);
    expect(err(`${values}\n- x\n- x\n`).code).toBe("TOO_MANY_NODES");
  });
});
