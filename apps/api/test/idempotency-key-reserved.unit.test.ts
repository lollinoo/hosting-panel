import { RESERVED_IDEMPOTENCY_KEY_PREFIXES } from "@hosting-panel/contracts";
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
    expect(RESERVED_IDEMPOTENCY_KEY_PREFIXES).toEqual(["app-backup:", "app-prune:", "panel-backup:", "resume:"]);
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
