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
  ["ssh://git@host:repo?ref=a@b", "accepted", "credentials_behind_at"],
  ["smtp://alerts@example.com:starttls?from=ops@example.com", "accepted", "credentials_behind_at"],
  // A user alone, then a host with a port and a query or fragment that holds the '@' (a user with no password): accepted
  // as it always was (the old rule needed a ':' before the first '@'). Without this, the importer would swap a working
  // address for a generated secret.
  ["postgres://app@db:5432?x=a@b", "accepted", null],
  ["https://user@host:8443?to=ops@example.com", "accepted", null],
  ["postgres://app@db:${DB_PORT}?x=a@b", "accepted", null],
  ["postgres://app@db:$DB_PORT#x@y", "accepted", null],
  ["postgres://${DB_USER}@db:${DB_PORT}?x=a@b", "accepted", null],
  ["postgres://\u0000@db:\u0000?x=a@b", "accepted", null],
  ["http://user@host?x@y", "accepted", null],
  ["http://user@host#x@y", "accepted", null],
  ["http://user@[::1]:8080?x@y", "accepted", null],
  ["http://user@a.b-c.example:12345?x@y", "accepted", null],
  ["http://user@host:80?a@b@c", "accepted", null],
  ["http://user@host:80?a@b ", "accepted", null],
  // The same shape with one thing more is the password of an address, and it is refused: a user that holds no ':', '@',
  // '?' or '#' and is not empty, then a host and a port (1 to 5 digits or a variable) and nothing else before the '?'.
  ["smtp://me@example.org:pa?ss@mail", "accepted", "credentials_behind_at"],
  ["smtp://me@example.org:pa#ss@mail", "accepted", "credentials_behind_at"],
  ["smtp://a@b@host:123?x@y", "accepted", "credentials_behind_at"],
  ["smtp://me@host:123456?z@y", "accepted", "credentials_behind_at"],
  ["smtp://me@host:12345?t=1:2@y", "accepted", "credentials_behind_at"],
  ["smtp://me@host:12345#t=1:2@y", "accepted", "credentials_behind_at"],
  ["smtp://me@host:?x@y", "accepted", "credentials_behind_at"],
  ["smtp://me@host:${}?x@y", "accepted", "credentials_behind_at"],
  ["smtp://me@[::1:80?x@y", "accepted", "credentials_behind_at"],
  ["smtp://me:pw@host:80?x@y", "refused", "credentials"],
  ["smtp://m?e@host:80?x@y", "accepted", "credentials_behind_at"],
  ["smtp://m#e@host:80?x@y", "accepted", "credentials_behind_at"],
  ["smtp://@host:80?x@y", "accepted", "credentials_behind_at"],
  ["smtp://u:@host:80?x@y", "accepted", "credentials_behind_at"],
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
  // Known limits, stated in ADR-0036 §8.4, the first two of the same kind: a password of 1 to 5 digits (or a variable) right before a
  // '?' or '#' and a text with no ':' has the shape of a host and a port, and so does a user, then an '@', then a host, a
  // port of 1 to 5 digits and a '?' or '#' have the shape of a user alone. The old rule refused the first, not the second.
  ["redis://u:123?x@host", "refused", null],
  ["redis://u:12345#x@host", "refused", null],
  ["redis://u:${P}?x@host", "refused", null],
  ["smtp://me@host:12345?z@y", "accepted", null],
  ["smtp://me@host:1?z@y", "accepted", null],
  ["smtp://me@host:${P}?z@y", "accepted", null],
  // A third limit of the same kind (ADR-0036 §8.4): a password written between brackets or between braces with its user,
  // right after the '://' and before a '?', has the form of a host (brackets take any of A-Z a-z 0-9 : . % _ ~ -, braces
  // take a ':' for a default value, "${NAME:-x}") followed by a query that holds the '@': the exception. The old rule
  // refused both ('[me' as the user, 'Secret]?x' as the password). No address is written like this, and the importer
  // never writes a password this way: it writes it as a private value.
  ["smtp://[me:Secret]?x@mail", "refused", null],
  ["smtp://${me:Secret}?x@mail", "refused", null],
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
    // Written independently of the scanner: host, an optional port, a '?' or '#', then text with no ':'; and the same behind
    // a user (not empty, none of ':' '@' '?' '#'), the one thing the exception adds for a user with no password.
    const VARIABLE = String.raw`(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^\s\${}@/]+\}|\u0000)`;
    const FORM = String.raw`(?:\[[A-Za-z0-9:.%_~-]+\]|(?:[A-Za-z0-9.-]|${VARIABLE})+)(?::(?:[0-9]{1,5}|${VARIABLE}))?[?#][^:]*$`;
    const EXCEPTION = new RegExp(`^${FORM}`);
    const EXCEPTION_BEHIND_A_USER = new RegExp(String.raw`^[^:@?#/\s]+@${FORM}`);
    const hasForm = (text: string, form: RegExp): boolean =>
      [...text.matchAll(/:\/\//g)].some((scheme) => {
        const authority = /^[^/\s]*/.exec(text.slice((scheme.index ?? 0) + 3))?.[0] ?? "";
        const at = authority.lastIndexOf("@");
        return at !== -1 && form.test(authority.slice(0, at));
      });

    /** Every text of up to `length` tokens after the "://", one at a time (nothing is kept). */
    function* texts(tokens: readonly string[], length: number, prefix = ""): Generator<string> {
      yield `://${prefix}`;
      if (length === 0) return;
      for (const token of tokens) yield* texts(tokens, length - 1, prefix + token);
    }

    it.each([
      ["letters, digits, separators and a variable", ["a", "1", ":", "@", "?", "#", "/", " ", "${H}"], 6, 20, 0],
      ["a port that is too long, brackets and a non-ASCII letter", ["a", "123", "45", ":", "@", "?", "[", "]", "é"], 5, 5, 0],
      ["a user alone, a host, a port, a query: the shortest is seven tokens", ["a", "1", ":", "@", "?", "#", "${H}"], 7, 20, 20],
    ] as const)(
      "refuses everything it refused, but the exception: %s",
      (_title, tokens, length, fewestExceptions, fewestUsersAlone) => {
        let refusedBefore = 0;
        let exceptions = 0;
        let usersAlone = 0;
        for (const text of texts(tokens, length)) {
          const now = appStackUrlCredentials(text);
          const was = OLD_RULE.test(text);
          if (was) refusedBefore += 1;
          if (now === "credentials") {
            // "credentials" is what the old rule saw: the stored plan reading keeps that and nothing wider.
            expect(was, text).toBe(true);
          } else if (now === "credentials_behind_at") {
            // What the old rule accepted and is refused now holds a ':' before an '@' (a user that holds an '@' before a password).
            expect(text, text).toMatch(/:\/\/[^/\s]*:[^/\s]*@/);
          } else if (was) {
            exceptions += 1;
            // What the old rule refused and is accepted now has the exception's form, with no user before the host.
            expect(hasForm(text, EXCEPTION), text).toBe(true);
          } else if (/:\/\/[^/\s]*:[^/\s]*@/.test(text) && hasForm(text, EXCEPTION_BEHIND_A_USER)) {
            // A ':' before an '@' that the old rule did not refuse, and that is no password: a user alone, then the form.
            usersAlone += 1;
          }
        }
        expect(refusedBefore).toBeGreaterThan(1000);
        expect(exceptions).toBeGreaterThanOrEqual(fewestExceptions);
        expect(usersAlone).toBeGreaterThanOrEqual(fewestUsersAlone);
      },
      120_000,
    );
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
      ["a very long user before a host and a query", `://${"a".repeat(SIZE)}@h:1?x@y`],
      ["a user alone, then a query that is all '@'", `://u@h:1?${"@".repeat(SIZE)}`],
      ["many users alone", `://${"u@".repeat(SIZE / 2)}h:1?x`],
      ["many users alone and a ':' at the end", `://${"u@".repeat(SIZE / 2)}h:1?x:`],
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

