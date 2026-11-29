/**
 * Issue #110: the importer and the template check read the password of an address with two readers (ADR-0036 §8.4), and
 * the draft the importer writes is the text the template check reads. They must not disagree in the one way that
 * hurts: where the template check finds no credentials, the importer finds nothing, so that it leaves the value as it is
 * and never swaps a working address for a generated secret (f15fe65). The other way is free: the importer may read less
 * than the check refuses, and the safety net is the check.
 */
import { describe, expect, it } from "vitest";
import { appStackUrlCredentials, type AppStackUrlCredentials } from "@hosting-panel/contracts";
import { urlPasswordsIn } from "../src/compose-import-secrets.js";

type Importer = "nothing" | "password" | "unclear";
/** The value as the file writes it, what the template check says, and what the importer finds. */
type Row = readonly [written: string, scanner: AppStackUrlCredentials | null, importer: Importer];

/** The pieces of a written value: a `${NAME}` or `${NAME:-default}` is a variable (null), the rest literal text. */
const piecesOf = (written: string): (string | null)[] => written.split(/(\$\{[^{}]*\})/).filter((piece) => piece !== "").map((piece) => (piece.startsWith("${") ? null : piece));

function importerReads(pieces: readonly (string | null)[]): Importer {
  const read = urlPasswordsIn(pieces);
  if (read.some((found) => found.password !== null)) return "password";
  return read.length > 0 ? "unclear" : "nothing";
}

const ROWS: readonly Row[] = [
  // No credentials for the template check, and nothing for the importer: the value stays as it is written.
  ["postgres://app@db:5432?x=a@b", null, "nothing"],
  ["https://user@host:8443?to=ops@example.com", null, "nothing"],
  ["postgres://app@db:${DB_PORT}?x=a@b", null, "nothing"],
  ["postgres://app@db:${DB_PORT:-5432}?x=a@b", null, "nothing"],
  ["postgres://${DB_USER}@db:${DB_PORT}?x=a@b", null, "nothing"],
  ["${X:-postgres://app@db:5432?x=a@b}", null, "nothing"],
  ["http://hooks:8443?to=ops@example.com", null, "nothing"],
  ["redis://cache:6379?client=me@host", null, "nothing"],
  ["http://host:80#x@y", null, "nothing"],
  ["http://[::1]:8080?x@y", null, "nothing"],
  ["http://user@[::1]:8080?x@y", null, "nothing"],
  ["mysql://user@host:3306", null, "nothing"],
  ["ssh://git@host/repo", null, "nothing"],
  ["http://hooks:8443/?to=ops@example.com", null, "nothing"],
  ["http://u?x@host/", null, "nothing"],
  // The known limits: a password of 1 to 5 digits right before the '?' has the shape of a port (the check does not see it,
  // and the importer does not read it), and a user, an '@', then a host and a port read as a user alone.
  ["redis://u:123?x@host", null, "nothing"],
  ["smtp://me@host:12345?z@y", null, "nothing"],
  // Credentials for the template check: the importer reads the password, or asks for a check, or reads nothing.
  ["postgres://app:Pw12345678@db:5432/app", "credentials", "password"],
  ["redis://:hunter2XQ@cache:6379", "credentials", "password"],
  ["postgres://app:${DB_PASSWORD}@db/app", "credentials", "password"],
  ["smtp://me@example.org:password@mail:587", "credentials_behind_at", "password"],
  ["http://a@b:80@c", "credentials_behind_at", "password"],
  ["ssh://git@host:repo?ref=a@b", "credentials_behind_at", "unclear"],
  ["smtp://alerts@example.com:starttls?from=ops@example.com", "credentials_behind_at", "unclear"],
  ["smtp://me@x.org:pa#ss1234@mail:587", "credentials_behind_at", "unclear"],
  ["smtp://me@example.org:pa?ss@mail", "credentials_behind_at", "unclear"],
  ["postgres://app:pa?ss@db/app", "credentials", "unclear"],
  ["redis://:pa?ss1234@cache:6379", "credentials", "unclear"],
  ["redis://:pw@/0", "credentials", "nothing"],
];

describe("the importer and the template check on an address (issue #110)", () => {
  it.each(ROWS)("%s: the check says %s, the importer finds %s", (written, scanner, importer) => {
    expect(appStackUrlCredentials(written)).toBe(scanner);
    expect(importerReads(piecesOf(written))).toBe(importer);
  });

  describe("over every value of a small alphabet, a variable among it", () => {
    function agree(tokens: readonly string[], length: number): { texts: number; nothing: number; found: number } {
      const pieces: (string | null)[] = ["://"];
      const counts = { texts: 0, nothing: 0, found: 0 };
      const visit = (written: string, depth: number): void => {
        counts.texts += 1;
        const verdict = appStackUrlCredentials(written);
        const found = urlPasswordsIn(pieces).length;
        if (verdict === null) {
          counts.nothing += 1;
          // The one disagreement that matters: the importer reads an address the template check lets through.
          if (found !== 0) expect(urlPasswordsIn(pieces), written).toEqual([]);
        } else if (found !== 0) counts.found += 1;
        if (depth === length) return;
        for (const token of tokens) {
          pieces.push(token.startsWith("${") ? null : token);
          visit(written + token, depth + 1);
          pieces.pop();
        }
      };
      visit("://", 0);
      return counts;
    }

    it.each([
      ["letters, digits, separators and two variables", ["a", "1", ":", "@", "?", "#", "/", " ", "${V}", "${V:-1}"], 6, 100_000],
      ["the shortest shape of a user alone before a host, a port and a query", ["a", "1", ":", "@", "?", "#", "${V}"], 7, 100_000],
      ["brackets and a port that is too long", ["a", "123", "45", ":", "@", "?", "[", "]"], 6, 50_000],
    ] as const)("the importer finds nothing where the check finds none: %s", (_title, tokens, length, fewestAgreed) => {
      const { texts, nothing, found } = agree(tokens, length);
      expect(texts).toBeGreaterThan(fewestAgreed);
      // Neither side is empty, or the test would prove nothing.
      expect(nothing).toBeGreaterThan(fewestAgreed / 2);
      expect(found).toBeGreaterThan(1000);
    }, 120_000);
  });
});
