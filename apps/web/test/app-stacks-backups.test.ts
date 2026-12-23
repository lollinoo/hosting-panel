import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_STACK_BACKUP_KINDS,
  APP_STACK_BACKUP_SKIP_REASONS,
  APP_STACK_BACKUP_STATUSES,
  APP_STACK_BACKUP_UNAVAILABLE_REASONS,
  APP_STACK_PRE_RESTORE_BACKUPS_KEPT,
  APP_STACK_STATUSES,
  MANUAL_BACKUPS_KEPT,
  appStackAllowedActions,
  type AppStackAllowedAction,
  type AppStackBackupDto,
  type AppStackBackupScheduleDto,
  type AppStackBackupsDto,
  type AppStackStatus,
} from "@hosting-panel/contracts";

const keyedSend = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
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

import { Button } from "@/components/ui/button";
import { menusOf } from "./menu-helpers";
import { Dialog } from "@/components/ui/dialog";
import { TONES } from "@/components/ui/status-pill";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { formatSize } from "@/lib/file-browser";
import {
  APP_STACK_BACKUP_STATUS_TONE,
  AppStackBackups,
  appStackBackupBlock,
  appStackBackupNightText,
  canConfirmRestore,
} from "@/components/app-stacks/app-stack-backups";
import { hasLinkedDatabases } from "@/components/app-stacks/app-stack-view";

const NOW = "2026-11-22T10:00:00.000Z";
const BASE = "/api/bff/orgs/org_a1/app-stacks/stk_a1/backups";
const NAME = "team-notes";
const MIB = 2 ** 20;
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const backup = (over: Partial<AppStackBackupDto> = {}): AppStackBackupDto => ({
  id: "sbak_0123456789abcdef01234567",
  kind: "manual",
  status: "succeeded",
  problem: null,
  sizeBytes: 5 * MIB,
  volumeKeys: ["notes"],
  copies: [{ priority: 1, status: "succeeded", problem: null }],
  startedAt: NOW,
  finishedAt: NOW,
  restore: null,
  restorable: true,
  incompleteData: false,
  lacksCurrentData: false,
  ...over,
});
const GOOD = backup();
const RUNNING = backup({
  id: "sbak_aaaaaaaaaaaaaaaaaaaaaaaa",
  status: "running",
  sizeBytes: null,
  copies: [{ priority: 1, status: "running", problem: null }],
  startedAt: "2026-11-22T11:00:00.000Z",
  finishedAt: null,
  restorable: false,
});
const PARTIAL = backup({
  id: "sbak_bbbbbbbbbbbbbbbbbbbbbbbb",
  kind: "pre_restore",
  status: "partial",
  copies: [
    { priority: 1, status: "succeeded", problem: null },
    { priority: 2, status: "failed", problem: "unreachable" },
  ],
  startedAt: "2026-11-21T08:30:00.000Z",
  finishedAt: "2026-11-21T08:40:00.000Z",
});
const FAILED = backup({
  id: "sbak_cccccccccccccccccccccccc",
  status: "failed",
  problem: "timeout",
  sizeBytes: null,
  copies: [{ priority: 1, status: "failed", problem: "timeout" }],
  startedAt: "2026-11-20T08:30:00.000Z",
  finishedAt: "2026-11-20T09:30:00.000Z",
  restorable: false,
});
const list = (...backups: AppStackBackupDto[]): AppStackBackupsDto => ({ backups, unavailableReason: null, goBackTo: null });
/** What the detail lists for the owner of a settled running application (ADR-0035 §2.10). */
const OFFERED: AppStackAllowedAction[] = ["stack.deploy", "stack.stop", "stack.restart", "stack.delete", "stack.backup", "stack.restore"];
const props = (over: Partial<Parameters<typeof AppStackBackups>[0]> = {}): Parameters<typeof AppStackBackups>[0] => ({
  orgId: "org_a1",
  stackId: "stk_a1",
  csrfToken: "csrf",
  stackName: NAME,
  status: "running",
  stale: false,
  actions: OFFERED,
  busy: false,
  backups: list(GOOD),
  ...over,
});

const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const html = (node: ReactNode, m: Messages = en) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));
/** What the server (and the browser's first render) shows for a time: UTC, with the zone's name (#108). */
const dateOf = (m: Messages, iso: string) =>
  new Intl.DateTimeFormat(m === en ? "en" : "it", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: "UTC",
  }).format(new Date(iso));

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
/** An effect as the component asked for it: what to run, and the dependencies React compares between two renders. */
type Effect = { run: () => unknown; deps: readonly unknown[] | undefined };
/**
 * Calls the component once with stand-in hooks; `state` presets useState slots by index: 0 creating, 1 restoring,
 * 2 typed, 3 busy, 4 error, 5 the time text, 6 the schedule's error, 7 the notice of a replay. `refs` keeps the
 * useRef objects from one call to the next, as a mounted component does; `effects` lists what it asked to run.
 */
