import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APP_STACK_SECRET_MIN_LENGTH, SetAppStackSecretInputSchema, UpgradeAppStackInputSchema } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_STACK_LOG_MASK,
  APP_STACK_LOG_MASK_MIN_LENGTH,
  maskAppStackLogLines,
  purgeAppStackComponentSecrets,
  purgeAppStackSecrets,
  writeAppStackComponentSecrets,
} from "../src/app-stacks/index.js";
import { appStackLogMaskValues } from "../src/app-stacks/secrets.js";

const ID = "stk_0123456789abcdef";

async function chmodTree(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) await chmodTree(child);
    else await chmod(child, 0o600).catch(() => undefined);
  }
}

describe("stack secret files", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) await cleanupTasks.pop()?.();
  });

  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), "hp-app-secrets-"));
    cleanupTasks.push(async () => {
      await chmodTree(root);
      await rm(root, { recursive: true, force: true });
    });
    return root;
  }

  async function expectFiles(dir: string, expected: Record<string, string>): Promise<void> {
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await readdir(dir)).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, value] of Object.entries(expected)) {
      const st = await stat(path.join(dir, name));
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o444);
      expect(await readFile(path.join(dir, name), "utf8")).toBe(value);
    }
  }

  it("writes 0444 files in a 0700 directory named after the stack and component", async () => {
    const root = await tempRoot();
    await writeAppStackComponentSecrets(root, ID, "worker", { shared_key: "value-one-123", api_key: "value-two-456" });
    await expectFiles(path.join(root, `app_${ID}__worker`), { shared_key: "value-one-123", api_key: "value-two-456" });
  });

  it("removes the file of a key the component no longer mounts", async () => {
    const root = await tempRoot();
    const dir = path.join(root, `app_${ID}__worker`);
    await writeAppStackComponentSecrets(root, ID, "worker", { shared_key: "value-one-123", api_key: "value-two-456" });
    await writeAppStackComponentSecrets(root, ID, "worker", { shared_key: "value-three-789" });
    await expectFiles(dir, { shared_key: "value-three-789" });

    await writeAppStackComponentSecrets(root, ID, "worker", {});
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("replaces a folder that stands where a secret file should be", async () => {
    const root = await tempRoot();
    const dir = path.join(root, `app_${ID}__worker`);
    await mkdir(path.join(dir, "shared_key"), { recursive: true });

    await writeAppStackComponentSecrets(root, ID, "worker", { shared_key: "value-one-123" });

    await expectFiles(dir, { shared_key: "value-one-123" });
  });

  it("sets aside a component folder the executor does not own, then writes", async () => {
    const root = await tempRoot();
    const dir = path.join(root, `app_${ID}__worker`);
    await mkdir(path.join(dir, "shared_key"), { recursive: true });
    const oldDir = await open(dir, "r");
    cleanupTasks.push(() => oldDir.close());
    const before = (await oldDir.stat()).ino;
    const realUid = process.getuid?.() ?? 0;

    const spy = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
    try {
      await writeAppStackComponentSecrets(root, ID, "worker", { shared_key: "value-one-123" });
    } finally {
      spy.mockRestore();
    }

    expect((await stat(dir)).ino).not.toBe(before);
    await expectFiles(dir, { shared_key: "value-one-123" });
    expect((await readdir(root)).filter((name) => name.startsWith(".stale-"))).toEqual([]);
  });

  it("refuses a malformed stack id or key before touching the disk", async () => {
    const root = await tempRoot();
    await expect(writeAppStackComponentSecrets(root, "../x", "worker", { shared_key: "v" })).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    await expect(writeAppStackComponentSecrets(root, ID, "my_key", { shared_key: "v" })).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    expect(await readdir(root)).toEqual([]);
  });

  it("purges one component, or every component of this stack only", async () => {
    const root = await tempRoot();
    for (const [stackId, key] of [[ID, "web"], [ID, "worker"], [`${ID}_`, "web"], [`${ID}x`, "web"], ["stk_other", "web"]] as const) {
      await writeAppStackComponentSecrets(root, stackId, key, { shared_key: `value-${stackId}-${key}` });
    }
    const siteDir = path.join(root, "svc_prod_web");
    await mkdir(siteDir, { mode: 0o700 });
    await writeFile(path.join(siteDir, "DB_PASSWORD"), "site-value", { mode: 0o444 });

    await purgeAppStackComponentSecrets(root, ID, "web");
    expect((await readdir(root)).sort()).toEqual([`app_${ID}___web`, `app_${ID}__worker`, `app_${ID}x__web`, "app_stk_other__web", "svc_prod_web"]);

    await writeAppStackComponentSecrets(root, ID, "web", { shared_key: "again-value" });
    await purgeAppStackSecrets(root, ID);
    expect((await readdir(root)).sort()).toEqual([`app_${ID}___web`, `app_${ID}x__web`, "app_stk_other__web", "svc_prod_web"]);
    expect(await readFile(path.join(root, `app_${ID}___web`, "shared_key"), "utf8")).toBe(`value-${ID}_-web`);
    expect(await readFile(path.join(siteDir, "DB_PASSWORD"), "utf8")).toBe("site-value");
  });

  it("purging a missing root or component is a no-op", async () => {
    const root = await tempRoot();
    await purgeAppStackSecrets(path.join(root, "missing"), ID);
    await purgeAppStackComponentSecrets(root, ID, "web");
    expect(await readdir(root)).toEqual([]);
  });
});

