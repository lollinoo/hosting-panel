// Four layout rules of the redesign, kept by a scan of the sources the way raw-colours.test.ts keeps the colours
// (DESIGN.md, "Rows and alignment", "Dropdown menu", "LoadError", "Type"). Each allowlist holds the files that still break its rule and may only
// shrink: a page group's PR removes its files, and the test that follows each list fails when a file on it is already clean.
//
//   1. A native `<select>` is made by `NativeSelect`, which gives it the height, the border, the arrow and the focus of a
//      field. A hand-made one is a field that looks different from the ones beside it.
//   2. A button in a table cell is made by `RowActions`: one three-dot menu per row, so a row with actions is as tall as
//      one without and the columns line up. A `Button`, a `buttonVariants(` or a `ConfirmAction` (which draws a `Button`) in a
//      `TableCell` is a button beside the data. A `ConfirmAction` in a row moves into `RowActions` as an item that starts
//      `useConfirmAction` (DESIGN.md, "Table").
//
//   3. A page, layout or read helper under `app/` that returns a bare `LoadError` for its whole read has no page header, so no `h1`: it returns `PageLoadError`
//      (DESIGN.md, "LoadError"). A bare one stays only under a layout that draws the `h1` (a site's pages).
//
//   4. Text is on the type scale: `text-title`, `text-subtitle`, `text-section`, `text-body`, `text-table`, `text-caption`, `text-label` (DESIGN.md, "Type").
//      A raw Tailwind size (`text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl`, `text-2xl` and up) or a pixel or rem size
//      (`text-[11px]`) is off it. The terminal is exempt (its own palette and sizes, see "Terminal"), and so is the one
//      `text-base md:text-body` pair, the fields' zoom guard: a field is 16 px on a phone so that iOS does not zoom into it.
//
// What the scan sees is source text, so it has limits:
//   - It reads each file, with its comments removed, and does not follow imports. A `TableCell` that a helper component
//     returns is judged where the helper is written; a button a helper puts in a cell is not seen.
//   - A cell is the text from `<TableCell …>` to the first `</TableCell>`. `TableCell`s are not nested, so that is the cell.
//     A self-closing `<TableCell />` has no content and starts no span.
//   - The opening tag ends at its first `>` that is not the end of a self-closing tag. A `=>` in an attribute ends it early,
//     which only moves the start of the span later inside the tag, so the content is still the one scanned.
//   - A button reached through another name (`const Action = Button`) or a plain `<button>` is not seen: the rule is about
//     the panel's own `Button`.
//   - `<select` is matched in lower case only, so the Radix `Select` and its parts do not count.
//   - Rule 3 misses a whole-page ternary whose arm is in parentheses, and flags a one-line in-panel ternary or `&&` until it is
//     wrapped in parentheses.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");
// The components that make the controls the rules ask for may use the elements the rules forbid elsewhere.
const SKIPPED_DIR = path.join(SRC, "components", "ui");

/** Files with a hand-made `<select>`; each step of the redesign that moves a page group to `NativeSelect` removes its own. */
const HAND_MADE_SELECT: string[] = [
];

/**
 * Files with a `Button`, `buttonVariants(` or `ConfirmAction` in a `TableCell`; each step that moves a table to `RowActions`
 * removes its own.
 */
const BUTTON_IN_TABLE_CELL: string[] = [
];

// Comments are prose: a rule's own name can be written there. `//` is a comment in TS but can be part of a URL.
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Files that still use a raw text size. #536 restyles them; the list only shrinks. */
const RAW_TEXT_SIZE: string[] = [
  // #536 restyles these; the entries go when it merges.
  "components/account/totp-card.tsx",
  "components/admin/create-administrator-dialog.tsx",
  "components/admin/create-customer-dialog.tsx",
  "components/admin/users-table.tsx",
  "components/customer/file-dialogs.tsx",
  "components/customer/file-editor.tsx",
  "components/customer/file-uploads.tsx",
  "components/customer/site-database-forms.tsx",
  "components/customer/wordpress-dialogs.tsx",
  "components/shared/operation-timeline.tsx",
];
/** Exempt for good, not an allowlist entry: the terminal draws its own palette and sizes (DESIGN.md, "Terminal"). */
const RAW_TEXT_SIZE_EXEMPT = "components/admin/terminal-console.tsx";

