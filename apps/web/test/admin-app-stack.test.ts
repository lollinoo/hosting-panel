// ADR-0041: the server administrator's page of a customer's application, the logs of its components and the
// terminal in one component. The site terminal's own checks stay in admin-terminal.test.ts and m5c-web-qa.test.ts.
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TERMINAL_END_REASONS,
  TERMINAL_REFUSALS,
  type AdminAppStackBackupDto,
  type AdminAppStackBackupsDto,
  type AdminAppStackDto,
  type AdminBackupTargetDto,
  APP_STACK_STATUSES,
  appStackEnqueueTarget,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const fetchUpstream = vi.fn();
const getSessionFromRequest = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...a: unknown[]) => getSessionFromRequest(...a),
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...a: unknown[]) => getRequestLocale(...a) }));
// Radix renders its content through a portal, which static markup skips: a stand-in that honours `open`.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? children : null),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  useRouter: () => router,
  usePathname: () => "/admin/sites",
  useSearchParams: () => new URLSearchParams(),
}));

import AdminAppStackPage from "@/app/admin/apps/[stackId]/page";
import AdminAppStackTerminalPage, { generateMetadata as terminalTitle } from "@/app/admin/apps/[stackId]/terminal/[componentKey]/page";
import * as backupTargetsRoute from "@/app/api/admin/app-stacks/[stackId]/backup-targets/route";
import * as logsRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/logs/route";
import * as recreateRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/recreate/route";
import * as terminalRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/terminal/route";
import { AppStackBackupDestinations } from "@/components/admin/app-stack-backup-destinations";
import { TerminalConsole } from "@/components/admin/terminal-console";
import {
  ADMIN_BACKUPS_POLL_LIMIT_MS,
  ADMIN_BACKUPS_POLL_MS,
  AdminAppStackBackups,
  adminAppStackBackupsBusy,
  withArchivePreparing,
} from "@/components/app-stacks/admin-app-stack-backups";
import { AdminAppStackComponents } from "@/components/app-stacks/admin-app-stack-components";
import { AdminAppStackRecreate, canConfirmRecreate } from "@/components/app-stacks/admin-app-stack-recreate";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { appStackBackupProblemText } from "@/components/app-stacks/app-stack-view";
import { formatTime } from "@/components/shared/local-time";
import { Button } from "@/components/ui/button";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { menusOf } from "./menu-helpers";
import { endText, terminalErrorText } from "@/lib/terminal-session";

const STACK = "stk_a1";
const SID = `term_${"0123456789abcdef".repeat(2)}`;
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }))
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"');

// Calls a client component once with a stand-in hook dispatcher, so its handlers can be run without a DOM.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : typeof v === "function" ? (v as () => unknown)() : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useCallback: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useContext: () => ctx,
    use: () => ctx,
    useId: () => "id",
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number" ? String(node)
    : Array.isArray(node) ? node.map(textOf).join("")
    : isValidElement(node) ? textOf((node.props as Record<string, unknown>).children) : "";
const ev = { preventDefault() {} };

const fetchMock = vi.fn();
const answer = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const err = (code: string, details: unknown[] = []) => ({ error: { code, message: "m", requestId: "r", retryable: false, details } });

const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const fail = (status: number, code?: string) => ({ ok: false, status, error: code ? { error: { code } } : null });

const stack = (over: Partial<AdminAppStackDto> = {}): AdminAppStackDto => ({
  id: STACK,
  name: "notes",
  organizationId: "org_beta",
  organizationName: "Beta",
  templateId: "atpl_notes",
  templateName: "Notes",
  versionNumber: 3,
  status: "running",
  primaryHostname: "notes.apps.example.test",
  olderSettings: false,
  components: [
    { key: "web", health: "healthy", profile: "standard" },
    { key: "cache", health: "unhealthy", profile: "strict" },
  ],
  volumes: [{ key: "data" }],
  ...over,
});

