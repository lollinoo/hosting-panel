// Independent QA of the web side of HCP-SPEC-005 (application stacks): source scans over the new pages,
// components and BFF routes. Node-only: nothing is rendered, no mock is needed.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const web = path.resolve(__dirname, "..");
const src = path.join(web, "src");

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}
const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
const read = (f: string) => fs.readFileSync(f, "utf-8");
// Comments are prose, not code.
const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const adminRoutes = files(path.join(src, "app/api/admin/app-templates"));
const customerRoutes = files(path.join(src, "app/api/bff/orgs/[orgId]/app-stacks"));
const routeFiles = [...adminRoutes, ...customerRoutes];
// The /apps pages, and the one layout they share with the account pages (the pages are content only).
const appsPages = files(path.join(src, "app/(customer)/apps"));
const appsFiles = [...appsPages, path.join(src, "app/(customer)/layout.tsx")];
const customerFiles = [...appsFiles, ...files(path.join(src, "components/app-stacks"))];
const adminFiles = [
  ...files(path.join(src, "components/admin")).filter((f) => /\/(app-template-[^/]*|template-catalog\.tsx)$/.test(rel(f))),
  ...files(path.join(src, "app/admin/templates/apps")),
];
const allNew = [...routeFiles, ...customerFiles, ...adminFiles];

const EXPECTED_ROUTES = [
  "app/api/admin/app-templates/[templateId]/archive/route.ts",
  "app/api/admin/app-templates/[templateId]/route.ts",
  "app/api/admin/app-templates/[templateId]/versions/route.ts",
  "app/api/admin/app-templates/import-compose/route.ts",
  "app/api/admin/app-templates/route.ts",
  "app/api/admin/app-templates/validate/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/[action]/route.ts",
  // ADR-0038 K12: the nightly backup switch of an application.
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/backup-schedule/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/backup-targets/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/backups/[backupId]/restore/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/backups/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/components/[componentKey]/logs/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/domains/[domainId]/check/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/domains/[domainId]/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/domains/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/ha/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/links/[linkId]/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/links/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/managed-services/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/plan/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/replicas/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/secrets/route.ts",
  // ADR-0042: the runs of a task (read, and run now) and when it runs by itself.
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/tasks/[taskKey]/runs/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/tasks/[taskKey]/schedule/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/deleted-backups/[backupId]/install/route.ts",
  "app/api/bff/orgs/[orgId]/app-stacks/route.ts",
].sort();

describe("M6 web guards: the scans really see the new files", () => {
  it("covers every new page, component and route (a moved directory would make the scans vacuous)", () => {
    expect(routeFiles.length).toBe(EXPECTED_ROUTES.length);
    expect(appsPages.map(rel).sort()).toEqual(
      [
        "app/(customer)/apps/[stackId]/data/page.tsx",
        "app/(customer)/apps/[stackId]/domains/page.tsx",
        "app/(customer)/apps/[stackId]/layout.tsx",
        "app/(customer)/apps/[stackId]/logs/page.tsx",
        "app/(customer)/apps/[stackId]/page.tsx",
        "app/(customer)/apps/[stackId]/settings/page.tsx",
        "app/(customer)/apps/[stackId]/stack-read.tsx",
        "app/(customer)/apps/[stackId]/tasks/page.tsx",
        "app/(customer)/apps/new/[templateId]/page.tsx",
        "app/(customer)/apps/new/page.tsx",
        "app/(customer)/apps/not-found.tsx",
        "app/(customer)/apps/page.tsx",
      ],
    );
    expect(fs.existsSync(path.join(src, "app/(customer)/layout.tsx"))).toBe(true);
    expect(files(path.join(src, "components/app-stacks")).length).toBeGreaterThanOrEqual(14);
    expect(adminFiles.map(rel)).toEqual(
      expect.arrayContaining([
        "components/admin/template-catalog.tsx",
        "components/admin/app-template-editor.tsx",
        "components/admin/app-template-compose-import.tsx",
        "app/admin/templates/apps/page.tsx",
        "app/admin/templates/apps/import/page.tsx",
      ]),
    );
  });
});

