import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminSiteBackupStatusDto, BackupSettingsDto, SiteBackupDto, SiteBackupsDto } from "@hosting-panel/contracts";

// The hook stand-in of the other key tests: while a slot is active a component is a plain function whose state and
// refs live on the slot, so its handlers can be driven without a DOM.
const hooks = vi.hoisted(() => ({
  active: null as null | { state: unknown[]; refs: { current: unknown }[]; i: number; r: number; ctx: unknown },
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const useState = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useState(init);
    const i = h.i++;
    if (!(i in h.state)) h.state[i] = typeof init === "function" ? (init as () => unknown)() : init;
    return [h.state[i], (v: unknown) => (h.state[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(h.state[i]) : v)];
  };
  const useRef = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useRef(init);
    const i = h.r++;
    h.refs[i] ??= { current: init };
    return h.refs[i];
  };
  const useEffect = (fn: () => void, deps?: unknown[]) => (hooks.active ? undefined : real.useEffect(fn, deps));
  const useCallback = <T,>(fn: T, deps: unknown[]) => (hooks.active ? fn : real.useCallback(fn as never, deps));
  const useMemo = <T,>(fn: () => T, deps: unknown[]) => (hooks.active ? fn() : real.useMemo(fn, deps));
  const useContext = (c: never) => (hooks.active ? hooks.active.ctx : real.useContext(c));
  const useId = () => (hooks.active ? "id" : real.useId());
  const patched = { useState, useRef, useEffect, useCallback, useMemo, useContext, useId };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));

import { en } from "@/i18n/en";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActionsItem } from "@/components/ui/row-actions";
import { SiteBackups } from "@/components/customer/site-backups";
import { SiteProgress } from "@/components/customer/site-progress";
import { RestoreBackupDialog } from "@/components/customer/restore-backup-dialog";
import { BackupSettings } from "@/components/admin/backup-settings";
import { BackupSiteStatus } from "@/components/admin/backup-site-status";
import { HostDetailActions } from "@/components/admin/host-detail-actions";

afterEach(() => vi.unstubAllGlobals());

function walk(node: ReactNode, out: ReactElement[] = [], expand: unknown[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n as ReactNode, out, expand));
  else if (isValidElement(node)) {
    out.push(node);
    // A section the page hands its rows to is a component of its own: it is called here, so its output is part of the page.
    if (expand.includes(node.type)) walk((node.type as (p: unknown) => ReactNode)(node.props), out, expand);
    else {
      // A Panel's header buttons are its `actions` prop, drawn before its body.
      const props = node.props as { actions?: ReactNode; children?: ReactNode };
      walk(props.actions, out, expand);
      walk(props.children, out, expand);
    }
  }
  return out;
}

/** Calls a component as a plain function on its own hook slot; each call is a new render with the same state and refs. */
function slot() {
  const h = { state: [] as unknown[], refs: [] as { current: unknown }[], i: 0, r: 0, ctx: { locale: "en", messages: en } };
  return {
    /** A fresh page load: the state starts again from the props, the refs (the kept keys) stay. */
    reload: () => void (h.state.length = 0),
    run<P>(component: (p: P) => ReactNode, props: P, expand: unknown[] = []): ReactElement[] {
      hooks.active = h;
      h.i = 0;
      h.r = 0;
      try {
        return walk(component(props), [], expand);
      } finally {
        hooks.active = null;
      }
    },
  };
}

type Sent = { url: string; key: string | null; body: string };
type Answer = number | "lost";

/** Stubs fetch with one answer per POST: a status, or no answer at all. A read (a refresh) gets an empty list. */
function answering(answers: Answer[]) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST" && init?.method !== "PATCH") {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      sent.push({ url: String(url), key: new Headers(init?.headers).get("idempotency-key"), body: String(init?.body) });
      const a = answers.shift() ?? "lost";
      if (a === "lost") throw new TypeError("fetch failed");
      const body =
        a < 300
          ? { data: { operationId: "op_1", status: "queued" } }
          : { error: { code: a < 500 ? "RESOURCE_LOCKED" : "INTERNAL_ERROR", message: "refused" } };
      return new Response(JSON.stringify(body), { status: a, headers: { "content-type": "application/json" } });
    }),
  );
  return sent;
}