const BACKUP = "sbak_0123456789abcdef01234567";
const TARGET_A = `bkt_${"a".repeat(32)}`;
const TARGET_B = `bkt_${"b".repeat(32)}`;
const backupRow = (over: Partial<AdminAppStackBackupDto> = {}): AdminAppStackBackupDto => ({
  id: BACKUP,
  kind: "manual",
  startedAt: "2026-11-22T10:00:00.000Z",
  sizeBytes: 5 * 2 ** 20,
  destinations: [{ targetId: TARGET_A, name: "Offsite", kind: "s3" }],
  archive: null,
  ...over,
});
const backupList = (backups: AdminAppStackBackupDto[] = [backupRow()], available = true): AdminAppStackBackupsDto => ({ available, backups });
const target = (id: string, kind: "local" | "s3", name: string, over: Partial<AdminBackupTargetDto> = {}): AdminBackupTargetDto => ({
  id,
  kind,
  name,
  enabled: true,
  customerSelectable: false,
  legacy: false,
  archivedAt: null,
  retentionDays: null,
  s3: kind === "s3" ? { endpoint: "https://LEAK-endpoint.example.test", region: "eu-1", bucket: "LEAK-bucket", prefix: "LEAK-prefix", accessKeyId: "LEAK-key", secretAccessKeySet: true } : null,
  local: kind === "local" ? { root: "/LEAK-root", initializedAt: null } : null,
  lastTest: null,
  usage: { policies: [], copies: 0, applications: 0 },
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: "2026-11-01T10:00:00Z",
  ...over,
});
const TARGETS = [
  target("bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "local", "Disk of the server"),
  target("bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "s3", "Offsite"),
  target("bkt_cccccccccccccccccccccccccccccccc", "s3", "Cold storage"),
  target("bkt_dddddddddddddddddddddddddddddddd", "s3", "Paused one", { enabled: false }),
  target("bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "s3", "Old bucket", { enabled: false, archivedAt: "2026-11-20T10:00:00Z" }),
];
const listing = (targets: AdminBackupTargetDto[] = TARGETS) => ok({ targets, localRootConfigured: true });

// What the page reads, by address: the application, its backups (#61), the destinations chosen for it (null: the
// default ones) and the server's destinations.
const serve = (over: { stack?: unknown; backups?: unknown; choice?: unknown; targets?: unknown } = {}) =>
  fetchUpstream.mockImplementation(async (path: string) => {
    if (path === `v1/admin/app-stacks/${STACK}`) return over.stack ?? ok(stack());
    if (path === `v1/admin/app-stacks/${STACK}/backups`) return over.backups ?? ok(backupList());
    if (path === `v1/admin/app-stacks/${STACK}/backup-targets`) return over.choice ?? ok({ targetIds: null });
    if (path === "v1/admin/backup-targets") return over.targets ?? listing();
    throw new Error(`unexpected read: ${path}`);
  });
/** The application and its backups; every other read answers as usual. */
const serveBackups = (stackAnswer: unknown, backupsAnswer: unknown) => serve({ stack: stackAnswer, backups: backupsAnswer });

beforeEach(() => {
  fetchUpstream.mockReset();
  getSessionFromRequest.mockReset().mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  getServerSession.mockReset().mockResolvedValue({ accessToken: "tok", csrfToken: "csrf", user: { isServerAdmin: true } });
  getRequestLocale.mockReset().mockResolvedValue("en");
  fetchMock.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------
describe("the page of one application", () => {
  const page = async (m: Messages = en, stackId = STACK, download?: string) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    const searchParams = Promise.resolve(download === undefined ? {} : { download });
    return html(m, (await AdminAppStackPage({ params: Promise.resolve({ stackId }), searchParams })) as ReactElement);
  };

  it.each(locales)("shows whose it is, its template, its address and its state (%s)", async (_l, m) => {
    serve();
    const out = await page(m);
    // The application first: nothing else is read for one that does not exist.
    const reads = fetchUpstream.mock.calls.map((c) => c[0] as string);
    expect(reads[0]).toBe(`v1/admin/app-stacks/${STACK}`);
    expect([...reads].sort()).toEqual(
      [
        `v1/admin/app-stacks/${STACK}`,
        `v1/admin/app-stacks/${STACK}/backups`,
        `v1/admin/app-stacks/${STACK}/backup-targets`,
        "v1/admin/backup-targets",
      ].sort(),
    );
    expect(out).toContain(">notes</h1>");
    expect(out).toContain(`>${m.admin.appTemplates.stackStatus.running}<`);
    // The customer, the template and the address are the facts of the details panel.
    expect(out).toContain(`>${m.admin.appStack.detailsTitle}<`);
    expect(out).toMatch(new RegExp(`>${m.admin.appStack.customer}</dt><dd[^>]*>Beta</dd>`));
    expect(out).toContain(`>${format(m.admin.sites.templateVersion, { name: "Notes", version: 3 })}</dd>`);
    expect(out).toContain(">notes.apps.example.test</dd>");
    // The kind sits beside the state in the header, and no link back is drawn: the shell's navigation is the way.
    expect(out).toContain(`>${m.admin.appStack.kind}<`);
  });

  it.each(locales)("lists each component with its health, and a menu with the link to its terminal (%s)", async (_l, m) => {
    serve();
    const out = (await page(m)).split(`>${m.admin.appStack.logsTitle}<`)[0]!; // the components, before the logs and the backups
    const rows = out.split("<tr").slice(2); // after the heading row
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">web<");
    expect(rows[0]).toContain(`>${m.apps.health.healthy}<`);
    expect(rows[0]).toContain(`aria-label="${format(m.admin.appStack.actionsFor, { component: "web" })}"`);
    expect(rows[1]).toContain(">cache<");
    expect(rows[1]).toContain(`>${m.apps.health.unhealthy}<`);
    expect(rows[1]).toContain(`aria-label="${format(m.admin.appStack.actionsFor, { component: "cache" })}"`);
    for (const row of rows) expect(row.split("</tr>")[0]).not.toContain("<form");
  });

  it.each(locales)("offers the logs of its components and says the reads are recorded (%s)", async (_l, m) => {
    serve();
    const out = await page(m);
    expect(out).toContain(m.admin.appStack.logsHint);
    expect(out).toContain(`>${m.apps.logs.load}<`);
    expect(out).toContain('<option value="web"');
    expect(out).toContain('<option value="cache"');
  });

  it.each(locales)("has a Files section between the logs and the backups that opens nothing while the application runs (ADR-0045, %s)", async (_l, m) => {
    serve({ stack: ok(stack()) });
    const out = await page(m);
    const files = out.split(`>${m.admin.appStack.files.title}<`)[1]!.split(`>${m.admin.appStack.backups.title}<`)[0]!;
    expect(out.indexOf(`>${m.admin.appStack.logsTitle}<`)).toBeLessThan(out.indexOf(`>${m.admin.appStack.files.title}<`));
    expect(out.indexOf(`>${m.admin.appStack.files.title}<`)).toBeLessThan(out.indexOf(`>${m.admin.appStack.backups.title}<`));
    expect(out).toContain(m.admin.appStack.files.hint);
    expect(files).toContain(m.admin.appStack.files.notStopped);
    expect(files).not.toContain('role="toolbar"');
    expect(files).not.toContain('type="file"');
  });

  it.each(locales)("opens the file browser of a stopped application on its volume, through the administrator's routes (ADR-0045, %s)", async (_l, m) => {
    serve({ stack: ok(stack({ status: "stopped", volumes: [{ key: "data" }, { key: "uploads" }] })) });
    const out = await page(m);
    const files = out.split(`>${m.admin.appStack.files.title}<`)[1]!.split(`>${m.admin.appStack.backups.title}<`)[0]!;
    expect(files).not.toContain(m.admin.appStack.files.notStopped);
    expect(files).toContain('role="toolbar"');
    expect(files).toContain(`>${m.admin.appStack.files.volume}</label>`);
    expect(files).toContain('<option value="data"');
    expect(files).toContain('<option value="uploads"');
    expect(files).not.toContain(m.site.files.sftpLink);
  });

  it.each(locales)("says there is no data folder to open for a stopped application without a volume (ADR-0045, %s)", async (_l, m) => {
    serve({ stack: ok(stack({ status: "stopped", volumes: [] })) });
    expect(await page(m)).toContain(m.admin.appStack.files.noVolumes);
  });

  it.each(locales)("says, in a neutral line, that its containers have settings of an earlier release, and only then (#172, %s)", async (_l, m) => {
    serve({ stack: ok(stack({ olderSettings: true })) });
    const older = await page(m);
    expect(older).toContain(m.admin.appStack.olderSettings);
    expect(older).not.toContain('role="alert"');
    serve();
    expect(await page(m)).not.toContain(m.admin.appStack.olderSettings);
  });

  it("an application without an address says so", async () => {
    serve({ stack: ok(stack({ primaryHostname: null })) });
    expect(await page()).toContain(`>${en.admin.appStack.noAddress}</dd>`);
  });

  it("shows no parameter, private value, plan or id of the engine: only what the answer's fields carry", async () => {
    serve({ stack: ok({ ...stack(), parameters: [{ key: "k", value: "LEAK-1" }], plan: "LEAK-2", containerId: "LEAK-3" }) });
    const out = await page();
    expect(out).not.toContain("LEAK-");
    expect(out).not.toContain("org_beta");
  });

  it("an unknown application is the not-found page; a stack id that is not one path segment never reaches the API", async () => {
    serve({ stack: fail(404, "NOT_FOUND") });
    await expect(page()).rejects.toThrow("NOT_FOUND");
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    fetchUpstream.mockClear();
    for (const bad of ["a/b", "../x", "a.b", ""]) await expect(page(en, bad)).rejects.toThrow("NOT_FOUND");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each(locales)("applications off on this server, and a failed read, each have their own sentence (%s)", async (_l, m) => {
    serve({ stack: fail(422, "NOT_SUPPORTED") });
    const off = await page(m);
    expect(off).toContain(m.admin.appStack.notAvailable);
    expect(off).not.toContain("<table");
    serve({ stack: fail(500, "INTERNAL_ERROR") });
    const failed = await page(m);
    expect(failed).toContain(m.shell.loadErrorTitle);
    expect(failed).toMatch(new RegExp(`<h1[^>]*>${m.admin.appStack.title}</h1>`));
    expect(failed).not.toContain(m.admin.appStack.notAvailable);
    // An application that is not on this server asks for nothing more: one read each.
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  const bk = (m: Messages) => m.admin.appStack.backups;
  const whenOf = (iso: string, m: Messages) => formatTime(iso, m === en ? "en" : "it", "UTC");

  it.each(locales)("has a Backups section: when, kind and destination of each good backup, and a menu to download it (%s)", async (_l, m) => {
    serveBackups(
      ok(stack()),
      ok(
        backupList([
          backupRow({ destinations: [{ targetId: TARGET_A, name: "Offsite", kind: "s3" }] }),
          backupRow({
            id: "sbak_aaaaaaaaaaaaaaaaaaaaaaaa",
            kind: "scheduled",
            startedAt: "2026-11-21T01:30:00.000Z",
            destinations: [{ targetId: TARGET_B, name: "Local disk", kind: "local" }],
          }),
        ]),
      ),
    );
    const out = await page(m);
    expect(out).toContain(`>${bk(m).title}</`);
    expect(out).toContain(bk(m).hint);
    expect(out).toContain(`>${bk(m).kind.manual}<`);
    expect(out).toContain(`>${bk(m).kind.scheduled}<`);
    expect(out).toContain(">Offsite<");
    expect(out).toContain(">Local disk<");
    expect(out).toContain(whenOf("2026-11-22T10:00:00.000Z", m));
    expect(out).toContain(whenOf("2026-11-21T01:30:00.000Z", m));
    // Each row has its own menu, named after the backup's time; the download is an item of it (see the menu tests below).
    expect(out).toContain(`aria-label="${format(bk(m).actionsFor, { date: whenOf("2026-11-22T10:00:00.000Z", m) })}"`);
    expect(out).toContain(`aria-label="${format(bk(m).actionsFor, { date: whenOf("2026-11-21T01:30:00.000Z", m) })}"`);
    // One archive is kept per application: said when there is more than one backup to ask it for.
    expect(out).toContain(bk(m).onlyOne);
  });

  it.each(locales)("says the archive holds raw files, may hold passwords, and that nothing here starts a backup or a restore (%s)", async (_l, m) => {
    serve();
    const hint = bk(m).hint;
    // The facts the owner asked the page to state: a tar archive, the raw data files (not a SQL dump), the passwords.
    expect(hint).toMatch(/tar/);
    expect(hint).toMatch(/SQL/);
    expect(hint).toMatch(/password/i);
    expect(hint).toMatch(m === en ? /starts no backup and no restore/ : /non avvia nessun backup né ripristino/);
    const out = await page(m);
    expect(out).toContain(hint);
    expect(out).not.toContain(m.apps.backups.create);
    expect(out).not.toContain(m.apps.backups.restore);
  });

  it.each(locales)("an archive being prepared says so and offers no second download; a ready one is a link to the file, with its time (%s)", async (_l, m) => {
    const readyUntil = "2026-11-22T11:30:00.000Z";
    serveBackups(ok(stack()), ok(backupList([backupRow({ archive: { status: "preparing", readyUntil: null, problem: null } })])));
    const preparing = await page(m);
    expect(preparing).not.toContain(bk(m).onlyOne);
    expect(preparing).toContain(bk(m).preparing);
    // No menu while it is preparing, so no second download can be asked.
    expect(preparing).not.toContain(`aria-label="${format(bk(m).actionsFor, { date: whenOf("2026-11-22T10:00:00.000Z", m) })}"`);

    serveBackups(ok(stack()), ok(backupList([backupRow({ archive: { status: "ready", readyUntil, problem: null } })])));
    const ready = await page(m);
    expect(ready).toContain(format(bk(m).readyUntil, { time: whenOf(readyUntil, m) }));
    expect(ready).not.toContain(bk(m).preparing);
  });

  it.each(locales)("a failed archive says why, with its own sentence for no room, and can be asked for again from the menu (%s)", async (_l, m) => {
    serveBackups(ok(stack()), ok(backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "no_space" } })])));
    const noRoom = await page(m);
    expect(noRoom).toContain(format(bk(m).failed, { reason: bk(m).noSpace }));
    expect(noRoom).not.toContain(m.apps.backups.problem.no_space);
    expect(noRoom).toContain(`aria-label="${format(bk(m).actionsFor, { date: whenOf("2026-11-22T10:00:00.000Z", m) })}"`);

    serveBackups(ok(stack()), ok(backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "timeout" } })])));
    const other = await page(m);
    expect(other).toContain(format(bk(m).failed, { reason: appStackBackupProblemText(m, "timeout") }));
    expect(other).not.toContain(bk(m).noSpace);
  });

  it.each(locales)("no backup, backups off on this server and a list that could not be read each have their own sentence (%s)", async (_l, m) => {
    serveBackups(ok(stack()), ok(backupList([])));
    expect(await page(m)).toContain(bk(m).none);
    serveBackups(ok(stack()), ok(backupList([], false)));
    const off = await page(m);
    expect(off).toContain(bk(m).unavailable);
    expect(off).not.toContain(bk(m).none);
    serveBackups(ok(stack()), fail(500, "INTERNAL_ERROR"));
    const failed = await page(m);
    expect(failed).toContain(bk(m).loadError);
    expect(failed).toContain(`>${bk(m).title}</`);
    // The rest of the page does not depend on the list.
    expect(failed).toContain(">notes</h1>");
  });

  it.each(locales)("a download that ended before its first byte leaves a sentence in the address; any other value says nothing (%s)", async (_l, m) => {
    serve();
    const gone = await page(m, STACK, "gone");
    expect(gone).toContain(bk(m).gone);
    expect(gone).not.toContain(bk(m).fetchFailed);
    const failed = await page(m, STACK, "failed");
    expect(failed).toContain(bk(m).fetchFailed);
    expect(failed).not.toContain(bk(m).gone);
    for (const other of ["", "x", "<script>", "gone,failed"]) {
      const out = await page(m, STACK, other);
      expect(out).not.toContain(bk(m).gone);
      expect(out).not.toContain(bk(m).fetchFailed);
    }
    expect(await page(m)).not.toContain(bk(m).gone);
  });

  it("shows no snapshot, job or repository detail of the backup: only the fields of the answer", async () => {
    serveBackups(ok(stack()), ok(backupList([{ ...backupRow(), snapshotId: "LEAK-1", operationId: "LEAK-2", repository: "LEAK-3" } as AdminAppStackBackupDto])));
    expect(await page()).not.toContain("LEAK-");
  });

  // The attributes of one radio of the destinations (the order React writes them in is not the test's concern).
  const radio = (out: string, value: string) => (out.match(/<input[^>]*type="radio"[^>]*>/g) ?? []).find((tag) => tag.includes(`value="${value}"`)) ?? "";

  it.each(locales)("without a choice of its own it says the default destinations are used, and offers to choose (%s)", async (_l, m) => {
    serve();
    const out = await page(m);
    const d = m.admin.appStack.destinations;
    expect(out).toContain(`>${d.title}<`);
    expect(out).toContain(d.useDefault);
    expect(out).toContain(d.useChosen);
    expect(radio(out, "default")).toContain('checked=""');
    expect(radio(out, "chosen")).not.toContain("checked");
    expect(out).not.toContain(d.first);
    expect(out).toContain(d.retention);
    expect(out).not.toContain(d.unusableAll);
    expect(out).not.toContain(d.unusableSome);
    expect(out).not.toContain(d.loadFailed);
  });

  it.each(locales)("a choice shows its destinations in order, among the live ones, with no name of a place that is not a name (%s)", async (_l, m) => {
    serve({ choice: ok({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }) });
    const out = await page(m);
    const d = m.admin.appStack.destinations;
    expect(radio(out, "chosen")).toContain('checked=""');
    expect(radio(out, "default")).not.toContain("checked");
    expect(out).toContain(d.first);
    expect(out).toContain(d.second);
    const selects = out.split("<select").slice(1);
    // The component's own log select comes last; the two destinations come first, in priority order.
    expect(selects[0]).toMatch(/<option value="bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"[^>]*selected=""/);
    expect(selects[1]).toMatch(/<option value="bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"[^>]*selected=""/);
    for (const part of [selects[0]!, selects[1]!]) {
      expect(part).toContain(`>${format(m.admin.backups.policy.option, { name: "Cold storage", kind: m.admin.backups.targets.kind.s3 })}<`);
      expect(part).not.toContain("bkt_dddddddddddddddddddddddddddddddd");
      expect(part).not.toContain("bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
    }
    expect(out).not.toContain(d.unusableAll);
    expect(out).not.toContain(d.unusableSome);
    expect(out).not.toContain("LEAK-");
  });

  it.each(locales)("a chosen destination that was archived or switched off is still listed, marked, and the page warns (%s)", async (_l, m) => {
    const d = m.admin.appStack.destinations;
    const kind = m.admin.backups.targets.kind.s3;
    serve({ choice: ok({ targetIds: ["bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] }) });
    const some = await page(m);
    expect(some).toContain(`>${format(d.optionArchived, { name: "Old bucket", kind })}<`);
    expect(some).toContain(d.unusableSome);
    expect(some).not.toContain(d.unusableAll);
    expect(some).toContain('role="alert"');
    serve({ choice: ok({ targetIds: ["bkt_dddddddddddddddddddddddddddddddd"] }) });
    const switchedOff = await page(m);
    expect(switchedOff).toContain(`>${format(d.optionDisabled, { name: "Paused one", kind })}<`);
    expect(switchedOff).toContain(d.unusableAll);
    serve({ choice: ok({ targetIds: ["bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "bkt_dddddddddddddddddddddddddddddddd"] }) });
    const all = await page(m);
    expect(all).toContain(d.unusableAll);
    expect(all).not.toContain(d.unusableSome);
    // A destination that is gone from the list altogether is named by nothing and counts as unusable.
    serve({ choice: ok({ targetIds: ["bkt_ffffffffffffffffffffffffffffffff"] }) });
    const gone = await page(m);
    expect(gone).toContain(d.unusableAll);
    expect(gone).not.toContain("bkt_ffffffffffffffffffffffffffffffff");
  });

  it.each(locales)("an archived destination is not offered to someone who did not choose it (%s)", async (_l, m) => {
    serve({ choice: ok({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] }) });
    const out = await page(m);
    const first = out.split("<select")[1]!;
    expect(first).not.toContain('value="bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"');
    expect(first).not.toContain('value="bkt_dddddddddddddddddddddddddddddddd"');
    expect(first).toContain('value="bkt_cccccccccccccccccccccccccccccccc"');
    expect(first).toContain('value="bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"');
  });

  it.each(locales)("a choice or a list that cannot be read says so and leaves the rest of the page (%s)", async (_l, m) => {
    for (const over of [{ choice: fail(500, "INTERNAL_ERROR") }, { targets: fail(500, "INTERNAL_ERROR") }, { choice: fail(422, "NOT_SUPPORTED") }]) {
      serve(over);
      const out = await page(m);
      expect(out).toContain(m.admin.appStack.destinations.loadFailed);
      expect(out).toContain(m.admin.appStack.destinations.loadFailedBody);
      expect(out).not.toContain(m.admin.appStack.destinations.useDefault);
      expect(out).toContain(m.admin.appStack.componentsTitle);
      expect(out).toContain(`aria-label="${format(m.admin.appStack.actionsFor, { component: "web" })}"`);
    }
  });

  it("an application that does not exist, or has the applications off, reads no destination", async () => {
    serve({ stack: fail(404, "NOT_FOUND") });
    await expect(page()).rejects.toThrow("NOT_FOUND");
    serve({ stack: fail(422, "NOT_SUPPORTED") });
    await page();
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual([`v1/admin/app-stacks/${STACK}`, `v1/admin/app-stacks/${STACK}`]);
  });

  it("without a sign-in it goes to the login page and reads nothing", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(page()).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
describe("the backups section of one application (#61)", () => {
  const BASE = `/api/admin/app-stacks/${STACK}/backups`;
  // The state slots of the component, in the order it declares them.
  const DATA = 0;
  const SENDING = 1;
  const ERROR = 2;
  const NOTE = 3;
  type Props = Parameters<typeof AdminAppStackBackups>[0];
  const props = (over: Partial<Props> = {}): Props => ({ stackId: STACK, csrfToken: "csrf", initial: backupList(), ...over });
  const render = (p: Props, m: Messages = en, state: Record<number, unknown> = {}) => callHooks(AdminAppStackBackups, p, m, state);
  /** The items of the first row's menu. */
  const items = (p: Props, m: Messages = en) => menusOf(render(p, m).tree)[0]!.items;
  const click = async (p: Props, m: Messages = en, state: Record<number, unknown> = {}, index = 0) => {
    const { tree, sets } = render(p, m, state);
    const item = menusOf(tree)[0]!.items[index]!;
    item.onSelect!();
    // The click handler does not return what it started: wait until the request is over.
    await vi.waitFor(() => expect(sets).toContainEqual([SENDING, null]));
    return sets;
  };
  const sentCalls = () => fetchMock.mock.calls as Array<[string, RequestInit]>;

  it("asks for the archive with the administrator's token and its own key, with an empty body for a backup kept in one place", async () => {
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, backupId: BACKUP, operationId: "op_1" } }));
    await click(props());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = sentCalls()[0]!;
    expect(url).toBe(`${BASE}/${BACKUP}/download`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({});
    const headers = new Headers(init.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf");
    expect(headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("follows the answer: that backup shows preparing, any archive kept for another one is let go", async () => {
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, backupId: BACKUP, operationId: "op_1" } }));
    const other = backupRow({ id: "sbak_aaaaaaaaaaaaaaaaaaaaaaaa", archive: { status: "ready", readyUntil: "2026-11-22T11:30:00.000Z", problem: null } });
    const sets = await click(props({ initial: backupList([backupRow(), other]) }));
    const setData = sets.find(([k]) => k === DATA);
    expect(setData).toBeDefined();
    // The state setter gets a function of the list as it was.
    const next = (setData![1] as (prev: AdminAppStackBackupsDto) => AdminAppStackBackupsDto)(backupList([backupRow(), other]));
    expect(next.backups.map((b) => b.archive)).toEqual([{ status: "preparing", readyUntil: null, problem: null }, null]);
    expect(sets).toContainEqual([SENDING, BACKUP]);
    expect(sets).toContainEqual([SENDING, null]);
    expect(sets).toContainEqual([ERROR, null]);
  });

  it("a backup kept in one place has one item to ask for the archive; a ready archive has one to download it, a preparing one has no menu", () => {
    const t = en.admin.appStack.backups;
    expect(items(props()).map((i) => [i.label, i.disabled])).toEqual([[t.prepare, false]]);
    const ready = backupList([backupRow({ archive: { status: "ready", readyUntil: "2026-11-22T11:30:00.000Z", problem: null } })]);
    expect(items(props({ initial: ready })).map((i) => i.label)).toEqual([t.fetch]);
    const failed = backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "timeout" } })]);
    expect(items(props({ initial: failed })).map((i) => i.label)).toEqual([t.prepare]);
    const preparing = backupList([backupRow({ archive: { status: "preparing", readyUntil: null, problem: null } })]);
    expect(menusOf(render(props({ initial: preparing })).tree)).toHaveLength(0);
  });

  it("a ready archive is downloaded by navigating to the file's own address, so the browser saves the stream", () => {
    const ready = backupList([backupRow({ archive: { status: "ready", readyUntil: "2026-11-22T11:30:00.000Z", problem: null } })]);
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    items(props({ initial: ready }))[0]!.onSelect!();
    expect(assign).toHaveBeenCalledWith(`${BASE}/${BACKUP}/download`);
  });

  it("a backup kept in two places has one item per place, each naming it, and sends the one chosen", async () => {
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, backupId: BACKUP, operationId: "op_1" } }));
    const two = backupRow({
      destinations: [
        { targetId: TARGET_A, name: "Offsite", kind: "s3" },
        { targetId: TARGET_B, name: "Local disk", kind: "local" },
      ],
    });
    const t = en.admin.appStack.backups;
    expect(items(props({ initial: backupList([two]) })).map((i) => i.label)).toEqual([format(t.prepareFrom, { name: "Offsite" }), format(t.prepareFrom, { name: "Local disk" })]);
    await click(props({ initial: backupList([two]) }));
    expect(JSON.parse(sentCalls()[0]![1].body as string)).toEqual({ targetId: TARGET_A });
    fetchMock.mockClear();
    await click(props({ initial: backupList([two]) }), en, {}, 1);
    expect(JSON.parse(sentCalls()[0]![1].body as string)).toEqual({ targetId: TARGET_B });
  });

  it.each(locales)("a refusal is a sentence on the page and starts nothing; the list stays as it was (%s)", async (_l, m) => {
    fetchMock.mockImplementation(async () => answer(409, err("RESOURCE_LOCKED", [{ reason: "site_busy" }])));
    const sets = await click(props(), m);
    expect(sets.some(([k, v]) => k === ERROR && typeof v === "string" && v.length > 0)).toBe(true);
    expect(sets.filter(([k]) => k === DATA)).toEqual([]);
    expect(sets).toContainEqual([SENDING, null]);
  });

  it("a dead session and a lost answer each say so, and neither shows the archive as preparing", async () => {
    fetchMock.mockImplementation(async () => answer(401, err("UNAUTHENTICATED")));
    const expired = await click(props());
    expect(expired.some(([k, v]) => k === ERROR && typeof v === "string")).toBe(true);
    expect(expired.filter(([k]) => k === DATA)).toEqual([]);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      throw new Error("network");
    });
    const lost = await click(props());
    expect(lost.some(([k, v]) => k === ERROR && typeof v === "string")).toBe(true);
    expect(lost.filter(([k]) => k === DATA)).toEqual([]);
  });

  it("while one archive is being prepared no other download can be started", async () => {
    const busy = backupList([backupRow({ archive: { status: "preparing", readyUntil: null, problem: null } }), backupRow({ id: "sbak_aaaaaaaaaaaaaaaaaaaaaaaa" })]);
    const { tree } = render(props({ initial: busy }));
    const menus = menusOf(tree);
    // The preparing backup has no menu; the other one's item is disabled, and selecting it sends nothing.
    expect(menus).toHaveLength(1);
    expect(menus[0]!.items[0]!.disabled).toBe(true);
    await (menus[0]!.items[0]!.onSelect as () => Promise<void>)();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the note of a download that ended early is taken from the address once, and cleared when a new download is asked for", async () => {
    expect(render(props({ note: "gone" }), en).sets).toEqual([]);
    expect(textOf(render(props({ note: "gone" })).tree)).toContain(en.admin.appStack.backups.gone);
    expect(textOf(render(props({ note: "failed" })).tree)).toContain(en.admin.appStack.backups.fetchFailed);
    expect(textOf(render(props()).tree)).not.toContain(en.admin.appStack.backups.gone);
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, backupId: BACKUP, operationId: "op_1" } }));
    expect(await click(props({ note: "gone" }))).toContainEqual([NOTE, null]);
  });

  it("the list is read again only while an archive is preparing, and the pure helpers say so", () => {
    const idle = backupList();
    const preparing = backupList([backupRow({ archive: { status: "preparing", readyUntil: null, problem: null } })]);
    expect(adminAppStackBackupsBusy(idle)).toBe(false);
    expect(adminAppStackBackupsBusy(preparing)).toBe(true);
    expect(adminAppStackBackupsBusy(backupList([backupRow({ archive: { status: "ready", readyUntil: "2026-11-22T11:30:00.000Z", problem: null } })]))).toBe(false);
    expect(adminAppStackBackupsBusy(backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "timeout" } })]))).toBe(false);
    expect(withArchivePreparing(idle, BACKUP).backups[0]!.archive).toEqual({ status: "preparing", readyUntil: null, problem: null });
    // A bound on the wait: a few minutes of reading, not forever.
    expect(ADMIN_BACKUPS_POLL_MS).toBeGreaterThanOrEqual(1_000);
    expect(ADMIN_BACKUPS_POLL_LIMIT_MS).toBeGreaterThan(ADMIN_BACKUPS_POLL_MS);
    expect(ADMIN_BACKUPS_POLL_LIMIT_MS).toBeLessThanOrEqual(30 * 60_000);
  });
});

