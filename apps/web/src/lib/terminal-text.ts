export const TERMINAL_LINE_MAX = 1000;
export const TERMINAL_LINES_KEPT = 2000;
/** A line is drawn in at most this many runs; past it, more characters join the last run (a style change on every character would make a span each). */
export const TERMINAL_RUNS_MAX = 64;
const SEQ_MAX = 256;

/**
 * How a piece of text is drawn (ADR-0046 C5): one of the 16 basic colours (0-7 normal, 8-15 bright) or null for the
 * terminal's own, bold, and dim. Nothing else a program can ask for reaches the page.
 */
export interface TerminalStyle {
  readonly fg: number | null;
  readonly bold: boolean;
  readonly dim: boolean;
}
/** A stretch of a line in one style; adjacent runs of a line never share a style (the last of a line at the limit may hold other styles' text). */
export type TerminalRun = { readonly text: string } & TerminalStyle;

/** What the console shows: finished lines as runs (key of lines[i] is base + i), the line in progress, and its cursor. */
export interface TerminalText {
  lines: TerminalRun[][];
  base: number;
  current: TerminalRun[];
  col: number;
  /** The style the next character takes: it carries across reads and lines until a reset. */
  style: TerminalStyle;
  /** An escape sequence cut by the end of a read, finished by the next one. */
  pending: string;
  dropped: boolean;
}

export const PLAIN_STYLE: TerminalStyle = { fg: null, bold: false, dim: false };

export const emptyText = (): TerminalText => ({ lines: [], base: 0, current: [], col: 0, style: PLAIN_STYLE, pending: "", dropped: false });

/** The characters of a line without their style. */
export const lineText = (runs: readonly TerminalRun[]): string => runs.map((r) => r.text).join("");

/** The line being written is held as one cell per character, so a CR or a backspace can overwrite one in its own style. */
interface Cell {
  readonly ch: string;
  readonly style: TerminalStyle;
}
const BLANK: Cell = { ch: " ", style: PLAIN_STYLE };

const sameStyle = (a: TerminalStyle, b: TerminalStyle): boolean => a === b || (a.fg === b.fg && a.bold === b.bold && a.dim === b.dim);

function toRuns(cells: readonly Cell[]): TerminalRun[] {
  const runs: TerminalRun[] = [];
  let start = 0;
  for (let k = 1; k <= cells.length; k++) {
    if (k < cells.length && sameStyle(cells[k]!.style, cells[start]!.style)) continue;
    const { fg, bold, dim } = cells[start]!.style;
    const text = cells.slice(start, k).map((c) => c.ch).join("");
    if (runs.length < TERMINAL_RUNS_MAX) runs.push({ text, fg, bold, dim });
    else runs[TERMINAL_RUNS_MAX - 1] = { ...runs[TERMINAL_RUNS_MAX - 1]!, text: runs[TERMINAL_RUNS_MAX - 1]!.text + text };
    start = k;
  }
  return runs;
}

function toCells(runs: readonly TerminalRun[]): Cell[] {
  const cells: Cell[] = [];
  for (const { text, fg, bold, dim } of runs) {
    const style: TerminalStyle = { fg, bold, dim };
    for (const ch of text) cells.push({ ch, style });
  }
  return cells;
}

// What follows "ESC [" in a colour sequence we read: only digits and ";", so a parameter with ":" or "?" in it is ignored whole.
const SGR_PARAMS = /^([0-9;]*)m$/;

/** The style after one `ESC [ params m`; a sequence that is not of that shape changes nothing. */
function withSgr(style: TerminalStyle, seq: string): TerminalStyle {
  const m = seq.startsWith("\u001b[") ? SGR_PARAMS.exec(seq.slice(2)) : null;
  if (!m) return style;
  // An empty list, and an empty parameter in one, mean 0 (reset).
  const params = m[1]!.split(";").map((p) => (p === "" ? 0 : Number.parseInt(p, 10)));
  let { fg, bold, dim } = style;
  for (let k = 0; k < params.length; k++) {
    const n = params[k]!;
    if (n === 0) {
      fg = null;
      bold = false;
      dim = false;
    } else if (n === 1) bold = true;
    else if (n === 2) dim = true;
    else if (n === 22) {
      bold = false;
      dim = false;
    } else if (n >= 30 && n <= 37) fg = n - 30;
    else if (n >= 90 && n <= 97) fg = n - 90 + 8;
    else if (n === 39) fg = null;
    else if (n === 38 || n === 48) {
      // 256-colour and 24-bit colours are skipped with their arguments; the colour before them stays.
      const mode = params[k + 1];
      if (mode === 5) k += 2;
      else if (mode === 2) k += 4;
    }
    // Backgrounds (40-47, 49, 100-107) and every other number change nothing.
  }
  return fg === style.fg && bold === style.bold && dim === style.dim ? style : { fg, bold, dim };
}