function callHooks<P>(C: (p: P) => ReactNode, p: P, m: Messages = en, state: Record<number, unknown> = {}, refs: Array<{ current: unknown }> = []) {
  let s = 0;
  let r = 0;
  const sets: Array<[number, unknown]> = [];
  const effects: Effect[] = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => (refs[r++] ??= { current: v }),
    useEffect: (run: () => unknown, deps?: readonly unknown[]) => void effects.push({ run, deps }),
    useContext: () => ctx,
  };
  try {
    return { out: C(p), sets, effects };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  // A `Panel` carries its header buttons in `actions`.
  return [node as El, ...els((node as El).props.actions), ...els((node as El).props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const buttons = (tree: unknown, text: string) => els(tree).filter((e) => e.type === Button && textOf(e) === text);
const byId = (tree: unknown, id: string) => els(tree).find((e) => e.props.id === id);
const forms = (tree: unknown) => els(tree).filter((e) => e.type === "form");
const submit = (form: El | undefined) => (form!.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
const run = (over: Parameters<typeof props>[0] = {}, m: Messages = en, state: Record<number, unknown> = {}) => {
  const called = callHooks(AppStackBackups, props(over), m, state);
  return { ...called, markup: html(called.out, m) };
};
const count = (markup: string, part: string) => markup.split(part).length - 1;
/** The restore items of the rows' menus, in row order: a closed menu draws nothing, so they are read from the tree. */
const restoreItems = (out: unknown, m: Messages = en) => menusOf(out).flatMap((menu) => menu.items.filter((i) => i.label === m.apps.backups.restore));
/** The rows of the table: its `tr` elements less the head. */
const rowCount = (markup: string) => count(markup, "<tr") - 1;

beforeEach(() => vi.clearAllMocks());

describe("backups of an application: the list", () => {
  it.each(locales)("%s: says what a backup is, that the application stops, and how many are kept", (_n, m) => {
    const t = m.apps.backups;
    const { markup } = run({}, m);
    expect(markup).toContain(t.intro);
    expect(markup).toContain(t.stopNote);
    expect(markup).toContain(`>${t.create}</button>`);
    expect([MANUAL_BACKUPS_KEPT, APP_STACK_PRE_RESTORE_BACKUPS_KEPT]).toEqual([3, 3]);
    expect(markup).toContain(format(t.keptNote, { kept: 3, safety: 3 }));
    expect(markup).not.toMatch(/\{\w+\}/);
  });

  it.each(locales)("%s: with no backup yet there is the empty line and no list", (_n, m) => {
    const { markup } = run({ backups: list() }, m);
    expect(markup).toContain(m.apps.backups.none);
    expect(markup).not.toContain("<ul");
    expect(markup).not.toContain(`>${m.apps.backups.restore}</button>`);
    expect(markup).toContain(`>${m.apps.backups.create}</button>`);
  });

  it.each(locales)("%s: a row has its date in a time element, how it was made, a status word and its size", (_n, m) => {
    const t = m.apps.backups;
    const { markup } = run({}, m);
    expect(markup).toMatch(new RegExp(`<time datetime="${NOW}">`, "i"));
    expect(markup).toContain(`>${dateOf(m, NOW)}</time>`);
    expect(markup).toContain(t.kind.manual);
    expect(markup).toContain(`>${t.status.succeeded}<`);
    expect(markup).toContain(formatSize(5 * MIB, m === en ? "en" : "it"));
    expect(markup).not.toContain(t.none);
    expect(rowCount(markup)).toBe(1);
  });

  it.each(locales)("%s: a row is in the order the server gave, one per backup", (_n, m) => {
    const { markup } = run({ backups: list(RUNNING, GOOD, PARTIAL, FAILED) }, m);
    expect(rowCount(markup)).toBe(4);
    const at = [RUNNING, GOOD, PARTIAL, FAILED].map((b) => markup.search(new RegExp(`<time datetime="${b.startedAt}"`, "i")));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const s of APP_STACK_BACKUP_STATUSES) expect(markup, s).toContain(`>${m.apps.backups.status[s]}<`);
    expect(markup).toContain(m.apps.backups.kind.pre_restore);
  });

  it.each(locales)("%s: only a backup that can be restored has the button, named with its date", (_n, m) => {
    const t = m.apps.backups;
    const { out } = run({ backups: list(RUNNING, GOOD, FAILED) }, m);
    const menus = menusOf(out);
    expect(menus).toHaveLength(1);
    expect(menus[0]!.label).toBe(format(t.actionsFor, { date: dateOf(m, NOW) }));
    expect(restoreItems(out, m)).toHaveLength(1);
    expect(restoreItems(out, m)[0]!.disabled).toBe(false);
  });

  it.each(locales)("%s: with more than one copy it says how many succeeded; with one it says nothing", (_n, m) => {
    const t = m.apps.backups;
    expect(run({ backups: list(PARTIAL) }, m).markup).toContain(format(t.copies, { good: 1, total: 2 }));
    const one = run({ backups: list(GOOD) }, m).markup;
    expect(one).not.toContain(format(t.copies, { good: 1, total: 1 }));
  });

  it.each(locales)("%s: a failed backup says why; a partial one says a copy failed, why, and that it can be restored", (_n, m) => {
    const t = m.apps.backups;
    const failed = run({ backups: list(FAILED) }, m).markup;
    expect(failed).toContain(t.problem.timeout);
    expect(failed).not.toContain(t.partialNote);
    const partial = run({ backups: list(PARTIAL) }, m).markup;
    expect(partial).toContain(t.partialNote);
    expect(partial).toContain(m.site.backups.problem.unreachable);
    expect(restoreItems(run({ backups: list(PARTIAL) }, m).out, m)).toHaveLength(1);
    const good = run({}, m).markup;
    for (const text of [t.partialNote, t.problem.other, t.problem.timeout]) expect(good).not.toContain(text);
  });

  it.each(locales)("%s: a problem the page has no sentence for reads as the generic one, never as its code", (_n, m) => {
    const markup = run({ backups: list(backup({ status: "failed", problem: "database_dump_failed", restorable: false })) }, m).markup;
    expect(markup).toContain(m.apps.backups.problem.other);
    expect(markup).not.toContain("database_dump_failed");
    expect(markup).not.toContain(m.site.backups.problem.database_dump_failed);
  });

  it.each(locales)("%s: a restore from a backup shows on its row: in progress, done, or failed with the reason", (_n, m) => {
    const t = m.apps.backups;
    const note = t.restoreFailedNote.slice(0, t.restoreFailedNote.indexOf("{"));
    const going = run({ backups: list(backup({ restore: { status: "running", problem: null, at: null } })) }, m).markup;
    expect(going).toContain(t.lastRestore.running);
    expect(going).not.toContain(note);
    const done = run({ backups: list(backup({ restore: { status: "succeeded", problem: null, at: "2026-11-22T12:00:00.000Z" } })) }, m).markup;
    expect(done).toContain(t.lastRestore.succeeded);
    expect(done).toContain(`>${dateOf(m, "2026-11-22T12:00:00.000Z")}</time>`);
    expect(done).not.toContain(note);
    // The server names no backup to go back to: the restore did not leave the data half written.
    const bad = run({ backups: list(backup({ restore: { status: "failed", problem: "no_space", at: NOW } })) }, m).markup;
    expect(bad).toContain(t.lastRestore.failed);
    expect(bad).toContain(t.problem.no_space);
    expect(bad).not.toContain(note);
    const gone = run({ backups: list(backup({ restore: { status: "failed", problem: "backup_copy_missing", at: NOW } })) }, m).markup;
    expect(gone).toContain(m.site.backups.problem.backup_copy_missing);
  });

  it.each(locales)("%s: after a restore left the data half written it names the backup to restore by its date, and marks copies of incomplete data", (_n, m) => {
    const t = m.apps.backups;
    const original = backup({ id: "sbak_dddddddddddddddddddddddd", kind: "pre_restore", startedAt: "2026-11-21T09:15:00.000Z" });
    const broken = backup({ id: "sbak_eeeeeeeeeeeeeeeeeeeeeeee", kind: "pre_restore", startedAt: "2026-11-22T11:00:00.000Z", incompleteData: true });
    const source = backup({ restore: { status: "failed", problem: "no_space", at: NOW } });
    const named = format(t.restoreFailedNote, { date: dateOf(m, original.startedAt) });
    const { markup } = run({ backups: { ...list(broken, source, original), goBackTo: original.id } }, m);
    expect(count(markup, named)).toBe(1);
    expect(markup).not.toMatch(/\{\w+\}/);
    // The mark is on the row of the copy of incomplete data, before the next row.
    expect(count(markup, t.incompleteNote)).toBe(1);
    const mark = markup.indexOf(t.incompleteNote);
    const row = (b: AppStackBackupDto) => markup.search(new RegExp(`<time datetime="${b.startedAt}"`, "i"));
    expect(row(broken)).toBeGreaterThan(-1);
    expect(mark).toBeGreaterThan(row(broken));
    expect(mark).toBeLessThan(row(source));
    const plain = run({ backups: list(broken, source, original) }, m).markup;
    expect(plain).not.toContain(t.restoreFailedNote.slice(0, t.restoreFailedNote.indexOf("{")));
  });

  it.each(locales)("%s: a backup made by hand from incomplete data carries the same mark as a safety backup", (_n, m) => {
    const t = m.apps.backups;
    const manual = backup({ incompleteData: true });
    const markup = run({ backups: list(manual, PARTIAL) }, m).markup;
    expect(count(markup, t.incompleteNote)).toBe(1);
    expect(markup.indexOf(t.incompleteNote)).toBeLessThan(markup.search(new RegExp(`<time datetime="${PARTIAL.startedAt}"`, "i")));
  });

  it.each(locales)("%s: never an identifier, an address of the panel or where the copies are kept", (_n, m) => {
    const markup = run({ backups: list(RUNNING, GOOD, PARTIAL, FAILED) }, m, { 1: GOOD.id }).markup;
    expect(markup).not.toMatch(/sbak_|stk_a1|org_a1|\/api\/|\/backups|notes"|s3:|restic/i);
    expect(markup).not.toContain("href=");
  });

  it("a backup refused as busy says that other backups were running on the server", () => {
    expect(en.apps.backups.problem.site_busy).toBe("Other backups were running on the server. Try again in a few minutes.");
    expect(itMsgs.apps.backups.problem.site_busy).toBe("Sul server erano in corso altri backup. Riprova tra qualche minuto.");
  });

  it("every status has a tone", () => {
    expect(Object.keys(APP_STACK_BACKUP_STATUS_TONE)).toEqual([...APP_STACK_BACKUP_STATUSES]);
    for (const tone of Object.values(APP_STACK_BACKUP_STATUS_TONE)) expect(TONES).toContain(tone);
    expect(APP_STACK_BACKUP_STATUS_TONE.failed).toBe("down");
    expect(APP_STACK_BACKUP_STATUS_TONE.succeeded).toBe("ok");
  });
});

describe("backups of an application: when one cannot be asked", () => {
  it.each(locales)("%s: a list that could not be read is the section's error line and nothing else", (_n, m) => {
    const { out, markup } = run({ backups: null }, m);
    expect(markup).toContain(m.apps.detail.sectionError);
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("<table");
    expect(menusOf(out)).toHaveLength(0);
  });

  it.each(locales.flatMap(([n, m]) => APP_STACK_BACKUP_UNAVAILABLE_REASONS.map((r) => [n, r, m] as const)))(
    "%s: %s with nothing kept is one sentence, with no button",
    (_n, reason, m) => {
      const { out, markup } = run({ backups: { backups: [], unavailableReason: reason, goBackTo: null } }, m);
      expect(count(markup, m.apps.backups.unavailable[reason])).toBe(1);
      expect(markup).not.toContain("<button");
      expect(markup).not.toContain(m.apps.backups.intro);
      expect(markup).not.toContain("<table");
      expect(menusOf(out)).toHaveLength(0);
    },
  );

  it.each(locales)("%s: backups kept from before stay in the list, but none can be made or restored, and it says why", (_n, m) => {
    const t = m.apps.backups;
    const { out, markup } = run({ backups: { backups: [GOOD], unavailableReason: "no_destination", goBackTo: null } }, m);
    expect(rowCount(markup)).toBe(1);
    const create = buttons(out, t.create)[0]!;
    expect(create.props.disabled).toBe(true);
    expect(create.props["aria-describedby"]).toBe("app-backup-block");
    expect(textOf(byId(out, "app-backup-block"))).toBe(t.unavailable.no_destination);
    expect(restoreItems(out, m)[0]!.disabled).toBe(true);
    expect(markup).toMatch(/<button[^>]*disabled[^>]*aria-describedby="app-backup-block"|<button[^>]*aria-describedby="app-backup-block"[^>]*disabled/);
    // The restore item points at the same reason.
    expect(menusOf(out).flatMap((menu) => menu.items).find((i) => i.label === t.restore)!.describedBy).toBe("app-backup-block");
  });

  it.each(locales)("%s: the buttons follow what the detail lists for the stored status, and a refusing status is said in words", (_n, m) => {
    const t = m.apps.backups;
    const free: AppStackStatus[] = [];
    for (const status of APP_STACK_STATUSES) {
      const { out } = run({ status, actions: appStackAllowedActions(status, false, () => true) }, m);
      const create = buttons(out, t.create)[0]!;
      if (!appStackAllowedActions(status, false, () => true).includes("stack.backup")) {
        expect(create.props.disabled, status).toBe(true);
        expect(create.props["aria-describedby"], status).toBe("app-backup-block");
        expect(textOf(byId(out, "app-backup-block")), status).toBe(format(m.apps.reasons.status, { status: m.apps.status[status] }));
        expect(restoreItems(out, m)[0]!.disabled, status).toBe(true);
      } else {
        free.push(status);
        expect(create.props.disabled, status).toBe(false);
        expect(create.props["aria-describedby"], status).toBeUndefined();
        expect(byId(out, "app-backup-block"), status).toBeUndefined();
        expect(restoreItems(out, m)[0]!.disabled, status).toBe(false);
      }
    }
    expect([...free].sort()).toEqual(["degraded", "failed", "running", "stopped"]);
  });

  it.each(locales)("%s: issue #106: a stale reading shows unknown while the stored status takes a backup: both are offered", (_n, m) => {
    const t = m.apps.backups;
    const { out } = run({ status: "unknown", stale: true, actions: OFFERED }, m);
    expect(buttons(out, t.create)[0]!.props.disabled).toBe(false);
    expect(byId(out, "app-backup-block")).toBeUndefined();
    expect(restoreItems(out, m)[0]!.disabled).toBe(false);
  });

  it.each(locales)("%s: issue #106: while an operation holds a running application neither is offered, and the line says it is busy", (_n, m) => {
    const t = m.apps.backups;
    const { out, markup } = run({ status: "running", busy: true, actions: [] }, m);
    const create = buttons(out, t.create)[0]!;
    expect(create.props.disabled).toBe(true);
    expect(create.props["aria-describedby"]).toBe("app-backup-block");
    expect(textOf(byId(out, "app-backup-block"))).toBe(t.busy);
    expect(restoreItems(out, m)[0]!.disabled).toBe(true);
    // Never a status the application is not in.
    expect(markup).not.toContain(format(m.apps.reasons.status, { status: m.apps.status.running }));
  });

  it.each(locales)("%s: the line names only what is true: the busy application, the stored status, else the caller's access", (_n, m) => {
    const t = m.apps.backups;
    const offer = (over: Partial<Parameters<typeof appStackBackupBlock>[3]> = {}) => ({ actions: OFFERED, busy: false, status: "running" as AppStackStatus, stale: false, ...over });
    const said = (status: AppStackStatus) => format(m.apps.reasons.status, { status: m.apps.status[status] });
    // The server's reason comes first: the backups list knows it.
    const noData: AppStackBackupsDto = { backups: [GOOD], unavailableReason: "no_data", goBackTo: null };
    expect(appStackBackupBlock(m, noData, "stack.backup", offer({ actions: [], status: "deploying" }))).toBe(t.unavailable.no_data);
    expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer())).toBeNull();
    expect(appStackBackupBlock(m, list(), "stack.restore", offer({ status: "stopped" }))).toBeNull();
    // Each kind follows its own entry of the list.
    expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer({ actions: ["stack.restore"] }))).not.toBeNull();
    expect(appStackBackupBlock(m, list(GOOD), "stack.restore", offer({ actions: ["stack.backup"] }))).not.toBeNull();
    // An operation in flight: busy, whatever the status shown.
    for (const status of ["running", "stopped", "failed", "unknown"] as const) {
      expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer({ actions: [], busy: true, status })), status).toBe(t.busy);
    }
    // A status that refuses is the stored one, unless the shown unknown is a stale reading.
    expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer({ actions: [], status: "deploying" }))).toBe(said("deploying"));
    expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer({ actions: [], status: "unknown" }))).toBe(said("unknown"));
    // Else the caller may not: a reader, an editor without app.control, a suspended organisation.
    for (const [status, stale] of [["running", false], ["stopped", false], ["failed", false], ["unknown", true]] as const) {
      expect(appStackBackupBlock(m, list(GOOD), "stack.backup", offer({ actions: [], status, stale })), status).toBe(t.notAllowed);
    }
  });
});