describe("M6 web guards: browser-side hazards", () => {
  it.each([
    ["raw HTML injection", /dangerouslySetInnerHTML|\.innerHTML|\binnerHTML\b|insertAdjacentHTML|document\.write/],
    ["browser storage and cookies", /\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|document\.cookie/],
    ["eval-like code", /\beval\s*\(|new Function\s*\(/],
  ])("no new file uses %s", (_name, pattern) => {
    for (const f of allNew) expect(code(f), rel(f)).not.toMatch(pattern);
  });

  it("no route file mints a key: the Idempotency-Key is the browser's, never generated by the BFF", () => {
    for (const f of routeFiles) expect(code(f), rel(f)).not.toMatch(/randomUUID|uuid|Math\.random|nanoid/i);
  });

  it("a typed password or private value is read from its field through a ref at submit: no state slot for it, no controlled input (issue #136)", () => {
    for (const name of ["app-stack-domain-options", "app-stack-secrets", "app-stack-actions"]) {
      const c = code(path.join(src, `components/app-stacks/${name}.tsx`));
      const slots = [...c.matchAll(/const \[\s*(\w+)\s*,\s*set\w+\s*\]\s*=\s*useState/g)].map((x) => x[1]!);
      expect(slots.length, `${name}: the scan sees the state slots`).toBeGreaterThan(0);
      expect(slots.filter((n) => /password|secret|typed|value|token/i.test(n)), name).toEqual([]);
      const fields = (c.match(/<Input\b[\s\S]*?\/>/g) ?? []).filter((b) => /type="password"/.test(b));
      expect(fields.length, `${name}: the scan sees the password field`).toBe(1);
      for (const field of fields) {
        expect(field, name).toMatch(/\bref=/);
        expect(field, name).not.toMatch(/\b(value|defaultValue|onChange)=/);
      }
    }
  });

  it("the suggested password is drawn by the contracts' generator, held in no state and sent nowhere by its button (#347)", () => {
    const c = code(path.join(src, "components/app-stacks/route-password-suggest.tsx"));
    expect(c).toMatch(/\bgenerateAppRoutePassword\(\)/);
    expect(c).not.toMatch(/Math\.random|\bfetch\b|keyedSend|XMLHttpRequest|sendBeacon|console\./);
    const slots = [...c.matchAll(/const \[\s*(\w+)\s*,\s*set\w+\s*\]\s*=\s*useState/g)].map((x) => x[1]!);
    expect(slots.length, "the scan sees the state slots").toBeGreaterThan(0);
    expect(slots.filter((n) => /password|secret|typed|value|token/i.test(n))).toEqual([]);
    // It writes into the field of the form it sits in and has no field of its own.
    expect(c).not.toMatch(/<Input\b|<input\b/);
  });

  it("the browser never sets a secret value into a URL or query string", () => {
    for (const f of customerFiles) {
      expect(code(f), rel(f)).not.toMatch(/[?&](value|secret|password)=/i);
    }
  });
});

describe("M6 web guards: the BFF route inventory", () => {
  it("includes only the approved application routes, including the per-address DNS and certificate check", () => {
    expect(routeFiles.map(rel).sort()).toEqual(EXPECTED_ROUTES);
  });

  it("every app route goes through the shared forwarding helpers and exports only HTTP verbs", () => {
    for (const f of routeFiles) {
      const c = code(f);
      expect(c, rel(f)).toMatch(/\bforward(Idempotent|ToUpstream)\b/);
      expect(c, rel(f)).toMatch(/from "@\/lib\/bff-(idempotent|proxy)"/);
      // no hand-rolled upstream call that would skip session, CSRF or Origin checks
      expect(c, rel(f)).not.toMatch(/\bfetch(Upstream)?\s*\(/);
      expect(c, rel(f)).not.toMatch(/\bGET\b[^\n]*\bPOST\b[^\n]*=>|export (const|async function) (HEAD|OPTIONS)\b/);
      // Only the four synchronous replacement routes export PUT.
      const exportsPut = /export (const|async function) PUT\b/.test(c);
      expect(exportsPut, rel(f)).toBe(
        rel(f).endsWith("/tasks/[taskKey]/schedule/route.ts") ||
          rel(f).endsWith("/[stackId]/backup-schedule/route.ts") ||
          rel(f).endsWith("/[stackId]/backup-targets/route.ts") ||
          rel(f).endsWith("/[stackId]/ha/route.ts"),
      );
    }
  });

  it("routes that forward a body veto it with a contract schema (value import from @hosting-panel/contracts)", () => {
    for (const f of routeFiles) {
      const c = code(f);
      if (/"(POST|PUT|PATCH|DELETE)"/.test(c)) {
        expect(c, rel(f)).toMatch(/from "@hosting-panel\/contracts"/);
        expect(c, rel(f)).toMatch(/\.safeParse\(/);
      }
    }
  });

  it("every route with a path parameter validates the segments before building the upstream path", () => {
    for (const f of customerRoutes) {
      const c = code(f);
      if (!/\bparams\b/.test(c)) continue;
      // forwardIdempotent validates segments itself (passed as its 2nd argument); forwardToUpstream does not.
      if (/forwardToUpstream\(/.test(c)) expect(c, rel(f)).toMatch(/validatePathSegments\(/);
      if (/forwardIdempotent\(/.test(c)) expect(c, rel(f)).toMatch(/forwardIdempotent\(\s*req,\s*\{[^}]*\}/);
    }
  });

  it("the queueing-action route is closed over its own keys (__proto__ and constructor are unknown actions)", () => {
    const c = code(path.join(src, "app/api/bff/orgs/[orgId]/app-stacks/[stackId]/[action]/route.ts"));
    expect(c).toMatch(/Object\.hasOwn\(/);
    expect(c).not.toMatch(/\bin\s+APP_STACK_ACTIONS\b/);
    for (const a of ["deploy", "start", "stop", "restart", "upgrade", "rollback"]) expect(c).toMatch(new RegExp(`\\b${a}:`));
    for (const a of ["delete", "plan", "secrets", "domains", "logs", "ports", "backups", "git"]) expect(c).not.toMatch(new RegExp(`\\b${a}:\\s*\\{`));
  });

  it("only the synchronous routes carry no Idempotency-Key (secrets, domains, links, plan, logs, the schedule of a task, the nightly backup switch, replicas, ha, managed-services)", () => {
    const sync = ["secrets", "domains", "links", "plan", "components", "schedule", "backup-schedule", "backup-targets", "replicas", "ha", "managed-services"];
    for (const f of customerRoutes) {
      const r = rel(f);
      const isSync = sync.some((s) => r.includes(`/${s}/`) || r.includes(`/${s}`));
      const c = code(f);
      if (isSync) expect(c, r).not.toMatch(/forwardIdempotent/);
      else expect(c, r).toMatch(/forwardIdempotent/);
    }
  });
});

// Defence in depth: the API validates every body, the web tier is a second check. A route of the whole BFF tree that
// forwards a mutating call gives the helper a `body:` check, so a body that does not fit is a 400 before the API.
const apiRoot = path.join(src, "app/api");
const helperCall = /\b(forwardToUpstream|forwardIdempotent|forwardSiteCall|forwardAppFilesCall)\(/g;

/** The text between the bracket at `open` and its partner; a quoted string or template is skipped whole. */
function bracketed(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i += 1; text[i] !== c; i += 1) if (text[i] === "\\") i += 1;
    } else if ("([{".includes(c)) {
      depth += 1;
    } else if (")]}".includes(c)) {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced brackets");
}

/**
 * Whether the arguments of a helper call hold a `body:` check that runs for every method of the route: a property of
 * the options object that is an argument of its own. A check inside a conditional spread (`...(m === "PATCH" ? { body } : {})`)
 * or behind a method test (`m === "PATCH" ? { body } : {}`) leaves the other methods forwarding anything, so it does not
 * count. A method test inside the check itself (`body: (b) => m === "PATCH" ? schema.safeParse(b).success : emptyBody(b)`)
 * is a check for each method and does.
 */
function bodyChecked(args: string): boolean {
  const open: { char: string; argument: boolean }[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const c = args[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i += 1; i < args.length && args[i] !== c; i += 1) if (args[i] === "\\") i += 1;
    } else if ("([{".includes(c)) {
      const before = args.slice(0, i).trimEnd().slice(-1);
      open.push({ char: c, argument: open.length === 0 && (before === "" || before === ",") });
    } else if (")]}".includes(c)) {
      open.pop();
    } else if (open.length === 1 && open[0]!.char === "{" && open[0]!.argument && !/[\w$.]/.test(args[i - 1] ?? "")) {
      // `body: undefined`, or `undefined` as a branch of the value (`m === "PATCH" ? check : undefined`), checks nothing
      // for some method.
      const value = /^body\s*:([^,}]*)/.exec(args.slice(i))?.[1];
      if (value !== undefined && !/(?:^|[?:])\s*undefined\b/.test(value)) return true;
    }
  }
  return false;
}

/** "<route file under app/api> <METHOD>" for every mutating helper call, and whether the call carries a `body:` check. */
function mutatingCalls(): { entry: string; checked: boolean }[] {
  const calls: { entry: string; checked: boolean }[] = [];
  for (const f of files(apiRoot).filter((p) => p.endsWith("/route.ts"))) {
    const c = code(f);
    const name = rel(f).slice("app/api/".length);
    for (const m of c.matchAll(helperCall)) {
      const args = bracketed(c, (m.index ?? 0) + m[0].length - 1);
      const literal = /,\s*"(GET|POST|PUT|PATCH|DELETE)"\s*(?:,|$)/.exec(args)?.[1];
      if (literal === "GET") continue;
      // A method passed on by a local function: every mutating verb the file names is meant.
      const methods = literal ? [literal] : [...new Set([...c.matchAll(/"(POST|PUT|PATCH|DELETE)"/g)].map((x) => x[1]!))];
      const checked = bodyChecked(args);
      for (const method of methods) calls.push({ entry: `${name} ${method}`, checked });
    }
  }
  return calls;
}

// The routes below forward a mutating call with no `body:` check, as they were when this guard was written. The list
// may only shrink: give a route its check and delete its line; never add one.
const BODY_UNCHECKED = [
  "account/locale/route.ts PATCH",
  "account/password/route.ts POST",
  "account/totp/disable/route.ts POST",
  "account/totp/enable/route.ts POST",
  "account/totp/setup/route.ts POST",
  "admin/administrators/route.ts POST",
  "admin/backups/route.ts DELETE",
  "admin/backups/route.ts PATCH",
  "admin/backups/sites/[siteId]/restore/route.ts POST",
  "admin/backups/sites/[siteId]/run/route.ts POST",
  "admin/backups/test/route.ts POST",
  "admin/customer-account/route.ts POST",
  "admin/dns-provider/route.ts DELETE",
  "admin/dns-provider/route.ts PATCH",
  "admin/firewall/blocks/[blockId]/route.ts DELETE",
  "admin/firewall/blocks/route.ts POST",
  "admin/firewall/ports/[name]/close/route.ts POST",
  "admin/firewall/ports/[name]/open/route.ts POST",
  "admin/host-services/[service]/restart/route.ts POST",
  "admin/mail-relay/route.ts DELETE",
  "admin/mail-relay/route.ts PATCH",
  "admin/mail-relay/test/route.ts POST",
  "admin/notifications/channels/[channel]/route.ts DELETE",
  "admin/os-packages/refresh/route.ts POST",
  "admin/os-packages/upgrade/route.ts POST",
  "admin/panel-containers/[component]/restart/route.ts POST",
  "admin/sites/[siteId]/actions/route.ts POST",
  "admin/sites/[siteId]/domains/[domainId]/check/route.ts POST",
  "admin/sites/[siteId]/domains/[domainId]/primary/route.ts POST",
  "admin/sites/[siteId]/domains/[domainId]/route.ts DELETE",
  "admin/sites/[siteId]/domains/[domainId]/route.ts PATCH",
  "admin/sites/[siteId]/domains/route.ts POST",
  "admin/sites/[siteId]/image-update/route.ts POST",
  "admin/sites/[siteId]/owner/route.ts POST",
  "admin/sites/[siteId]/restart/route.ts POST",
  "admin/sites/[siteId]/route.ts DELETE",
  "admin/sites/[siteId]/support-access/route.ts POST",
  "admin/sites/[siteId]/terminal/route.ts POST",
  "admin/sites/[siteId]/tls-certificates/[certificateId]/route.ts DELETE",
  "admin/sites/route.ts POST",
  "admin/support-access/route.ts DELETE",
  "admin/terminal/[sessionId]/close/route.ts POST",
  "admin/terminal/[sessionId]/read/route.ts POST",
  "admin/terminal/[sessionId]/write/route.ts POST",
  "admin/tls-certificates/[certificateId]/route.ts DELETE",
  "admin/updates/components/[component]/apply/route.ts POST",
  "admin/updates/panel/apply/route.ts POST",
  "admin/updates/panel/check/route.ts POST",
  "admin/users/[userId]/reset-password/route.ts POST",
  "admin/users/[userId]/reset-totp/route.ts POST",
  "admin/users/[userId]/route.ts PATCH",
  "bff/orgs/[orgId]/managed-sites/[siteId]/database-users/[name]/grants/[database]/route.ts DELETE",
  "bff/orgs/[orgId]/managed-sites/[siteId]/database-users/[name]/grants/[database]/route.ts PUT",
  "bff/orgs/[orgId]/managed-sites/[siteId]/database-users/[name]/reset-password/route.ts POST",
  "bff/orgs/[orgId]/managed-sites/[siteId]/database-users/[name]/route.ts DELETE",
  "bff/orgs/[orgId]/managed-sites/[siteId]/databases/[name]/route.ts DELETE",
  "bff/orgs/[orgId]/managed-sites/[siteId]/domains/[domainId]/route.ts DELETE",
  "bff/orgs/[orgId]/managed-sites/[siteId]/sftp/users/[userId]/reset-password/route.ts POST",
  "bff/orgs/[orgId]/managed-sites/[siteId]/sftp/users/[userId]/route.ts DELETE",
  "bff/orgs/[orgId]/managed-sites/[siteId]/wordpress/import/files/route.ts DELETE",
  "bff/orgs/[orgId]/notifications/channels/[channel]/route.ts DELETE",
];

/** The entries of `a` that `b` does not hold. */
const without = (a: readonly string[], b: readonly string[]): string[] => a.filter((x) => !b.includes(x));

describe("M6 web guards: every BFF route that forwards a mutating call checks its body", () => {
  const calls = mutatingCalls();
  const unchecked = [...new Set(calls.filter((c) => !c.checked).map((c) => c.entry))];

  it("the scan sees the routes of the whole tree, checked and unchecked (a moved directory would make it vacuous)", () => {
    expect(calls.length).toBeGreaterThanOrEqual(100);
    expect(calls.filter((c) => c.checked).length).toBeGreaterThanOrEqual(50);
    expect(calls.map((c) => c.entry)).toEqual(
      expect.arrayContaining(["bff/orgs/[orgId]/app-stacks/route.ts POST", "admin/app-templates/route.ts POST", "admin/users/[userId]/route.ts PATCH"]),
    );
  });

  it("a route with a mutating call and no `body:` check is in the frozen list, and the list holds nothing else", () => {
    expect(without(unchecked, BODY_UNCHECKED), "give these routes a `body:` check (a schema of @hosting-panel/contracts, or emptyBody)").toEqual([]);
    expect(without(BODY_UNCHECKED, unchecked), "these routes check their body now: delete them from BODY_UNCHECKED").toEqual([]);
  });

  it("a `body:` check counts only when every method of the route runs it: a conditional spread or a method test around it does not", () => {
    const call = (options: string) => `req, "v1/admin/things/1", method, undefined, ${options}`;
    // Checks for every method.
    expect(bodyChecked(call("{ timeoutMs: 20_000, body: emptyBody }"))).toBe(true);
    expect(bodyChecked(call('{ body: (b: unknown) => (method === "PATCH" ? Schema.safeParse(b).success : emptyBody(b)) }'))).toBe(true);
    expect(bodyChecked('req, { path, method: "POST", body: emptyBody }')).toBe(true);
    // The check may answer with the parse result itself (#278): the refusal then names the wrong fields.
    expect(bodyChecked(call("{ timeoutMs: 20_000, body: (b) => Schema.safeParse(b) }"))).toBe(true);
    expect(bodyChecked(call("{ body: (b) => b === undefined || Schema.safeParse(b) }"))).toBe(true);
    expect(bodyChecked(call('{ body: (b: unknown) => (method === "PATCH" ? Schema.safeParse(b) : emptyBody(b)) }'))).toBe(true);
    expect(bodyChecked(call("{ timeoutMs: 20_000, idempotency: true, body: isImportBody }"))).toBe(true);
    // A check for the PATCH only: the DELETE of the same route forwards any body.
    expect(bodyChecked(call('{ timeoutMs: 20_000, ...(method === "PATCH" ? { body: (b: unknown) => Schema.safeParse(b).success } : {}) }'))).toBe(false);
    expect(bodyChecked(call('{ timeoutMs: 20_000, ...(method === "PATCH" ? { body: (b: unknown) => Schema.safeParse(b) } : {}) }'))).toBe(false);
    expect(bodyChecked(call('method === "PATCH" ? { body: emptyBody } : {}'))).toBe(false);
    // No check at all.
    expect(bodyChecked(call("{ timeoutMs: 20_000 }"))).toBe(false);
    expect(bodyChecked(call("{ body: undefined }"))).toBe(false);
    expect(bodyChecked(call('{ body: method === "PATCH" ? (b: unknown) => Schema.safeParse(b).success : undefined }'))).toBe(false);
    expect(bodyChecked(call('{ body: method === "PATCH" ? (b: unknown) => Schema.safeParse(b) : undefined }'))).toBe(false);
    expect(bodyChecked(call('{ headers: { body: "x" } }'))).toBe(false);
  });
});

// The routes above go through a helper. The ones below call `fetchUpstream` themselves, so nothing in a helper checks
// what they forward: the file itself must, with the API's schema or `emptyBody`, after it has read the body and before
// the call. (#259)

/**
 * `text` with every comment and the inside of every string or template text blanked, position for position. What is
 * left is code, so a word found in it is code: a comment or a string cannot stand in for a check.
 */
function scrubbed(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k += 1) if (out[k] !== "\n") out[k] = " ";
  };
  // Scans code from `start`; inside a template expression it stops at the `}` that closes it.
  const scan = (start: number, inTemplate: boolean): number => {
    let depth = 0;
    let i = start;
    while (i < text.length) {
      const c = text[i]!;
      if (c === "/" && text[i + 1] === "/") {
        const end = text.indexOf("\n", i);
        const stop = end === -1 ? text.length : end;
        blank(i, stop);
        i = stop;
      } else if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) throw new Error(`unterminated comment at ${i}`);
        blank(i, end + 2);
        i = end + 2;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (text[j] !== c) {
          if (j >= text.length || text[j] === "\n") throw new Error(`unterminated string at ${i}`);
          j += text[j] === "\\" ? 2 : 1;
        }
        blank(i + 1, j);
        i = j + 1;
      } else if (c === "`") {
        i = template(i);
      } else if (c === "}" && inTemplate && depth === 0) {
        return i;
      } else {
        if (c === "{") depth += 1;
        if (c === "}") depth -= 1;
        i += 1;
      }
    }
    if (inTemplate) throw new Error("unterminated template expression");
    return i;
  };
  // The text of a template is blanked; its `${ }` expressions are code.
  const template = (open: number): number => {
    let i = open + 1;
    while (i < text.length && text[i] !== "`") {
      if (text[i] === "\\") {
        blank(i, i + 2);
        i += 2;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        blank(i, i + 2);
        const close = scan(i + 2, true);
        blank(close, close + 1);
        i = close + 1;
      } else {
        blank(i, i + 1);
        i += 1;
      }
    }
    if (i >= text.length) throw new Error(`unterminated template at ${open}`);
    return i + 1;
  };
  scan(0, false);
  return out.join("");
}

/** The index after the type arguments that start at `open` (a `<`); an arrow's `>` does not close them. */
function afterTypeArguments(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "<") depth += 1;
    else if (text[i] === ">" && text[i - 1] !== "=") depth -= 1;
    if (depth === 0) return i + 1;
  }
  throw new Error("unbalanced type arguments");
}