const STRING_C1 = [0x90, 0x98, 0x9d, 0x9e, 0x9f]; // DCS, SOS, OSC, PM, APC
// Direction overrides, isolates and marks: they could make a line read as something else.
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;

/** Index after the escape sequence that starts at i; -1 when the text ends before it does. */
function seqEnd(chars: string[], i: number): number {
  const first = chars[i]!.codePointAt(0)!;
  let j = i + 1;
  let kind: "csi" | "str" | "esc";
  if (first === 0x1b) {
    if (j >= chars.length) return -1;
    const next = chars[j]!;
    if (next === "[") kind = "csi";
    else if ("]PX^_".includes(next)) kind = "str";
    else kind = "esc";
    if (kind !== "esc") j++;
  } else if (first === 0x9b) kind = "csi";
  else if (STRING_C1.includes(first)) kind = "str";
  else return i + 1;
  const limit = Math.min(chars.length, i + SEQ_MAX);
  for (; j < limit; j++) {
    const k = chars[j]!.codePointAt(0)!;
    if (kind === "csi") {
      if (k >= 0x20 && k <= 0x3f) continue;
      return k >= 0x40 && k <= 0x7e ? j + 1 : j;
    }
    if (kind === "esc") {
      if (k >= 0x20 && k <= 0x2f) continue;
      return k >= 0x30 && k <= 0x7e ? j + 1 : j;
    }
    if (k === 0x07 || k === 0x9c) return j + 1;
    if (k === 0x1b) {
      if (j + 1 >= chars.length) return -1;
      return chars[j + 1] === "\\" ? j + 2 : j;
    }
  }
  // Too long without an end: drop what was read and show what follows.
  return chars.length < i + SEQ_MAX ? -1 : i + SEQ_MAX;
}

/** Applies one read's output to the console text; pure. */
export function feed(prev: TerminalText, output: string, serverDropped = false): TerminalText {
  if (output === "" && !serverDropped) return prev;
  const chars = Array.from(prev.pending + output);
  const lines = prev.lines.slice();
  let base = prev.base;
  let line = toCells(prev.current);
  let col = prev.col;
  let style = prev.style;
  let dropped = prev.dropped || serverDropped;
  let pending = "";
  const endLine = () => {
    lines.push(toRuns(line));
    line = [];
    col = 0;
  };
  for (let i = 0; i < chars.length; ) {
    const ch = chars[i]!;
    const code = ch.codePointAt(0)!;
    if (code === 0x1b || (code >= 0x80 && code <= 0x9f)) {
      const end = seqEnd(chars, i);
      if (end === -1) {
        pending = chars.slice(i).join("");
        break;
      }
      if (chars[i] === "\u001b" && chars[end - 1] === "m") style = withSgr(style, chars.slice(i, end).join(""));
      i = end;
      continue;
    }
    i++;
    if (ch === "\r") col = 0;
    else if (ch === "\n") endLine();
    else if (ch === "\b") col = Math.max(0, col - 1);
    else if (ch === "\t") col = Math.min(TERMINAL_LINE_MAX, (Math.floor(col / 8) + 1) * 8);
    else if (code >= 0x20 && code !== 0x7f && !BIDI.test(ch)) {
      if (col >= TERMINAL_LINE_MAX) endLine();
      while (line.length < col) line.push(BLANK);
      line[col++] = { ch, style };
    }
  }
  if (lines.length > TERMINAL_LINES_KEPT) {
    const over = lines.length - TERMINAL_LINES_KEPT;
    lines.splice(0, over);
    base += over;
    dropped = true;
  }
  return { lines, base, current: toRuns(line), col, style, pending, dropped };
}