// ---------------------------------------------------------------------------------------------
describe("the terminal page of one component", () => {
  const page = async (m: Messages, componentKey: string, stackId = STACK) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    return html(m, (await AdminAppStackTerminalPage({ params: Promise.resolve({ stackId, componentKey }) })) as ReactElement);
  };

  it.each(locales)("is titled Terminal, then the panel's name (%s)", async (_l, m) => {
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    fetchUpstream.mockResolvedValue(ok({ name: "Studio Rossi", accent: "blue" }));
    expect(await terminalTitle()).toEqual({ title: { absolute: `${m.admin.terminal.linkLabel} - Studio Rossi` } });
  });

  it.each(locales)("names the component, the application and its customer, links back to the application and asks for a code (%s)", async (_l, m) => {
    fetchUpstream.mockResolvedValue(ok(stack()));
    const out = await page(m, "cache");
    expect(out).toContain(`>${format(m.admin.appStack.terminal.title, { component: "cache", name: "notes", customer: "Beta" })}</h1>`);
    // Two customers may each have an application called "notes": the heading where commands are typed says whose it is.
    expect(out).toMatch(/<h1[^>]*>[^<]*\bcache\b[^<]*\bnotes\b[^<]*\bBeta\b[^<]*<\/h1>/);
    fetchUpstream.mockResolvedValue(ok(stack({ organizationName: "Gamma & Co" })));
    expect(await page(m, "cache")).toMatch(/<h1[^>]*>[^<]*Gamma &amp; Co[^<]*<\/h1>/);
    fetchUpstream.mockResolvedValue(ok(stack()));
    expect(out).toContain(`href="/admin/apps/${STACK}"`);
    expect(out).toContain(format(m.admin.appStack.terminal.back, { name: "notes" }));
    // The shared header: the title as the h1, the intro as its subtitle, and the way back with its arrow as the one action.
    expect(out).toContain('<h1 class="text-title font-semibold text-foreground">');
    expect(out).toContain("text-subtitle text-muted");
    expect(out).toMatch(new RegExp(`<a [^>]*href="/admin/apps/${STACK}"[^>]*><svg[^>]*aria-hidden="true"`));
    expect(out).not.toContain("font-bold");
    expect(out).not.toContain("text-muted-foreground");
    expect(out).toContain(m.admin.appStack.terminal.intro);
    expect(out.indexOf(m.admin.appStack.terminal.intro)).toBeLessThan(out.indexOf("<section"));
    expect(out).toContain(m.admin.appStack.terminal.limits);
    expect(out).not.toContain(m.admin.terminal.intro);
    expect(out).toContain(`<section aria-label="${format(m.admin.terminal.frameLabel, { place: "cache in notes" })}"`);
    expect(out).toContain('id="terminal-code"');
    expect(out).toContain(m.admin.terminal.codeOnce);
  });

  it("a component the application does not have is the not-found page, also when it looks like another one's key", async () => {
    fetchUpstream.mockResolvedValue(ok(stack()));
    for (const key of ["db", "WEB", "web ", "web/../cache", ""]) await expect(page(en, key)).rejects.toThrow("NOT_FOUND");
  });

  it("an unknown application, applications off and no sign-in behave as on the application's page", async () => {
    fetchUpstream.mockResolvedValue(fail(404, "NOT_FOUND"));
    await expect(page(en, "web")).rejects.toThrow("NOT_FOUND");
    fetchUpstream.mockResolvedValue(fail(422, "NOT_SUPPORTED"));
    const off = await page(en, "web");
    expect(off).toContain(en.admin.appStack.notAvailable);
    expect(off).not.toContain('id="terminal-code"');
    getServerSession.mockResolvedValue(null);
    await expect(page(en, "web")).rejects.toThrow("REDIRECT:/login");
  });
});

