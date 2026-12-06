// #256: a stale CSRF token reads as "reload the page" in every kind of sender, not only in the ones #249 mapped. The BFF guard
// refuses it with PERMISSION_DENIED and the reason `csrf_token_stale` (#180); a plain PERMISSION_DENIED keeps the sender's own
// text. One case per kind of sender: a customer page, an account form, an administrator page, the terminal text, the language
// switch and the host actions, each in both languages. The source-tree scan in csrf-stale-senders.test.ts names the rest.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { AdminUserDto, SupportAccessDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));

import { Button } from "@/components/ui/button";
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
import { backupApiErrorText } from "@/components/admin/backup-settings";
import { HostDetailActions } from "@/components/admin/host-detail-actions";
import { LanguageSwitch } from "@/components/shared/language-switch";
import { terminalErrorText } from "@/lib/terminal-session";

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

// Calls a client component once with stand-in hooks so its handlers can run without a DOM; `state` sets the first value of a slot.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: unknown[] = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push(x)];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: () => {},
    useContext: () => ctx,
    useMemo: (f: () => unknown) => f(),
    useCallback: (f: unknown) => f,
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
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const submitEvent = { preventDefault() {} };
const click = async (el: El) => void (await (el.props.onClick as () => unknown)());
const submit = async (el: El) => void (await (el.props.onSubmit as (e: unknown) => unknown)(submitEvent));
const buttonWith = (tree: unknown, text: string) => {
  const found = els(tree).find((e) => e.type === Button && textOf(e) === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
};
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
      await click(buttonWith(tree, m.admin.users.enable));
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
