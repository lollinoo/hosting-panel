import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appStackStoredTextProblem, appStackTextProblem } from "../src/app-templates/text.js";
import { appStackUrlCredentials, type AppStackUrlCredentials } from "../src/app-templates/url-credentials.js";

/** The rule before the scanner (issue #110), kept here to state what changes: only the old column of the tables uses it. */
const OLD_RULE = /:\/\/[^/\s:@]*:[^/\s@]+@/;
type Before = "refused" | "accepted";
const before = (text: string): Before => (OLD_RULE.test(text) ? "refused" : "accepted");

/** The text, what the old rule did with it, and what the scanner says now. */
type Row = readonly [text: string, before: Before, now: AppStackUrlCredentials | null];

const ROWS: readonly Row[] = [
  // A user that holds an '@' (a password written in the clear that the old rule did not see): refused now.
  ["smtp://me@example.org:password@mail:587", "accepted", "credentials_behind_at"],
  ["http://a@b:80@c", "accepted", "credentials_behind_at"],
  ["http://u:@h:80@x", "accepted", "credentials_behind_at"],
  // A literal piece may end at the '@': nothing has to follow it.
  ["smtp://me@example.org:password@", "accepted", "credentials_behind_at"],
  // An address whose query or fragment holds the '@', after a host and a port that hold no password: accepted now.
  ["redis://cache:6379?client=me@host", "refused", null],
  ["http://host:80#x@y", "refused", null],
  ["http://[::1]:8080?x@y", "refused", null],
  ["http://[::1]?x@y", "refused", null],
  ["https://host:8443?to=a@b", "refused", null],
  ["http://hooks:8443?to=ops@example.com", "refused", null],
  ["http://host:80?a@b@c", "refused", null],
  ["http://host:80?x#y@z", "refused", null],
  ["http://host:${PORT}?x@y", "refused", null],
  ["http://host:$PORT?x@y", "refused", null],
  ["http://${HOST}:80?x@y", "refused", null],
  ["http://a.b-c.example:1?x@y", "refused", null],
  ["http://a.b-c.example:12345?x@y", "refused", null],
  // Still refused, as before: a password that holds a '?' or a '#', and the ones that cannot be told from one.
  ["redis://u:pa?ss@host", "refused", "credentials"],
  ["mysql://root:p#ss@db", "refused", "credentials"],
  ["smtp://me:pw?x@host", "refused", "credentials"],
  ["smtp://u:pw@", "refused", "credentials"],
  ["://u:pw@/x", "refused", "credentials"],
  ["://u:pw@ ", "refused", "credentials"],
  ["://u:pw@mail:123456", "refused", "credentials"],
  ["http://u:pw@é", "refused", "credentials"],
  ["http://host?t=12:30&m=a@b", "refused", "credentials"],
  ["http://host:80?t=12:30&m=a@b", "refused", "credentials"],
  ["http://h:123456?x@y", "refused", "credentials"],
  ["http://h:?x@y", "refused", "credentials"],
  ["http://é:80?x@y", "refused", "credentials"],
  ["http://[]:80?x@y", "refused", "credentials"],
  ["http://[::1:80?x@y", "refused", "credentials"],
  ["http://host:80/x?y:z@w", "accepted", null],
  // Known residue, stated in ADR-0036 §8.4: a password of 1 to 5 digits before a '?' or '#' has the shape of a port.
  ["redis://u:123?x@host", "refused", null],
  ["redis://u:12345#x@host", "refused", null],
  ["redis://u:${P}?x@host", "refused", null],
  // The forms the old rule refused and still is refused.
  ["http://u:p@h", "refused", "credentials"],
  ["postgres://app:pw@db:5432/app", "refused", "credentials"],
  ["redis://:s3cret@cache:6379", "refused", "credentials"],
  ["http://[::1]@host", "refused", "credentials"],
  ["http://a:b@c@d", "refused", "credentials"],
  ["HTTP://u:pw@h", "refused", "credentials"],
  // No credentials: a user alone, an empty password, a '@' after the first '/' or a blank, no scheme.
  ["mysql://user@host:3306", "accepted", null],
  ["ssh://git@host/repo", "accepted", null],
  ["http://user:@host", "accepted", null],
  ["http://host:8080/path@x", "accepted", null],
  ["https://host:8443/?to=a@b", "accepted", null],
  ["http://[::1]:8080/", "accepted", null],
  ["http://[fd12::1]:8080/a@b", "accepted", null],
  ["tcp://:8080", "accepted", null],
  ["user@example.com", "accepted", null],
  ["u:pw@host", "accepted", null],
  ["http://h?x@y", "accepted", null],
  ["http://u:pw @h", "accepted", null],
  ["http://host:80 ?x@y", "accepted", null],
  // The edges: nothing after the '://', the '@' last, two addresses, an upper-case scheme.
  ["://", "accepted", null],
  ["http://", "accepted", null],
  ["http://@", "accepted", null],
  ["http://:@", "accepted", null],
  ["http://:x@", "refused", "credentials"],
  ["", "accepted", null],
  ["a://b://c:d@e", "refused", "credentials"],
  ["http://a:80?x@b http://u:pw@h", "refused", "credentials"],
  ["http://a:80?x@b http://c@d", "refused", null],
  ["http://c@d http://a:80?x@b", "refused", null],
  ["http://a:80?x@b,http://u:pw@h", "refused", "credentials"],
  ["HTTP://host:80?x@y", "refused", null],
  // One address of a text decides, whichever shape it has: the worse shape is the one answered.
  ["smtp://me@x.org:pw@mail:587 http://u:p@h", "refused", "credentials"],
  ["http://u:p@h smtp://me@x.org:pw@mail:587", "refused", "credentials"],
];