// ---------------------------------------------------------------------------------------------
describe("the console in a component", () => {
  const component = { stackId: STACK, componentKey: "web" };
  const subject = { user: null, place: "web in notes" };
  const session = { sessionId: SID, stackId: STACK, componentKey: "web", containerName: `hp_app_${STACK}_web`, openedAt: "2026-11-23T10:00:00Z", expiresAt: "2026-11-23T10:30:00Z" };
  const ended = (reason: string) => ({ data: { output: "", cursor: 0, dropped: false, ended: { reason, at: "2026-11-23T10:01:00Z" } } });
  const submit = async (props: Parameters<typeof TerminalConsole>[0], m: Messages = en) => {
    const { tree, sets } = callHooks(TerminalConsole, props, m, { 1: "975310" });
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    return sets;
  };

  it("opens through the component's own address with the code in the body, then reads the session as a site's one is read", async () => {
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/read") ? answer(200, ended("shell_exited")) : answer(201, { data: session })));
    const sets = await submit({ component, csrfToken: "csrf", subject });
    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls[0]![0]).toBe(`/api/admin/app-stacks/${STACK}/components/web/terminal`);
    expect(calls[0]![1].method).toBe("POST");
    expect(JSON.parse(calls[0]![1].body as string)).toEqual({ code: "975310" });
    expect(new Headers(calls[0]![1].headers).get("X-CSRF-Token")).toBe("csrf");
    expect(calls[1]![0]).toBe(`/api/admin/terminal/${SID}/read`);
    for (const [u] of calls) expect(u).not.toContain("975310");
    expect(sets).toContainEqual([1, ""]);
    expect(sets).toContainEqual([0, "open"]);
    expect(sets).toContainEqual([2, en.admin.terminal.ended.shell_exited]);
  });

  it("a site still opens through the site's address", async () => {
    fetchMock.mockImplementation(async () => answer(401, err("TOTP_INVALID")));
    await submit({ siteId: "s1", csrfToken: "csrf", subject: { user: "www-data", place: "s1.example.test" } });
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe("/api/admin/sites/s1/terminal");
  });

  it("an answer shaped like a site's session, or with a field too many, does not open a component's session", async () => {
    const { stackId: _s, componentKey: _c, ...rest } = session;
    for (const data of [{ ...rest, siteId: "s1" }, { ...session, containerId: "abc" }]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => answer(201, { data }));
      const sets = await submit({ component, csrfToken: "csrf", subject });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sets).not.toContainEqual([0, "open"]);
      expect(sets).toContainEqual([2, en.admin.terminal.errors.generic]);
    }
  });

  it.each(locales)("a refusal and an end speak of the component, not of a site (%s)", async (_l, m) => {
    fetchMock.mockImplementation(async () => answer(409, err("RESOURCE_LOCKED", [{ reason: "container_down" }])));
    expect(await submit({ component, csrfToken: "csrf", subject }, m)).toContainEqual([2, m.admin.appStack.terminal.errors.container_down]);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/read") ? answer(200, ended("container_gone")) : answer(201, { data: session })));
    expect(await submit({ component, csrfToken: "csrf", subject }, m)).toContainEqual([2, m.admin.appStack.terminal.ended.container_gone]);
  });

  it.each(locales)("says what a component's limits are, and neither says where the shell runs: the page does (%s)", (_l, m) => {
    const inComponent = textOf(callHooks(TerminalConsole, { component, csrfToken: "csrf", subject }, m).tree);
    expect(inComponent).toContain(m.admin.appStack.terminal.limits);
    expect(inComponent).not.toContain(m.admin.appStack.terminal.intro);
    expect(inComponent).not.toContain(m.admin.terminal.limits);
    const inSite = textOf(callHooks(TerminalConsole, { siteId: "s1", csrfToken: "csrf", subject: { user: "www-data", place: "s1.example.test" } }, m).tree);
    expect(inSite).toContain(m.admin.terminal.limits);
    expect(inSite).not.toContain(m.admin.terminal.intro);
    expect(inSite).not.toContain(m.admin.appStack.terminal.limits);
  });

  it.each(locales)("names the frame after the component and the application, and no user: the shell has none to name (%s)", (_l, m) => {
    const out = html(m, callHooks(TerminalConsole, { component, csrfToken: "csrf", subject }, m).tree);
    expect(out).toContain(`<section aria-label="${format(m.admin.terminal.frameLabel, { place: "web in notes" })}"`);
    // The title bar holds the place alone, with no "{user} in" in front of it.
    expect(out).toContain(">web in notes</span>");
    expect(out).not.toContain(format(m.admin.terminal.subject, { user: "www-data", place: "web in notes" }));
  });
});

