import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUuid } from "@/lib/random-uuid";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const src = path.resolve(__dirname, "../src");

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}
const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
const code = (f: string) =>
  fs
    .readFileSync(f, "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("randomUuid", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses crypto.randomUUID when available", () => {
    const fake = "11111111-2222-4333-8444-555555555555";
    vi.stubGlobal("crypto", { randomUUID: () => fake });
    expect(randomUuid()).toBe(fake);
  });

  it("falls back to crypto.getRandomValues over plain HTTP and produces a valid RFC 4122 v4 UUID", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i += 1) arr[i] = (i * 17 + 5) & 0xff;
        return arr;
      },
    });
    const value = randomUuid();
    expect(value).toMatch(UUID_V4_RE);
  });

  it("produces distinct RFC 4122 v4 UUIDs even when Web Crypto is absent", () => {
    vi.stubGlobal("crypto", undefined);
    const a = randomUuid();
    const b = randomUuid();
    expect(a).toMatch(UUID_V4_RE);
    expect(b).toMatch(UUID_V4_RE);
    expect(a).not.toBe(b);
  });
});

describe("no direct crypto.randomUUID() calls in client code (#552)", () => {
  it("routes all browser UUID generation through lib/random-uuid.ts", () => {
    const directCallers = files(src)
      .filter((f) => /\bcrypto\.randomUUID\s*\(/.test(code(f)))
      .map(rel)
      .filter((f) => f !== "lib/random-uuid.ts");
    expect(directCallers).toEqual([]);
  });
});