/**
 * One keyed action, where send(p) runs it with payload p. The key is kept after no answer and after a 5xx (the retry
 * replays), ends after a 2xx and after a 4xx, and a changed payload never goes out under the kept key.
 */
async function expectKeptUntilAnswered(send: (payload: "a" | "b") => Promise<unknown>, payloads: ("a" | "b")[] = ["a", "a", "a", "a", "a", "a", "a"]) {
  const answers: Answer[] = ["lost", 502, 202, 409, 503, 202, 202];
  const sent = answering([...answers]);
  for (const p of payloads) await send(p);
  expect(sent).toHaveLength(answers.length);
  const keys = sent.map((s) => s.key);
  for (const k of keys) expect(k).toMatch(/\S{8,}/);
  for (let i = 1; i < sent.length; i++) {
    const prev = answers[i - 1]!;
    const kept = prev === "lost" || prev >= 500;
    const same = kept && sent[i]!.body === sent[i - 1]!.body;
    if (same) expect(keys[i], `send ${i} replays the key of send ${i - 1}`).toBe(keys[i - 1]);
    else expect(keys.slice(0, i), `send ${i} has a new key`).not.toContain(keys[i]);
  }
  expect(new Set(keys).size).toBe(sent.filter((s, i) => i === 0 || s.key !== sent[i - 1]!.key).length);
  return sent;
}
/** The same four answers, with the payload changed after the 503. */
const withAChange: ("a" | "b")[] = ["a", "a", "a", "a", "a", "b", "a"];

const BASE = "/api/bff/orgs/org_1/managed-sites/site_1/backups";
const S3A = "tgt_s3a";
const LOCAL = "tgt_local1";
const copy = (targetId: string, kind: "s3" | "local"): SiteBackupDto["copies"][number] => ({
  targetId,
  kind,
  status: "succeeded",
  sizeBytes: 2_048,
  problem: null,
  startedAt: "2026-11-01T02:00:00.000Z",
  finishedAt: "2026-11-01T02:05:00.000Z",
});
const backupRow = (id: string, copies: SiteBackupDto["copies"] = []): SiteBackupDto => ({
  id,
  kind: "nightly",
  status: "succeeded",
  startedAt: "2026-11-01T02:00:00.000Z",
  finishedAt: "2026-11-01T02:05:00.000Z",
  sizeBytes: 2_048,
  problem: null,
  archive: null,
  copies,
});
const backupsDto = (backups: SiteBackupDto[]): SiteBackupsDto => ({
  available: true,
  configured: true,
  retentionDays: 14,
  manualKept: 3,
  runningOperationId: null,
  lastRestore: null,
  backups,
  targets: [],
});

type Props = { onClick?: () => unknown; onChange?: (e: unknown) => void; onConfirm?: (n: string, t?: string) => Promise<unknown>; children?: unknown };
const props = (e: ReactElement) => e.props as Props;
const click = async (e: ReactElement) => void (await props(e).onClick!());
// A button may lead with its icon, so the words are the last child.
const wordsOf = (children: unknown) => (Array.isArray(children) ? children[children.length - 1] : children);
const buttons = (tree: ReactElement[], text: string) => tree.filter((e) => e.type === Button && wordsOf(props(e).children) === text);
/** The items of a row's menu are not buttons until the menu opens: a choice is the item's `onSelect`. */
const menuItems = (tree: ReactElement[], text: string) => tree.filter((e) => e.type === RowActionsItem && props(e).children === text);
const choose = async (e: ReactElement) => void (await (e.props as { onSelect: () => unknown }).onSelect());