// ---------------------------------------------------------------------------------------------
describe("the sentences of a component's terminal", () => {
  const refusal = (reason: string) => err("RESOURCE_LOCKED", [{ reason }]);

  it.each(locales)("replace only the sentences that name the site; every other one is the site terminal's (%s)", (_l, m) => {
    const own = m.admin.appStack.terminal;
    for (const reason of TERMINAL_REFUSALS) {
      const text = terminalErrorText(m, 409, refusal(reason), "component");
      if (reason in own.errors) {
        expect(text).toBe((own.errors as Record<string, string>)[reason]);
        expect(text).not.toBe(m.admin.terminal.errors[reason]);
      } else expect(text).toBe(m.admin.terminal.errors[reason]);
      expect(terminalErrorText(m, 409, refusal(reason))).toBe(m.admin.terminal.errors[reason]);
    }
    expect(terminalErrorText(m, 503, err("DOCKER_ENGINE_UNAVAILABLE"), "component")).toBe(own.errors.DOCKER_ENGINE_UNAVAILABLE);
    expect(terminalErrorText(m, 404, err("NOT_FOUND"), "component")).toBe(own.errors.NOT_FOUND);
    expect(terminalErrorText(m, 401, err("TOTP_INVALID"), "component")).toBe(m.admin.terminal.errors.TOTP_INVALID);
    expect(terminalErrorText(m, 401, err("UNAUTHENTICATED"), "component")).toBe(m.admin.terminal.errors.signedOut);
    expect(terminalErrorText(m, 403, err("PERMISSION_DENIED"), "component")).toBe(m.errors.PERMISSION_DENIED);
    expect(terminalErrorText(m, 500, null, "component")).toBe(m.admin.terminal.errors.generic);
    for (const reason of [...TERMINAL_END_REASONS, "lost"] as const) {
      const text = endText(m, reason, "component");
      expect(text).toBe(reason === "container_gone" ? own.ended.container_gone : m.admin.terminal.ended[reason]);
      expect(endText(m, reason)).toBe(m.admin.terminal.ended[reason]);
    }
  });

  it.each(locales)("a run of a task that holds the application has its own sentence, not the one of a change (issue #150, %s)", (_l, m) => {
    const own = m.admin.appStack.terminal.errors as Record<string, string>;
    const text = terminalErrorText(m, 409, refusal("task_running"), "component");
    expect(text).toBe(own.task_running);
    expect(text).not.toBe(own.site_changing);
    expect(text).not.toBe(m.admin.terminal.errors.task_running);
    expect(text.length).toBeGreaterThan(10);
  });

  it.each(locales)("no sentence of a component speaks of a site, and each key replaces one that exists (%s)", (_l, m) => {
    const own = m.admin.appStack.terminal;
    for (const key of Object.keys(own.errors)) expect(Object.keys(m.admin.terminal.errors)).toContain(key);
    for (const key of Object.keys(own.ended)) expect(Object.keys(m.admin.terminal.ended)).toContain(key);
    for (const text of [own.intro, own.limits, ...Object.values(own.errors), ...Object.values(own.ended)]) expect(text).not.toMatch(/\b(site|sito|siti|sites)\b/i);
  });

  it("the refused answer's own text never reaches the page", () => {
    const text = terminalErrorText(en, 409, { error: { code: "RESOURCE_LOCKED", message: "LEAK-1", details: [{ reason: "site_busy", message: "LEAK-2" }] } }, "component");
    expect(text).toBe(en.admin.appStack.terminal.errors.site_busy);
  });
});

