import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  APP_STACK_KEY_PATTERN,
  APP_STACK_SECRET_CONTENT_MAX_CHARS,
  APP_STACK_SECRET_DIR,
  APP_STACK_SECRET_MIN_LENGTH,
  appStackDisplayText,
  appStackDisplayValue,
  appStackSecretFilePath,
} from "@hosting-panel/contracts";
import type { ServiceLogLine } from "@hosting-panel/executor-contracts";
import { purgeServiceSecrets, writeServiceSecrets } from "../docker-engine-adapter.js";
import { ExecutorCodedError } from "../traefik-config.js";
import { APP_STACK_SECRET_BIND_PATTERN, decodeAppStackSecretEnvLabel } from "./container-payload.js";
import { APP_STACK_LABELS, appStackSecretDirKey } from "./names.js";

export const APP_STACK_LOG_MASK = "[REDACTED]";
/** The panel refuses a new secret value shorter than this, so every value it masks is at least this long. */
export const APP_STACK_LOG_MASK_MIN_LENGTH = APP_STACK_SECRET_MIN_LENGTH;

/** Non-additive: files of keys the component no longer mounts are zero-overwritten and unlinked; a root-owned dir is set aside. */
export async function writeAppStackComponentSecrets(
  secretsRootDir: string,
  stackId: string,
  componentKey: string,
  contents: Readonly<Record<string, string>>,
): Promise<void> {
  await writeServiceSecrets(secretsRootDir, appStackSecretDirKey(stackId, componentKey), contents);
}

export async function purgeAppStackComponentSecrets(secretsRootDir: string, stackId: string, componentKey: string): Promise<void> {
  await purgeServiceSecrets(secretsRootDir, appStackSecretDirKey(stackId, componentKey));
}

/** Every dir app_<stackId>__<componentKey> under the root; other stacks' and site dirs stay. */
export async function purgeAppStackSecrets(secretsRootDir: string, stackId: string): Promise<void> {
  const prefix = `app_${stackId}__`;
  let names: string[];
  try {
    names = await readdir(secretsRootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    const componentKey = name.slice(prefix.length);
    if (name.startsWith(prefix) && APP_STACK_KEY_PATTERN.test(componentKey)) {
      await purgeAppStackComponentSecrets(secretsRootDir, stackId, componentKey);
    }
  }
}

/** The component's secret folder, resolved the way `assertAppStackPayloadHardening` resolves it for the binds. */
function appStackComponentSecretDir(secretsRootDir: string, stackId: string, componentKey: string): string {
  return path.join(path.resolve(secretsRootDir), appStackSecretDirKey(stackId, componentKey));
}

/** Whether a bind to this target gives the container something under `/run/secrets`: that folder, a path under it, or a
 *  folder holding it (`/run`, `/`), however the target is spelled. */
function holdsAppStackSecretDir(target: string): boolean {
  const seen = path.posix.normalize(`${target}/`); // one trailing slash: "/run/secrets/k/", "/run/", "/"
  const dir = `${APP_STACK_SECRET_DIR}/`;
  return seen.startsWith(dir) || dir.startsWith(seen);
}

/** The names of the secret files a container was given, from the `HostConfig` of its inspect. A secret file is known by
 *  where the container sees it, not by where it comes from: every bind whose target holds `/run/secrets` (see
 *  `holdsAppStackSecretDir`) must be exactly the bind the executor makes, `<component folder>/<key>:/run/secrets/<key>:ro`
 *  (the folder derived here), and gives the name <key>. A bind to any other target is not a secret file: it does not
 *  count. No path taken from a bind is ever opened. Binds null or absent is a container created with none (Docker's
 *  answer then). null when the binds cannot tell, or tell of a file the executor cannot name: no HostConfig, Binds not
 *  a list, an entry that is not a `source:target[:mode]` bind, or a bind to `/run/secrets` that is not the executor's
 *  own (from another folder, such as an earlier secrets root, the folder itself, a nested path, writable, the target
 *  spelled otherwise). */
export function appStackContainerSecretFileNames(secretsRootDir: string, stackId: string, componentKey: string, hostConfig: unknown): string[] | null {
  if (typeof hostConfig !== "object" || hostConfig === null) return null;
  const binds: unknown = (hostConfig as { readonly Binds?: unknown }).Binds ?? [];
  if (!Array.isArray(binds)) return null;
  const dir = appStackComponentSecretDir(secretsRootDir, stackId, componentKey);
  const names: string[] = [];
  for (const bind of binds as unknown[]) {
    if (typeof bind !== "string") return null;
    // Docker splits a bind at every colon, so neither its source nor its target holds one.
    const parts = bind.split(":");
    const [source = "", target = ""] = parts;
    if (parts.length < 2 || parts.length > 3 || source === "" || target === "") return null;
    if (!holdsAppStackSecretDir(target)) continue;
    const name = APP_STACK_SECRET_BIND_PATTERN.exec(bind)?.[1];
    if (name === undefined || bind !== `${path.join(dir, name)}:${appStackSecretFilePath(name)}:ro`) return null;
    names.push(name);
  }
  return names;
}

/** Contents of the regular files of the component's secret folder, which also holds the values of its environment
 *  secrets. null when one of `expected` (the secret files its container was given) is not in the folder as a regular
 *  file (a host reboot empties the tmpfs, and Docker then recreates a missing bind source as a directory), when the
 *  folder cannot be read while a file is expected, or when a file cannot be read. With no file expected, a folder
 *  that cannot be read gives [] (a component without secrets has none). */
export async function readAppStackComponentSecretFiles(
  secretsRootDir: string,
  stackId: string,
  componentKey: string,
  expected: readonly string[],
): Promise<string[] | null> {
  const dir = appStackComponentSecretDir(secretsRootDir, stackId, componentKey);
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return expected.length === 0 ? [] : null;
  }
  if (expected.some((name) => !names.includes(name))) return null;
  try {
    const values: string[] = [];
    for (const name of names) values.push((await readFile(path.join(dir, name), "utf8")).slice(0, APP_STACK_SECRET_CONTENT_MAX_CHARS));
    return values;
  } catch {
    return null;
  }
}

