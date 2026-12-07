import { describe, expect, it } from "vitest";
import {
  emptyText,
  feed,
  lineText,
  TERMINAL_LINE_MAX,
  TERMINAL_LINES_KEPT,
  TERMINAL_RUNS_MAX,
  type TerminalRun,
  type TerminalText,
} from "@/lib/terminal-text";

// ADR-0046 C5: the page keeps reset, bold, dim and the 16 basic foreground colours, and nothing else a program sends.
// The byte strings below are what the shells and programs printed in the trial of ADR-0046 C4, a line written at a time
// into a 24x80 terminal with TERM=xterm: dash on a Debian image (the site's) and ash of BusyBox on an Alpine image.

const ESC = "\x1b";
const all = (chunks: string[]): TerminalText => chunks.reduce((s, c) => feed(s, c), emptyText());
const run = (text: string, fg: number | null = null, bold = false, dim = false): TerminalRun => ({ text, fg, bold, dim });
/** The runs of a line that are drawn in a style of their own, as [text, fg, bold, dim]. */
const styled = (runs: readonly TerminalRun[]) => runs.filter((r) => r.fg !== null || r.bold || r.dim).map((r) => [r.text, r.fg, r.bold, r.dim]);

// dash, Debian: the prompt of a site, then `ls --color=auto /`.
const DEB_PROMPT = `${ESC}[32mwww-data@shop.example.com${ESC}[0m:${ESC}[34m/var/www/html${ESC}[0m$ `;
const DEB_LS =
  `ls --color=auto /\r\n${ESC}[0m${ESC}[01;36mbin${ESC}[0m   ${ESC}[01;34mdev${ESC}[0m  ${ESC}[01;34mhome${ESC}[0m  ${ESC}[01;36mlib64${ESC}[0m  ` +
  `${ESC}[01;34mmnt${ESC}[0m  ${ESC}[01;34mproc${ESC}[0m  ${ESC}[01;34mrun${ESC}[0m   ${ESC}[01;34msrv${ESC}[0m  ${ESC}[30;42mtmp${ESC}[0m  ` +
  `${ESC}[01;34mvar${ESC}[0m\r\n${ESC}[01;34mboot${ESC}[0m  ${ESC}[01;34metc${ESC}[0m  ${ESC}[01;36mlib${ESC}[0m   ${ESC}[01;34mmedia${ESC}[0m  ` +
  `${ESC}[01;34mopt${ESC}[0m  ${ESC}[01;34mroot${ESC}[0m  ${ESC}[01;36msbin${ESC}[0m  ${ESC}[01;34msys${ESC}[0m  ${ESC}[01;34musr${ESC}[0m\r\n`;
// grep --color=auto: it sends ESC[K after every highlighted part.
const DEB_GREP = `echo hello | grep --color=auto ell\r\nh${ESC}[01;31m${ESC}[Kell${ESC}[m${ESC}[Ko\r\n`;
const DEB_CLEAR = `clear\r\n${ESC}[H${ESC}[2J${ESC}[3J`;
const DEB_TPUT = `tput colors; tput setaf 1; echo red; tput sgr0\r\n8\r\n${ESC}[31mred\r\n${ESC}(B${ESC}[m`;
const DEB_256 = `printf '\\033[38;5;196mX\\033[48;5;20mY\\033[38;2;1;2;3mZ\\033[0m\\n'\r\n${ESC}[38;5;196mX${ESC}[48;5;20mY${ESC}[38;2;1;2;3mZ${ESC}[0m\r\n`;

// ash, BusyBox: the prompt of a component, with the position request it sends after every prompt.
const ALP_PROMPT = `${ESC}[32mweb.shop-app${ESC}[0m:${ESC}[34m/tmp${ESC}[0m$ ${ESC}[6n`;
const ALP_LS =
  `ls --color=auto /\r\n${ESC}[1;34mbin${ESC}[m    ${ESC}[1;34metc${ESC}[m    ${ESC}[1;34mlib${ESC}[m    ${ESC}[1;34mmnt${ESC}[m    ` +
  `${ESC}[1;34mproc${ESC}[m   ${ESC}[1;34mrun${ESC}[m    ${ESC}[1;34msrv${ESC}[m    ${ESC}[1;34mtmp${ESC}[m    ${ESC}[1;34mvar${ESC}[m\r\n`;