const HANDLER = /\bexport\s+(?:async\s+)?function\s+\w+|\bexport\s+const\s+\w+\s*=/g;
const BODY_READ = /\b(?:readBoundedJsonBody|readBoundedText)\s*\(|\.(?:json|text|formData|arrayBuffer|blob)\s*\(/;
const BODY_CHECK = /\.safeParse\s*\(|\bemptyBody\s*\(/;

/**
 * The mutating `fetchUpstream` calls of a route file (no `method` is a GET; a method that is not a literal is taken as
 * mutating and named "?"), and whether the handler that holds the call reads the body and then checks it, before the call.
 */
function directCalls(text: string): { method: string; checked: boolean }[] {
  const clean = scrubbed(text);
  const handlers = [...clean.matchAll(HANDLER)].map((m) => m.index ?? 0);
  const calls: { method: string; checked: boolean }[] = [];
  for (const m of clean.matchAll(/\bfetchUpstream\b/g)) {
    const at = m.index ?? 0;
    let i = at + m[0].length;
    const skipSpace = () => {
      while (/\s/.test(clean[i] ?? "")) i += 1;
    };
    skipSpace();
    if (clean[i] === "<") i = afterTypeArguments(clean, i);
    skipSpace();
    if (clean[i] !== "(") continue; // the import, a type, a name in passing
    const args = bracketed(clean, i);
    const literal = /\bmethod\s*:\s*(["'])( *)\1/.exec(args);
    let method = /\bmethod\b/.test(args) ? "?" : "GET";
    if (literal) {
      const from = i + 1 + literal.index + literal[0].indexOf(literal[1]!) + 1;
      method = text.slice(from, from + literal[2]!.length).toUpperCase();
    }
    if (method === "GET" || method === "HEAD") continue;
    const before = clean.slice(Math.max(0, ...handlers.filter((h) => h < at)), at);
    // OAuth redirects supply validated query parameters to a GET handler.
    const read = /export async function GET\b/.test(before)
      ? /new URL\(req\.url\)\.searchParams\b/.exec(before) ?? BODY_READ.exec(before)
      : BODY_READ.exec(before);
    calls.push({ method, checked: read !== null && BODY_CHECK.test(before.slice(read.index + read[0].length)) });
  }
  return calls;
}

/** "<route file under app/api> <METHOD>" for every mutating direct call of the tree, and whether it checks its body. */
function directMutatingCalls(): { entry: string; checked: boolean }[] {
  return files(apiRoot)
    .filter((f) => f.endsWith("/route.ts"))
    .flatMap((f) => directCalls(read(f)).map((c) => ({ entry: `${rel(f).slice("app/api/".length)} ${c.method}`, checked: c.checked })));
}

// The mutating direct calls that check no body, and why none is needed. Frozen like BODY_UNCHECKED: a route that gets a
// check leaves the list, and one must never be added (give the route the schema of the API instead).
const DIRECT_CALL_UNCHECKED: Record<string, string> = {
  "bff/orgs/[orgId]/secrets/[secretId]/route.ts DELETE": "it reads and forwards no body: the secret is named by the path",
  "session/login/route.ts POST": "it forwards the three credential fields it picks out of the body, never the body; the API validates them",
  "session/logout/route.ts POST": "it forwards no body: the revoked token is the one of the session",
  "session/password-reset/request/route.ts POST": "it forwards the one field (`email`) it picks out of an object body, never the body",
  "session/password-reset/confirm/route.ts POST": "it forwards the two fields (`token`, `newPassword`) it picks out of an object body, never the body",
};

describe("M6 web guards: every BFF route that calls the API itself checks the body it forwards", () => {
  const calls = directMutatingCalls();
  const unchecked = [...new Set(calls.filter((c) => !c.checked).map((c) => c.entry))];

  it("the scan sees the direct calls of the whole tree, checked and unchecked (a moved directory would make it vacuous)", () => {
    expect(calls.length).toBeGreaterThanOrEqual(20);
    expect(calls.filter((c) => c.checked).length).toBeGreaterThanOrEqual(15);
    expect(calls.map((c) => c.entry)).toEqual(
      expect.arrayContaining([
        "bff/hosts/[hostId]/allocations/route.ts POST",
        "bff/orgs/[orgId]/managed-sites/[siteId]/route.ts DELETE",
        "bff/orgs/[orgId]/secrets/route.ts POST",
        "bff/orgs/[orgId]/sites/route.ts POST",
        "bff/orgs/[orgId]/managed-sites/[siteId]/backups/route.ts POST",
        "bff/orgs/[orgId]/managed-sites/[siteId]/databases/phpmyadmin/route.ts POST",
        "session/login/route.ts POST",
      ]),
    );
  });

  it("a direct mutating call is checked in its handler, or it is in the frozen list with its reason, and the list holds nothing else", () => {
    const listed = Object.keys(DIRECT_CALL_UNCHECKED);
    expect(without(unchecked, listed), "read the body, then check it with the schema of @hosting-panel/contracts (or emptyBody), before fetchUpstream").toEqual([]);
    expect(without(listed, unchecked), "these calls check their body now (or are gone): delete them from DIRECT_CALL_UNCHECKED").toEqual([]);
    for (const [entry, reason] of Object.entries(DIRECT_CALL_UNCHECKED)) expect(reason.length, entry).toBeGreaterThan(20);
  });

  it("a comment, a string or a check in the wrong place is no check", () => {
    const handler = (inner: string, name = "POST") => `export async function ${name}(req: Request) {\n${inner}\n}\n`;
    const call = 'await fetchUpstream("v1/things", { method: "POST", accessToken: "t", body });';
    const read = "const read = await readBoundedJsonBody(req, { requireJsonBody: true });\nconst body = read.body;";
    const verdicts = (text: string) => directCalls(text).map((c) => `${c.method}:${c.checked}`);
    const callback = 'export async function GET(req) { const params = new URL(req.url).searchParams; Schema.safeParse(params); fetchUpstream(path, { method: "POST" }); }';
    expect(verdicts(callback)).toEqual(["POST:true"]);
    expect(verdicts(callback.replace("Schema.safeParse(params);", ""))).toEqual(["POST:false"]);
    expect(verdicts(callback.replace("function GET", "function POST"))).toEqual(["POST:false"]);

    // Read, checked, called.
    expect(verdicts(handler(`${read}\nif (!Schema.safeParse(body).success) return bad();\n${call}`))).toEqual(["POST:true"]);
    expect(verdicts(handler(`${read}\nif (!emptyBody(body)) return bad();\n${call}`))).toEqual(["POST:true"]);
    expect(verdicts(handler(`const raw = await readBoundedText(req, 10);\nif (!Schema.safeParse(JSON.parse(raw)).success) return bad();\n${call}`))).toEqual(["POST:true"]);
    expect(verdicts(handler(`${read}\nif (!Schema.safeParse(body).success) return bad();\nawait fetchUpstream<{ data: X }>("v1/things", { method: "PATCH", body });`))).toEqual(["PATCH:true"]);
    // The parse result kept and its failure answered with the details (#259): the same check.
    const parsed = "const checked = Schema.safeParse(body);\nif (!checked.success) return invalid(checked.error);";
    expect(verdicts(handler(`${read}\n${parsed}\n${call}`))).toEqual(["POST:true"]);
    expect(verdicts(handler(`${read}\nconst checked = Schema.safeParse({ ...(body as Record<string, unknown>), hostId });\nif (!checked.success) return invalid(checked.error);\n${call}`))).toEqual(["POST:true"]);
    // No check, or a check that only looks like one.
    expect(verdicts(handler(`${read}\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n// ${parsed.replace("\n", "\n// ")}\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\nconst why = "const checked = Schema.safeParse(body); invalid(checked.error)";\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${parsed}\n${read}\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n${call}\n${parsed}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n${parsed}`, "GET") + handler(`${read}\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n// if (!Schema.safeParse(body).success) return bad();\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n/* Schema.safeParse(body); emptyBody(body); */\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\nconst why = "Schema.safeParse(body) and emptyBody(body)";\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\nconst why = 'it\\'s emptyBody(body)';\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\nconst why = \`emptyBody(body) and \${"Schema.safeParse(body)"}\`;\n${call}`))).toEqual(["POST:false"]);
    // A check that runs before the body is read, or after the call, or in another handler, checks nothing the call sends.
    expect(verdicts(handler(`if (!Schema.safeParse(params).success) return bad();\n${read}\n${call}`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\n${call}\nSchema.safeParse(body);`))).toEqual(["POST:false"]);
    expect(verdicts(handler(`${read}\nSchema.safeParse(body);`, "GET") + handler(`${read}\n${call}`))).toEqual(["POST:false"]);
    // A check in a template expression is code, so it counts.
    expect(verdicts(handler(`${read}\nconst x = \`\${emptyBody(body)}\`;\n${call}`))).toEqual(["POST:true"]);
    // Only a call counts: a mention, an import and a GET are not.
    expect(verdicts('import { fetchUpstream } from "@/lib/upstream";\n' + handler("// await fetchUpstream(\"v1/x\", { method: \"POST\" });\nconst s = \"fetchUpstream(\";"))).toEqual([]);
    expect(verdicts(handler('await fetchUpstream("v1/x", { accessToken: "t" });'))).toEqual([]);
    expect(verdicts(handler('await fetchUpstream("v1/x", { method: "GET", accessToken: "t" });'))).toEqual([]);
    // A method that is not a literal may be any: it is taken as mutating.
    expect(verdicts(handler(`${read}\nawait fetchUpstream("v1/x", { method, body });`))).toEqual(["?:false"]);
    expect(verdicts(handler(`${read}\nawait fetchUpstream("v1/x", { method: verb, body });`))).toEqual(["?:false"]);
  });
});

// Application backups shipped with ADR-0038: their two routes are in the inventory above.
describe("M6 web guards: no UI for Wave P or Wave G", () => {
  const banned = /stackPublicPortsAvailable|gitBuildsAvailable|\/ports\b|\/git\b|publicPort|gitUrl|gitRef|buildContext/;
  it("none of the new files mentions the future waves", () => {
    for (const f of allNew) expect(code(f), rel(f)).not.toMatch(banned);
  });

  it("the only capability flag the customer files read is applicationStacksAvailable", () => {
    for (const f of customerFiles) {
      const flags = [...code(f).matchAll(/\b(application\w+Available|stack\w+Available|git\w+Available)\b/g)].map((m) => m[1]);
      for (const flag of flags) expect(flag, rel(f)).toBe("applicationStacksAvailable");
    }
  });

  it("the admin files read only applicationTemplatesAvailable", () => {
    for (const f of adminFiles) {
      const flags = [...code(f).matchAll(/\b(application\w+Available|stack\w+Available|git\w+Available)\b/g)].map((m) => m[1]);
      for (const flag of flags) expect(flag, rel(f)).toBe("applicationTemplatesAvailable");
    }
  });
});

describe("M6 web guards: the organisation never comes from the URL", () => {
  it("no /apps file reads an org id from params, searchParams or a cookie, and the folder has no [org…] segment", () => {
    const pages = appsFiles;
    expect(pages.length).toBeGreaterThanOrEqual(6);
    for (const f of pages) {
      const c = read(f);
      const r = rel(f);
      expect(c, r).not.toMatch(/params\b[^\n;]*\b(orgId|organizationId|orgSlug)\b|\b(orgId|organizationId|orgSlug)\b[^\n;]*=\s*await\s+(params|searchParams)/i);
      expect(r.includes("[org"), r).toBe(false);
      expect(c, r).not.toMatch(/searchParams/);
      // `loadStack` (stack-read.tsx) is where an application's pages ask for the context; its own check is below.
      if (/\borgId\b/.test(c)) expect(c, r).toMatch(/getCustomerContext\(\)|loadStack\(/);
      expect([...c.matchAll(/cookies\(\)\)?\.get\(([^)]+)\)/g)], r).toEqual([]);
    }
  });

  it("customer components never take an org id from a cookie or location", () => {
    for (const f of files(path.join(src, "components/app-stacks"))) {
      expect(code(f), rel(f)).not.toMatch(/cookies\(\)|location\.(pathname|search|href)|useSearchParams|useParams/);
    }
  });

  it("every /apps page runs through the customer context (the shell does the login and support guards)", () => {
    for (const f of appsFiles.filter((p) => /(page|layout)\.tsx$/.test(p))) {
      expect(code(f), rel(f)).toMatch(/getCustomerContext\(\)|loadStack\(/);
    }
    expect(code(path.join(src, "app/(customer)/apps/[stackId]/stack-read.tsx"))).toMatch(/getCustomerContext\(\)/);
  });
});

describe("M6 web guards: what a customer is never shown", () => {
  it("no customer file renders the API's errorMessage or a raw error message", () => {
    for (const f of customerFiles) {
      const c = code(f);
      expect(c, rel(f)).not.toMatch(/\.errorMessage\b|\berror\.message\b|\berr\.message\b|\be\.message\b/);
    }
  });

  it("the progress view never renders the English `label` of an operation step (catalog texts only)", () => {
    for (const f of customerFiles.filter((p) => /progress|actions|delete|status/.test(path.basename(p)))) {
      expect(code(f), rel(f)).not.toMatch(/\b(step|s|st)\.label\b/);
    }
  });

  it("the page-level and shell files render no server error object directly", () => {
    for (const f of appsFiles) {
      expect(code(f), rel(f)).not.toMatch(/JSON\.stringify\((error|err|result|res)\b|\.stack\b/);
    }
  });
});

describe("M6 web guards: the copy scan covers the new folders", () => {
  const uiCopy = read(path.join(web, "test/ui-copy.test.ts"));
  const dirsBlock = uiCopy.match(/const dirs = \[([\s\S]*?)\]\.map/)?.[1] ?? "";
  const sectionsBlock = uiCopy.match(/const sections = \[([\s\S]*?)\] as const/)?.[1] ?? "";

  it("ui-copy.test.ts scans app/(customer) (the /apps pages and their layout) and components/app-stacks", () => {
    expect(dirsBlock).toContain('"app/(customer)"');
    expect(dirsBlock).toContain('"components/app-stacks"');
  });

  it("ui-copy.test.ts scans the `apps` message section", () => {
    expect(sectionsBlock).toMatch(/"apps"/);
  });

  it("the old dirs are still scanned (the edit only added)", () => {
    for (const d of ["app/(customer)/sites", "components/customer", "components/shared"]) expect(dirsBlock).toContain(`"${d}"`);
  });
});
