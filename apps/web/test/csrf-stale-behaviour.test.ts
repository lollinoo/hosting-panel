// #256: a stale CSRF token reads as "reload the page" in every kind of sender, not only in the ones #249 mapped. The BFF guard
// refuses it with PERMISSION_DENIED and the reason `csrf_token_stale` (#180); a plain PERMISSION_DENIED keeps the sender's own
// text. One case per kind of sender: a customer page, an account form, an administrator page, the terminal text, the language
// switch and the host actions, each in both languages. The source-tree scan in csrf-stale-senders.test.ts names the rest.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { AdminSiteBackupStatusDto, AdminUserDto, BackupSettingsDto, SupportAccessDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import { Button } from "@/components/ui/button";
import { RowActionsItem } from "@/components/ui/row-actions";
import { SupportBanner } from "@/components/customer/support-banner";
import { createErrorView } from "@/components/customer/new-site";
import { databaseErrorText, postDatabaseName } from "@/components/customer/site-databases";
import { readErrorCode, sftpErrorText } from "@/components/customer/sftp-access";
import { backupErrorText } from "@/components/customer/site-backups";
import { wordpressErrorText } from "@/components/customer/site-wordpress";
import { importErrorText } from "@/components/customer/wordpress-import";
import { PasswordForm } from "@/components/account/password-form";
import { TotpCard } from "@/components/account/totp-card";
import { UsersTable } from "@/components/admin/users-table";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { BackupSettings, RemoveBackupTargetBody, backupApiErrorText } from "@/components/admin/backup-settings";
import { draftFromSettings } from "@/components/admin/backup-settings-lib";
import { BackupS3Form } from "@/components/admin/backup-s3-form";
import { BackupConnectionTest } from "@/components/admin/backup-connection-test";
import { BackupSiteStatus } from "@/components/admin/backup-site-status";
import { RestoreBackupDialog } from "@/components/customer/restore-backup-dialog";
import { HostDetailActions } from "@/components/admin/host-detail-actions";
import { LanguageSwitch } from "@/components/shared/language-switch";
import { terminalErrorText } from "@/lib/terminal-session";
import { callHooks, els, textOf } from "./hook-runtime";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const GUARD_MESSAGE = "Token CSRF non valido o non corrispondente";
/** What the BFF guard answers for a token that is not the session's (bff-guard.ts). */
const STALE = {
  error: { code: "PERMISSION_DENIED", message: GUARD_MESSAGE, details: [{ field: "X-CSRF-Token", message: GUARD_MESSAGE, reason: "csrf_token_stale" }] },
};
/** A refusal for a person who lacks the permission. */
const DENIED = { error: { code: "PERMISSION_DENIED", message: "Permesso negato" } };

function answers(body: unknown, status = 403) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })),
  );
}
afterEach(() => vi.unstubAllGlobals());