describe("appStackUrlCredentials (issue #110)", () => {
  it.each(ROWS)("%j: the old rule %s it, now %s", (text, wasBefore, now) => {
    expect(before(text)).toBe(wasBefore);
    expect(appStackUrlCredentials(text)).toBe(now);
  });

  it("agrees with the rule that keeps the text away: appStackTextProblem says url_credentials for exactly what the scanner finds", () => {
    for (const [text, , now] of ROWS) expect(appStackTextProblem(text) === "url_credentials", text).toBe(now !== null);
  });

  it("reads a port of five digits and no more, and a variable as a port", () => {
    expect(appStackUrlCredentials("http://h:12345?x@y")).toBeNull();
    expect(appStackUrlCredentials("http://h:123456?x@y")).toBe("credentials");
    expect(appStackUrlCredentials("http://h:${PORT}?x@y")).toBeNull();
    expect(appStackUrlCredentials("http://h:${}?x@y")).toBe("credentials");
    expect(appStackUrlCredentials("http://h:${P?x@y")).toBe("credentials");
  });

  it("reads a text that holds no ':' after the '?' or '#' as the exception, and one that holds a ':' as credentials", () => {
    expect(appStackUrlCredentials("http://h:80?a=b&c=d@e")).toBeNull();
    expect(appStackUrlCredentials("http://h:80?a=b:c@e")).toBe("credentials");
    expect(appStackUrlCredentials("http://h:80#a:b@e")).toBe("credentials");
    expect(appStackUrlCredentials("http://h:80?a=b@c:d@e")).toBe("credentials");
  });

  it("answers the same on the same text, and never throws on odd text", () => {
    for (const text of ["\u0000://\u0000", "://\ud800@", "http://[\u0000]:1?x@y", "://$", "://${", "://$@", "://:\ud800@", "://\u2028:@x"]) {
      expect(() => appStackUrlCredentials(text), text).not.toThrow();
      expect(appStackUrlCredentials(text)).toBe(appStackUrlCredentials(text));
    }
  });

  describe("against the old rule, over every text of a small alphabet", () => {
    // Written independently of the scanner: host, an optional port, a '?' or '#', then text with no ':'.
    const VARIABLE = String.raw`(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^\s\${}@/]+\})`;
    const EXCEPTION = new RegExp(
      String.raw`^(?:\[[A-Za-z0-9:.%_~-]+\]|(?:[A-Za-z0-9.-]|${VARIABLE})+)(?::(?:[0-9]{1,5}|${VARIABLE}))?[?#][^:]*$`,
    );
    const hasExceptionForm = (text: string): boolean =>
      [...text.matchAll(/:\/\//g)].some((scheme) => {
        const authority = /^[^/\s]*/.exec(text.slice((scheme.index ?? 0) + 3))?.[0] ?? "";
        const at = authority.lastIndexOf("@");
        return at !== -1 && EXCEPTION.test(authority.slice(0, at));
      });

    function* texts(tokens: readonly string[], length: number): Generator<string> {
      yield "://";
      let level = [""];
      for (let size = 1; size <= length; size += 1) {
        level = level.flatMap((prefix) => tokens.map((token) => prefix + token));
        for (const text of level) yield `://${text}`;
      }
    }

    it.each([
      ["letters, digits, separators and a variable", ["a", "1", ":", "@", "?", "#", "/", " ", "${H}"], 6, 20],
      ["a port that is too long, brackets and a non-ASCII letter", ["a", "123", "45", ":", "@", "?", "[", "]", "é"], 5, 5],
    ] as const)("refuses everything it refused, but the exception: %s", (_title, tokens, length, fewestExceptions) => {
      let refusedBefore = 0;
      let exceptions = 0;
      for (const text of texts(tokens, length)) {
        const now = appStackUrlCredentials(text);
        const was = OLD_RULE.test(text);
        if (was) refusedBefore += 1;
        if (was && now === null) {
          exceptions += 1;
          expect(hasExceptionForm(text), text).toBe(true);
        }
        // What the old rule accepts and the scanner refuses is the user that holds an '@', and nothing else.
        if (!was && now !== null) expect(now, text).toBe("credentials_behind_at");
        // "credentials" is what the old rule saw: the stored plan reading keeps that and nothing wider.
        if (now === "credentials") expect(was, text).toBe(true);
      }
      expect(refusedBefore).toBeGreaterThan(1000);
      expect(exceptions).toBeGreaterThanOrEqual(fewestExceptions);
    });
  });

  describe("in linear time", () => {
    const SIZE = 1_000_000;
    const HOSTILE: readonly (readonly [string, string])[] = [
      ["a very long user and password", `://${"a:".repeat(SIZE / 2)}`],
      ["a very long user alone", `://${"a".repeat(SIZE)}`],
      ["many '@'", `://a:${"@".repeat(SIZE)}`],
      ["many '@' after a colon", `://${"a:@".repeat(SIZE / 3)}`],
      ["many addresses", "a://".repeat(SIZE / 4)],
      ["many addresses with a user", "://u:p@".repeat(SIZE / 7)],
      ["many addresses with an '@' in the query", "://h:1?x@y ".repeat(SIZE / 11)],
      ["a host of variables", `://${"${a}".repeat(SIZE / 4)}:1?x@y`],
      ["a variable never closed", `://${"${".repeat(SIZE / 2)}:1?x@y`],
      ["dollar signs", `://${"$".repeat(SIZE)}:1?x@y`],
      ["an address in brackets never closed", `://[${"a:".repeat(SIZE / 2)}?x@y`],
      ["brackets", `://${"[a]".repeat(SIZE / 3)}:1?x@y`],
      ["a very long query", `://h:1?${"a=b&".repeat(SIZE / 4)}@y`],
      ["many '?' and '#'", `://h:1${"?#".repeat(SIZE / 2)}@y`],
      ["many colons in the query", `://h:1?${":".repeat(SIZE)}@y`],
      ["blanks", `://${" ".repeat(SIZE)}`],
    ];

    it.each(HOSTILE)("%s", (_title, text) => {
      expect(text.length).toBeGreaterThanOrEqual(SIZE - 100);
      const started = performance.now();
      appStackUrlCredentials(text);
      // Well above what a linear pass takes on any machine, well below what a quadratic one takes on a million characters.
      expect(performance.now() - started).toBeLessThan(1000);
    });
  });
});