/** What a reader of a component's output needs from its inspected container. */
export interface AppStackInspectedContainer {
  readonly labels: Readonly<Record<string, string>> | null | undefined;
  readonly env: readonly string[] | null | undefined;
  /** The `HostConfig` of the inspect, as it came. */
  readonly hostConfig: unknown;
}

/** The values a reader of a component's output masks, from its inspected container alone: every secret file it was
 *  given must be bound from the component's folder and be a regular file there (see `appStackContainerSecretFileNames`),
 *  else, like any value that cannot be established, it throws "cannot be masked" before a line is read. A container with
 *  no secret bind needs no folder. */
export async function appStackContainerMaskValues(
  secretsRootDir: string,
  ref: { readonly stackId: string; readonly componentKey: string },
  container: AppStackInspectedContainer,
): Promise<string[]> {
  const expected = appStackContainerSecretFileNames(secretsRootDir, ref.stackId, ref.componentKey, container.hostConfig);
  const files = expected === null ? null : await readAppStackComponentSecretFiles(secretsRootDir, ref.stackId, ref.componentKey, expected);
  return appStackLogMaskValues(ref.componentKey, container, files);
}

/** The secrets inside one environment value, by its pieces (template text, null = a secret): null when the value does
 *  not hold that text, "ambiguous" when the text could split it more than one way (two secrets side by side, or the
 *  text between two secrets also inside one of them). */