describe("maskAppStackLogLines", () => {
  const line = (text: string) => ({ at: "2026-11-22T00:00:00Z", stream: "stdout" as const, text });

  it("masks values of six characters or more, longest first", () => {
    expect(APP_STACK_LOG_MASK).toBe("[REDACTED]");
    expect(APP_STACK_LOG_MASK_MIN_LENGTH).toBe(6);
    // The panel refuses a new value shorter than the log reader masks (BUG-43): the two numbers are one.
    expect(APP_STACK_LOG_MASK_MIN_LENGTH).toBe(APP_STACK_SECRET_MIN_LENGTH);
    const lines = [line("key=abcdefgh and abcdef twice abcdef"), line("short=short"), { at: null, stream: "stderr" as const, text: "none here" }];
    const masked = maskAppStackLogLines(lines, ["abcdef", "short", "abcdefgh"]);
    expect(masked).toEqual([
      line("key=[REDACTED] and [REDACTED] twice [REDACTED]"),
      line("short=short"),
      { at: null, stream: "stderr", text: "none here" },
    ]);
    expect(lines[0]?.text).toBe("key=abcdefgh and abcdef twice abcdef");
  });

  it("masks each line of six characters or more of a multi-line value, and its short last line only where the value puts it (#266)", () => {
    const pem = "-----BEGIN TEST KEY-----\r\nMIIBOgIBAAJBAKj34GkxFhD9\nend";
    const lines = [line("-----BEGIN TEST KEY-----"), line("key MIIBOgIBAAJBAKj34GkxFhD9 read"), line("end")];
    // The line before "end" carries text after the value's line, so "end" does not follow it: it stays.
    expect(maskAppStackLogLines(lines, [pem])).toEqual([line("[REDACTED]"), line("key [REDACTED] read"), line("end")]);
    // Printed in place, the value's three lines one after the other, "end" is masked with the rest.
    const inPlace = [line("-----BEGIN TEST KEY-----"), line("MIIBOgIBAAJBAKj34GkxFhD9"), line("end")];
    expect(maskAppStackLogLines(inPlace, [pem])).toEqual([line("[REDACTED]"), line("[REDACTED]"), line("[REDACTED]")]);
  });

  it("leaves no tail of two values that partly overlap", () => {
    expect(maskAppStackLogLines([line("a abcdefghijk b defghijk")], ["abcdefgh", "defghijk"])).toEqual([line("a [REDACTED] b [REDACTED]")]);
  });

  it("masks a line end that starts a value and a line start that ends one, from six characters", () => {
    const value = "Sup3rS3cretValue-0123456789abcdef";
    expect(
      maskAppStackLogLines([line(`url=redis://default:${value.slice(0, 18)}`), line(`${value.slice(18)}@cache`), line("ok Sup3r"), line("23456789 seen")], [value]),
    ).toEqual([line("url=redis://default:[REDACTED]"), line("[REDACTED]@cache"), line("ok Sup3r"), line("23456789 seen")]);
    expect(maskAppStackLogLines([line(`${value.slice(-6)} and ${value.slice(0, 6)}`)], [value])).toEqual([line("[REDACTED] and [REDACTED]")]);
  });

  it("masks the percent-encoded form of a value, and the form with + for a space, whole", () => {
    const value = "Pa ss&wd+42/x";
    const encoded = encodeURIComponent(value);
    expect(encoded).toBe("Pa%20ss%26wd%2B42%2Fx");
    const lines = [line(`q=${encoded}&a=1`), line(`f=${encoded.replace(/%20/g, "+")}`), line(`v=${value};`), line("Pa%20ss%26 is no value")];
    expect(maskAppStackLogLines(lines, [value])).toEqual([line("q=[REDACTED]&a=1"), line("f=[REDACTED]"), line("v=[REDACTED];"), line("Pa%20ss%26 is no value")]);
  });

  it("leaves a value that encoding does not change, or cannot encode, as before", () => {
    expect(maskAppStackLogLines([line("k=s3cret-value-42.")], ["s3cret-value-42"])).toEqual([line("k=[REDACTED].")]);
    expect(maskAppStackLogLines([line("k=abc\ud800defg.")], ["abc\ud800defg"])).toEqual([line("k=[REDACTED].")]);
  });

  it("returns the lines unchanged without values", () => {
    expect(maskAppStackLogLines([line("plain text")], [])).toEqual([line("plain text")]);
  });

  describe("cleaning (#229)", () => {
    const readable = "arabic مرحبا hebrew שלום accents èéü 👨\u200D👩\tcol";

    it("cleans each line first: a value printed with a direction or control character inside is still masked", () => {
      const value = "Sup3rS3cret-value";
      const lines = [
        line("key=Sup3rS3\u202Ecret-value ok"),
        line("key=Sup3r\u0007S3cret-value ok"),
        line("key=\u2066Sup3rS3cret-value\u2069 ok"),
        line("GET /evil\u202Etxt.exe 200\u0007 \u2066x\u2069\tend"),
        line(readable),
      ];
      expect(maskAppStackLogLines(lines, [value])).toEqual([
        line("key=[REDACTED] ok"),
        line("key=[REDACTED] ok"),
        line("key=[REDACTED] ok"),
        line("GET /eviltxt.exe 200 x\tend"),
        line(readable),
      ]);
    });

    it("masks the cleaned form of a value that itself holds such a character, and its raw form", () => {
      const lines = [line("a=pass\u202Eword-9981 b"), line("a=password-9981 b"), line("a=pa\u200Essword-9981 b"), line("a=tok\u0007en-77x b"), line("a=token-77x b")];
      expect(maskAppStackLogLines(lines, ["pass\u202Eword-9981", "tok\u0007en-77x"])).toEqual([
        line("a=[REDACTED] b"),
        line("a=[REDACTED] b"),
        line("a=[REDACTED] b"),
        line("a=[REDACTED] b"),
        line("a=[REDACTED] b"),
      ]);
    });

    it("masks each line of a multi-line value that holds such a character", () => {
      const pem = "-----BEGIN TEST KEY-----\nMIIBOg\u202EIBAAJBAKj34\nend";
      const lines = [line("-----BEGIN TEST KEY-----"), line("key MIIBOgIBAAJBAKj34 read"), line("key MIIBOg\u202EIBAAJBAKj34 read"), line("end")];
      expect(maskAppStackLogLines(lines, [pem])).toEqual([line("[REDACTED]"), line("key [REDACTED] read"), line("key [REDACTED] read"), line("end")]);
    });

    it("leaves a line without such a character, and the other fields of a line, as they were", () => {
      const stamped = { at: "2026-11-22T00:00:00Z", stream: "stderr" as const, text: readable };
      expect(maskAppStackLogLines([stamped, line("plain text")], ["unrelated-value"])).toEqual([stamped, line("plain text")]);
    });
  });

  describe("short lines of a multi-line value, where the value puts them (#266)", () => {
    const on = (stream: "stdout" | "stderr") => (text: string) => ({ at: "2026-11-22T00:00:00Z", stream, text });
    const out = on("stdout");
    const err = on("stderr");
    const masked = APP_STACK_LOG_MASK;
    // A value that alternates the empty line with `count` distinct one-character lines (3 characters for each: 5,400 are
    // about 16 KiB): the empty text has `count` lines that may follow it and as many that may come before it.
    const alternating = (first: number, count: number): string => Array.from({ length: count }, (_, i) => String.fromCharCode(first + i)).join("\n\n");

    it("masks the pieces of a value printed over consecutive lines, and shows them when other output comes between", () => {
      expect(maskAppStackLogLines([out("password=Zq9"), out("abc rest")], ["Zq9\nabc"])).toEqual([out(`password=${masked}`), out(`${masked} rest`)]);
      expect(maskAppStackLogLines([out("Zq9"), out("abc")], ["Zq9\nabc"])).toEqual([out(masked), out(masked)]);
      const between = [out("password=Zq9"), out("other output"), out("abc rest")];
      expect(maskAppStackLogLines(between, ["Zq9\nabc"])).toEqual(between);
    });

    it("masks the short piece of a value whose other piece is long enough to be masked alone", () => {
      expect(maskAppStackLogLines([out("password=pass"), out("word12 rest")], ["pass\nword12"])).toEqual([out(`password=${masked}`), out(`${masked} rest`)]);
      expect(maskAppStackLogLines([out("a=Zq9"), out("abcdefgh")], ["Zq9\r\nabcdefgh"])).toEqual([out(`a=${masked}`), out(masked)]);
    });

    it("shows a short piece alone, out of order or next to text that is not the rest of the value", () => {
      const alone = [out("x Zq9 y"), out("abc"), out("a=Zq9"), out("x"), out("abc rest"), out("abc"), out("Zq9")];
      expect(maskAppStackLogLines(alone, ["Zq9\nabc"])).toEqual(alone);
    });

    it("counts a run by the cleaned text it covers, its line breaks included, as the panel counts a new value", () => {
      // The shortest value of two lines the panel accepts: 6 characters once cleaned.
      expect(maskAppStackLogLines([out("a=ab"), out("cd")], ["ab\r\ncd"])).toEqual([out(`a=${masked}`), out(masked)]);
      // 5 characters: the panel refuses it, and a run that covers it is too short to count.
      expect(maskAppStackLogLines([out("a=ab"), out("cd")], ["ab\ncd"])).toEqual([out("a=ab"), out("cd")]);
      // A hidden character is not counted, in a value or in a line.
      expect(maskAppStackLogLines([out("a=ab"), out("cd")], ["ab‮‮‮\ncd"])).toEqual([out("a=ab"), out("cd")]);
      expect(maskAppStackLogLines([out("a=Zq‮9"), out("abc")], ["Zq9\nabc"])).toEqual([out(`a=${masked}`), out(masked)]);
      // Four lines of one character, printed whole: every one is a piece of the run.
      expect(maskAppStackLogLines(["a", "b", "c", "d"].map(out), ["a\nb\nc\nd"])).toEqual(["a", "b", "c", "d"].map(() => out(masked)));
    });

    it("masks the braces of a pretty-printed file and a short line of a certificate where they are printed", () => {
      const json = '{\n  "token": "Sup3rS3cretValue"\n}';
      expect(maskAppStackLogLines([out("{"), out('  "token": "Sup3rS3cretValue"'), out("}")], [json])).toEqual([out(masked), out(masked), out(masked)]);
      expect(maskAppStackLogLines([out("{"), out("other"), out("}")], [json])).toEqual([out("{"), out("other"), out("}")]);
      const pem = ["-----BEGIN TEST CERT-----", "MIIBOgIBAAJBAKj34GkxFhD9MIIBOgIBAAJBAKj34GkxFhD9", "Zq9=", "-----END TEST CERT-----"].join("\n");
      const printed = pem.split("\n").map(out);
      expect(maskAppStackLogLines(printed, [pem])).toEqual(printed.map(() => out(masked)));
      // Cut off from the lines before it, the short line is masked where the next line of the value follows it, and only there.
      const cut = [printed[0], printed[1], out("note"), out("Zq9="), printed[3]] as typeof printed;
      expect(maskAppStackLogLines(cut, [pem])).toEqual([out(masked), out(masked), out("note"), out(masked), out(masked)]);
      const elsewhere = [printed[0], printed[1], out("note"), out("Zq9="), out("other")] as typeof printed;
      expect(maskAppStackLogLines(elsewhere, [pem])).toEqual([out(masked), out(masked), out("note"), out("Zq9="), out("other")]);
    });

    it("tracks the lines of each stream apart", () => {
      expect(maskAppStackLogLines([out("password=Zq9"), err("noise"), out("abc rest")], ["Zq9\nabc"])).toEqual([out(`password=${masked}`), err("noise"), out(`${masked} rest`)]);
      const across = [out("password=Zq9"), err("abc rest")];
      expect(maskAppStackLogLines(across, ["Zq9\nabc"])).toEqual(across);
    });

    it("masks a piece that ends the value before a line break, and one that is only a blank line between two others", () => {
      expect(maskAppStackLogLines([out("a=Zq9"), out("abc")], ["Zq9\nabc\n"])).toEqual([out(`a=${masked}`), out(masked)]);
      expect(maskAppStackLogLines([out("a=Zq9"), out(""), out("abc")], ["Zq9\n\nabc"])).toEqual([out(`a=${masked}`), out(""), out(masked)]);
    });

    it("masks the lines of a value that ends or begins with a line break where they are printed next to another line", () => {
      // `abcde\n` printed whole: the line break ends the log line and the empty line it leaves comes before the next one.
      expect(maskAppStackLogLines([out("abcde"), out("next")], ["abcde\n"])).toEqual([out(masked), out("next")]);
      expect(maskAppStackLogLines([out("k=abcde"), out("next")], ["abcde\n"])).toEqual([out(`k=${masked}`), out("next")]);
      expect(maskAppStackLogLines([out("ab"), out("cd"), out("next")], ["ab\ncd\n"])).toEqual([out(masked), out(masked), out("next")]);
      // `\nabcde`: the empty line before the first line is the end of the log line before it.
      expect(maskAppStackLogLines([out("note"), out("abcde")], ["\nabcde"])).toEqual([out("note"), out(masked)]);
      expect(maskAppStackLogLines([out("note"), out("ab"), out("cd")], ["\nab\ncd"])).toEqual([out("note"), out(masked), out(masked)]);
      expect(maskAppStackLogLines([out("note"), out("abcde"), out("next")], ["\nabcde\n"])).toEqual([out("note"), out(masked), out("next")]);
    });

    it("shows such a line where nothing follows it or precedes it in its stream, and where the line break does not end it", () => {
      const last = [out("next"), out("abcde")];
      expect(maskAppStackLogLines(last, ["abcde\n"])).toEqual(last);
      const first = [out("abcde"), out("next")];
      expect(maskAppStackLogLines(first, ["\nabcde"])).toEqual(first);
      const across = [out("abcde"), err("next")];
      expect(maskAppStackLogLines(across, ["abcde\n"])).toEqual(across);
      const alone = [out("abcde")];
      expect(maskAppStackLogLines(alone, ["abcde\n"])).toEqual(alone);
      // The line goes on after the piece: the line break does not end it.
      const goesOn = [out("abcdefg"), out("next")];
      expect(maskAppStackLogLines(goesOn, ["abcde\n"])).toEqual(goesOn);
    });

    it("stays linear for a value whose empty line has thousands of neighbours and a read of thousands of ordinary lines", () => {
      const value = alternating(0x4e00, 5_400);
      const printed = Array.from({ length: 30_000 }, (_, i) => out(`GET /${i} 200`));
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [value]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(result).toEqual(printed);
    });

    it("keeps the single-line rules for a value of one line and for the pieces of six characters or more", () => {
      const lines = [out("k=Zq9abc"), out("Zq9"), out("abc")];
      expect(maskAppStackLogLines(lines, ["Zq9abc"])).toEqual([out(`k=${masked}`), out("Zq9"), out("abc")]);
    });

    it("stays linear for a value of thousands of short lines and a read of thousands of lines", () => {
      const pieces = Array.from({ length: 4_000 }, (_, i) => `${String.fromCharCode(97 + (i % 26))}${i % 1_000}`);
      const noise = Array.from({ length: 4_000 }, (_, i) => out(`GET /${i} 200`));
      const printed = [...pieces.map((piece) => out(piece)), ...noise];
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [pieces.join("\n")]);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result.slice(0, 4_000)).toEqual(pieces.map(() => out(masked)));
      expect(result.slice(4_000)).toEqual(noise);
    });

    it("stays linear against a value that repeats one short line and a read that repeats it", () => {
      const value = Array.from({ length: 4_000 }, () => "a").join("\n");
      const printed = Array.from({ length: 4_000 }, () => out("a"));
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [value]);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result).toEqual(printed.map(() => out(masked)));
    });

    it("stays linear against lines of many lengths that all end and begin with the value's pieces", () => {
      const value = Array.from({ length: 120 }, (_, i) => "a".repeat(i + 1)).join("\n");
      const printed = Array.from({ length: 2_000 }, () => out("a".repeat(300)));
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [value]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(result).toEqual(printed.map(() => out(masked)));
    });

    it("stays linear against a value that puts the empty line next to thousands of others and a read of 64 KiB of empty lines", () => {
      const value = alternating(0x4e00, 5_400);
      const printed = Array.from({ length: 65_536 }, () => out(""));
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [value]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(result).toEqual(printed);
    });

    it("masks the lines of such a value where they are printed one after the other with empty lines between, in linear time", () => {
      const value = alternating(0x4e00, 5_400);
      const second = alternating(0x6000, 5_400);
      const chars = value.split("\n\n");
      const printed = chars.slice(0, 3_000).flatMap((char) => [out(char), out("")]);
      const started = performance.now();
      const result = maskAppStackLogLines(printed, [value, second]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(result).toEqual(printed.map((line) => (line.text === "" ? line : out(masked))));
    });

    it("still joins the lines of a value across empty lines when the empty text has thousands of neighbours", () => {
      const value = `${alternating(0x4e00, 2_000)}\n\nab\n\n\ncd`;
      const run = [out("ab"), out(""), out(""), out("cd")];
      expect(maskAppStackLogLines(run, [value])).toEqual([out(masked), out(""), out(""), out(masked)]);
      // The value also has an empty line followed by `cd`, so one empty line is enough: 2 + 1 + 0 + 1 + 2 characters.
      expect(maskAppStackLogLines([out("ab"), out(""), out("cd")], [value])).toEqual([out(masked), out(""), out(masked)]);
      // Two empty lines after `ab` are a run of 4 characters, too short to count.
      const short = [out("ab"), out(""), out("")];
      expect(maskAppStackLogLines(short, [value])).toEqual(short);
    });
  });

  it("a new private value is accepted by the panel exactly when the log reader can mask it, hidden characters included (#229)", () => {
    const values = [
      "Zq9abc",
      "Zq9ab",
      "\u202E".repeat(5) + "ab",
      "\u0085".repeat(6),
      "Zq9\u2066\u2067\u2068",
      "Zq9ab\u200Dc",
      "Zq9\nabc",
      "\u202EZq9abc\u202C",
      "ab\r\ncd\u202E",
      "\u202E\n\u202E\n\u202E\n",
    ];
    for (const value of values) {
      const panel =
        SetAppStackSecretInputSchema.safeParse({ parameterKey: "app_secret", value }).success &&
        UpgradeAppStackInputSchema.safeParse({
          templateVersionId: "atv_demo_2",
          planHash: "a".repeat(64),
          secrets: [{ parameterKey: "app_secret", value }],
        }).success;
      let reader = true;
      try {
        appStackLogMaskValues("web", { labels: {}, env: [] }, [value]);
      } catch {
        reader = false;
      }
      expect(panel, JSON.stringify(value)).toBe(reader);
    }
  });

  it.each([8_000, 16_000])("masks 2 MiB of %i-character access lines against a crafted value in linear time", (urlLength) => {
    const value = `${"a".repeat(4_000)}b${"a".repeat(4_000)}`;
    const text = `GET /${"a".repeat(urlLength)} HTTP/1.1`;
    const lines = Array.from({ length: Math.ceil((2 * 1024 * 1024) / text.length) }, () => line(text));
    const started = performance.now();
    const masked = maskAppStackLogLines(lines, [value]);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(masked).toEqual(lines);
  });

  it("masks 2 MiB of repeated text against a long value and thousands of value lines in linear time", () => {
    const multiLine = Array.from({ length: 7 }, (_, v) => Array.from({ length: 2_300 }, (_, i) => `${v}${String(i).padStart(5, "0")}`).join("\n"));
    const lines = Array.from({ length: 128 }, () => line("a".repeat(16_384)));
    const started = performance.now();
    const masked = maskAppStackLogLines(lines, ["a".repeat(4_000), ...multiLine]);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(masked).toEqual(lines.map(() => line(APP_STACK_LOG_MASK)));
  });
});