type El = ReactElement<Record<string, unknown>>;
const submitEvent = { preventDefault() {} };
const click = async (el: El) => void (await (el.props.onClick as () => unknown)());
const submit = async (el: El) => void (await (el.props.onSubmit as (e: unknown) => unknown)(submitEvent));
const buttonWith = (tree: unknown, text: string) => {
  const found = els(tree).find((e) => e.type === Button && textOf(e) === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
};
/** A choice in a row's menu, as the tree holds it before the menu opens: chosen, it runs `onSelect`. */
const itemWith = (tree: unknown, text: string) => {
  const found = els(tree).find((e) => e.type === RowActionsItem && textOf(e) === text);
  if (!found) throw new Error(`no menu item "${text}"`);
  return found;
};
const choose = async (el: El) => void (await (el.props.onSelect as () => unknown)());
const form = (tree: unknown) => {
  const found = els(tree).find((e) => e.type === "form");
  if (!found) throw new Error("no form");
  return found;
};

/** The two answers and the text each must give: the page to reload for a stale token, the sender's own for the plain refusal. */
const cases = (m: Messages, plain: string) =>
  [
    ["a stale token", STALE, m.errors.csrfStale, plain],
    ["a plain refusal", DENIED, plain, m.errors.csrfStale],
  ] as const;

describe("a customer page (#256)", () => {
  it.each(locales)("the support banner's Leave says to reload for a stale token (%s)", async (_l, m) => {
    const support = { organizationId: "org_1", organizationName: "Acme", expiresAt: "2026-01-01T10:00:00.000Z" } as unknown as SupportAccessDto;
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      answers(body);
      const { tree, sets } = callHooks(SupportBanner, { support, csrfToken: "t" }, m);
      await click(els(tree).find((e) => e.type === Button)!);
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });

  it.each(locales)("the new site form (%s)", (_l, m) => {
    expect(createErrorView(m, "PERMISSION_DENIED", [{ reason: "csrf_token_stale" }]).error).toBe(m.errors.csrfStale);
    expect(createErrorView(m, "PERMISSION_DENIED", []).error).toBe(m.errors.PERMISSION_DENIED);
  });

  it.each(locales)("the databases tab reads the answer's code (%s)", async (_l, m) => {
    answers(STALE);
    const stale = await postDatabaseName("/db", "database", "name", "t");
    expect(stale).toMatchObject({ ok: false, code: "csrfStale" });
    expect(databaseErrorText(m, (stale as { code: string }).code)).toBe(m.errors.csrfStale);
    answers(DENIED);
    expect(await postDatabaseName("/db", "database", "name", "t")).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
  });

  it.each(locales)("the SFTP tab reads the answer's code (%s)", async (_l, m) => {
    const stale = await readErrorCode(new Response(JSON.stringify(STALE), { status: 403 }));
    expect(stale).toBe("csrfStale");
    expect(sftpErrorText(m, stale)).toBe(m.errors.csrfStale);
    expect(await readErrorCode(new Response(JSON.stringify(DENIED), { status: 403 }))).toBe("PERMISSION_DENIED");
  });

  it.each(locales)("the backups, WordPress and import texts (%s)", (_l, m) => {
    expect(backupErrorText(m, 403, STALE).message).toBe(m.errors.csrfStale);
    expect(backupErrorText(m, 403, DENIED).message).toBe(m.errors.PERMISSION_DENIED);
    expect(wordpressErrorText(m, "check", 403, STALE)).toBe(m.errors.csrfStale);
    expect(wordpressErrorText(m, "check", 403, DENIED)).toBe(m.errors.PERMISSION_DENIED);
    expect(importErrorText(m, 403, STALE)).toBe(m.errors.csrfStale);
    expect(importErrorText(m, 403, DENIED)).toBe(m.site.wordpress.import.errors.permission);
  });
});

describe("an account form (#256)", () => {
  const password = "a-long-enough-password";

  it.each(locales)("the change-password form (%s)", async (_l, m) => {
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      answers(body);
      const { tree, sets } = callHooks(PasswordForm, { csrfToken: "t", onDone() {} }, m, { 1: password, 2: password });
      await submit(form(tree));
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });

  it.each(locales)("the two-step card (%s)", async (_l, m) => {
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      answers(body);
      const { tree, sets } = callHooks(TotpCard, { csrfToken: "t", enabled: false, canDisable: false }, m);
      await click(buttonWith(tree, m.account.totpStart));
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });
});

describe("an administrator page (#256)", () => {
  const user = {
    id: "usr_1",
    email: "anna@example.test",
    name: "Anna",
    role: "customer",
    status: "disabled",
    totpEnabled: false,
    mustChangePassword: false,
    lockedUntil: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as AdminUserDto;

  it.each(locales)("the users table (%s)", async (_l, m) => {
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      answers(body);
      const { tree, sets } = callHooks(UsersTable, { users: [user], csrfToken: "t", currentUserId: "usr_0" }, m);
      await choose(itemWith(tree, m.admin.users.enable));
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });

  it.each(locales)("the create-customer dialog (%s)", async (_l, m) => {
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      answers(body);
      const { tree, sets } = callHooks(CreateCustomerDialog, { csrfToken: "t" }, m);
      await submit(form(tree));
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });

  it.each(locales)("the backup settings text (%s)", (_l, m) => {
    for (const scope of ["settings", "test", "sites"] as const) {
      expect(backupApiErrorText(m, 403, STALE, scope)).toBe(m.errors.csrfStale);
      expect(backupApiErrorText(m, 403, DENIED, scope)).toBe(m.errors.PERMISSION_DENIED);
    }
  });
});

describe("the backup settings sends (#256)", () => {
  // backup-settings.tsx writes the CSRF header itself, so each of its five sends is driven here: the answer of every one is read
  // by backupApiErrorText (backup-settings-lib.ts), which maps the stale token. The save reads the code a first time, for the
  // field errors of a VALIDATION_ERROR, and leaves any other answer to that function.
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
    lastNightlyRunOn: null,
    lastTest: null,
    updatedAt: "2026-11-14T09:00:00Z",
    lastPanelBackup: null,
    newestBackupsTotalBytes: 0,
  };
  const row: AdminSiteBackupStatusDto = {
    siteId: "s1",
    siteName: "Hotel Bella Vista",
    organizationId: "org1",
    organizationName: "Acme SRL",
    lastSuccessAt: "2026-11-14T02:05:00Z",
    lastAttemptAt: "2026-11-14T02:05:00Z",
    lastStatus: "succeeded",
    problem: null,
    runningOperationId: null,
    lastSuccessBackupId: null,
    lastSuccessSizeBytes: null,
    lastRestore: null,
  };
  const props = { csrfToken: "t", initial: settings, sites: [row] };
  /** The slots of `useState` that hold the form's draft (the page's 2nd state) and the row the restore dialog is for (its 14th). `callHooks` does not run a lazy initialiser. */
  const DRAFT_SLOT = 1;
  const RESTORE_ROW_SLOT = 13;
  const draft = { [DRAFT_SLOT]: draftFromSettings(settings) };
  const of = (tree: unknown, type: unknown) => {
    const found = els(tree).find((e) => e.type === type);
    if (!found) throw new Error("not in the page");
    return found;
  };

  it.each(locales)("show the reload text for a stale token, and the answer's own message otherwise (%s)", async (_l, m) => {
    // Each send, how to start it, and where its text lands: the page's error, the test's error, the sites' error or the dialog's return.
    const sends = [
      { name: "save", run: async (tree: unknown) => void (await (of(tree, BackupS3Form).props.onSubmit as (e: unknown) => unknown)(submitEvent)) },
      { name: "remove", run: async (tree: unknown) => void (await (of(tree, RemoveBackupTargetBody).props.onConfirm as () => unknown)()) },
      { name: "test", run: async (tree: unknown) => void (await (of(tree, BackupConnectionTest).props.onRun as () => unknown)()) },
      { name: "site backup", run: async (tree: unknown) => void (await (of(tree, BackupSiteStatus).props.onRun as (id: string) => unknown)("s1")) },
    ];
    for (const [, body, want, other] of cases(m, m.errors.PERMISSION_DENIED)) {
      for (const send of sends) {
        answers(body);
        const { tree, sets } = callHooks(BackupSettings as (p: object) => never, props, m, draft);
        await send.run(tree);
        expect(sets, send.name).toContain(want);
        expect(sets, send.name).not.toContain(other);
      }
      // The restore returns its text to the dialog.
      answers(body);
      const { tree } = callHooks(BackupSettings as (p: object) => never, props, m, { ...draft, [RESTORE_ROW_SLOT]: row });
      const text = await (of(tree, RestoreBackupDialog).props.onConfirm as (name: string) => Promise<unknown>)(row.siteName);
      expect(text).toBe(want);
    }
  });
});

describe("the terminal text (#256)", () => {
  it.each(locales)("says to reload for a stale token, in a site and in an application (%s)", (_l, m) => {
    for (const kind of ["site", "component"] as const) {
      expect(terminalErrorText(m, 403, STALE, kind)).toBe(m.errors.csrfStale);
      expect(terminalErrorText(m, 403, DENIED, kind)).toBe(m.errors.PERMISSION_DENIED);
    }
  });
});

describe("the language switch (#256)", () => {
  it.each(locales)("says to reload for a stale token and keeps the general text otherwise (%s)", async (_l, m) => {
    for (const [, body, want, other] of cases(m, m.errors.generic)) {
      answers(body);
      const { tree, sets } = callHooks(LanguageSwitch, { csrfToken: "t" }, m);
      const other_locale = m === en ? "it" : "en";
      await click(els(tree).find((e) => e.type === "button" && e.props.lang === other_locale)!);
      expect(sets).toContain(want);
      expect(sets).not.toContain(other);
    }
  });
});

describe("the host actions (#256)", () => {
  it.each(locales)("show the reload text for a stale token, and the answer's own message otherwise (%s)", async (_l, m) => {
    const buttons = (tree: unknown) => els(tree).filter((e) => e.type === Button);
    const first = callHooks(HostDetailActions, { hostId: "h1", csrfToken: "t" }, m);
    // The mode test, three maintenance actions, the one that is refused, and two security policies.
    expect(buttons(first.tree).length).toBe(7);
    // The last policy loads the base firewall rules: its card asks first (#387), and the dialog's confirm sends.
    const asked = { policyRef: "apply_dedicated_nftables_22_80_443", label: m.admin.actions.applyFirewall.label };
    for (let i = 0; i < 7; i++) {
      for (const [, body, want, other] of [
        ["a stale token", STALE, m.errors.csrfStale, GUARD_MESSAGE],
        ["a plain refusal", DENIED, "Permesso negato", m.errors.csrfStale],
      ] as const) {
        answers(body);
        const { tree, sets } = callHooks(HostDetailActions, { hostId: "h1", csrfToken: "t" }, m, i === 6 ? { 5: asked } : {});
        await click(i === 6 ? buttonWith(tree, m.admin.firewall.base.applyConfirm) : buttons(tree)[i]!);
        const messages = sets.flatMap((s) => (typeof s === "object" && s !== null && "message" in s ? [(s as { message: string }).message] : []));
        expect(messages, `button ${i}`).toEqual([want]);
        expect(messages, `button ${i}`).not.toContain(other);
      }
    }
  });
});
