import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX,
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX,
  RESERVED_IDEMPOTENCY_KEY_PREFIXES,
  WARM_SYNC_IDEMPOTENCY_KEY_PREFIX,
} from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { ControlPlaneError, requireIdempotencyKey, resolveOptionalIdempotencyKey } from "../src/common/control-plane.error.js";

// #354: the keys of an organisation are one list for every route that queues work, and the server builds some of its own
// from values anyone can guess. A request never takes a key that starts with one of those prefixes.

const keyOf = (value: string): Record<string, string> => ({ "idempotency-key": value });

function refusal(headers: Record<string, string | string[] | undefined>): ControlPlaneError {
  try {
    requireIdempotencyKey(headers);
  } catch (err) {
    expect(err).toBeInstanceOf(ControlPlaneError);
    return err as ControlPlaneError;
  }
  throw new Error("the key was accepted");
}

describe("requireIdempotencyKey: the prefixes the server keeps for its own work (#354)", () => {
  it("each reserved prefix is refused as INVALID_IDEMPOTENCY_KEY on the header, and names the prefix", () => {
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toEqual([
      "app-backup:",
      "app-prune:",
      "failover-restore:",
      "host-drain:",
      "panel-backup:",
      "resume:",
      "warm-sync:",
    ]);
    for (const prefix of RESERVED_IDEMPOTENCY_KEY_PREFIXES) {
      for (const key of [prefix, `${prefix}2099-01-01`, `${prefix}sstack_0123456789abcdef01234567:2099-01-01`]) {
        const err = refusal(keyOf(key));
        expect(err.code, key).toBe("VALIDATION_ERROR");
        expect(err.details, key).toEqual([
          { field: "Idempotency-Key", message: `Idempotency-Key must not start with '${prefix}'.`, reason: "INVALID_IDEMPOTENCY_KEY" },
        ]);
        // The message never echoes the key a caller sent.
        expect(err.message).not.toContain(key.slice(prefix.length) || "\u0000");
      }
    }
  });

  it("the comparison is the one the keys have: on the trimmed key, case-sensitive", () => {
    for (const prefix of RESERVED_IDEMPOTENCY_KEY_PREFIXES) {
      expect(refusal(keyOf(`  ${prefix}x  `)).details[0]?.reason).toBe("INVALID_IDEMPOTENCY_KEY");
      expect(requireIdempotencyKey(keyOf(prefix.toUpperCase() + "x"))).toBe(`${prefix.toUpperCase()}x`);
    }
  });

  it("a key that only contains a reserved prefix later, or only looks like one, is a key like any other", () => {
    for (const prefix of RESERVED_IDEMPOTENCY_KEY_PREFIXES) {
      expect(requireIdempotencyKey(keyOf(`mine-${prefix}x`))).toBe(`mine-${prefix}x`);
      expect(requireIdempotencyKey(keyOf(`${prefix.slice(0, -1)}-x`))).toBe(`${prefix.slice(0, -1)}-x`);
      expect(requireIdempotencyKey(keyOf(`x${prefix}`))).toBe(`x${prefix}`);
    }
    expect(requireIdempotencyKey(keyOf("resumed:abc"))).toBe("resumed:abc");
    expect(requireIdempotencyKey(keyOf("  panel:backup:2026-12-03 "))).toBe("panel:backup:2026-12-03");
  });

  it("the optional header is checked the same way, and the key the server draws for a missing one is not reserved", () => {
    for (const prefix of RESERVED_IDEMPOTENCY_KEY_PREFIXES) {
      expect(() => resolveOptionalIdempotencyKey(keyOf(`${prefix}x`), "qres")).toThrow(ControlPlaneError);
    }
    const drawn = resolveOptionalIdempotencyKey({}, "qres");
    expect(drawn).toMatch(/^qres_[0-9a-f]{32}$/);
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES.some((prefix) => drawn.startsWith(prefix))).toBe(false);
  });
});

// The guard: every key the server builds for its own work from a value anyone can guess starts with a reserved prefix.
// A key is found by the shapes this code base builds them in: a template after `idempotencyKey:`, a `const key = ` template,
// the key passed to `enqueueAppStackPrune`, and a function named for a backup, resume or prune key that returns one. A key
// built in another shape is not found: a new shape needs a line here. A key with a random part (`randomUUID()`) cannot be
// guessed and is not reserved; it is listed so that the scan is known to read the file that builds it.