const HAND_MADE = /<select(?=[\s>])/;
const CELL = /<TableCell(?:\s[^>]*?)?(?<!\/)>[\s\S]*?<\/TableCell>/g;
const BUTTON = /<Button(?=[\s/>])|\bbuttonVariants\(|<ConfirmAction(?=[\s/>])/;

const RAW_SIZE = /\btext-(?:xs|sm|base|lg|xl|[2-9]xl)\b|text-\[[0-9.]+(?:px|rem)\]/;
const ZOOM_GUARD = "text-base md:text-body";

/** True when the source uses a raw Tailwind text size, other than the one field that is 16 px on a phone. */
const rawTextSize = (src: string): boolean => RAW_SIZE.test(stripComments(src).split(ZOOM_GUARD).join(""));

/** True when the source has a hand-made `<select>`. */
const handMadeSelect = (src: string): boolean => HAND_MADE.test(stripComments(src));

/** True when a `TableCell` of the source holds a `Button`, a `buttonVariants(` call or a `ConfirmAction`. */
const buttonInTableCell = (src: string): boolean => (stripComments(src).match(CELL) ?? []).some((cell) => BUTTON.test(cell));

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return full === SKIPPED_DIR ? [] : sources(full);
    return entry.name.endsWith(".tsx") ? [full] : [];
  });
}

/** The files under apps/web/src, relative to it with "/", whose source the rule finds a break in. */
function offenders(breaks: (src: string) => boolean): string[] {
  return sources(SRC)
    .filter((file) => breaks(fs.readFileSync(file, "utf-8")))
    .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
    .sort();
}

const selects = offenders(handMadeSelect);
const cells = offenders(buttonInTableCell);
const rawSizes = offenders(rawTextSize).filter((f) => f !== RAW_TEXT_SIZE_EXEMPT);

describe("a native select is a NativeSelect", () => {
  it("finds no hand-made <select> outside the allowlist", () => {
    expect(
      selects.filter((f) => !HAND_MADE_SELECT.includes(f)),
      "use NativeSelect from components/ui/native-select; see DESIGN.md, 'NativeSelect'",
    ).toEqual([]);
  });
  it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
    expect(HAND_MADE_SELECT.filter((f) => !selects.includes(f))).toEqual([]);
  });
  it("lists each file once, in order", () => {
    expect(HAND_MADE_SELECT).toEqual([...new Set(HAND_MADE_SELECT)].sort());
  });
  it.each(['<select value={a} onChange={b}>', "<select>", "<select\n  id=\"x\"\n>"])("catches %s", (src) => {
    expect(handMadeSelect(src)).toBe(true);
  });
  it.each([
    "<Select value={a}><SelectTrigger /></Select>",
    "<NativeSelect value={a} />",
    "// a <select> in a comment",
    "/** the <select> is NativeSelect */",
    'const t = { selected: "x", selector: 1 };',
  ])("lets %s through", (src) => {
    expect(handMadeSelect(src)).toBe(false);
  });
});

describe("a table cell holds no button", () => {
  it("finds no Button in a TableCell outside the allowlist", () => {
    expect(
      cells.filter((f) => !BUTTON_IN_TABLE_CELL.includes(f)),
      "put the row's actions in one RowActions from components/ui/row-actions; see DESIGN.md, 'Table'",
    ).toEqual([]);
  });
  it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
    expect(BUTTON_IN_TABLE_CELL.filter((f) => !cells.includes(f))).toEqual([]);
  });
  it("lists each file once, in order", () => {
    expect(BUTTON_IN_TABLE_CELL).toEqual([...new Set(BUTTON_IN_TABLE_CELL)].sort());
  });
  it("no longer lists the users table, whose row actions are a RowActions", () => {
    expect(BUTTON_IN_TABLE_CELL).not.toContain("components/admin/users-table.tsx");
    expect(cells).not.toContain("components/admin/users-table.tsx");
  });
  it.each([
    '<TableCell><Button size="sm">Disable</Button></TableCell>',
    '<TableCell className="text-right">\n  <Button\n    variant="outline">x</Button>\n</TableCell>',
    '<TableCell><Link className={buttonVariants({ variant: "outline" })}>x</Link></TableCell>',
    '<TableCell onClick={() => go()}><Button>x</Button></TableCell>',
    "<TableCell>a</TableCell><TableCell><Button/></TableCell>",
    "<TableCell><ConfirmAction label={l} /></TableCell>",
    "<TableCell><ConfirmAction\n  label={l}\n/></TableCell>",
  ])("catches %s", (src) => {
    expect(buttonInTableCell(src)).toBe(true);
  });
  it.each([
    "<TableCell>{name}</TableCell>",
    "<TableCell><RowActions label={l}><RowActionsItem>x</RowActionsItem></RowActions></TableCell>",
    "<TableCell />\n<Button>Outside</Button>",
    '<TableCell className="a" />\n<div><Button>Outside</Button></div>\n<TableCell>b</TableCell>',
    "<TableCell>{name}</TableCell>\n<Button>After</Button>",
    "<TableCell>{n}</TableCell>\n// <TableCell><Button>x</Button></TableCell>",
    "<TableCell><ButtonLike /></TableCell>",
    "<TableCell><ConfirmActionView /></TableCell>",
    "<TableCell>{useConfirmAction(p).status}</TableCell>",
  ])("lets %s through", (src) => {
    expect(buttonInTableCell(src)).toBe(false);
  });
});