const AB = "AAAAAAAAAABBBBBBBBBBCCCCCCCCCCDDDDDDDDDDEEEEEEEEEEFFFFFFFFFFGGGGGGGGGGHHHHHHHHHH";
// BusyBox rewrites a line longer than the screen with CR CR LF where it wraps.
const ALP_LONG = `echo ${AB.slice(0, 38)}\r\r\n${AB.slice(38)}\r\n${AB}\r\n`;

describe("terminal text: the colours the page keeps", () => {
  it("1. Debian ls: bin is bold cyan, dev is bold blue, and tmp (30;42) is black with no background", () => {
    const s = all([DEB_PROMPT, DEB_LS, DEB_PROMPT]);
    expect(lineText(s.lines[1]!)).toBe("bin   dev  home  lib64  mnt  proc  run   srv  tmp  var");
    expect(styled(s.lines[1]!)).toEqual([
      ["bin", 6, true, false],
      ["dev", 4, true, false],
      ["home", 4, true, false],
      ["lib64", 6, true, false],
      ["mnt", 4, true, false],
      ["proc", 4, true, false],
      ["run", 4, true, false],
      ["srv", 4, true, false],
      ["tmp", 0, false, false],
      ["var", 4, true, false],
    ]);
    // The spaces between the names are plain.
    expect(s.lines[1]!.filter((r) => r.text.trim() === "").every((r) => r.fg === null && !r.bold && !r.dim)).toBe(true);
    expect(styled(s.lines[2]!).map((r) => r[0])).toEqual(["boot", "etc", "lib", "media", "opt", "root", "sbin", "sys", "usr"]);
  });

  it("2. grep: `h ESC[01;31m ESC[K ell ESC[m ESC[K o` is h, then ell in bold red, then o", () => {
    const s = all([DEB_PROMPT, DEB_GREP, DEB_PROMPT]);
    expect(s.lines[1]).toEqual([run("h"), run("ell", 1, true), run("o")]);
  });

  it("3. BusyBox ls: ESC[1;34mbin ESC[m is bold blue", () => {
    const s = all([ALP_PROMPT, ALP_LS, ALP_PROMPT]);
    expect(s.lines[1]![0]).toEqual(run("bin", 4, true));
    expect(styled(s.lines[1]!).map(([text, fg, bold]) => [text, fg, bold])).toEqual(["bin", "etc", "lib", "mnt", "proc", "run", "srv", "tmp", "var"].map((n) => [n, 4, true]));
    expect(lineText(s.lines[1]!)).toBe("bin    etc    lib    mnt    proc   run    srv    tmp    var");
  });

  it("4. the prompts of both shells are green, a plain colon, blue, and a plain `$ `", () => {
    expect(all([DEB_PROMPT]).current).toEqual([run("www-data@shop.example.com", 2), run(":"), run("/var/www/html", 4), run("$ ")]);
    expect(all([ALP_PROMPT]).current).toEqual([run("web.shop-app", 2), run(":"), run("/tmp", 4), run("$ ")]);
    // Typed text after the prompt comes back in the shell's echo, plain.
    expect(all([ALP_PROMPT, "ls"]).current.at(-1)).toEqual(run("$ ls"));
  });

  it("5. the position request, the line clear, the screen clears, the charset and an OSC title leave no text", () => {
    const clear = all([DEB_PROMPT, DEB_CLEAR, DEB_PROMPT]);
    expect(clear.lines.map(lineText)).toEqual([`www-data@shop.example.com:/var/www/html$ clear`]);
    expect(lineText(clear.current)).toBe("www-data@shop.example.com:/var/www/html$ ");
    const tput = all([DEB_TPUT, DEB_PROMPT]);
    expect(tput.lines.map(lineText)).toEqual(["tput colors; tput setaf 1; echo red; tput sgr0", "8", "red"]);
    expect(tput.lines[2]).toEqual([run("red", 1)]);
    // tput sgr0 sends ESC(B then ESC[m: the colour is over, and the prompt that follows is not red.
    expect(tput.current[0]).toEqual(run("www-data@shop.example.com", 2));
    // BusyBox: the position request after the prompt, and clear as ESC[H ESC[J.
    expect(all([ALP_PROMPT]).pending).toBe("");
    expect(lineText(all([ALP_PROMPT]).current)).toBe("web.shop-app:/tmp$ ");
    expect(lineText(all([`${ESC}[6n`, `clear\r\n${ESC}[H${ESC}[J${ESC}[6n`]).current)).toBe("");
    expect(all([`a${ESC}[Kb${ESC}[2Jc${ESC}]0;title\x07d${ESC}(Be`]).current).toEqual([run("abcde")]);
    expect(all([`${ESC}]0;title${ESC}\\x`]).current).toEqual([run("x")]);
  });

  it("6. 256-colour, background and 24-bit codes keep X, Y and Z and the colour that was before them", () => {
    expect(all([DEB_256]).lines).toEqual([[run("printf '\\033[38;5;196mX\\033[48;5;20mY\\033[38;2;1;2;3mZ\\033[0m\\n'")], [run("XYZ")]]);
    expect(all([`${ESC}[32mA${ESC}[38;5;196mX${ESC}[48;5;20mY${ESC}[38;2;1;2;3mZ${ESC}[0mB`]).current).toEqual([run("AXYZ", 2), run("B")]);
    // What follows the skipped arguments in the same sequence still applies.
    expect(all([`${ESC}[38;5;196;1mX`]).current).toEqual([run("X", null, true)]);
    expect(all([`${ESC}[1;38;2;1;2;3;31mX`]).current).toEqual([run("X", 1, true)]);
    expect(all([`${ESC}[48;5;20;32mX`]).current).toEqual([run("X", 2)]);
    expect(all([`${ESC}[48;2;9;9;9;1mX`]).current).toEqual([run("X", null, true)]);
    // 38 or 48 with a mode we do not know leaves the rest alone.
    expect(all([`${ESC}[38;9;31mX`]).current).toEqual([run("X", 1)]);
  });

  it("7. the BusyBox long echo with CR CR LF keeps every character", () => {
    const s = all([ALP_PROMPT, ALP_LONG, ALP_PROMPT]);
    expect(s.lines.map(lineText)).toEqual([`web.shop-app:/tmp$ echo ${AB.slice(0, 38)}`, AB.slice(38), AB]);
    expect(lineText(s.lines[0]!).slice("web.shop-app:/tmp$ echo ".length) + lineText(s.lines[1]!)).toBe(AB);
  });

  it("8. a line of 1000 characters wrapped in thousands of colour codes is cut at 1000 characters shown", () => {
    const coded = (n: number) => Array.from({ length: n }, (_, i) => `${ESC}[3${String(i % 8)}m${ESC}[1m${i % 10 === 0 ? "y" : "x"}${ESC}[0m`).join("");
    const s = all([`${coded(TERMINAL_LINE_MAX + 1)}\r\n`]);
    expect(s.lines).toHaveLength(2);
    expect(lineText(s.lines[0]!)).toHaveLength(TERMINAL_LINE_MAX);
    expect(lineText(s.lines[1]!)).toHaveLength(1);
    // Cut into reads of 7 bytes, the sequences split anywhere: the same.
    const text = `${coded(TERMINAL_LINE_MAX + 1)}\r\n`;
    const chunks = Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => text.slice(i * 7, (i + 1) * 7));
    expect(all(chunks).lines).toEqual(s.lines);
    // Lines are counted the same way: 2005 coloured lines keep the last 2000.
    const many = all([Array.from({ length: TERMINAL_LINES_KEPT + 5 }, (_, i) => `${ESC}[31m${String(i)}${ESC}[0m\r\n`).join("")]);
    expect(many.lines).toHaveLength(TERMINAL_LINES_KEPT);
    expect(many.base).toBe(5);
    expect(many.dropped).toBe(true);
    expect(many.lines[0]).toEqual([run("5", 1)]);
  });

  it("8b. the worst case, a style change on every character, is cut at the limit of characters and of runs, and keeps every character", () => {
    const text = Array.from({ length: TERMINAL_LINE_MAX + 50 }, (_, i) => `${ESC}[3${i % 2 === 0 ? "1" : "2"}m${String(i % 10)}`).join("");
    const s = all([text]);
    expect(s.lines).toHaveLength(1);
    expect(lineText(s.lines[0]!)).toHaveLength(TERMINAL_LINE_MAX);
    expect(s.lines[0]).toHaveLength(TERMINAL_RUNS_MAX);
    expect(lineText(s.current)).toHaveLength(50);
    expect(s.current).toHaveLength(50);
  });

  it("8c. past the limit of runs a line makes no new run: its next characters join the last one, in its style", () => {
    expect(TERMINAL_RUNS_MAX).toBe(64);
    // Each character in its own style: colour 1 for the even ones and 2 for the odd ones.
    const chars = Array.from({ length: 200 }, (_, i) => String.fromCharCode(97 + (i % 26)));
    const alternating = chars.map((c, i) => `${ESC}[3${i % 2 === 0 ? "1" : "2"}m${c}`).join("");
    const s = all([`${alternating}\r\n`]);
    const runs = s.lines[0]!;
    expect(runs).toHaveLength(TERMINAL_RUNS_MAX);
    expect(lineText(runs)).toBe(chars.join(""));
    // The first 63 runs are single characters in their own colour; the 64th (odd, colour 2) holds the other 137.
    expect(runs.slice(0, 63).map((r) => [r.text, r.fg])).toEqual(chars.slice(0, 63).map((c, i) => [c, i % 2 === 0 ? 1 : 2]));
    expect(runs[63]).toEqual(run(chars.slice(63).join(""), 2));
    // Exactly at the limit: nothing is merged.
    const exact = all([chars.slice(0, TERMINAL_RUNS_MAX).map((c, i) => `${ESC}[3${i % 2 === 0 ? "1" : "2"}m${c}`).join("")]);
    expect(exact.current).toHaveLength(TERMINAL_RUNS_MAX);
    expect(exact.current.every((r) => r.text.length === 1)).toBe(true);
    // The line in progress keeps the limit across reads (it is rebuilt from its runs at each one), in reads of 5 bytes too.
    const chunks = Array.from({ length: Math.ceil(alternating.length / 5) }, (_, i) => alternating.slice(i * 5, (i + 1) * 5));
    const piecemeal = all(chunks);
    expect(piecemeal.current).toEqual(all([alternating]).current);
    expect(piecemeal.current).toHaveLength(TERMINAL_RUNS_MAX);
    expect(lineText(piecemeal.current)).toBe(chars.join(""));
    // A new style after the limit is no new run either, and a reset at the end of the line starts the next one plain.
    const after = all([`${alternating}${ESC}[1;34mZ${ESC}[0m\r\nok`]);
    expect(after.lines[0]).toHaveLength(TERMINAL_RUNS_MAX);
    expect(lineText(after.lines[0]!)).toBe(`${chars.join("")}Z`);
    expect(after.current).toEqual([run("ok")]);
  });

  it("9. direction characters inside a coloured run are removed and the run stays whole", () => {
    expect(all([`${ESC}[31ma‮b⁦c‏d${ESC}[0m`]).current).toEqual([run("abcd", 1)]);
    expect(all([`${ESC}[31ma‮`, `⁦b${ESC}[0m`]).current).toEqual([run("ab", 1)]);
  });
});