function splitAppStackSecretValue(value: string, pieces: readonly (string | null)[]): string[] | "ambiguous" | null {
  const first = pieces[0];
  const last = pieces.at(-1);
  const prefix = typeof first === "string" ? first : "";
  const suffix = typeof last === "string" ? last : "";
  if (prefix.length + suffix.length > value.length || !value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  const inner = pieces.slice(prefix === "" ? 0 : 1, suffix === "" ? pieces.length : -1);
  const separators = inner.filter((piece): piece is string => piece !== null);
  if (inner.length !== 2 * separators.length + 1) return "ambiguous";
  const begin = prefix.length;
  const end = value.length - suffix.length;
  // Each separator at its first place, then at its last: the split is the value's only one when both agree.
  const earliest: number[] = [];
  for (let i = 0, cursor = begin; i < separators.length; i++) {
    const separator = separators[i] ?? "";
    const at = value.indexOf(separator, cursor);
    if (at === -1 || at + separator.length > end) return null;
    earliest.push(at);
    cursor = at + separator.length;
  }
  const latest: number[] = [];
  for (let i = separators.length - 1, cursor = end; i >= 0; i--) {
    const separator = separators[i] ?? "";
    const at = value.lastIndexOf(separator, cursor - separator.length);
    if (at < begin) return null;
    latest.unshift(at);
    cursor = at;
  }
  if (earliest.some((at, i) => at !== latest[i])) return "ambiguous";
  const starts = [begin, ...earliest.map((at, i) => at + (separators[i] ?? "").length)];
  const ends = [...earliest, end];
  return starts.map((start, i) => value.slice(start, ends[i]));
}

/** The values the log reader masks: the component's secret files (`fileValues`, null when they cannot be established:
 *  see `readAppStackComponentSecretFiles`) and the environment secrets its container holds, which its label names and
 *  its own Config.Env gives, so they outlive the tmpfs (a reboot). Throws, before any log is read, when they cannot be
 *  established: no file values, a label that is not the executor's, a name that is not once in the environment, a
 *  value without the label's text, a value only the files can split and no file, or a value too short to mask (stored
 *  before the panel's minimum). */
export function appStackLogMaskValues(
  componentKey: string,
  container: { readonly labels: Readonly<Record<string, string>> | null | undefined; readonly env: readonly string[] | null | undefined },
  fileValues: readonly string[] | null,
): string[] {
  const unmaskable = () => new ExecutorCodedError(`The logs of component ${componentKey} cannot be masked`, "DOCKER_ENGINE_UNAVAILABLE");
  if (fileValues === null) throw unmaskable();
  const values = [...fileValues];
  const label = container.labels?.[APP_STACK_LABELS.secretEnvironment];
  if (label !== undefined) {
    const entries = decodeAppStackSecretEnvLabel(label);
    const env = container.env;
    if (entries === null || !Array.isArray(env)) throw unmaskable();
    for (const { name, pieces } of entries) {
      const found = env.filter((entry) => typeof entry === "string" && entry.startsWith(`${name}=`));
      if (found.length !== 1) throw unmaskable();
      const parts = splitAppStackSecretValue((found[0] ?? "").slice(name.length + 1), pieces);
      if (parts === null || (parts === "ambiguous" && fileValues.length === 0)) throw unmaskable();
      if (parts !== "ambiguous") values.push(...parts);
    }
  }
  // maskAppStackLogLines skips a shorter value, which the lines would then show as it is: a line is cleaned first, so the
  // cleaned form of a value counts too.
  if (values.some((value) => appStackDisplayValue(value).length < APP_STACK_LOG_MASK_MIN_LENGTH)) throw unmaskable();
  return values;
}

/** Aho-Corasick automaton: an edge is next.get(charCode).get(node); node 0 is the root. */
interface Automaton {
  readonly next: Map<number, Map<number, number>>;
  readonly fail: number[];
  readonly depth: number[];
  /** Length of the longest needle that ends the node's string, 0 for none. */
  readonly found: number[];
}

function step(automaton: Automaton, from: number, code: number): number {
  const children = automaton.next.get(code);
  if (children === undefined) return 0;
  for (let node = from; ; node = automaton.fail[node] ?? 0) {
    const child = children.get(node);
    if (child !== undefined) return child;
    if (node === 0) return 0;
  }
}

function buildAutomaton(needles: readonly string[]): Automaton {
  const automaton: Automaton = { next: new Map(), fail: [0], depth: [0], found: [0] };
  const { next, fail, depth, found } = automaton;
  const levels: [number, number, number][][] = [];
  for (const needle of needles) {
    let node = 0;
    for (let i = 0; i < needle.length; i++) {
      const code = needle.charCodeAt(i);
      let children = next.get(code);
      if (children === undefined) next.set(code, (children = new Map()));
      let child = children.get(node);
      if (child === undefined) {
        child = depth.length;
        children.set(node, child);
        (levels[i] ??= []).push([child, node, code]);
        fail.push(0);
        depth.push(i + 1);
        found.push(0);
      }
      node = child;
    }
    found[node] = needle.length;
  }
  for (const [node, parent, code] of levels.slice(1).flat()) {
    const suffix = step(automaton, fail[parent] ?? 0, code);
    fail[node] = suffix;
    if (found[node] === 0) found[node] = found[suffix] ?? 0;
  }
  return automaton;
}

/** A value as written, and as a URL (percent-encoded) or a form (a space as +) writes it, when that differs. */
function appStackLogValueForms(value: string): string[] {
  let encoded: string;
  try {
    encoded = encodeURIComponent(value);
  } catch {
    // An unpaired surrogate cannot be percent-encoded, so no URL carries the value encoded.
    return [value];
  }
  return [value, encoded, encoded.replace(/%20/g, "+")];
}

/** A trie over texts: an edge is child.get(node * 65536 + charCode); node 0 is the root. */
interface Trie {
  readonly child: Map<number, number>;
  /** The text that ends at the node, -1 for none. */
  readonly text: number[];
}

function buildTrie(texts: readonly string[], reversed: boolean): Trie {
  const trie: Trie = { child: new Map(), text: [-1] };
  texts.forEach((text, id) => {
    if (text === "") return;
    let node = 0;
    for (let i = 0; i < text.length; i++) {
      const key = node * 65536 + text.charCodeAt(reversed ? text.length - 1 - i : i);
      let child = trie.child.get(key);
      if (child === undefined) {
        child = trie.text.length;
        trie.text.push(-1);
        trie.child.set(key, child);
      }
      node = child;
    }
    trie.text[node] = id;
  });
  return trie;
}

/** The lines of the multi-line values, one entry for each text: where a line may come in a value (from its start or,
 *  reversed, from its end), which line may follow it and, for each such pair, the longest line break between them. */
interface ValueLines {
  readonly forward: Trie;
  readonly backward: Trie;
  readonly next: Map<number, Map<number, number>>;
  readonly previous: Map<number, Map<number, number>>;
  /** The empty line, -1 when no value has one. */
  readonly empty: number;
  readonly longest: number;
}

function buildValueLines(values: readonly string[]): ValueLines | null {
  const ids = new Map<string, number>();
  const texts: string[] = [];
  const next = new Map<number, Map<number, number>>();
  const previous = new Map<number, Map<number, number>>();
  const idOf = (text: string): number => {
    let id = ids.get(text);
    if (id === undefined) {
      id = texts.length;
      ids.set(text, id);
      texts.push(text);
    }
    return id;
  };
  const join = (edges: Map<number, Map<number, number>>, from: number, to: number, lineBreak: number): void => {
    let towards = edges.get(from);
    if (towards === undefined) edges.set(from, (towards = new Map()));
    towards.set(to, Math.max(towards.get(to) ?? 0, lineBreak));
  };
  // A log line is cleaned, so only the cleaned form of a value can be printed; the line breaks stay in it and count.
  for (const value of new Set(values.map(appStackDisplayValue))) {
    const parts = value.split(/(\r?\n)/);
    for (let i = 0; i + 2 < parts.length; i += 2) {
      const from = idOf(parts[i] ?? "");
      const to = idOf(parts[i + 2] ?? "");
      join(next, from, to, (parts[i + 1] ?? "").length);
      join(previous, to, from, (parts[i + 1] ?? "").length);
    }
  }
  if (texts.length === 0) return null;
  return {
    forward: buildTrie(texts, false),
    backward: buildTrie(texts, true),
    next,
    previous,
    empty: ids.get("") ?? -1,
    longest: texts.reduce((max, text) => Math.max(max, text.length), 0),
  };
}

const LINE_END = 0;
const LINE_START = 1;
const WHOLE_LINE = 2;

/** The spans, by index of line, that a multi-line value puts in a read as one line of it after the other: in the
 *  consecutive lines of one stream, a line of the value that ends a log line, one that is a log line, or one that starts
 *  a log line, each followed by the log line that has the value's next line there. Such a run of lines is a span when its
 *  text, the line breaks of the value included, is `min` characters or more, however short each of its lines is; the
 *  lines of different values that are the same text count as one, so a text that is a line of a value may also be
 *  masked after another value's line. One pass over the lines in each direction. */
function valueLineRuns(lines: readonly ServiceLogLine[], sources: readonly string[], value: ValueLines, min: number): Map<number, [number, number][]> {
  const spans = new Map<number, [number, number][]>();
  const streams = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const stream = streams.get(line.stream);
    if (stream === undefined) streams.set(line.stream, [index]);
    else stream.push(index);
  });
  for (const stream of streams.values()) {
    // A node is a log line's end, its start or all of it, that is a line of a value; rows[t] is the first node of the
    // t-th line of the stream.
    const kind: number[] = [];
    const text: number[] = [];
    const from: number[] = [];
    const to: number[] = [];
    const rows: number[] = [];
    const add = (nodeKind: number, id: number, start: number, end: number): void => {
      kind.push(nodeKind);
      text.push(id);
      from.push(start);
      to.push(end);
    };
    for (const index of stream) {
      rows.push(kind.length);
      const source = sources[index] ?? "";
      if (source === "") {
        if (value.empty >= 0) add(WHOLE_LINE, value.empty, 0, 0);
        continue;
      }
      // The empty line of a value is the nothing at the start of a log line, after the break that ended the line before,
      // and the nothing at its end, before its own break. It has no size, so it is never masked: it joins the run to the
      // line that comes before it or after it.
      if (value.empty >= 0) {
        add(LINE_START, value.empty, 0, 0);
        add(LINE_END, value.empty, source.length, source.length);
      }
      let node = 0;
      for (let i = 0; i < Math.min(source.length, value.longest); i++) {
        const child = value.forward.child.get(node * 65536 + source.charCodeAt(i));
        if (child === undefined) break;
        node = child;
        const id = value.forward.text[node] ?? -1;
        if (id >= 0) add(i + 1 === source.length ? WHOLE_LINE : LINE_START, id, 0, i + 1);
      }
      node = 0;
      for (let i = source.length - 1; i > 0 && source.length - i <= value.longest; i--) {
        const child = value.backward.child.get(node * 65536 + source.charCodeAt(i));
        if (child === undefined) break;
        node = child;
        const id = value.backward.text[node] ?? -1;
        if (id >= 0) add(LINE_END, id, i, source.length);
      }
    }
    rows.push(kind.length);
    // A link joins what ends a log line to what starts the next one when the value has the second line after the first.
    const linkFrom: number[] = [];
    const linkTo: number[] = [];
    const linkBreak: number[] = [];
    for (let t = 0; t + 1 < stream.length; t++) {
      const [first = 0, middle = 0, last = 0] = [rows[t], rows[t + 1], rows[t + 2]];
      const leaving: number[] = [];
      const arriving: number[] = [];
      let leavingCost = 0;
      let arrivingCost = 0;
      for (let n = first; n < middle; n++) {
        if (kind[n] === LINE_START) continue;
        leaving.push(n);
        leavingCost += value.next.get(text[n] ?? 0)?.size ?? 0;
      }
      for (let n = middle; n < last; n++) {
        if (kind[n] === LINE_END) continue;
        arriving.push(n);
        arrivingCost += value.previous.get(text[n] ?? 0)?.size ?? 0;
      }
      if (leavingCost === 0 || arrivingCost === 0) continue;
      const byText = (nodes: readonly number[]) => new Map(nodes.map((n) => [text[n] ?? 0, n] as const));
      const link = (a: number | undefined, b: number | undefined, lineBreak: number | undefined): void => {
        if (a === undefined || b === undefined || lineBreak === undefined) return;
        linkFrom.push(a);
        linkTo.push(b);
        linkBreak.push(lineBreak);
      };
      // The pairs are found the cheapest of three ways: from the leaving nodes, over the lines that may follow the text of
      // each (`fromLeaving`); from the arriving nodes, over the lines that may precede the text of each (`fromArriving`);
      // or by asking, for each leaving node and each arriving node, whether the value puts the second line after the
      // first (`direct`). So a pair of log lines costs at most (its leaving nodes) x (its arriving nodes), however many
      // lines may follow or precede a text. A log line has at most one leaving node for each length of a text that ends
      // it and one arriving node for each length of a text that starts it, so at most min(its length, the longest line
      // of a value) of each, and the empty text one more; and the texts that start one log line have different lengths,
      // so the values of S characters in all give at most sqrt(2S) + 1 of them. The cost of a read is then at most
      // sqrt(2S) + 1 times the nodes of its lines (a factor of the values, not of the read). The links of one pair may
      // come in any order: they join two different log
      // lines, and the passes below need only the links of a pair to come before those of the next one.
      const fromLeaving = leavingCost + arriving.length;
      const fromArriving = arrivingCost + leaving.length;
      const direct = leaving.length * arriving.length;
      if (fromLeaving <= fromArriving && fromLeaving <= direct) {
        const found = byText(arriving);
        for (const n of leaving) for (const [id, lineBreak] of value.next.get(text[n] ?? 0) ?? []) link(n, found.get(id), lineBreak);
      } else if (fromArriving <= direct) {
        const found = byText(leaving);
        for (const n of arriving) for (const [id, lineBreak] of value.previous.get(text[n] ?? 0) ?? []) link(found.get(id), n, lineBreak);
      } else {
        for (const a of leaving) {
          const following = value.next.get(text[a] ?? 0);
          if (following !== undefined) for (const b of arriving) link(a, b, following.get(text[b] ?? 0));
        }
      }
    }
    // The longest run that ends at a node and the longest that starts at it, found over the links in their order.
    const size = from.map((start, n) => (to[n] ?? 0) - start);
    const before = [...size];
    const after = [...size];
    for (let l = 0; l < linkFrom.length; l++) {
      const [a = 0, b = 0] = [linkFrom[l], linkTo[l]];
      before[b] = Math.max(before[b] ?? 0, (before[a] ?? 0) + (linkBreak[l] ?? 0) + (size[b] ?? 0));
    }
    for (let l = linkFrom.length - 1; l >= 0; l--) {
      const [a = 0, b = 0] = [linkFrom[l], linkTo[l]];
      after[a] = Math.max(after[a] ?? 0, (after[b] ?? 0) + (linkBreak[l] ?? 0) + (size[a] ?? 0));
    }
    for (let t = 0; t < stream.length; t++) {
      for (let n = rows[t] ?? 0; n < (rows[t + 1] ?? 0); n++) {
        const run = (before[n] ?? 0) + (after[n] ?? 0) - (size[n] ?? 0);
        // A node no link reaches is no run: a line of 6 characters or more is masked by its own match.
        if (size[n] === 0 || run < min || run === size[n]) continue;
        const index = stream[t] ?? 0;
        const found = spans.get(index);
        if (found === undefined) spans.set(index, [[from[n] ?? 0, to[n] ?? 0]]);
        else found.push([from[n] ?? 0, to[n] ?? 0]);
      }
    }
  }
  return spans;
}