// ---------------------------------------------------------------------------------------------
describe("the logs card on the administrator's page", () => {
  const lines = [
    { at: "2026-11-23T10:00:00Z", stream: "stdout" as const, text: "older line" },
    { at: null, stream: "stderr" as const, text: "newer line" },
  ];
  const loadButton = (tree: ReactNode) => els(tree).find((e) => e.type === Button && textOf(e) === en.apps.logs.load)!;

  it("reads through the administrator's address when one is given, and through the customer's own when none is", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { componentKey: "web", lines } }));
    const props = { orgId: "org_beta", stackId: STACK, componentKeys: ["web", "cache"] };
    const admin = callHooks(AppStackLogs, { ...props, basePath: `/api/admin/app-stacks/${STACK}` }, en);
    await (loadButton(admin.tree).props.onClick as () => Promise<void>)();
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/admin/app-stacks/${STACK}/components/web/logs?tail=200`, { cache: "no-store" });
    expect(admin.sets).toContainEqual([1, [lines[1], lines[0]]]);
    const customer = callHooks(AppStackLogs, props, en);
    await (loadButton(customer.tree).props.onClick as () => Promise<void>)();
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/bff/orgs/org_beta/app-stacks/${STACK}/components/web/logs?tail=200`, { cache: "no-store" });
    for (const [url] of fetchMock.mock.calls as Array<[string]>) expect(url.startsWith("/api/")).toBe(true);
  });

  it("the administrator's read never goes through the customer's route, whose organisation it is not signed into", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { componentKey: "cache", lines: [] } }));
    const { tree } = callHooks(AppStackLogs, { orgId: "org_beta", stackId: STACK, componentKeys: ["web", "cache"], basePath: `/api/admin/app-stacks/${STACK}` }, en, { 0: "cache" });
    await (loadButton(tree).props.onClick as () => Promise<void>)();
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe(`/api/admin/app-stacks/${STACK}/components/cache/logs?tail=200`);
    expect(url).not.toContain("org_beta");
    expect(url).not.toContain("/api/bff/");
  });
});

// ---------------------------------------------------------------------------------------------
describe("the destinations of one application", () => {
  // useState order of the component: 0 the saved choice, 1 default or chosen, 2 first, 3 second, 4 busy, 5 notice.
  const URL_OF = `/api/admin/app-stacks/${STACK}/backup-targets`;
  const props = (saved: string[] | null) => ({ stackId: STACK, csrfToken: "csrf", saved, targets: TARGETS });
  const submit = async (saved: string[] | null, state: Record<number, unknown>, m: Messages = en) => {
    const { tree, sets } = callHooks(AppStackBackupDestinations, props(saved), m, state);
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    return sets;
  };
  const sentBody = () => JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string) as unknown;
  const notice = (sets: Array<[number, unknown]>) => sets.filter(([k]) => k === 5).map(([, v]) => v as { ok: boolean; text: string } | null);

  it("chooses one destination: a PUT to the application's own address with the ids, the CSRF token and a key", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] } }));
    const sets = await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(URL_OF);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] });
    const headers = new Headers(init.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf");
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sets).toContainEqual([0, ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]]);
    expect(notice(sets).at(-1)).toEqual({ ok: true, text: en.admin.appStack.destinations.saved });
  });

  it("chooses two, the first one chosen being the first in the body", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] } }));
    await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 3: "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(sentBody()).toEqual({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] });
    fetchMock.mockClear();
    await submit(["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], { 1: "chosen", 2: "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 3: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    expect(sentBody()).toEqual({ targetIds: ["bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] });
  });

  it("goes back to the default destinations with null, and a second destination left empty is one destination", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: null } }));
    const sets = await submit(["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], { 1: "default", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    expect(sentBody()).toEqual({ targetIds: null });
    expect(sets).toContainEqual([0, null]);
    fetchMock.mockClear();
    await submit(["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 3: "" });
    expect(sentBody()).toEqual({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] });
  });

  it("sends nothing when nothing changed, when no destination is chosen, and when the two are the same", async () => {
    let sets = await submit(null, { 1: "default" });
    expect(notice(sets).at(-1)).toEqual({ ok: true, text: en.admin.backups.policy.unchanged });
    sets = await submit(["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 3: "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(notice(sets).at(-1)).toEqual({ ok: true, text: en.admin.backups.policy.unchanged });
    sets = await submit(null, { 1: "chosen", 2: "" });
    expect(notice(sets).at(-1)).toEqual({ ok: false, text: en.admin.appStack.destinations.required });
    sets = await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 3: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    expect(notice(sets).at(-1)).toEqual({ ok: false, text: en.admin.appStack.destinations.distinct });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const ARCHIVED = "bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const SWITCHED_OFF = "bkt_dddddddddddddddddddddddddddddddd";
  const OFFSITE = "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const COLD = "bkt_cccccccccccccccccccccccccccccccc";

  it.each(locales)("a choice that still names an archived destination is never sent: the page names it and says what to do (%s)", async (_l, m) => {
    const said = { ok: false, text: format(m.admin.appStack.destinations.archivedChosen, { name: "Old bucket" }) };
    // The other destination changed, the two swapped, the second slot cleared, and nothing touched at all.
    for (const state of [{ 1: "chosen", 2: ARCHIVED, 3: COLD }, { 1: "chosen", 2: OFFSITE, 3: ARCHIVED }, { 1: "chosen", 2: ARCHIVED, 3: "" }, { 1: "chosen", 2: ARCHIVED, 3: OFFSITE }]) {
      expect(notice(await submit([ARCHIVED, OFFSITE], state, m)).at(-1)).toEqual(said);
    }
    expect(said.text).toContain("Old bucket");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves once the archived destination is replaced, or the default destinations are chosen", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: [COLD, OFFSITE] } }));
    const sets = await submit([ARCHIVED, OFFSITE], { 1: "chosen", 2: COLD, 3: OFFSITE });
    expect(sentBody()).toEqual({ targetIds: [COLD, OFFSITE] });
    expect(notice(sets).at(-1)).toEqual({ ok: true, text: en.admin.appStack.destinations.saved });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: null } }));
    await submit([ARCHIVED, OFFSITE], { 1: "default", 2: ARCHIVED, 3: OFFSITE });
    expect(sentBody()).toEqual({ targetIds: null });
  });

  it("a switched-off destination in the choice is still sent, as the API accepts it", async () => {
    fetchMock.mockImplementation(async () => answer(200, { data: { targetIds: [SWITCHED_OFF, COLD] } }));
    const sets = await submit([SWITCHED_OFF, OFFSITE], { 1: "chosen", 2: SWITCHED_OFF, 3: COLD });
    expect(sentBody()).toEqual({ targetIds: [SWITCHED_OFF, COLD] });
    expect(notice(sets).at(-1)).toEqual({ ok: true, text: en.admin.appStack.destinations.saved });
  });

  it("the archived destination of the choice stays listed but cannot be picked, and the others can", () => {
    const options = (saved: string[]) => els(callHooks(AppStackBackupDestinations, props(saved), en).tree).filter((e) => e.type === "option" && e.props.value !== "");
    const first = options([ARCHIVED, SWITCHED_OFF]);
    // One option per select: the archived one is there to be read, and disabled in both.
    const archived = first.filter((e) => e.props.value === ARCHIVED);
    const marked = format(en.admin.appStack.destinations.optionArchived, { name: "Old bucket", kind: en.admin.backups.targets.kind.s3 });
    expect(archived.map((e) => e.props.disabled)).toEqual([true, true]);
    expect(archived.map((e) => textOf(e))).toEqual([marked, marked]);
    for (const e of first.filter((x) => x.props.value !== ARCHIVED)) expect(e.props.disabled).toBeFalsy();
    expect(first.some((e) => e.props.value === SWITCHED_OFF)).toBe(true);
    // A choice that holds no archived destination has none of them in its list.
    expect(options([OFFSITE]).some((e) => e.props.value === ARCHIVED)).toBe(false);
  });

  it.each(locales)("a refusal says why in the page's language and keeps the saved choice (%s)", async (_l, m) => {
    fetchMock.mockImplementation(async () => answer(404, err("NOT_FOUND")));
    const sets = await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, m);
    expect(sets.filter(([k]) => k === 0)).toEqual([]);
    expect(notice(sets).at(-1)).toEqual({ ok: false, text: m.errors.NOT_FOUND });
    fetchMock.mockImplementation(async () => {
      throw new Error("network");
    });
    expect(notice(await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, m)).at(-1)).toEqual({ ok: false, text: m.errors.generic });
  });

  it("a second save while one is running sends nothing", async () => {
    await submit(null, { 1: "chosen", 2: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 4: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the page's component lists only what a name and a kind say", () => {
    for (const m of [en, itMsgs]) {
      const out = html(m, createElement(AppStackBackupDestinations, props(["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"])));
      expect(out).not.toContain("LEAK-");
      expect(out).not.toContain("/LEAK-root");
    }
  });

  it("the two sentences of a component have the same keys in both languages and name no site", () => {
    expect(Object.keys(itMsgs.admin.appStack.destinations).sort()).toEqual(Object.keys(en.admin.appStack.destinations).sort());
    for (const text of Object.values(en.admin.appStack.destinations)) expect(text).not.toMatch(/\bsites?\b/i);
  });
});