describe("backups of an application: creating one", () => {
  it("the button opens the dialog with nothing left from before", () => {
    const { out, sets, markup } = run({}, en, { 2: "old", 4: "old error" });
    expect(markup).not.toContain(en.apps.backups.createTitle);
    (buttons(out, en.apps.backups.create)[0]!.props.onClick as () => void)();
    expect(sets).toEqual([
      [2, ""],
      [4, null],
      [0, true],
      [1, null],
    ]);
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it.each(locales)("%s: the dialog says the application stops and starts again, with a way out", (_n, m) => {
    const t = m.apps.backups;
    const { markup } = run({}, m, { 0: true });
    expect(markup).toContain(`<h2>${t.createTitle}</h2>`);
    expect(markup).toContain(t.createBody);
    expect(markup).toMatch(new RegExp(`<button[^>]*type="submit"[^>]*>${t.createConfirm}</button>`));
    expect(markup).toMatch(new RegExp(`<button[^>]*type="button"[^>]*>${m.apps.actions.cancel}</button>`));
    expect(markup).not.toContain(t.restoreTitle);
    expect(markup).not.toContain('role="alert"');
  });

  it("confirming sends an empty body under its own key, then closes and reads the page again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { operationId: "op_9" } } });
    const { out, sets } = run({}, en, { 0: true });
    await submit(forms(out)[0]);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "create", "POST", BASE, {});
    expect(sets).toEqual([
      [3, true],
      [4, null],
      [3, false],
      [0, false],
      [1, null],
    ]);
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each(
    locales.flatMap(([n, m]) =>
      (
        [
          ["QUOTA_EXCEEDED", "too_many_requests", m.apps.reasons.too_many_requests],
          ["VALIDATION_ERROR", "no_data", m.apps.reasons.no_data],
          ["VALIDATION_ERROR", "no_destination", m.apps.reasons.no_destination],
          ["RESOURCE_LOCKED", "deploying", format(m.apps.reasons.status, { status: m.apps.status.deploying })],
          ["NOT_SUPPORTED", undefined, m.apps.codes.NOT_SUPPORTED],
          ["NOT_FOUND", undefined, m.apps.codes.NOT_FOUND],
          ["", undefined, m.errors.generic],
        ] as const
      ).map(([code, reason, text]) => [n, code || "a lost reply", reason ?? "-", { m, code, reason, text }] as const),
    ),
  )("%s: refused with %s (%s) → the dialog stays open and says why", async (_n, _c, _r, { m, code, reason, text }) => {
    keyedSend.mockResolvedValue({ ok: false, code, reason });
    const { out, sets } = run({}, m, { 0: true });
    await submit(forms(out)[0]);
    expect(sets).toEqual([
      [3, true],
      [4, null],
      [3, false],
      [4, text],
    ]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("%s: the reason of a refusal is an alert inside the dialog", (_n, m) => {
    const text = m.apps.reasons.too_many_requests;
    const { markup } = run({}, m, { 0: true, 4: text });
    expect(count(markup, 'role="alert"')).toBe(1);
    expect(markup).toContain(text);
    expect(run({}, m, { 4: text }).markup).not.toContain('role="alert"');
  });

  it.each(locales)("%s: while it is being sent nothing can be sent again or closed", async (_n, m) => {
    const t = m.apps.backups;
    const { out, sets, markup } = run({}, m, { 0: true, 3: true });
    expect(markup).toMatch(new RegExp(`<button[^>]*type="submit"[^>]*disabled[^>]*>${t.starting}</button>`));
    expect(markup).not.toContain(`>${t.createConfirm}</button>`);
    await submit(forms(out)[0]);
    expect(keyedSend).not.toHaveBeenCalled();
    const cancel = buttons(out, m.apps.actions.cancel)[0]!;
    expect(cancel.props.disabled).toBe(true);
    (cancel.props.onClick as () => void)();
    for (const d of els(out).filter((e) => e.type === Dialog)) (d.props.onOpenChange as (o: boolean) => void)(false);
    expect(sets).toEqual([]);
  });

  it("closing the dialog closes both and sends nothing", () => {
    const { out, sets } = run({}, en, { 0: true });
    const dialogs = els(out).filter((e) => e.type === Dialog);
    expect(dialogs.map((d) => d.props.open)).toEqual([true, false]);
    (dialogs[0]!.props.onOpenChange as (o: boolean) => void)(true);
    expect(sets).toEqual([]);
    (dialogs[0]!.props.onOpenChange as (o: boolean) => void)(false);
    expect(sets).toEqual([
      [0, false],
      [1, null],
    ]);
    expect(keyedSend).not.toHaveBeenCalled();
  });
});

describe("backups of an application: restoring one", () => {
  it("the button of a row opens the dialog of that backup with nothing typed", () => {
    const { out, sets, markup } = run({ backups: list(GOOD, PARTIAL) }, en, { 2: NAME, 4: "old error" });
    expect(markup).not.toContain(en.apps.backups.restoreTitle);
    restoreItems(out)[1]!.onSelect!();
    expect(sets).toEqual([
      [2, ""],
      [4, null],
      [0, false],
      [1, PARTIAL.id],
    ]);
  });

  it.each(locales)("%s: a recovered backup names its deleted source in the row and dialog, and still confirms the new application", (_n, m) => {
    const sourceStackName = "Deleted notes";
    const backups = list(backup({ sourceStackName }));
    const label = format(m.apps.recovery.from, { name: sourceStackName });
    expect(run({ backups }, m).markup).toContain(label);
    const dialog = run({ backups }, m, { 1: GOOD.id }).markup;
    expect(dialog.split(label)).toHaveLength(3);
    expect(dialog).toContain(format(m.apps.backups.typeName, { name: NAME }));
  });

  it.each(locales)("%s: the dialog says what is replaced, from which date, and asks for the application's name", (_n, m) => {
    const t = m.apps.backups;
    const { out, markup } = run({ backups: list(GOOD, PARTIAL) }, m, { 1: PARTIAL.id });
    expect(markup).toContain(`<h2>${t.restoreTitle}</h2>`);
    expect(markup).toContain(format(t.restoreBody, { date: dateOf(m, PARTIAL.startedAt) }));
    expect(markup).not.toContain(format(t.restoreBody, { date: dateOf(m, GOOD.startedAt) }));
    expect(markup).toContain(t.restoreFailNote);
    expect(markup).toMatch(new RegExp(`<label[^>]*for="app-restore-name"[^>]*>${format(t.typeName, { name: NAME })}</label>`));
    expect(markup).toMatch(/<input[^>]*id="app-restore-name"/);
    expect(byId(out, "app-restore-name")!.props.autoComplete).toBe("off");
    expect(markup).toMatch(new RegExp(`<button[^>]*type="submit"[^>]*disabled[^>]*>${t.restoreConfirm}</button>`));
    expect(markup).not.toContain(t.createTitle);
    expect(markup).not.toMatch(/\{\w+\}/);
  });

  it.each(locales)("%s: the dialog of a backup that lacks data the application has now says that data stays as it is; the others say nothing of it (#268)", (_n, m) => {
    const t = m.apps.backups;
    const lacking = backup({ id: "sbak_dddddddddddddddddddddddd", volumeKeys: ["data"], lacksCurrentData: true });
    const backups = list(GOOD, lacking);
    const sentence = t.restoreLacksData;
    expect(run({ backups }, m, { 1: lacking.id }).markup).toContain(sentence);
    // the same sentence, once, after the one that says what is replaced and before the name is asked
    const dialog = run({ backups }, m, { 1: lacking.id }).markup;
    expect(dialog.split(sentence)).toHaveLength(2);
    expect(dialog.indexOf(sentence)).toBeGreaterThan(dialog.indexOf(format(t.restoreBody, { date: dateOf(m, lacking.startedAt) })));
    expect(dialog.indexOf(sentence)).toBeLessThan(dialog.indexOf("app-restore-name"));
    expect(dialog).not.toContain(t.restoreLacksDataDatabase);
    // a backup that holds every volume has the dialog it always had, and the page lists nothing about it
    expect(run({ backups }, m, { 1: GOOD.id }).markup).not.toContain(sentence);
    expect(run({ backups }, m).markup).not.toContain(sentence);
    expect(run({ backups: list(GOOD) }, m, { 1: GOOD.id }).markup).toContain(format(t.restoreBody, { date: dateOf(m, GOOD.startedAt) }));
    // no name of a volume and no path
    expect(sentence).not.toMatch(/volume|\/|docker/i);
    expect(sentence).not.toMatch(/\{\w+\}/);
  });

  it.each(locales)("%s: a database says it in its own words, and an application never shows them (#268)", (_n, m) => {
    const t = m.apps.backups;
    const lacking = backup({ id: "sbak_dddddddddddddddddddddddd", lacksCurrentData: true });
    const backups = list(GOOD, lacking);
    const asDatabase = run({ database: true, backups }, m, { 1: lacking.id }).markup;
    expect(asDatabase).toContain(t.restoreLacksDataDatabase);
    expect(asDatabase).not.toContain(t.restoreLacksData);
    expect(run({ database: true, backups }, m, { 1: GOOD.id }).markup).not.toContain(t.restoreLacksDataDatabase);
    expect(t.restoreLacksDataDatabase).not.toBe(t.restoreLacksData);
    expect(t.restoreLacksDataDatabase).not.toMatch(m === en ? /web addresses/i : /indirizzi web/i);
    expect(t.restoreLacksDataDatabase).toMatch(/database/i);
  });

  it("the sentence is the one the issue asked for, in both languages", () => {
    expect(en.apps.backups.restoreLacksData).toBe(
      "This backup was made before some of the application's data existed: that data is not in the backup and stays as it is now.",
    );
    expect(itMsgs.apps.backups.restoreLacksData).toBe(
      "Questo backup è stato fatto prima che esistessero alcuni dati dell'applicazione: quei dati non sono nel backup e restano come sono ora.",
    );
  });

  it("the Italian label names the application", () => {
    expect(run({}, itMsgs, { 1: GOOD.id }).markup).toContain("Scrivi team-notes per confermare");
  });

  it("the name must be typed exactly, and nothing is confirmed while it is being sent", () => {
    for (const [typed, busy, can] of [
      [NAME, false, true],
      [NAME, true, false],
      ["", false, false],
      ["Team-Notes", false, false],
      [`${NAME} `, false, false],
      [` ${NAME}`, false, false],
      ["team-note", false, false],
    ] as const)
      expect(canConfirmRestore(typed, NAME, busy), `${typed}|${busy}`).toBe(can);
    const confirm = (state: Record<number, unknown>) => buttons(run({}, en, state).out, en.apps.backups.restoreConfirm)[0]!.props.disabled;
    expect(confirm({ 1: GOOD.id, 2: NAME })).toBe(false);
    expect(confirm({ 1: GOOD.id, 2: "Team-Notes" })).toBe(true);
    expect(confirm({ 1: GOOD.id, 2: "" })).toBe(true);
  });

  it("typing goes to its own state and sends nothing", () => {
    const { out, sets } = run({}, en, { 1: GOOD.id });
    (byId(out, "app-restore-name")!.props.onChange as (e: unknown) => void)({ target: { value: "team" } });
    expect(sets).toEqual([[2, "team"]]);
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it("with the wrong name the form sends nothing", async () => {
    for (const typed of ["", "Team-Notes", `${NAME} `]) {
      const { out, sets } = run({}, en, { 1: GOOD.id, 2: typed });
      await submit(forms(out)[1]);
      expect(sets).toEqual([]);
    }
    expect(keyedSend).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("with the name it sends it to the restore of that backup under that backup's key, then closes and reads the page again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: { operationId: "op_9" } } });
    const { out, sets } = run({ backups: list(GOOD, PARTIAL) }, en, { 1: PARTIAL.id, 2: NAME });
    await submit(forms(out)[1]);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", `restore:${PARTIAL.id}`, "POST", `${BASE}/${PARTIAL.id}/restore`, {
      confirmName: NAME,
    });
    expect(sets).toEqual([
      [3, true],
      [4, null],
      [3, false],
      [0, false],
      [1, null],
    ]);
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it.each(
    locales.flatMap(([n, m]) =>
      (
        [
          ["VALIDATION_ERROR", "not_restorable", m.apps.reasons.not_restorable],
          ["VALIDATION_ERROR", "confirmation_mismatch", m.apps.reasons.confirmation_mismatch],
          ["RESOURCE_LOCKED", "protection_required", m.apps.backups.restoreNeedsPassword],
          ["VALIDATION_ERROR", "no_destination", m.apps.reasons.no_destination],
          ["QUOTA_EXCEEDED", "too_many_requests", m.apps.reasons.too_many_requests],
          ["RESOURCE_LOCKED", "updating", format(m.apps.reasons.status, { status: m.apps.status.updating })],
          ["NOT_FOUND", undefined, m.apps.codes.NOT_FOUND],
        ] as const
      ).map(([code, reason, text]) => [n, code, reason ?? "-", { m, code, reason, text }] as const),
    ),
  )("%s: refused with %s (%s) → the dialog stays open and says why", async (_n, _c, _r, { m, code, reason, text }) => {
    keyedSend.mockResolvedValue({ ok: false, code, reason });
    const { out, sets } = run({}, m, { 1: GOOD.id, 2: NAME });
    await submit(forms(out)[1]);
    expect(sets).toEqual([
      [3, true],
      [4, null],
      [3, false],
      [4, text],
    ]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("%s: a restore refused for the password of an address says to put one on the addresses first, not how an address is added (issue #374)", async (_n, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "protection_required" });
    const { out, sets } = run({}, m, { 1: GOOD.id, 2: NAME });
    await submit(forms(out)[1]);
    expect(sets.at(-1)).toEqual([4, m.apps.backups.restoreNeedsPassword]);
    expect(m.apps.backups.restoreNeedsPassword).not.toBe(m.apps.reasons.protection_required);
  });

  it.each(locales)("%s: while it is being sent the name cannot be changed, and nothing can be sent again or closed", async (_n, m) => {
    const t = m.apps.backups;
    const { out, sets, markup } = run({}, m, { 1: GOOD.id, 2: NAME, 3: true });
    expect(byId(out, "app-restore-name")!.props.readOnly).toBe(true);
    expect(markup).toMatch(new RegExp(`<button[^>]*type="submit"[^>]*disabled[^>]*>${t.starting}</button>`));
    await submit(forms(out)[1]);
    expect(keyedSend).not.toHaveBeenCalled();
    for (const d of els(out).filter((e) => e.type === Dialog)) (d.props.onOpenChange as (o: boolean) => void)(false);
    expect(sets).toEqual([]);
  });

  it("a backup that is no longer in the list opens nothing", () => {
    const { out, markup } = run({}, en, { 1: "sbak_ffffffffffffffffffffffff", 2: NAME });
    expect(markup).not.toContain(en.apps.backups.restoreTitle);
    expect(forms(out)).toHaveLength(1);
    expect(els(out).filter((e) => e.type === Dialog).map((d) => d.props.open)).toEqual([false, false]);
  });

  it("each backup has a key of its own, and creating has another", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: {} });
    await submit(forms(run({}, en, { 0: true }).out)[0]);
    await submit(forms(run({ backups: list(GOOD, PARTIAL) }, en, { 1: GOOD.id, 2: NAME }).out)[1]);
    await submit(forms(run({ backups: list(GOOD, PARTIAL) }, en, { 1: PARTIAL.id, 2: NAME }).out)[1]);
    const names = keyedSend.mock.calls.map(([, , name]) => name);
    expect(names).toEqual(["create", `restore:${GOOD.id}`, `restore:${PARTIAL.id}`]);
    expect(new Set(names).size).toBe(3);
  });
});

describe("a request after a lost reply (issue #460)", () => {
  afterEach(() => keyedSend.mockReset());
  /**
   * One mounted panel: the refs live on from render to render, and an effect runs on the first render and whenever its
   * dependencies changed, as React does. `keyedSend` keeps a key after a lost reply and drops it after an answer, as
   * the real one; `used` lists the key of every send and `holders` the object of kept keys each send was given.
   */
  function mounted() {
    const refs: Array<{ current: unknown }> = [];
    const used: string[] = [];
    const holders: Array<Record<string, string>> = [];
    let reply: unknown = { ok: false, code: "" };
    keyedSend.mockImplementation(async (keys: Record<string, string>, _csrf: string, name: string) => {
      holders.push(keys);
      used.push((keys[name] ??= `key-${used.length}`));
      if ((reply as { ok: boolean }).ok) delete keys[name];
      return reply;
    });
    let shown: Array<readonly unknown[] | undefined> | null = null;
    const render = (over: Parameters<typeof props>[0] = {}, state: Record<number, unknown> = {}) => {
      const called = callHooks(AppStackBackups, props(over), en, state, refs);
      called.effects.forEach((e, i) => {
        const before = shown?.[i];
        if (shown === null || e.deps === undefined || before === undefined || e.deps.some((d, j) => !Object.is(d, before[j]))) e.run();
      });
      shown = called.effects.map((e) => e.deps);
      return called;
    };
    return { render, used, holders, answer: (r: unknown) => void (reply = r) };
  }
  const create = (page: ReturnType<typeof mounted>, over: Parameters<typeof props>[0] = {}) => submit(forms(page.render(over, { 0: true }).out)[0]);
  const restore = (page: ReturnType<typeof mounted>, over: Parameters<typeof props>[0] = {}) =>
    submit(forms(page.render({ backups: list(GOOD), ...over }, { 1: GOOD.id, 2: NAME }).out)[1]);
  const moved = [
    ["a new backup is the newest", { backups: list(RUNNING, GOOD) }],
    ["the newest backup is no longer running", { backups: list(backup({ ...GOOD, status: "failed", problem: "timeout" })) }],
    ["the application has another status", { status: "stopped" as AppStackStatus }],
    ["a restore of a backup ended", { backups: list(backup({ restore: { status: "succeeded", problem: null, at: NOW } })) }],
  ] as const;

  it("a retry right after a lost reply sends the same key, for a backup and for a restore", async () => {
    const page = mounted();
    await create(page);
    await create(page);
    expect(page.used).toHaveLength(2);
    expect(page.used[1]).toBe(page.used[0]);
    await restore(page);
    await restore(page);
    expect(page.used).toHaveLength(4);
    expect(page.used[3]).toBe(page.used[2]);
    expect(page.used[2]).not.toBe(page.used[0]);
  });

  it.each(moved)("a backup asked again once %s sends a key of its own, not the one the page kept", async (_what, over) => {
    const page = mounted();
    await create(page);
    await create(page, over);
    expect(page.used).toHaveLength(2);
    expect(page.used[1]).not.toBe(page.used[0]);
    // The key sent again is kept once more for a retry of it.
    await create(page, over);
    expect(page.used[2]).toBe(page.used[1]);
  });

  it.each(moved)("a restore asked again once %s sends a key of its own, not the one the page kept", async (_what, over) => {
    const page = mounted();
    await restore(page);
    await restore(page, over);
    expect(page.used).toHaveLength(2);
    expect(page.used[1]).not.toBe(page.used[0]);
    await restore(page, over);
    expect(page.used[2]).toBe(page.used[1]);
  });

  it("a restore keeps one key per backup, and a refresh that changes nothing keeps them", async () => {
    const page = mounted();
    await restore(page, { backups: list(GOOD, PARTIAL) });
    await submit(forms(page.render({ backups: list(GOOD, PARTIAL) }, { 1: PARTIAL.id, 2: NAME }).out)[1]);
    await restore(page, { backups: list(GOOD, PARTIAL) });
    expect(page.used).toHaveLength(3);
    expect(page.used[2]).toBe(page.used[0]);
    expect(page.used[1]).not.toBe(page.used[0]);
  });

  it("clearing the kept keys empties the one holder, so a send already out settles in the holder the next send reads", async () => {
    const page = mounted();
    await create(page);
    await create(page, { status: "stopped" });
    expect(page.holders[1]).toBe(page.holders[0]);
    expect(page.used[1]).not.toBe(page.used[0]);
    await restore(page);
    await restore(page, { backups: list(RUNNING, GOOD) });
    expect(page.holders[3]).toBe(page.holders[0]);
    expect(Object.keys(page.holders[0]!)).toEqual([`restore:${GOOD.id}`]);
  });

  it("a refresh that lands while a send is out and changes nothing keeps the key for the retry after a lost reply", async () => {
    const page = mounted();
    let lose!: (r: unknown) => void;
    page.answer(new Promise((resolve) => (lose = resolve)));
    const out = create(page);
    page.render({ backups: list(GOOD) });
    lose({ ok: false, code: "" });
    await out;
    page.answer({ ok: false, code: "" });
    await create(page);
    expect(page.used).toHaveLength(2);
    expect(page.used[1]).toBe(page.used[0]);
  });

  it("a refresh that lands while a send is out and shows work done ends the retry window: the retry is a new request", async () => {
    const page = mounted();
    let lose!: (r: unknown) => void;
    page.answer(new Promise((resolve) => (lose = resolve)));
    const out = create(page);
    page.render({ backups: list(RUNNING, GOOD) });
    lose({ ok: false, code: "" });
    await out;
    page.answer({ ok: false, code: "" });
    await create(page, { backups: list(RUNNING, GOOD) });
    expect(page.used).toHaveLength(2);
    expect(page.used[1]).not.toBe(page.used[0]);
  });

  it.each(locales)("%s: a reply that says the earlier request was already accepted says so, and reads the page again", async (_n, m) => {
    for (const [dialog, state] of [
      [0, { 0: true }],
      [1, { 1: GOOD.id, 2: NAME }],
    ] as const) {
      router.refresh.mockClear();
      keyedSend.mockResolvedValue({ ok: true, data: { data: { operationId: "op_9", idempotentReplay: true } } });
      const { out, sets } = run({}, m, state);
      await submit(forms(out)[dialog]);
      expect(sets, `dialog ${dialog}`).toContainEqual([7, m.apps.backups.alreadyAccepted]);
      expect(sets.at(-1), `dialog ${dialog}`).toEqual([7, m.apps.backups.alreadyAccepted]);
      expect(sets).not.toContainEqual([4, expect.anything()]);
      expect(router.refresh).toHaveBeenCalledOnce();
    }
  });

  it("an answer that is not a replay says nothing of one", async () => {
    for (const data of [{ data: { operationId: "op_9" } }, { data: { operationId: "op_9", idempotentReplay: false } }, {}, null, "x"]) {
      keyedSend.mockResolvedValue({ ok: true, data });
      const { out, sets } = run({}, en, { 0: true });
      await submit(forms(out)[0]);
      expect(sets.filter(([k]) => k === 7), JSON.stringify(data)).toEqual([]);
    }
  });

  it("the sentence is shown as a status outside the dialogs, and asking again clears it", async () => {
    const t = en.apps.backups;
    const { out, markup } = run({}, en, { 7: t.alreadyAccepted });
    expect(markup).toContain(t.alreadyAccepted);
    expect(els(out).filter((e) => e.type === "p" && e.props.role === "status" && textOf(e) === t.alreadyAccepted)).toHaveLength(1);
    expect(run({}, en).markup).not.toContain(t.alreadyAccepted);
    keyedSend.mockResolvedValue({ ok: false, code: "" });
    const again = run({}, en, { 0: true, 7: t.alreadyAccepted });
    await submit(forms(again.out)[0]);
    expect(again.sets[0]).toEqual([7, null]);
  });

  it("the sentence is in both languages, in customer words, and the English one is the agreed one", () => {
    expect(en.apps.backups.alreadyAccepted).toBe("Your earlier request was already accepted.");
    for (const [, m] of locales) {
      expect(m.apps.backups.alreadyAccepted.length).toBeGreaterThan(0);
      expect(m.apps.backups.alreadyAccepted).not.toMatch(/idempoten|\bkey\b|chiave|replay/i);
    }
    expect(itMsgs.apps.backups.alreadyAccepted).not.toBe(en.apps.backups.alreadyAccepted);
  });
});

describe("backups of a database (issue #192)", () => {
  const word = (m: Messages) => (m === en ? /web addresses/i : /indirizzi web/i);
  const connected = (m: Messages) => (m === en ? /applications connected to it/i : /applicazioni collegate/i);

  it.each(locales)("%s: the section note and the two dialogs say the connected applications cannot reach it, and no web address", (_n, m) => {
    const t = m.apps.backups;
    const note = run({ database: true }, m).markup;
    expect(note).toContain(t.stopNoteDatabase);
    expect(note).not.toContain(t.stopNote);
    expect(t.stopNoteDatabase).toMatch(connected(m));
    expect(t.stopNoteDatabase).not.toMatch(word(m));

    const create = run({ database: true }, m, { 0: true }).markup;
    expect(create).toContain(t.createBodyDatabase);
    expect(create).not.toContain(t.createBody);
    expect(t.createBodyDatabase).toMatch(connected(m));
    expect(t.createBodyDatabase).not.toMatch(word(m));

    const restore = run({ database: true, backups: list(GOOD, PARTIAL) }, m, { 1: PARTIAL.id }).markup;
    expect(restore).toContain(format(t.restoreBodyDatabase, { date: dateOf(m, PARTIAL.startedAt) }));
    expect(restore).not.toContain(format(t.restoreBody, { date: dateOf(m, PARTIAL.startedAt) }));
    expect(t.restoreBodyDatabase).toMatch(connected(m));
    expect(t.restoreBodyDatabase).not.toMatch(word(m));
    // What the generic text says of a restore stays true for a database.
    expect(t.restoreBodyDatabase).toContain("{date}");
    expect(restore).toContain(t.restoreFailNote);
  });

  it.each(locales)("%s: an ordinary application, with the prop false or missing, shows the three generic texts", (_n, m) => {
    const t = m.apps.backups;
    for (const over of [{}, { database: false }]) {
      const note = run(over, m).markup;
      expect(note).toContain(t.stopNote);
      expect(note).not.toContain(t.stopNoteDatabase);
      const create = run(over, m, { 0: true }).markup;
      expect(create).toContain(t.createBody);
      expect(create).not.toContain(t.createBodyDatabase);
      const restore = run({ ...over, backups: list(GOOD, PARTIAL) }, m, { 1: PARTIAL.id }).markup;
      expect(restore).toContain(format(t.restoreBody, { date: dateOf(m, PARTIAL.startedAt) }));
      expect(restore).not.toContain(t.restoreBodyDatabase.slice(0, 40));
    }
    // The generic texts are the ones that shipped, byte for byte.
    expect(en.apps.backups.stopNote).toBe("During the copy the application is stopped and its web addresses do not answer; at the end it starts again by itself.");
    expect(en.apps.backups.createBody).toContain("its web addresses do not answer");
    expect(itMsgs.apps.backups.stopNote).toBe("Durante la copia l'applicazione viene fermata e i suoi indirizzi web non rispondono; alla fine riparte da sola.");
  });
});

describe("backups of an application that uses databases (issue #269)", () => {
  // A backup holds the application's own volumes only (ADR-0038 K1): a linked database is an application of its own
  // (ADR-0039), with its own backups, so the section says where that data is saved and restored.
  const NOTE = {
    en: "The data of the databases this application uses are not in these backups: back them up and restore them from each database's page.",
    it: "I dati dei database usati da questa applicazione non sono in questi backup: si salvano e si ripristinano dalla pagina di ciascun database.",
  } as const;
  const dialog = (m: Messages, over: Parameters<typeof props>[0] = {}) =>
    run({ backups: list(GOOD, PARTIAL), ...over }, m, { 1: PARTIAL.id }).markup;

  it.each(locales)("%s: with a linked database the intro and the restore dialog say its data are not in the backups", (l, m) => {
    const t = m.apps.backups;
    const intro = run({ linkedDatabases: true }, m).markup;
    expect(intro).toContain(t.intro);
    expect(intro).toContain(NOTE[l]);
    const restore = dialog(m, { linkedDatabases: true });
    expect(restore).toContain(format(t.restoreBody, { date: dateOf(m, PARTIAL.startedAt) }));
    expect(restore).toContain(NOTE[l]);
    // The intro and the restore dialog show it once each: the creation dialog does not repeat it.
    expect(count(restore, NOTE[l])).toBe(2);
    expect(count(run({ linkedDatabases: true }, m, { 0: true }).markup, NOTE[l])).toBe(1);
    expect(t.intro).not.toContain(NOTE[l]);
  });

  it.each(locales)("%s: with no linked database, the section and the dialog do not say it", (l, m) => {
    for (const over of [{}, { linkedDatabases: false }]) {
      expect(run(over, m).markup).not.toContain(NOTE[l]);
      expect(dialog(m, over)).not.toContain(NOTE[l]);
    }
  });

  it.each(locales)("%s: a database application's own page never says it", (l, m) => {
    const section = run({ database: true, linkedDatabases: true }, m).markup;
    expect(section).not.toContain(NOTE[l]);
    expect(dialog(m, { database: true, linkedDatabases: true })).not.toContain(NOTE[l]);
    expect(run({ database: true }, m).markup).not.toContain(NOTE[l]);
  });

  it("the key holds the sentence in both languages", () => {
    expect(en.apps.backups.linkedDatabases).toBe(NOTE.en);
    expect(itMsgs.apps.backups.linkedDatabases).toBe(NOTE.it);
  });

  it("does not import the linked-database predicate from a Client Component into the server page", () => {
    const page = readFileSync(new URL("../src/app/(customer)/apps/[stackId]/page.tsx", import.meta.url), "utf8");
    expect(page).not.toMatch(/import\s*\{[^}]*\bhasLinkedDatabases\b[^}]*\}\s*from\s*["']@\/components\/app-stacks\/app-stack-backups["']/);
  });

  it("the page asks for the sentence only when the links it already read name a database the application uses", () => {
    const link = { id: "slnk_1", state: "active", createdAt: NOW, databaseStackId: "stk_db1", databaseName: "orders-db", databaseKind: "Database MariaDB", applicationStackId: "stk_a1", applicationName: NAME, connection: null } as const;
    const links = (role: "application" | "database", n: number) => ({ stackId: "stk_a1", role, connection: null, links: Array.from({ length: n }, () => link), candidates: [], limit: 4, acceptsLinks: role === "application" });
    expect(hasLinkedDatabases(null)).toBe(false);
    expect(hasLinkedDatabases(links("application", 0))).toBe(false);
    expect(hasLinkedDatabases(links("application", 1))).toBe(true);
    expect(hasLinkedDatabases({ ...links("application", 1), links: [{ ...link, state: "removing" }] })).toBe(true);
    // A database lists the applications that use it: those are not databases it uses.
    expect(hasLinkedDatabases(links("database", 2))).toBe(false);
  });
});

describe("backups of an application: the nightly switch (ADR-0038 K12)", () => {
  const SWITCH = "app-backup-schedule";
  const SCHEDULE_URL = "/api/bff/orgs/org_a1/app-stacks/stk_a1/backup-schedule";
  const schedule = (over: Partial<AppStackBackupScheduleDto> = {}): AppStackBackupScheduleDto => ({ enabled: false, lastSkip: null, canChange: true, ...over });
  const box = (tree: unknown) => els(tree).find((e) => e.props.id === SWITCH);
  const nightOf = (m: Messages, night: string) => appStackBackupNightText(night, m === en ? "en" : "it");

  it.each(locales)("%s: off says the application is saved only by hand, and the switch is unchecked", (_n, m) => {
    const t = m.apps.backups.schedule;
    const { out, markup } = run({ schedule: schedule() }, m);
    expect(markup).toContain(t.label);
    expect(markup).toContain(t.off);
    expect(markup).not.toContain(t.on);
    expect(box(out)!.props.checked).toBe(false);
    expect(box(out)!.props.disabled).toBe(false);
    expect(markup).toContain('role="switch"');
    expect(markup).toContain('aria-checked="false"');
    expect(markup).not.toMatch(/\{\w+\}/);
  });

  it.each(locales)("%s: an eligible running application shows live backup guidance in the list, schedule and dialog", (_n, m) => {
    const t = m.apps.backups;
    const over = { backups: { ...list(), liveCopy: true as const }, schedule: schedule({ enabled: true }) };
    const { markup } = run(over, m);
    expect(markup).toContain(t.liveNote);
    expect(markup).not.toContain(t.stopNote);
    expect(markup).toContain(format(t.schedule.live, { kept: MANUAL_BACKUPS_KEPT }));
    const dialog = run({ ...over, database: true }, m, { 0: true }).markup;
    expect(count(dialog, t.liveNote)).toBe(2);
    expect(dialog).not.toContain(t.createBodyDatabase);
  });

  it.each(locales)("%s: on says it stops for the length of its backup and that nightly copies take no manual slot", (_n, m) => {
    const t = m.apps.backups.schedule;
    const { out, markup } = run({ schedule: schedule({ enabled: true }) }, m);
    expect(markup).toContain(format(t.on, { kept: MANUAL_BACKUPS_KEPT }));
    expect(markup).not.toContain(t.off);
    expect(box(out)!.props.checked).toBe(true);
    // A database is stopped too, and what it loses is its connected applications.
    const db = run({ schedule: schedule({ enabled: true }), database: true }, m).markup;
    expect(db).toContain(format(t.onDatabase, { kept: MANUAL_BACKUPS_KEPT }));
    expect(db).not.toContain(format(t.on, { kept: MANUAL_BACKUPS_KEPT }));
  });

  it.each(locales)("%s: whoever cannot control the application sees the state and cannot change it", (_n, m) => {
    const t = m.apps.backups.schedule;
    const { out, markup } = run({ schedule: schedule({ canChange: false }) }, m);
    expect(box(out)!.props.disabled).toBe(true);
    expect(markup).toContain(t.notAllowed);
    expect(run({ schedule: schedule() }, m).markup).not.toContain(t.notAllowed);
  });

  it.each(locales)("%s: the last skipped night is told with its reason, and nothing is said when none was skipped", (_n, m) => {
    const t = m.apps.backups.schedule;
    for (const reason of APP_STACK_BACKUP_SKIP_REASONS) {
      const { markup } = run({ schedule: schedule({ enabled: true, lastSkip: { night: "2026-12-02", reason } }) }, m);
      expect(markup, reason).toContain(format(t.lastSkip, { night: nightOf(m, "2026-12-02"), reason: t.skip[reason] }));
      expect(markup, reason).not.toMatch(/\{\w+\}/);
    }
    expect(run({ schedule: schedule({ enabled: true }) }, m).markup).not.toContain(t.lastSkip.split("{")[0]!);
  });

  it("a night is a date with no time or zone: the same day in every zone", () => {
    expect(appStackBackupNightText("2026-12-02", "en")).toBe("December 2, 2026");
    expect(appStackBackupNightText("2026-12-02", "it")).toBe("2 dicembre 2026");
    expect(appStackBackupNightText("not a date", "en")).toBe("not a date");
  });

  it("without the answer (an API older than the page, or a failed read) the tab shows no switch and no sentence of it", () => {
    for (const m of [en, itMsgs]) {
      const t = m.apps.backups.schedule;
      for (const over of [{}, { schedule: null }]) {
        const { out, markup } = run(over, m);
        expect(box(out)).toBeUndefined();
        for (const text of [t.label, t.off, t.notAllowed]) expect(markup).not.toContain(text);
      }
    }
  });

  it("changing it sends the new value under its own key, then reads the page again", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: schedule({ enabled: true }) } });
    const { out, sets } = run({ schedule: schedule() });
    await (box(out)!.props.onChange as (next: boolean) => Promise<void>)(true);
    expect(keyedSend).toHaveBeenCalledTimes(1);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "schedule", "PUT", SCHEDULE_URL, { enabled: true });
    expect(sets).toEqual([
      [3, true],
      [6, null],
      [3, false],
    ]);
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("turning it off sends false", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: schedule() } });
    const { out } = run({ schedule: schedule({ enabled: true }) });
    await (box(out)!.props.onChange as (next: boolean) => Promise<void>)(false);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "schedule", "PUT", SCHEDULE_URL, { enabled: false });
  });

  it.each(locales)("%s: a refusal is said beside the switch, in words, and the page is not read again", async (_n, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "NOT_FOUND", reason: undefined });
    const { out, sets } = run({ schedule: schedule() }, m);
    await (box(out)!.props.onChange as (next: boolean) => Promise<void>)(true);
    expect(sets).toEqual([
      [3, true],
      [6, null],
      [3, false],
      [6, m.apps.codes.NOT_FOUND],
    ]);
    expect(router.refresh).not.toHaveBeenCalled();
    const shown = run({ schedule: schedule() }, m, { 6: m.apps.codes.NOT_FOUND });
    expect(shown.markup).toContain(m.apps.codes.NOT_FOUND);
    expect(shown.markup).toContain('role="alert"');
  });

  it("while a request is out the switch is disabled and a second change is not sent", async () => {
    const { out } = run({ schedule: schedule() }, en, { 3: true });
    expect(box(out)!.props.disabled).toBe(true);
    await (box(out)!.props.onChange as (e: unknown) => Promise<void>)({ target: { checked: true } });
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it("every kind and every skip reason has a sentence in both languages, and a nightly row says how it was made", () => {
    for (const m of [en, itMsgs]) {
      const t = m.apps.backups;
      expect(Object.keys(t.kind).sort()).toEqual([...APP_STACK_BACKUP_KINDS].sort());
      expect(Object.keys(t.schedule.skip).sort()).toEqual([...APP_STACK_BACKUP_SKIP_REASONS].sort());
      const { markup } = run({ backups: list(backup({ kind: "scheduled" })) }, m);
      expect(markup).toContain(t.kind.scheduled);
    }
  });
});
