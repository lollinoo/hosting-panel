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
}));

import AdminAppStackPage from "@/app/admin/apps/[stackId]/page";
import AdminAppStackTerminalPage from "@/app/admin/apps/[stackId]/terminal/[componentKey]/page";
import * as logsRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/logs/route";
import * as recreateRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/recreate/route";
import * as terminalRoute from "@/app/api/admin/app-stacks/[stackId]/components/[componentKey]/terminal/route";
import { TerminalConsole } from "@/components/admin/terminal-console";
import {
  ADMIN_BACKUPS_POLL_LIMIT_MS,
  ADMIN_BACKUPS_POLL_MS,
  AdminAppStackBackups,
  adminAppStackBackupsBusy,
  withArchivePreparing,
} from "@/components/app-stacks/admin-app-stack-backups";
import { AdminAppStackRecreate, canConfirmRecreate } from "@/components/app-stacks/admin-app-stack-recreate";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { appStackBackupProblemText } from "@/components/app-stacks/app-stack-view";
import { formatTime } from "@/components/shared/local-time";
import { Button } from "@/components/ui/button";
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
/** The page reads the application, then its backups: one answer for each path. */
const serve = (stackAnswer: unknown, backupsAnswer: unknown = ok(backupList())) =>
  fetchUpstream.mockImplementation(async (path: string) => (path.endsWith("/backups") ? backupsAnswer : stackAnswer));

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
    serve(ok(stack()));
    const out = await page(m);
    expect(fetchUpstream.mock.calls.map((c) => c[0])).toEqual([`v1/admin/app-stacks/${STACK}`, `v1/admin/app-stacks/${STACK}/backups`]);
    expect(out).toContain(">notes</h1>");
    expect(out).toContain(`>${m.admin.appTemplates.stackStatus.running}<`);
    expect(out).toContain(`>${m.admin.appStack.customer}</dt><dd>Beta</dd>`);
    expect(out).toContain(`<dd>${format(m.admin.sites.templateVersion, { name: "Notes", version: 3 })}</dd>`);
    expect(out).toContain("<dd>notes.apps.example.test</dd>");
    expect(out).toContain('href="/admin/sites"');
    expect(out).toContain(m.admin.appStack.back);
  });

  it.each(locales)("lists each component with its health and one link to its terminal (%s)", async (_l, m) => {
    serve(ok(stack()));
    const out = (await page(m)).split(`>${m.admin.appStack.logsTitle}<`)[0]!; // the components, before the logs and the backups
    const rows = out.split("<tr").slice(2); // after the heading row
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">web<");
    expect(rows[0]).toContain(`>${m.apps.health.healthy}<`);
    expect(rows[0]).toContain(`href="/admin/apps/${STACK}/terminal/web"`);
    expect(rows[0]).toContain(`aria-label="${format(m.admin.appStack.terminalAria, { component: "web" })}"`);
    expect(rows[1]).toContain(">cache<");
    expect(rows[1]).toContain(`>${m.apps.health.unhealthy}<`);
    expect(rows[1]).toContain(`href="/admin/apps/${STACK}/terminal/cache"`);
    expect(out.split("/terminal/").length - 1).toBe(2);
    expect(out).not.toContain("<form");
  });

  it.each(locales)("offers the logs of its components and says the reads are recorded (%s)", async (_l, m) => {
    serve(ok(stack()));
    const out = await page(m);
    expect(out).toContain(m.admin.appStack.logsHint);
    expect(out).toContain(`>${m.apps.logs.load}<`);
    expect(out).toContain('<option value="web"');
    expect(out).toContain('<option value="cache"');
  });

  it.each(locales)("says, in a neutral line, that its containers have settings of an earlier release, and only then (#172, %s)", async (_l, m) => {
    serve(ok(stack({ olderSettings: true })));
    const older = await page(m);
    expect(older).toContain(m.admin.appStack.olderSettings);
    expect(older).not.toContain('role="alert"');
    serve(ok(stack()));
    expect(await page(m)).not.toContain(m.admin.appStack.olderSettings);
  });

  it("an application without an address says so", async () => {
    serve(ok(stack({ primaryHostname: null })));
    expect(await page()).toContain(`<dd>${en.admin.appStack.noAddress}</dd>`);
  });

  it("shows no parameter, private value, plan or id of the engine: only what the answer's fields carry", async () => {
    serve(ok({ ...stack(), parameters: [{ key: "k", value: "LEAK-1" }], plan: "LEAK-2", containerId: "LEAK-3" }));
    const out = await page();
    expect(out).not.toContain("LEAK-");
    expect(out).not.toContain("org_beta");
  });

  it("an unknown application is the not-found page; a stack id that is not one path segment never reaches the API", async () => {
    fetchUpstream.mockResolvedValue(fail(404, "NOT_FOUND"));
    await expect(page()).rejects.toThrow("NOT_FOUND");
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    fetchUpstream.mockClear();
    for (const bad of ["a/b", "../x", "a.b", ""]) await expect(page(en, bad)).rejects.toThrow("NOT_FOUND");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each(locales)("applications off on this server, and a failed read, each have their own sentence (%s)", async (_l, m) => {
    fetchUpstream.mockResolvedValue(fail(422, "NOT_SUPPORTED"));
    const off = await page(m);
    expect(off).toContain(m.admin.appStack.notAvailable);
    expect(off).not.toContain("<table");
    fetchUpstream.mockResolvedValue(fail(500, "INTERNAL_ERROR"));
    const failed = await page(m);
    expect(failed).toContain(m.shell.loadErrorTitle);
    expect(failed).not.toContain(m.admin.appStack.notAvailable);
    // An application that is not on this server asks for nothing more: one read each.
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  const bk = (m: Messages) => m.admin.appStack.backups;
  const whenOf = (iso: string, m: Messages) => formatTime(iso, m === en ? "en" : "it", "UTC");

  it.each(locales)("has a Backups section: when, kind and destination of each good backup, and a Download button (%s)", async (_l, m) => {
    serve(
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
    expect(out).toContain(`aria-label="${format(bk(m).prepareAria, { date: whenOf("2026-11-22T10:00:00.000Z", m) })}"`);
    expect(out.split(`>${bk(m).prepare}<`).length - 1).toBe(2);
    expect(out).not.toContain(`>${bk(m).fetch}<`);
    // One archive is kept per application: said when there is more than one backup to ask it for.
    expect(out).toContain(bk(m).onlyOne);
  });

  it.each(locales)("says the archive holds raw files, may hold passwords, and that nothing here starts a backup or a restore (%s)", async (_l, m) => {
    serve(ok(stack()));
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
    serve(ok(stack()), ok(backupList([backupRow({ archive: { status: "preparing", readyUntil: null, problem: null } })])));
    const preparing = await page(m);
    expect(preparing).not.toContain(bk(m).onlyOne);
    expect(preparing).toContain(bk(m).preparing);
    expect(preparing).not.toContain(`>${bk(m).prepare}<`);
    expect(preparing).not.toContain(`>${bk(m).fetch}<`);

    serve(ok(stack()), ok(backupList([backupRow({ archive: { status: "ready", readyUntil, problem: null } })])));
    const ready = await page(m);
    expect(ready).toContain(`href="/api/admin/app-stacks/${STACK}/backups/${BACKUP}/download"`);
    expect(ready).toMatch(/<a [^>]*download=""/);
    expect(ready).toContain(`>${bk(m).fetch}<`);
    expect(ready).toContain(format(bk(m).readyUntil, { time: whenOf(readyUntil, m) }));
    expect(ready).not.toContain(`>${bk(m).prepare}<`);
    expect(ready).not.toContain(bk(m).preparing);
  });

  it.each(locales)("a failed archive says why, with its own sentence for no room, and can be asked for again (%s)", async (_l, m) => {
    serve(ok(stack()), ok(backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "no_space" } })])));
    const noRoom = await page(m);
    expect(noRoom).toContain(format(bk(m).failed, { reason: bk(m).noSpace }));
    expect(noRoom).not.toContain(m.apps.backups.problem.no_space);
    expect(noRoom).toContain(`>${bk(m).prepare}<`);

    serve(ok(stack()), ok(backupList([backupRow({ archive: { status: "failed", readyUntil: null, problem: "timeout" } })])));
    const other = await page(m);
    expect(other).toContain(format(bk(m).failed, { reason: appStackBackupProblemText(m, "timeout") }));
    expect(other).not.toContain(bk(m).noSpace);
  });

  it.each(locales)("a backup kept in two places names each in a choice; one kept in one place has none (%s)", async (_l, m) => {
    serve(
      ok(stack()),
      ok(
        backupList([
          backupRow({
            destinations: [
              { targetId: TARGET_A, name: "Offsite", kind: "s3" },
              { targetId: TARGET_B, name: "Local disk", kind: "local" },
            ],
          }),
        ]),
      ),
    );
    const two = await page(m);
    expect(two).toContain(`aria-label="${bk(m).copy}"`);
    expect(two).toContain(`<option value="${TARGET_A}"`);
    expect(two).toContain(`<option value="${TARGET_B}"`);
    serve(ok(stack()));
    expect(await page(m)).not.toContain(`aria-label="${bk(m).copy}"`);
  });

  it.each(locales)("no backup, backups off on this server and a list that could not be read each have their own sentence (%s)", async (_l, m) => {
    serve(ok(stack()), ok(backupList([])));
    expect(await page(m)).toContain(bk(m).none);
    serve(ok(stack()), ok(backupList([], false)));
    const off = await page(m);
    expect(off).toContain(bk(m).unavailable);
    expect(off).not.toContain(bk(m).none);
    serve(ok(stack()), fail(500, "INTERNAL_ERROR"));
    const failed = await page(m);
    expect(failed).toContain(bk(m).loadError);
    expect(failed).toContain(`>${bk(m).title}</`);
    // The rest of the page does not depend on the list.
    expect(failed).toContain(">notes</h1>");
  });

  it.each(locales)("a download that ended before its first byte leaves a sentence in the address; any other value says nothing (%s)", async (_l, m) => {
    serve(ok(stack()));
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
    serve(ok(stack()), ok(backupList([{ ...backupRow(), snapshotId: "LEAK-1", operationId: "LEAK-2", repository: "LEAK-3" } as AdminAppStackBackupDto])));
    expect(await page()).not.toContain("LEAK-");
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
  const CHOICE = 1;
  const SENDING = 2;
  const ERROR = 3;
  const NOTE = 4;
  type Props = Parameters<typeof AdminAppStackBackups>[0];
  const props = (over: Partial<Props> = {}): Props => ({ stackId: STACK, csrfToken: "csrf", initial: backupList(), ...over });
  const render = (p: Props, m: Messages = en, state: Record<number, unknown> = {}) => callHooks(AdminAppStackBackups, p, m, state);
  const click = async (p: Props, m: Messages = en, state: Record<number, unknown> = {}) => {
    const { tree, sets } = render(p, m, state);
    const button = els(tree).find((e) => e.type === Button)!;
    (button.props.onClick as () => void)();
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

  it("a backup kept in two places sends the one chosen, the first by default", async () => {
    fetchMock.mockImplementation(async () => answer(202, { data: { stackId: STACK, backupId: BACKUP, operationId: "op_1" } }));
    const two = backupRow({
      destinations: [
        { targetId: TARGET_A, name: "Offsite", kind: "s3" },
        { targetId: TARGET_B, name: "Local disk", kind: "local" },
      ],
    });
    await click(props({ initial: backupList([two]) }));
    expect(JSON.parse(sentCalls()[0]![1].body as string)).toEqual({ targetId: TARGET_A });
    fetchMock.mockClear();
    await click(props({ initial: backupList([two]) }), en, { [CHOICE]: { [BACKUP]: TARGET_B } });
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
    const buttons = els(tree).filter((e) => e.type === Button);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.props.disabled).toBe(true);
    await (buttons[0]!.props.onClick as () => Promise<void>)();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the file link is a plain address on this server's own path, so the browser saves the stream and the page holds none of it", () => {
    const ready = backupList([backupRow({ archive: { status: "ready", readyUntil: "2026-11-22T11:30:00.000Z", problem: null } })]);
    const link = els(render(props({ initial: ready })).tree).find((e) => e.type === "a")!;
    expect(link.props.href).toBe(`${BASE}/${BACKUP}/download`);
    expect(link.props.download).toBe(true);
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
    expect(out).toContain(m.admin.appStack.terminal.intro);
    expect(out).toContain(m.admin.appStack.terminal.limits);
    expect(out).not.toContain(m.admin.terminal.intro);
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
    const sets = await submit({ component, csrfToken: "csrf" });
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
    await submit({ siteId: "s1", csrfToken: "csrf" });
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe("/api/admin/sites/s1/terminal");
  });

  it("an answer shaped like a site's session, or with a field too many, does not open a component's session", async () => {
    const { stackId: _s, componentKey: _c, ...rest } = session;
    for (const data of [{ ...rest, siteId: "s1" }, { ...session, containerId: "abc" }]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => answer(201, { data }));
      const sets = await submit({ component, csrfToken: "csrf" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sets).not.toContainEqual([0, "open"]);
      expect(sets).toContainEqual([2, en.admin.terminal.errors.generic]);
    }
  });

  it.each(locales)("a refusal and an end speak of the component, not of a site (%s)", async (_l, m) => {
    fetchMock.mockImplementation(async () => answer(409, err("RESOURCE_LOCKED", [{ reason: "container_down" }])));
    expect(await submit({ component, csrfToken: "csrf" }, m)).toContainEqual([2, m.admin.appStack.terminal.errors.container_down]);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/read") ? answer(200, ended("container_gone")) : answer(201, { data: session })));
    expect(await submit({ component, csrfToken: "csrf" }, m)).toContainEqual([2, m.admin.appStack.terminal.ended.container_gone]);
  });

  it.each(locales)("says where the shell runs and what a component's limits are (%s)", (_l, m) => {
    const inComponent = textOf(callHooks(TerminalConsole, { component, csrfToken: "csrf" }, m).tree);
    expect(inComponent).toContain(m.admin.appStack.terminal.intro);
    expect(inComponent).toContain(m.admin.appStack.terminal.limits);
    expect(inComponent).not.toContain(m.admin.terminal.intro);
    const inSite = textOf(callHooks(TerminalConsole, { siteId: "s1", csrfToken: "csrf" }, m).tree);
    expect(inSite).toContain(m.admin.terminal.intro);
    expect(inSite).toContain(m.admin.terminal.limits);
    expect(inSite).not.toContain(m.admin.appStack.terminal.intro);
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
describe("recreating one component of the application (#352)", () => {
  const OPEN = 0;
  const TYPED = 1;
  const BUSY = 2;
  const ERROR = 3;
  const STARTED = 4;
  const URL_OF = (key: string) => `/api/admin/app-stacks/${STACK}/components/${key}/recreate`;
  type Props = Parameters<typeof AdminAppStackRecreate>[0];
  const props = (over: Partial<Props> = {}): Props => ({ stackId: STACK, componentKey: "web", csrfToken: "csrf", status: "running", ...over });
  const render = (m: Messages = en, state: Record<number, unknown> = {}, over: Partial<Props> = {}) => callHooks(AdminAppStackRecreate, props(over), m, state);
  const submit = async (m: Messages, state: Record<number, unknown>) => {
    const { tree, sets } = render(m, state);
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: typeof ev) => Promise<void>)(ev);
    return sets;
  };
  const sentCalls = () => fetchMock.mock.calls as Array<[string, RequestInit]>;
  const row = (out: string, key: string) => out.split("<tr").find((r) => r.includes(`>${key}<`))!.split("</tr>")[0]!;

  it.each(locales)("a standard component has a Recreate button next to its terminal, a strict one has none (%s)", async (_l, m) => {
    serve(ok(stack()));
    getRequestLocale.mockResolvedValue(m === en ? "en" : "it");
    const out = html(m, (await AdminAppStackPage({ params: Promise.resolve({ stackId: STACK }), searchParams: Promise.resolve({}) })) as ReactElement);
    const web = row(out, "web");
    expect(web).toContain(`>${m.admin.appStack.recreate.open}<`);
    expect(web).toContain(`aria-label="${format(m.admin.appStack.recreate.openAria, { component: "web" })}"`);
    expect(web).toContain(`href="/admin/apps/${STACK}/terminal/web"`);
    const cache = row(out, "cache");
    expect(cache).not.toContain(m.admin.appStack.recreate.open);
    expect(cache).toContain(`href="/admin/apps/${STACK}/terminal/cache"`);
    expect(out).toContain(m.admin.appStack.recreate.hint);
  });

  it("the button is enabled exactly where the API accepts the kind", () => {
    for (const status of APP_STACK_STATUSES) {
      const { tree } = render(en, {}, { status });
      const open = els(tree).find((e) => e.type === Button && textOf(e) === en.admin.appStack.recreate.open)!;
      expect(open.props.disabled, status).toBe(appStackEnqueueTarget("stack.recreate_component", status) === null);
    }
    // A stopped application is the customer's to start (ADR-0041): never offered from `stopped`.
    expect(appStackEnqueueTarget("stack.recreate_component", "stopped")).toBeNull();
    expect(appStackEnqueueTarget("stack.recreate_component", "running")).toBe("updating");
  });

  it.each(locales)("the dialog names the component and what follows, and asks the key to be typed (%s)", (_l, m) => {
    const t = m.admin.appStack.recreate;
    const { tree } = render(m, { [OPEN]: true });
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
    const sets = await submit(en, { [OPEN]: true, [TYPED]: "web" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = sentCalls()[0]!;
    expect(url).toBe(URL_OF("web"));
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ confirmComponentKey: "web" });
    const headers = new Headers(init.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf");
    expect(headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(sets).toContainEqual([OPEN, false]);
    expect(sets).toContainEqual([STARTED, true]);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("a key that is not the component's sends nothing", async () => {
    const sets = await submit(en, { [OPEN]: true, [TYPED]: "cache" });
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
      const sets = await submit(m, { [OPEN]: true, [TYPED]: "web" });
      expect(sets, `${code} ${reason}`).toContainEqual([ERROR, text]);
      expect(sets.some(([k, v]) => k === OPEN && v === false)).toBe(false);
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
});