describe("the site backups page keeps one Idempotency-Key per action until it is answered (issue #303)", () => {
  const t = en.site.backups;
  const page = (backups: SiteBackupDto[]) => {
    const s = slot();
    const p = { basePath: BASE, initial: backupsDto(backups), csrfToken: "csrf-1", siteName: "shop" };
    return { run: () => s.run(SiteBackups, p), reload: s.reload };
  };

  it("back up now: no answer, then a 502, then the 202 carry one key; the next backup has a new one", async () => {
    const s = page([backupRow("bak_1")]);
    const sent = await expectKeptUntilAnswered(async () => {
      s.reload();
      await click(buttons(s.run(), t.backupNow)[0]!);
    });
    expect(sent.every((x) => x.url === BASE && x.body === "{}")).toBe(true);
  });

  it("prepare download: one key until answered, and a download from another copy has a new key", async () => {
    const s = page([backupRow("bak_1", [copy(S3A, "s3"), copy(LOCAL, "local")])]);
    const sent = await expectKeptUntilAnswered(async (p) => {
      s.reload();
      if (p === "b") {
        const select = s.run().find((e) => e.type === NativeSelect)!;
        props(select).onChange!({ target: { value: LOCAL } });
      }
      await choose(menuItems(s.run(), t.download.prepare)[0]!);
    }, withAChange);
    expect(sent.map((x) => x.url)).toEqual(Array(7).fill(`${BASE}/bak_1/download`));
    expect(JSON.parse(sent[5]!.body)).toEqual({ targetId: LOCAL });
  });

  it("prepare download: another backup has a key of its own, and the first backup keeps its own", async () => {
    const s = page([backupRow("bak_1"), backupRow("bak_2")]);
    const sent = answering(["lost", "lost", "lost"]);
    for (const row of [0, 1, 0]) {
      s.reload();
      await choose(menuItems(s.run(), t.download.prepare)[row]!);
    }
    expect(sent.map((x) => x.url.split("/").slice(-2, -1)[0])).toEqual(["bak_1", "bak_2", "bak_1"]);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.key).toBe(sent[0]!.key);
  });

  /** Opens the restore dialog of backup `row` and confirms with `confirmName` (and `targetId`). */
  const restore = async (s: ReturnType<typeof page>, row: number, confirmName: string, targetId?: string) => {
    s.reload();
    await choose(menuItems(s.run(), t.restore.button)[row]!);
    const dialog = s.run().find((e) => e.type === RestoreBackupDialog)!;
    await props(dialog).onConfirm!(confirmName, targetId);
  };

  it("restore: one key until answered, and a restore from another copy has a new key", async () => {
    const s = page([backupRow("bak_1", [copy(S3A, "s3"), copy(LOCAL, "local")])]);
    const sent = await expectKeptUntilAnswered((p) => restore(s, 0, "shop", p === "a" ? S3A : LOCAL), withAChange);
    expect(sent.map((x) => x.url)).toEqual(Array(7).fill(`${BASE}/bak_1/restore`));
    expect(JSON.parse(sent[5]!.body)).toEqual({ confirmName: "shop", targetId: LOCAL });
  });

  it("restore: another backup has a key of its own, and the first backup keeps its own", async () => {
    const s = page([backupRow("bak_1"), backupRow("bak_2")]);
    const sent = answering(["lost", "lost", "lost"]);
    for (const row of [0, 1, 0]) await restore(s, row, "shop");
    expect(sent.map((x) => x.url.split("/").slice(-2, -1)[0])).toEqual(["bak_1", "bak_2", "bak_1"]);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.key).toBe(sent[0]!.key);
  });
});

describe("the setup retry keeps its Idempotency-Key until it is answered (issue #303)", () => {
  it("no answer, then a 502, then the 202 carry one key; the next retry has a new one", async () => {
    const s = slot();
    const sent = await expectKeptUntilAnswered(async () => {
      s.reload();
      const tree = s.run(SiteProgress, {
        orgId: "org_1",
        siteId: "site_1",
        csrfToken: "csrf-1",
        initial: { id: "op_0", status: "failed", steps: [] },
        steps: [],
      });
      await click(buttons(tree, en.site.progress.retry)[0]!);
    });
    expect(sent.every((x) => x.url === "/api/bff/orgs/org_1/managed-sites/site_1/actions" && x.body === '{"action":"retry"}')).toBe(true);
  });
});