describe("appStackStoredTextProblem: the reading of an approved plan already stored", () => {
  it.each([
    // The shape only the whole rule sees (a user that holds an '@') is not a problem here.
    ["smtp://me@example.org:password@mail:587", "url_credentials", null],
    ["http://a@b:80@c", "url_credentials", null],
    ["smtp://me@example.org:password@", "url_credentials", null],
    // What the old rule refused, the plan reading refuses too.
    ["http://u:p@h", "url_credentials", "url_credentials"],
    ["redis://:s3cret@cache:6379", "url_credentials", "url_credentials"],
    ["redis://u:pa?ss@host", "url_credentials", "url_credentials"],
    ["smtp://me@x.org:pw@mail:587 http://u:p@h", "url_credentials", "url_credentials"],
    // The exception applies in both readings.
    ["redis://cache:6379?client=me@host", null, null],
    ["http://[::1]:8080?x@y", null, null],
    // The other problems are the same in both.
    ["/var/run/docker.sock", "docker_socket", "docker_socket"],
    ["http://169.254.169.254/", "metadata_endpoint", "metadata_endpoint"],
    ["a\nb", "control_character", "control_character"],
    ["x HP_TASK_RUN=srun_", "process_mark", "process_mark"],
    // An earlier problem of the order comes first in both readings.
    ["smtp://me@example.org:password@mail:587 /var/run/docker.sock", "docker_socket", "docker_socket"],
    ["smtp://me@example.org:password@mail:587 HP_TASK_RUN=srun_", "url_credentials", "process_mark"],
    ["plain text", null, null],
  ] as const)("%j: whole rule %s, stored plan %s", (text, whole, stored) => {
    expect(appStackTextProblem(text)).toBe(whole);
    expect(appStackStoredTextProblem(text)).toBe(stored);
  });

  it("refuses nothing the old rule accepted and everything it refused but the exception", () => {
    for (const [text, wasBefore, now] of ROWS) {
      const stored = appStackStoredTextProblem(text) === "url_credentials";
      expect(stored, text).toBe(now === "credentials");
      if (wasBefore === "accepted") expect(stored, text).toBe(false);
    }
  });

  it("has one user, the schema of an approved plan (plan.ts): a text pin on the source tree", () => {
    const packages = new URL("../../", import.meta.url);
    const roots = [packages, new URL("../../../apps/", import.meta.url)];
    const users: string[] = [];
    for (const root of roots) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const src = new URL(`${entry.name}/src/`, root);
        let names: string[];
        try {
          names = readdirSync(src, { recursive: true, encoding: "utf8" });
        } catch {
          continue;
        }
        for (const name of names) {
          if (!/\.(?:ts|tsx|mts|js|mjs)$/.test(name) || name.includes("node_modules")) continue;
          if (readFileSync(new URL(name, src), "utf8").includes("appStackStoredTextProblem")) users.push(`${entry.name}/src/${name}`);
        }
      }
    }
    // text.ts defines it; plan.ts is the only file that calls it.
    expect(users.sort()).toEqual(["contracts/src/app-templates/plan.ts", "contracts/src/app-templates/text.ts"]);
    const plan = readFileSync(new URL("../src/app-templates/plan.ts", import.meta.url), "utf8");
    expect(plan).not.toMatch(/\bappStackTextProblem\b/);
    const text = readFileSync(new URL("../src/app-templates/text.ts", import.meta.url), "utf8");
    expect([...text.matchAll(/appStackStoredTextProblem\(/g)]).toHaveLength(1);
  });
});