describe("recreating one component of the application (#352)", () => {
  const TYPED = 0;
  const BUSY = 1;
  const ERROR = 2;
  const onClose = vi.fn();
  const onStarted = vi.fn();
  beforeEach(() => {
    onClose.mockClear();
    onStarted.mockClear();
  });
  const URL_OF = (key: string) => `/api/admin/app-stacks/${STACK}/components/${key}/recreate`;
  type Props = Parameters<typeof AdminAppStackRecreate>[0];
  const props = (over: Partial<Props> = {}): Props => ({ stackId: STACK, componentKey: "web", csrfToken: "csrf", status: "running", open: true, onClose, onStarted, ...over });
  const render = (m: Messages = en, state: Record<number, unknown> = {}, over: Partial<Props> = {}) => callHooks(AdminAppStackRecreate, props(over), m, state);
  const submit = async (m: Messages, state: Record<number, unknown>) => {
    const { tree, sets } = render(m, state);
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: typeof ev) => Promise<void>)(ev);
    return sets;
  };
  const sentCalls = () => fetchMock.mock.calls as Array<[string, RequestInit]>;

  const components = [
    { key: "web", health: "healthy", profile: "standard" },
    { key: "cache", health: "unhealthy", profile: "strict" },
  ] as const;
  const menuOf = (m: Messages, status: AdminAppStackDto["status"] = "running", state: Record<number, unknown> = {}) =>
    callHooks(AdminAppStackComponents, { stackId: STACK, components, status, csrfToken: "csrf" }, m, state);

  it.each(locales)("a standard component has a Recreate item next to its terminal link, a strict one has only the link (%s)", (_l, m) => {
    const t = m.admin.appStack;
    const menus = menuOf(m).tree;
    const [web, cache] = menusOf(menus);
    expect(web!.label).toBe(format(t.actionsFor, { component: "web" }));
    expect(web!.items.map((i) => [i.label, i.href])).toEqual([
      [t.terminalLink, `/admin/apps/${STACK}/terminal/web`],
      [t.recreate.open, undefined],
    ]);
    expect(cache!.items.map((i) => [i.label, i.href])).toEqual([[t.terminalLink, `/admin/apps/${STACK}/terminal/cache`]]);
    expect(textOf(menus)).toContain(t.recreate.hint);
  });

  it("the component list hands the dialogs one set of kept keys, so they outlive the dialog", () => {
    const open = menuOf(en, "running", { 0: "web" }).tree;
    const dialog = els(open).find((e) => e.type === AdminAppStackRecreate)!;
    expect(dialog.props.keys).toBeDefined();
  });

  it("the item is enabled exactly where the API accepts the kind", () => {
    for (const status of APP_STACK_STATUSES) {
      const item = menusOf(menuOf(en, status).tree)[0]!.items.find((i) => i.label === en.admin.appStack.recreate.open)!;
      expect(item.disabled, status).toBe(appStackEnqueueTarget("stack.recreate_component", status) === null);
    }
    // A stopped application is the customer's to start (ADR-0041): never offered from `stopped`.
    expect(appStackEnqueueTarget("stack.recreate_component", "stopped")).toBeNull();
    expect(appStackEnqueueTarget("stack.recreate_component", "running")).toBe("updating");
  });

  it("selecting the item opens the dialog of that component, and the dialog hands the focus back to the menu's trigger", () => {
    const { tree, sets } = menuOf(en);
    menusOf(tree)[0]!.items[1]!.onSelect!();
    expect(sets).toContainEqual([0, "web"]);
    const open = menuOf(en, "running", { 0: "web" }).tree;
    const dialog = els(open).find((e) => e.type === AdminAppStackRecreate)!;
    expect(dialog.props.componentKey).toBe("web");
    expect(dialog.props.open).toBe(true);
    const content = els(render(en).tree).find((e) => "onCloseAutoFocus" in e.props);
    expect(content?.props.onCloseAutoFocus).toBe(returnFocusToRowActions);
  });

  it.each(locales)("the dialog names the component and what follows, and asks the key to be typed (%s)", (_l, m) => {
    const t = m.admin.appStack.recreate;
    const { tree } = render(m);
    const markup = html(m, tree);
    expect(markup).toContain(format(t.title, { component: "web" }));
    for (const w of [t.lostFiles, t.dependants, t.onlyThis, t.noDownload, t.customerSees]) expect(markup).toContain(w);
    expect(markup).toContain(format(t.typeKey, { component: "web" }));
    expect(markup.match(/<input[^>]*id="recreate-key-web"[^>]*>/)![0]).toMatch(/autocomplete="off"/i);
    // No TOTP, no checkbox: the typed key is the one confirmation (ADR-0041).
    expect(markup).not.toContain('type="checkbox"');
    const confirm = els(tree).find((e) => e.type === Button && e.props.type === "submit")!;
    expect(textOf(confirm)).toBe(t.confirm);
    expect(confirm.props.disabled).toBe(true);
  });

  it("canConfirmRecreate: the exact key, case-sensitive, untrimmed, never while busy", () => {
    expect(canConfirmRecreate("web", "web", false)).toBe(true);
    for (const typed of ["", "Web", " web", "web ", "we"]) expect(canConfirmRecreate(typed, "web", false), typed).toBe(false);
    expect(canConfirmRecreate("web", "web", true)).toBe(false);
  });

  it("the typed key is sent with the administrator's token and an Idempotency-Key, and the page is read again", async () => {
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, componentKey: "web", operationId: "op_1" } }));
    await submit(en, { [TYPED]: "web" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = sentCalls()[0]!;
    expect(url).toBe(URL_OF("web"));
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ confirmComponentKey: "web" });
    const headers = new Headers(init.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf");
    expect(headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("the Idempotency-Key survives the dialog being closed and reopened after a lost reply, and a success ends it", async () => {
    // The parent owns the kept keys, so a dialog that unmounts on Cancel does not take its key with it.
    const keys = { current: {} } as Props["keys"];
    const sendWith = async () => {
      const { tree } = render(en, { [TYPED]: "web" }, { keys });
      await (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: typeof ev) => Promise<void>)(ev);
      return new Headers(sentCalls().at(-1)![1].headers).get("Idempotency-Key");
    };
    fetchMock.mockImplementation(async () => answer(500, err("INTERNAL_ERROR", [])));
    const first = await sendWith();
    const again = await sendWith(); // reopened after Cancel
    expect(again).toBe(first);
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, componentKey: "web", operationId: "op_1" } }));
    expect(await sendWith()).toBe(first); // the replay is the same request
    expect(await sendWith()).not.toBe(first); // after a 2xx the next send is a new one
  });

  it("a key that is not the component's sends nothing", async () => {
    const sets = await submit(en, { [TYPED]: "cache" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sets).toEqual([]);
  });

  it.each(locales)("a refusal is a sentence in the dialog, which stays open, and nothing is refreshed (%s)", async (_l, m) => {
    const t = m.admin.appStack.recreate;
    const cases: Array<[number, string, string | undefined, string]> = [
      [422, "NOT_SUPPORTED", "component_strict", t.refusal.strict],
      [409, "RESOURCE_LOCKED", "stopped", t.refusal.stopped],
      [400, "VALIDATION_ERROR", "confirmation_mismatch", t.refusal.mismatch],
      [409, "RESOURCE_LOCKED", undefined, m.apps.codes.RESOURCE_LOCKED],
      [422, "HOST_POLICY_DENIED", "STACK_IMAGE_MISSING", m.apps.reasons.STACK_IMAGE_MISSING],
    ];
    for (const [status, code, reason, text] of cases) {
      fetchMock.mockReset().mockImplementation(async () => answer(status, err(code, reason === undefined ? [] : [{ field: "x", message: "m", reason }])));
      const sets = await submit(m, { [TYPED]: "web" });
      expect(sets, `${code} ${reason}`).toContainEqual([ERROR, text]);
      expect(onClose).not.toHaveBeenCalled();
      expect(sets).toContainEqual([BUSY, false]);
    }
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("the sentences of the dialog have the same keys in both languages, and the customer's page names the operation", () => {
    const keys = (o: unknown, p = ""): string[] =>
      Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => (typeof v === "object" && v !== null ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(itMsgs.admin.appStack.recreate).sort()).toEqual(keys(en.admin.appStack.recreate).sort());
    for (const m of [en, itMsgs]) {
      expect(m.apps.progress.title.recreate_component).toBeTruthy();
      expect(m.apps.history.kind.recreate_component).toBeTruthy();
    }
  });
});

describe("the route that recreates one component (#352)", () => {
  type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
  const call = (over: { headers?: Record<string, string>; params?: Partial<{ stackId: string; componentKey: string }>; body?: unknown } = {}) => {
    const all: Record<string, string> = {
      Host: "localhost:3000",
      Origin: "http://localhost:3000",
      "X-CSRF-Token": "csrf",
      "Content-Type": "application/json",
      "Idempotency-Key": "key-1",
      ...over.headers,
    };
    for (const [k, v] of Object.entries(all)) if (v === "") delete all[k];
    return (recreateRoute.POST as unknown as Handler)(
      new Request("http://localhost:3000/api/x", { method: "POST", headers: all, body: JSON.stringify(over.body ?? { confirmComponentKey: "web" }) }),
      { params: Promise.resolve({ stackId: STACK, componentKey: "web", ...over.params }) },
    );
  };

  it("is POST only, and forwards the key and the typed component to the administrator's route of the API", async () => {
    expect(Object.keys(recreateRoute).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k))).toEqual(["POST"]);
    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: { data: { stackId: STACK, componentKey: "web", operationId: "op_1" } } });
    const res = await call();
    expect(res.status).toBe(202);
    const [path, opts] = fetchUpstream.mock.calls[0] as [string, { method: string; accessToken?: string; idempotencyKey?: string; body?: unknown }];
    expect(path).toBe(`v1/admin/app-stacks/${STACK}/components/web/recreate`);
    expect(opts).toMatchObject({ method: "POST", accessToken: "tok", idempotencyKey: "key-1", body: { confirmComponentKey: "web" } });
  });

  it("refuses before the API: no Idempotency-Key, no CSRF token, another origin, a body of another shape, a segment of a wrong shape", async () => {
    expect((await call({ headers: { "Idempotency-Key": "" } })).status).toBe(400);
    expect((await call({ headers: { "X-CSRF-Token": "other" } })).status).toBe(403);
    expect((await call({ headers: { Origin: "http://evil.example.test" } })).status).toBe(403);
    for (const body of [{}, { confirmComponentKey: "Web 1" }, { confirmComponentKey: "web", extra: 1 }, { confirmComponentKey: 1 }, [{ confirmComponentKey: "web" }]]) {
      expect((await call({ body })).status, JSON.stringify(body)).toBe(400);
    }
    for (const bad of ["a.b", "../x", "a/b", "", "<script>"]) {
      expect((await call({ params: { stackId: bad } })).status, bad).toBe(400);
      expect((await call({ params: { componentKey: bad } })).status, bad).toBe(400);
    }
    getSessionFromRequest.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("passes the API's refusal on with its status and its reason", async () => {
    fetchUpstream.mockResolvedValue({ ok: false, status: 422, error: err("NOT_SUPPORTED", [{ field: "componentKey", message: "m", reason: "component_strict" }]) });
    const res = await call();
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { details: Array<{ reason: string }> } }).error.details[0]!.reason).toBe("component_strict");
  });
});