describe("terminal text: how a sequence is read", () => {
  it("reset, bold, dim, 22, the normal and bright colours and 39", () => {
    expect(all([`${ESC}[1mA${ESC}[2mB${ESC}[22mC${ESC}[31mD${ESC}[39mE${ESC}[0mF`]).current).toEqual([
      run("A", null, true),
      run("B", null, true, true),
      run("C"),
      run("D", 1),
      run("EF"),
    ]);
    for (let n = 0; n < 8; n++) {
      expect(all([`${ESC}[${String(30 + n)}mx`]).current, `3${String(n)}`).toEqual([run("x", n)]);
      expect(all([`${ESC}[${String(90 + n)}mx`]).current, `9${String(n)}`).toEqual([run("x", 8 + n)]);
    }
    expect(all([`${ESC}[1;31mA${ESC}[mB`]).current).toEqual([run("A", 1, true), run("B")]);
    expect(all([`${ESC}[1;31mA${ESC}[0;32mB`]).current).toEqual([run("A", 1, true), run("B", 2)]);
  });

  it("reads each parameter as a number: 01 is 1, an empty one is 0", () => {
    expect(all([`${ESC}[01;031mx`]).current).toEqual([run("x", 1, true)]);
    expect(all([`${ESC}[1;;31mx`]).current).toEqual([run("x", 1)]);
    expect(all([`${ESC}[1;mx`]).current).toEqual([run("x")]);
    expect(all([`${ESC}[;1mx`]).current).toEqual([run("x", null, true)]);
  });

  it("ignores backgrounds, underline, reverse and every other number, and keeps what was set", () => {
    expect(all([`${ESC}[31mA${ESC}[41mB${ESC}[49mC${ESC}[101mD${ESC}[4;7;9;53mE`]).current).toEqual([run("ABCDE", 1)]);
    expect(all([`${ESC}[1;5;31;47mx`]).current).toEqual([run("x", 1, true)]);
    expect(all([`${ESC}[99999999999999999999999mx`]).current).toEqual([run("x")]);
  });

  it("a parameter with a colon makes the whole sequence ignored, and so does any other shape", () => {
    expect(all([`${ESC}[1;38:5:196;31mX`]).current).toEqual([run("X")]);
    expect(all([`${ESC}[4:3mX`]).current).toEqual([run("X")]);
    expect(all([`${ESC}[?1mX`]).current).toEqual([run("X")]);
    expect(all([`${ESC}[1 mX`]).current).toEqual([run("X")]);
    expect(all([`${ESC}[1;31:mX`]).current).toEqual([run("X")]);
    expect(all([`${ESC}[1;31\x01mX`]).current).toEqual([run("mX")]);
  });

  it("the C1 form, other finals and a lone ESC are removed and change no style", () => {
    expect(all([`\u009b31mred`]).current).toEqual([run("red")]);
    expect(all([`${ESC}[31;1HA${ESC}[1;31rB${ESC}[31KC${ESC}[1;31fD`]).current).toEqual([run("ABCD")]);
    expect(all([`${ESC}[31mA${ESC}mB${ESC}7C${ESC}8D`]).current).toEqual([run("ABCD", 1)]);
  });

  it("the style carries across reads and lines until it is reset", () => {
    const s = all([`${ESC}[1;32mone\r\n`, "two\r\n", `${ESC}[0mthree`]);
    expect(s.lines).toEqual([[run("one", 2, true)], [run("two", 2, true)]]);
    expect(s.current).toEqual([run("three")]);
    expect(s.style).toEqual({ fg: null, bold: false, dim: false });
    expect(all([`${ESC}[34m`]).style).toEqual({ fg: 4, bold: false, dim: false });
    expect(all([`${ESC}[34m`, "x\r\ny"]).lines).toEqual([[run("x", 4)]]);
  });

  it("a sequence cut at any byte by the end of a read gives the same text", () => {
    const whole = [DEB_PROMPT, DEB_LS, DEB_GREP, DEB_256, ALP_PROMPT, ALP_LS, ALP_LONG, ALP_PROMPT].join("");
    const one = all([whole]);
    for (let i = 0; i <= whole.length; i++) {
      const two = all([whole.slice(0, i), whole.slice(i)]);
      expect(two, `cut at ${String(i)}`).toEqual(one);
    }
  });

  it("a carriage return and a backspace overwrite in the style of what is written", () => {
    expect(all([`abc\r${ESC}[31mX`]).current).toEqual([run("X", 1), run("bc")]);
    expect(all([`abc\b\b${ESC}[1mX`]).current).toEqual([run("a"), run("X", null, true), run("c")]);
    expect(all([`${ESC}[32mabc\r${ESC}[0mX`]).current).toEqual([run("X"), run("bc", 2)]);
    expect(all([`${ESC}[32mab\tc`]).current).toEqual([run("ab", 2), run("      "), run("c", 2)]);
  });

  it("adjacent runs of a line never share a style", () => {
    const s = all([`${ESC}[31ma${ESC}[31mb${ESC}[0m${ESC}[0mc${ESC}[1m${ESC}[22md`]);
    expect(s.current).toEqual([run("ab", 1), run("cd")]);
  });

  it("is pure: the state passed in is not changed and a read that adds nothing returns it", () => {
    const s = all([`${ESC}[1;31mone\r\ntw`]);
    const copy = structuredClone(s);
    feed(s, `o${ESC}[0m\r\nthree${ESC}[`);
    expect(s).toEqual(copy);
    expect(feed(s, "")).toBe(s);
  });

  it("keeps markup as text, in a style too", () => {
    expect(all([`${ESC}[31m<script>alert(1)</script>${ESC}[0m\r\n`]).lines).toEqual([[run("<script>alert(1)</script>", 1)]]);
  });
});