/** Each line is cleaned first (`appStackDisplayText`: no control character, no direction character), so a hidden
 *  character put inside a value does not keep it from matching and is not taken out after the mask; a value is matched
 *  as written and as a cleaned line shows it. Every match of each value (and of each line of a multi-line value, and of
 *  its percent-encoded forms) of length >= 6 becomes "[REDACTED]", and so does a line end of >= 6 characters that
 *  starts a value or a line start that ends one (a value whose other part is in a frame the read did not return);
 *  overlapping matches are merged first, so a longer form and the value inside it become one mask and no part of either
 *  stays visible. A line of a multi-line value shorter than that is masked only where the value puts it, in a run of
 *  its lines in consecutive lines of one stream that holds >= 6 characters (`valueLineRuns`); a short line shown alone
 *  stays visible. Pure; one pass over each line in each direction, and one over the lines of each stream, whatever the
 *  values. */
export function maskAppStackLogLines(lines: readonly ServiceLogLine[], values: readonly string[]): ServiceLogLine[] {
  const min = APP_STACK_LOG_MASK_MIN_LENGTH;
  const sources = lines.map((line) => appStackDisplayText(line.text));
  const valueLines = buildValueLines(values);
  const runs = valueLines === null ? new Map<number, [number, number][]>() : valueLineRuns(lines, sources, valueLines, min);
  const needles = [
    ...new Set(
      values
        .flatMap((value) => [value, appStackDisplayValue(value)])
        .flatMap(appStackLogValueForms)
        .flatMap((value) => [value, ...value.split(/\r?\n/)]),
    ),
  ].filter((needle) => needle.length >= min);
  const forward = buildAutomaton(needles);
  const backward = buildAutomaton(needles.map((needle) => needle.split("").reverse().join("")));
  const longest = needles.reduce((max, needle) => Math.max(max, needle.length), 0);
  return lines.map((line, index) => {
    const source = sources[index] ?? "";
    const matches: [number, number][] = [...(runs.get(index) ?? [])];
    let node = 0;
    for (let i = 0; i < source.length; i++) {
      node = step(forward, node, source.charCodeAt(i));
      const length = forward.found[node] ?? 0;
      if (length > 0) matches.push([i + 1 - length, i + 1]);
    }
    const tail = forward.depth[node] ?? 0;
    if (tail >= min) matches.push([source.length - tail, source.length]);
    node = 0;
    for (let i = Math.min(source.length, longest) - 1; i >= 0; i--) node = step(backward, node, source.charCodeAt(i));
    const head = backward.depth[node] ?? 0;
    if (head >= min) matches.push([0, head]);
    const merged: [number, number][] = [];
    for (const [start, end] of matches.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    let text = "";
    let cursor = 0;
    for (const [start, end] of merged) {
      text += source.slice(cursor, start) + APP_STACK_LOG_MASK;
      cursor = end;
    }
    return { ...line, text: text + source.slice(cursor) };
  });
}