// ---------------------------------------------------------------------------------------------
describe("the two routes of the panel", () => {
  type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
  const params = { stackId: STACK, componentKey: "web" };
  const badSegments = ["a.b", "../x", "%2e%2e", "a/b", "x".repeat(129), "", "s 1", "<script>"];

  const getLogs = (query = "", over: Partial<typeof params> = {}) =>
    (logsRoute.GET as unknown as Handler)(new Request(`http://localhost:3000/api/x${query}`, { headers: { Host: "localhost:3000" } }), {
      params: Promise.resolve({ ...params, ...over }),
    });
  const openTerminal = (headers: Record<string, string> = {}, over: Partial<typeof params> = {}, body: unknown = { code: "975310" }) => {
    const all: Record<string, string> = { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers };
    for (const [k, v] of Object.entries(all)) if (v === "") delete all[k];
    return (terminalRoute.POST as unknown as Handler)(new Request("http://localhost:3000/api/x", { method: "POST", headers: all, body: JSON.stringify(body) }), {
      params: Promise.resolve({ ...params, ...over }),
    });
  };
  const methods = (mod: object) => Object.keys(mod).filter((k) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(k));

  it("logs: only GET, forwarded to the administrator's route of the API with a whole `tail` in its range and nothing else of the query", async () => {
    expect(methods(logsRoute)).toEqual(["GET"]);
    fetchUpstream.mockResolvedValue(ok({ componentKey: "web", lines: [] }));
    const sent = async (query: string) => {
      fetchUpstream.mockClear();
      const res = await getLogs(query);
      expect(res.status).toBe(200);
      const [path, opts] = fetchUpstream.mock.calls[0] as [string, { method: string; timeoutMs?: number; accessToken?: string }];
      expect(opts).toMatchObject({ method: "GET", timeoutMs: 10_000, accessToken: "tok" });
      return path;
    };
    const base = `v1/admin/app-stacks/${STACK}/components/web/logs`;
    expect(await sent("")).toBe(`${base}?tail=200`);
    expect(await sent("?tail=50")).toBe(`${base}?tail=50`);
    expect(await sent("?tail=9999")).toBe(`${base}?tail=500`);
    expect(await sent("?tail=0")).toBe(`${base}?tail=1`);
    expect(await sent("?tail=abc")).toBe(`${base}?tail=200`);
    expect(await sent("?tail=7.9&x=../y&organizationId=org_other")).toBe(`${base}?tail=7`);
  });

  it("terminal: only POST, forwarded to the administrator's route of the API with the code in the body and 40 seconds to answer", async () => {
    expect(methods(terminalRoute)).toEqual(["POST"]);
    fetchUpstream.mockResolvedValue({ ok: true, status: 201, data: { data: {} } });
    const res = await openTerminal();
    expect(res.status).toBe(201);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const [path, opts] = fetchUpstream.mock.calls[0] as [string, { method: string; timeoutMs?: number; accessToken?: string; body?: unknown }];
    expect(path).toBe(`v1/admin/app-stacks/${STACK}/components/web/terminal`);
    expect(opts).toMatchObject({ method: "POST", timeoutMs: 40000, accessToken: "tok" });
    expect(opts.body).toEqual({ code: "975310" });
    expect(path).not.toContain("975310");
  });

  it("terminal: a body that is not one six-digit code is 400 and nothing goes upstream", async () => {
    for (const body of [{}, { code: "12345" }, { code: "1234567" }, { code: 975310 }, { code: "975310", extra: 1 }, [{ code: "975310" }]]) {
      expect((await openTerminal({}, {}, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a stack id or a component key of a wrong shape is 400 and nothing goes upstream", async () => {
    for (const bad of badSegments) {
      expect((await getLogs("", { stackId: bad })).status, `stackId=${bad}`).toBe(400);
      expect((await getLogs("", { componentKey: bad })).status, `componentKey=${bad}`).toBe(400);
      expect((await openTerminal({}, { stackId: bad })).status, `stackId=${bad}`).toBe(400);
      expect((await openTerminal({}, { componentKey: bad })).status, `componentKey=${bad}`).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("no session is 401; a terminal without the CSRF token or from another origin is 403; nothing goes upstream", async () => {
    const refused: ReadonlyArray<Record<string, string>> = [{ "X-CSRF-Token": "" }, { "X-CSRF-Token": "other" }, { Origin: "http://evil.example.test" }, { Origin: "null" }];
    for (const h of refused) expect((await openTerminal(h)).status, JSON.stringify(h)).toBe(403);
    getSessionFromRequest.mockResolvedValue(null);
    expect((await getLogs()).status).toBe(401);
    expect((await openTerminal()).status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("the API's refusal passes through with its status and code, and nothing is written to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    fetchUpstream.mockResolvedValue({ ok: false, status: 409, error: err("RESOURCE_LOCKED", [{ reason: "site_busy" }]) });
    const refused = await openTerminal();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string; details: Array<{ reason: string }> } }).error).toMatchObject({ code: "RESOURCE_LOCKED", details: [{ reason: "site_busy" }] });
    fetchUpstream.mockResolvedValue({ ok: false, status: 403, error: err("PERMISSION_DENIED") });
    expect((await getLogs()).status).toBe(403);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
  const putTargets = (body: unknown, headers: Record<string, string> = {}, over: Partial<typeof params> = {}) => {
    const all: Record<string, string> = { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers };
    for (const [k, v] of Object.entries(all)) if (v === "") delete all[k];
    return (backupTargetsRoute.PUT as unknown as Handler)(new Request("http://localhost:3000/api/x", { method: "PUT", headers: all, body: JSON.stringify(body) }), {
      params: Promise.resolve({ ...params, ...over }),
    });
  };

  it("backup destinations: only PUT, forwarded to the administrator's route of the API with the ids in the body", async () => {
    expect(methods(backupTargetsRoute)).toEqual(["PUT"]);
    fetchUpstream.mockResolvedValue(ok({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] }));
    for (const body of [{ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] }, { targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }, { targetIds: null }]) {
      fetchUpstream.mockClear();
      const res = await putTargets(body);
      expect(res.status).toBe(200);
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
      const [path, opts] = fetchUpstream.mock.calls[0] as [string, { method: string; accessToken?: string; body?: unknown }];
      expect(path).toBe(`v1/admin/app-stacks/${STACK}/backup-targets`);
      expect(opts).toMatchObject({ method: "PUT", accessToken: "tok" });
      expect(opts.body).toEqual(body);
    }
  });

  it("backup destinations: a body that is not one or two distinct ids, or null, is 400 and nothing goes upstream", async () => {
    const bodies = [{}, { targetIds: [] }, { targetIds: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, { targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] }, { targetIds: ["a", "b", "c"] }, { targetIds: [1] }, { targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], extra: 1 }, { targetIds: undefined }, [], null, "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"];
    for (const body of bodies) expect((await putTargets(body)).status, JSON.stringify(body)).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("backup destinations: a stack id of a wrong shape is 400; no session is 401; no CSRF token or another origin is 403; nothing goes upstream", async () => {
    for (const bad of badSegments) expect((await putTargets({ targetIds: null }, {}, { stackId: bad })).status, `stackId=${bad}`).toBe(400);
    const refused: ReadonlyArray<Record<string, string>> = [{ "X-CSRF-Token": "" }, { "X-CSRF-Token": "other" }, { Origin: "http://evil.example.test" }, { Origin: "null" }];
    for (const h of refused) expect((await putTargets({ targetIds: null }, h)).status, JSON.stringify(h)).toBe(403);
    getSessionFromRequest.mockResolvedValue(null);
    expect((await putTargets({ targetIds: null })).status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("backup destinations: the API's refusal passes through with its status and code", async () => {
    fetchUpstream.mockResolvedValue({ ok: false, status: 404, error: err("NOT_FOUND") });
    const res = await putTargets({ targetIds: ["bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
    fetchUpstream.mockResolvedValue({ ok: false, status: 403, error: err("PERMISSION_DENIED") });
    expect((await putTargets({ targetIds: null })).status).toBe(403);
  });
});