/** A source file without its comments: what a pin counts is code, not a sentence that names it. */
const codeOf = (path: URL): string =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/** The files of every package and app, `<name>/src/<path>`, that name an identifier in code. */
function usersOf(identifier: string): string[] {
  const roots = [new URL("../../", import.meta.url), new URL("../../../apps/", import.meta.url)];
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
        if (new RegExp(`\\b${identifier}\\b`).test(codeOf(new URL(name, src)))) users.push(`${entry.name}/src/${name}`);
      }
    }
  }
  return users.sort();
}

describe("appStackStoredTextProblem: the reading of what is already stored", () => {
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
    ["ssh://git@host:repo?ref=a@b", "url_credentials", null],
    ["smtp://me@example.org:pa?ss@mail", "url_credentials", null],
    // The exception, and the user alone before it, apply in both readings.
    ["redis://cache:6379?client=me@host", null, null],
    ["http://[::1]:8080?x@y", null, null],
    ["postgres://app@db:5432?x=a@b", null, null],
    ["https://user@host:8443?to=ops@example.com", null, null],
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

  it("refuses nothing the old rule accepted and everything it refused but the exception (a user alone before it too)", () => {
    for (const [text, wasBefore, now] of ROWS) {
      const stored = appStackStoredTextProblem(text) === "url_credentials";
      expect(stored, text).toBe(now === "credentials");
      if (wasBefore === "accepted") expect(stored, text).toBe(false);
    }
  });

  it("has its users named, and none of them decides: a text pin on the source tree", () => {
    // What reads a stored thing with the stored reading is the schema of an approved plan (plan.ts, one helper that three
    // places call) and the schema that shows a stored template version (spec.ts); the API shows a version through that
    // schema in two methods (`#displaySpec` of the applications, with four uses named below, and `summaryOf` of the
    // templates) and nowhere else.
    expect(usersOf("appStackStoredTextProblem")).toEqual([
      "contracts/src/app-templates/parameters.ts",
      "contracts/src/app-templates/plan.ts",
      "contracts/src/app-templates/text.ts",
    ]);
    expect(usersOf("appStackStoredTaskArgvProblem")).toEqual(["contracts/src/app-templates/spec.ts", "contracts/src/app-templates/text.ts"]);
    expect(usersOf("appTemplateStoredValueProblem")).toEqual(["contracts/src/app-templates/parameters.ts", "contracts/src/app-templates/spec.ts"]);
    expect(usersOf("StoredAppTemplateSpecSchema")).toEqual([
      "api/src/app-stacks/app-stacks.service.ts",
      "api/src/app-templates/app-templates.service.ts",
      "contracts/src/app-templates/spec.ts",
    ]);
    const source = (name: string): string => codeOf(new URL(`../src/app-templates/${name}`, import.meta.url));
    const plan = source("plan.ts");
    expect(plan).not.toMatch(/\bappStackTextProblem\b/);
    // The one helper that reads a text of a plan, called from the three places that read one (an environment value, the
    // literal piece of an environment secret, an argument), and no other: a second schema in plan.ts would add a call.
    expect([...plan.matchAll(/appStackStoredTextProblem\(/g)]).toHaveLength(1);
    expect([...plan.matchAll(/\btextRefused\(/g)]).toHaveLength(3);
    // The plan schemas are built once each, from one definition, and the stored one (issue #135) skips the mark of a
    // platform feature and nothing else: it is the last problem of the order, so any other problem of a text is still found.
    expect([...plan.matchAll(/\bplanSchemaFor\(/g)]).toHaveLength(2);
    expect([...plan.matchAll(/process_mark/g)]).toHaveLength(1);
    expect(plan).toMatch(/return problem !== null && !\(reading === "stored" && problem === "process_mark"\);/);
    expect(plan).toMatch(/export const ApprovedStackPlanSchema = planSchemaFor\("approved"\);/);
    expect(plan).toMatch(/export const StoredStackPlanSchema: typeof ApprovedStackPlanSchema = planSchemaFor\("stored"\);/);
    expect([...source("text.ts").matchAll(/appStackStoredTextProblem\(/g)]).toHaveLength(1);
    // The stored schema is built once, from the one definition of the whole one, and each service parses with it once.
    expect([...source("spec.ts").matchAll(/specSchemasFor\(/g)]).toHaveLength(3);
    const api = (name: string): string => codeOf(new URL(`../../../apps/api/src/${name}`, import.meta.url));
    expect([...api("app-stacks/app-stacks.service.ts").matchAll(/StoredAppTemplateSpecSchema\.safeParse\(/g)]).toHaveLength(1);
    expect(api("app-stacks/app-stacks.service.ts")).toMatch(/#displaySpec\([^)]*\)[^{]*\{\s*const parsed = StoredAppTemplateSpecSchema\.safeParse\(/);
    // `#displaySpec` is used five times, and each use only shows or only sizes up a display (nothing decides through it):
    //   1. detail(): `declared`, the keys the installed version declares; it only decides whether the display of the offered
    //      version is read (`upgradeSpec`, which itself reads the offered source with today's whole rule);
    //   2. detail(): `spec`, the page of the application;
    //   3. plan(): the private keys of the candidate and of the version being left, hidden from the diff (what is planned
    //      was already checked with today's rule by the candidate's own door);
    //   4. plan(): the labels of those two versions, which only name the rows of the diff (issue #108): a parameter that
    //      neither declares is shown by its key, and a label never decides which row is shown, hidden or what it says changed;
    //   5. health(): the probes of a draft, which has no plan.
    // A sixth use, or one of these moved to code that decides, must be read against ADR-0036 section 8.4 first.
    const stacksService = api("app-stacks/app-stacks.service.ts");
    expect([...stacksService.matchAll(/this\.#displaySpec\(/g)]).toHaveLength(5);
    expect(stacksService).toMatch(/const declared = new Set\(this\.#displaySpec\(version\)\.parameters\.map\(/);
    expect(stacksService).toMatch(/\bspec: this\.#displaySpec\(version\),/);
    expect(stacksService).toMatch(/appTemplateHiddenSecretKeys\(this\.#displaySpec\(version\)\.parameters\)/);
    expect(stacksService).toMatch(/const labels = \(version: AppTemplateVersionRow\) => new Map\(this\.#displaySpec\(version\)\.parameters\.map\(\(p\) => \[p\.key, p\.label\]\)\);/);
    expect(stacksService).toMatch(/: this\.#displaySpec\(await this\.#version\(stack\)\)\.services;/);
    // The stored reading of a plan (issue #135, ADR-0041) shows a plan or compares it; nothing that sends a plan to the
    // executor or runs the application reads through it. Its users are the applications service (`list` and `#desired`,
    // the page, the health, the preview and the check of a deploy; `#appliedPlan`, the routes the page shows;
    // `#rollbackCandidate`, which only tells a damaged revision from one that today's rule refuses, and then reads the
    // plan with the whole rule), the status the administrator's list and the usage of a template show, and the health
    // pass of the observer (`#observedPlan`: it sends the executor the ids of the stack and the commands of the health
    // checks its template version gives, through `readAppStackStatus`, never a plan; its routes pass,
    // `#appliedPlan`, keeps the whole rule), and the two comparisons of the runtime: a deploy reads the plan it replaces
    // (`st.previous`, issue #248) as stored, since that plan only decides what to replace, restart or remove and is never
    // sent, and the recovery of a deploy reads the applied revision the same way, since it only compares it with what the
    // executor shows. The address deploy (issue #46) reads the desired plan the same way: it only compares it with the
    // plan compiled again, to tell whether only private values differ; the compiled one is what a deploy sends. What runs
    // an application or reaches the executor (the plan a deploy sends, a start, a restart, a stop, a backup or a restore,
    // the executor, the IPC requests, the domains and links) reads with the whole one.
    expect(usersOf("StoredStackPlanSchema")).toEqual([
      "api/src/app-stacks/app-stack-address-values.ts",
      "api/src/app-stacks/app-stack-display-status.ts",
      "api/src/app-stacks/app-stack-observer.service.ts",
      "api/src/app-stacks/app-stack-runtime.ts",
      "api/src/app-stacks/app-stacks.service.ts",
      "contracts/src/app-templates/plan.ts",
    ]);
    expect([...stacksService.matchAll(/StoredStackPlanSchema\.safeParse\(/g)]).toHaveLength(4);
    // The whole rule is read twice: by the way back that `detail` offers (`restorable`, which skips a revision the way back
    // would refuse, so the offer is never a dead button, issue #246) and by `#rollbackCandidate` itself.
    expect([...stacksService.matchAll(/ApprovedStackPlanSchema\.safeParse\(/g)]).toHaveLength(2);
    expect(stacksService).toMatch(/const restorable = \(plan: unknown\): boolean => \{\s*const parsed = ApprovedStackPlanSchema\.safeParse\(plan\);/);
    expect(stacksService).toMatch(/const plan = running === undefined \? null : StoredStackPlanSchema\.safeParse\(running\.plan\);/);
    const displayStatus = api("app-stacks/app-stack-display-status.ts");
    expect([...displayStatus.matchAll(/StoredStackPlanSchema\.safeParse\(/g)]).toHaveLength(1);
    expect(displayStatus).not.toMatch(/ApprovedStackPlanSchema/);
    const observer = api("app-stacks/app-stack-observer.service.ts");
    expect([...observer.matchAll(/StoredStackPlanSchema\.safeParse\(/g)]).toHaveLength(1);
    expect([...observer.matchAll(/ApprovedStackPlanSchema\.safeParse\(/g)]).toHaveLength(1);
    // The health pass reads the stored plan and the routes pass the whole rule: the one use of each is in its own method.
    expect(observer).toMatch(/async #observedPlan\([^)]*\)[^{]*\{\s*const parsed = StoredStackPlanSchema\.safeParse\(/);
    expect(observer).toMatch(/async #appliedPlan\([^)]*\)[^{]*\{\s*const parsed = ApprovedStackPlanSchema\.safeParse\(/);
    expect(observer).toMatch(/const plan = await this\.#observedPlan\(stack\);\s*if \(plan === null\) return;[^]*readAppStackStatus\(\{ db, validation: this\.validation \?\? undefined \}, port, stack, plan\)/);
    // The status read (issue #45) sends the ids of the stack and, for a health check by a command, that command as the
    // template version gives it; the plan only says which components to ask about, and never leaves the API.
    const statusRead = api("app-stacks/app-stack-health-commands.ts");
    expect(statusRead).toMatch(/return port\.getAppStackStatus\(\s*healthCommands\.length === 0\s*\? \{ stackId: ref\.stackId, organizationId: ref\.organizationId \}\s*: \{ stackId: ref\.stackId, organizationId: ref\.organizationId, healthCommands: \[\.\.\.healthCommands\] \},\s*\);/);
    expect([...statusRead.matchAll(/port\.getAppStackStatus\(/g)]).toHaveLength(1);
    // The command comes from the validated template version, never from the plan or a request.
    expect(statusRead).toMatch(/const result = validateAppTemplateSource\(version\.source, deps\.validation \?\? \{\}\);\s*if \(!result\.ok\) return \[\];/);
    expect(statusRead).toMatch(/const declared = result\.spec\.services\.find\(\(service\) => service\.key === key\)\?\.healthcheck;/);
    expect(statusRead).toMatch(/return \[\{ componentKey: key, command: \[\.\.\.declared\.command\], intervalSeconds: declared\.intervalSeconds \}\];/);
    expect([...statusRead.matchAll(/command:/g)]).toHaveLength(1);
    expect(observer).toMatch(/const plan = await this\.#appliedPlan\(stack\);\s*if \(plan === null\) return false;/);
    // The runtime reads the stored plan through one switch of `readAppStackPlan`, and exactly two calls ask for it: the
    // plan a deploy replaces and the applied revision the recovery of a deploy compares. Every other read of a plan (the
    // one sent, a start, a restart, a stop, the backup runtime) keeps the default, the whole rule.
    const runtime = api("app-stacks/app-stack-runtime.ts");
    expect([...runtime.matchAll(/\bStoredStackPlanSchema\b/g)]).toHaveLength(2);
    expect([...runtime.matchAll(/ApprovedStackPlanSchema\b/g)]).toHaveLength(2);
    expect(runtime).toMatch(/\(reading === "stored" \? StoredStackPlanSchema : ApprovedStackPlanSchema\)\.safeParse\(revision\?\.plan\)/);
    expect(runtime).toMatch(/reading: "approved" \| "stored" = "approved",\s*\): Promise<ApprovedStackPlan \| null> \{/);
    expect([...runtime.matchAll(/"stored"/g)]).toHaveLength(4);
    expect([...runtime.matchAll(/, "stored"\)/g)]).toHaveLength(1);
    expect(runtime).toMatch(/if \(deploy\) st\.previous = await this\.#planOf\(ctx, st\.stack\.appliedRevisionId, "stored"\);/);
    expect(runtime).toMatch(/st\.plan = await this\.#planOf\(\s*ctx,\s*deploy \? \(ctx\.revisionId \?\? st\.stack\.desiredRevisionId\)/);
    // These three files, and no other, read a plan through `readAppStackPlan`: a fourth one must be read against ADR-0041
    // first, to say whether what it reads is sent or run (the whole rule) or only compared or shown (the stored one).
    expect(usersOf("readAppStackPlan")).toEqual([
      "api/src/app-stacks/app-stack-backup-runtime.ts",
      "api/src/app-stacks/app-stack-recovery.ts",
      "api/src/app-stacks/app-stack-runtime.ts",
    ]);
    expect([...api("app-stacks/app-stack-backup-runtime.ts").matchAll(/"stored"/g)]).toHaveLength(0);
    const recovery = api("app-stacks/app-stack-recovery.ts");
    expect([...recovery.matchAll(/"stored"/g)]).toHaveLength(1);
    expect(recovery).toMatch(/const previous = deploys \? await readAppStackPlan\(db, scope, stack\.appliedRevisionId, "stored"\) : null;/);
    // The plan of the deployment itself, the one the verdict judges, keeps the whole rule.
    expect([...recovery.matchAll(/ApprovedStackPlanSchema\.safeParse\(/g)]).toHaveLength(1);
    expect(recovery).toMatch(/const plan = await planOf\(deploys \? deployment\.revisionId/);
    const method = (from: string, to?: string): string => stacksService.slice(stacksService.indexOf(from), to === undefined ? undefined : stacksService.indexOf(to));
    expect(method("async #desired(", "async #appliedPlan(")).toMatch(/StoredStackPlanSchema\.safeParse\(revision\.plan\)/);
    expect(method("async #appliedPlan(")).toMatch(/StoredStackPlanSchema\.safeParse\(revision\.plan\)/);
    expect(method("async #rollbackCandidate(", "async #assertDomainTargets(")).toMatch(
      /StoredStackPlanSchema\.safeParse\(revision\.plan\);[^]*ApprovedStackPlanSchema\.safeParse\(revision\.plan\)\.success[^]*"revision_unusable"/,
    );
    expect([...api("app-templates/app-templates.service.ts").matchAll(/StoredAppTemplateSpecSchema\.safeParse\(/g)]).toHaveLength(1);
    expect(api("app-templates/app-templates.service.ts")).toMatch(/function summaryOf\([^{]*\{\s*const parsed = StoredAppTemplateSpecSchema\.safeParse\(/);
  });
});