interface BuiltKey {
  readonly where: string;
  /** The text before the first `${`, with a known constant replaced by its value; empty for a key with a random part. */
  readonly prefix: string;
  readonly random: boolean;
  readonly constant: string | null;
}

const KNOWN_CONSTANTS: Readonly<Record<string, string>> = {
  APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX,
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX,
  WARM_SYNC_IDEMPOTENCY_KEY_PREFIX,
};

const SHAPES: readonly RegExp[] = [
  /\bidempotencyKey:\s*`([^`]*)`/g,
  /\bconst key = `([^`]*)`/g,
  /\bconst \w*IdempotencyKey\s*=\s*`([^`]*)`/g,
  /\benqueueAppStackPrune\([^,()]+,[^,()]+,\s*`([^`]*)`/g,
  /\bfunction \w*(?:Idempotency|Backup|Resume|Prune)\w*Key\w*\([^)]*\)\s*:\s*string\s*\{\s*return `([^`]*)`/g,
];

function builtKeys(file: string, source: string): BuiltKey[] {
  const found: BuiltKey[] = [];
  for (const shape of SHAPES) {
    for (const match of source.matchAll(shape)) {
      const body = match[1]!;
      const where = `${file}:${String(source.slice(0, match.index).split("\n").length)}`;
      const lead = /^\$\{([A-Za-z_]+)\}/.exec(body);
      const random = body.includes("randomUUID(");
      if (random) {
        found.push({ where, prefix: "", random, constant: lead?.[1] ?? null });
        continue;
      }
      const resolved = lead === null ? body.split("${")[0]! : (KNOWN_CONSTANTS[lead[1]!] ?? `\${${lead[1]!}}`);
      found.push({ where, prefix: resolved, random, constant: lead?.[1] ?? null });
    }
  }
  return found;
}

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : sourcesUnder(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const reservedOf = (prefix: string) => RESERVED_IDEMPOTENCY_KEY_PREFIXES.find((reserved) => prefix.startsWith(reserved));

describe("the keys the server builds for its own work are reserved (#354)", () => {
  it("every key built from a value anyone can guess starts with a reserved prefix, and every reserved prefix is built", () => {
    const keys = [join(ROOT, "apps/api/src"), join(ROOT, "packages/database/src")].flatMap((dir) =>
      sourcesUnder(dir).flatMap((file) => builtKeys(relative(ROOT, file), readFileSync(file, "utf8"))),
    );

    const guessable = keys.filter((key) => !key.random);
    for (const key of guessable) {
      expect(reservedOf(key.prefix), `${key.where} builds a key '${key.prefix}...' that a request may take: reserve its prefix`).toBeDefined();
    }
    // None of the prefixes is dead: each one is what a builder starts with.
    expect([...new Set(guessable.map((key) => reservedOf(key.prefix)))].sort()).toEqual([...RESERVED_IDEMPOTENCY_KEY_PREFIXES].sort());
    // The keys with a random part, so the scan is known to have read the observer and the domains service.
    expect(keys.filter((key) => key.random).map((key) => key.constant).sort()).toEqual(["APP_STACK_ADDRESS_KEY_PREFIX", "APP_STACK_ROUTES_KEY_PREFIX"]);
  });

  it("the scan finds a key built in each shape, and a prefix nobody reserved is not reserved", () => {
    const source = [
      "const a = { idempotencyKey: `other:${id}` };",
      "const key = `third:${id}:${day}`;",
      "await enqueueAppStackPrune(tx, stackId, `fourth:${stackId}`);",
      "export function appStackResumeKey(id: string): string {\n  return `fifth:${id}`;\n}",
      "const customIdempotencyKey = `sixth:${id}`;",
      "const r = { idempotencyKey: `${SOME_PREFIX}${randomUUID()}` };",
      "const lock = lockKeyOf(`stack:${id}`);",
    ].join("\n");

    const keys = builtKeys("x.ts", source);

    expect(keys.filter((key) => !key.random).map((key) => key.prefix).sort()).toEqual(["fifth:", "fourth:", "other:", "sixth:", "third:"]);
    expect(keys.filter((key) => key.random).map((key) => key.constant)).toEqual(["SOME_PREFIX"]);
    for (const key of keys.filter((k) => !k.random)) expect(reservedOf(key.prefix)).toBeUndefined();
  });
});