/** The folders whose layout draws the page's `h1`, so a bare `LoadError` in their pages sits under it (DESIGN.md, "LoadError"). */
const UNDER_HEADER = ["app/(customer)/sites/[siteId]/"];
/** Files that return a bare `LoadError` for the whole page and have no header; none now, and the list only shrinks. */
const BARE_LOAD_ERROR: string[] = [];

// A whole-page return (also wrapped in parentheses, or through `fail(`), or a ternary or `&&` arm written bare. A ternary arm
// wrapped in parentheses is not matched: that is how a `LoadError` inside a panel is written.
const BARE_RETURN = /\breturn\s*\(?\s*<LoadError(?=[\s/>])|\bfail\(\s*<LoadError(?=[\s/>])|[?:]\s*<LoadError(?=[\s/>])|&&\s*<LoadError(?=[\s/>])/;
const bareLoadError = (src: string): boolean => BARE_RETURN.test(stripComments(src));
const bare = offenders(bareLoadError).filter((f) => f.startsWith("app/") && !UNDER_HEADER.some((d) => f.startsWith(d) && f !== `${d}layout.tsx`));

describe("a whole-page load error has its page header", () => {
  it("finds no page, layout or read helper under app/ returning a bare LoadError outside a layout that draws the h1", () => {
    expect(
      bare.filter((f) => !BARE_LOAD_ERROR.includes(f)),
      "return PageLoadError from components/shared/page-notice with the page's title; see DESIGN.md, 'LoadError'",
    ).toEqual([]);
  });
  it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
    expect(BARE_LOAD_ERROR.filter((f) => !bare.includes(f))).toEqual([]);
  });
  it("lists each file once, in order", () => {
    expect(BARE_LOAD_ERROR).toEqual([...new Set(BARE_LOAD_ERROR)].sort());
  });
  it.each([
    "if (!r) return <LoadError m={m} />;",
    "return r.ok ? <A /> : <LoadError m={m} />;",
    "x && <LoadError m={m} />",
    "return (\n  <LoadError m={m} />\n);",
    "return fail(<LoadError m={m} />);",
  ])("catches %s", (src) => {
    expect(bareLoadError(src)).toBe(true);
  });
  it.each([
    "return <PageLoadError title={t} m={m} />;",
    "<Panel><LoadError m={m} /></Panel>",
    "// return <LoadError m={m} />",
    "<Panel>{failed ? (\n  <LoadError m={m} />\n) : <Table />}</Panel>",
  ])("lets %s through", (src) => {
    expect(bareLoadError(src)).toBe(false);
  });
});

describe("text is on the type scale", () => {
  it("finds no raw text size outside the allowlist", () => {
    expect(
      rawSizes.filter((f) => !RAW_TEXT_SIZE.includes(f)),
      "use text-title, text-subtitle, text-section, text-body, text-table, text-caption or text-label; see DESIGN.md, 'Type'",
    ).toEqual([]);
  });
  it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
    expect(RAW_TEXT_SIZE.filter((f) => !rawSizes.includes(f))).toEqual([]);
  });
  it("lists each file once, in order", () => {
    expect(RAW_TEXT_SIZE).toEqual([...new Set(RAW_TEXT_SIZE)].sort());
  });
  it("exempts the terminal only, and the terminal is not on the list", () => {
    expect(RAW_TEXT_SIZE).not.toContain(RAW_TEXT_SIZE_EXEMPT);
    expect(offenders(rawTextSize)).toContain(RAW_TEXT_SIZE_EXEMPT);
  });
  it.each(['className="text-sm"', "cn('text-xs', x)", "text-base", "md:text-lg", "sm:text-xs", "hover:text-sm", "text-sm/6", "text-2xl", 'className="text-[11px] font-mono"', "text-[0.8rem]"])("catches %s", (src) => {
    expect(rawTextSize(src)).toBe(true);
  });
  it.each([
    'className="text-body text-muted"',
    "text-caption text-label text-section text-title text-table",
    'className="text-base md:text-body"',
    "// text-sm in a comment",
    "text-small text-xsmall text-foreground text-[var(--x)]",
  ])("lets %s through", (src) => {
    expect(rawTextSize(src)).toBe(false);
  });
});