describe("the host actions keep one Idempotency-Key per action until it is answered (issue #303)", () => {
  const MAINT = 1; // the first maintenance action; 0 is the mode test, which sends no key
  const FORBIDDEN = 4;
  const SECURITY = 5;
  const host = () => {
    const s = slot();
    return () => s.run(HostDetailActions, { hostId: "h1", csrfToken: "csrf-1" }).filter((e) => e.type === Button);
  };

  it.each([
    ["a maintenance action", MAINT, "/api/bff/hosts/h1/maintenance"],
    ["a security action", SECURITY, "/api/bff/hosts/h1/security"],
  ])("%s: no answer, then a 502, then the 202 carry one key; the next one has a new key", async (_name, index, url) => {
    const render = host();
    const sent = await expectKeptUntilAnswered(async () => void (await click(render()[index]!)));
    expect(sent.every((x) => x.url === url)).toBe(true);
  });

  it("another action has a key of its own, and the first action keeps its own", async () => {
    const render = host();
    const sent = answering(["lost", "lost", "lost"]);
    for (const index of [MAINT, FORBIDDEN, MAINT]) await click(render()[index]!);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.key).toBe(sent[0]!.key);
  });
});

describe("the backup settings page keeps one Idempotency-Key per action until it is answered (issue #303)", () => {
  const t = en.admin.backups;
  const settings: BackupSettingsDto = {
    available: true,
    configured: true,
    endpoint: "https://s3.example.com",
    region: "eu-south-1",
    bucket: "hosting-backups",
    prefix: "panel/prod",
    accessKeyId: "AKIAEXAMPLE123",
    secretAccessKeySet: true,
    scheduleHourUtc: 2,
    retentionDays: 14,
    lastNightlyRunOn: "2026-11-14",
    lastTest: { outcome: "ok", problem: null, at: "2026-11-14T10:00:00Z" },
    updatedAt: "2026-11-14T09:00:00Z",
    lastPanelBackup: null,
    newestBackupsTotalBytes: 0,
  };
  const site = (siteId: string, lastSuccessBackupId: string): AdminSiteBackupStatusDto => ({
    siteId,
    siteName: `Site ${siteId}`,
    organizationId: "org_1",
    organizationName: "Acme",
    lastSuccessAt: "2026-11-14T02:05:00Z",
    lastAttemptAt: "2026-11-14T02:05:00Z",
    lastStatus: "succeeded",
    problem: null,
    runningOperationId: null,
    lastSuccessBackupId,
    lastSuccessSizeBytes: null,
    lastRestore: null,
  });
  const page = (sites: () => AdminSiteBackupStatusDto[]) => {
    const s = slot();
    return {
      run: () => s.run(BackupSettings, { csrfToken: "csrf-1", initial: settings, sites: sites() }, [BackupSiteStatus]),
      reload: s.reload,
    };
  };
  const run = async (s: ReturnType<typeof page>, row: number) => {
    s.reload();
    await choose(menuItems(s.run(), t.runNow)[row]!);
  };
  const restore = async (s: ReturnType<typeof page>, row: number, confirmName: string) => {
    s.reload();
    await choose(menuItems(s.run(), t.restore.button)[row]!);
    await props(s.run().find((e) => e.type === RestoreBackupDialog)!).onConfirm!(confirmName);
  };

  it("run a site's backup: no answer, then a 502, then the 202 carry one key; the next run has a new one", async () => {
    const s = page(() => [site("s1", "bkp_1")]);
    const sent = await expectKeptUntilAnswered(() => run(s, 0));
    expect(sent.every((x) => x.url === "/api/admin/backups/sites/s1/run")).toBe(true);
  });

  it("run: another site has a key of its own, and the first site keeps its own", async () => {
    const s = page(() => [site("s1", "bkp_1"), site("s2", "bkp_2")]);
    const sent = answering(["lost", "lost", "lost"]);
    for (const row of [0, 1, 0]) await run(s, row);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.key).toBe(sent[0]!.key);
  });

  it("restore: one key until answered, and a restore of another backup of the site has a new key", async () => {
    let backup = "bkp_1";
    const s = page(() => [site("s1", backup)]);
    const sent = await expectKeptUntilAnswered(async (p) => {
      backup = p === "a" ? "bkp_1" : "bkp_2";
      await restore(s, 0, "Site s1");
    }, withAChange);
    expect(sent.every((x) => x.url === "/api/admin/backups/sites/s1/restore")).toBe(true);
    expect(JSON.parse(sent[5]!.body)).toEqual({ backupId: "bkp_2", confirmName: "Site s1" });
  });
});
