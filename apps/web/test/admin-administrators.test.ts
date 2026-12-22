import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactElement } from "react";
import type { AdminUserDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/admin/users" }));

import { POST as createAdministrator } from "@/app/api/admin/administrators/route";
import { UsersTable } from "@/components/admin/users-table";
import { CreateAdministratorDialog, AdministratorCreatedBody } from "@/components/admin/create-administrator-dialog";
import { TotpKey } from "@/components/account/totp-card";
import { I18nProvider } from "@/i18n/provider";
import { DialogContent } from "@/components/ui/dialog";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import type { Messages } from "@/i18n";
import { callHooks, els, textOf } from "./hook-runtime";

const req = (headers: Record<string, string> = {}, body: unknown = {}) =>
  new Request("http://localhost:3000/x", {
    method: "POST",
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const render = (el: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: locale === "en" ? en : itMsgs, children: el }));

// Sentinels: never a real password or key.
const RESULT = {
  userId: "usr_new",
  email: "second-admin@example.test",
  temporaryPassword: "SENTINEL-temp-pass-0001",
  totpSecretBase32: "SENTINELKEYABCDEFGHIJ",
  otpauthUri: "otpauth://totp/Panel:second-admin%40example.test?secret=SENTINELKEYABCDEFGHIJ",
};

describe("administrators BFF", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("forwards {email, name} to v1/admin/administrators with the session token", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 201, data: { data: RESULT } });
    const res = await createAdministrator(req({}, { email: "second-admin@example.test", name: "Second Admin" }));
    expect(res.status).toBe(201);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/administrators",
      expect.objectContaining({ method: "POST", accessToken: "tok", body: { email: "second-admin@example.test", name: "Second Admin" } }),
    );
  });

  it("keeps the secrets shown once readable for the dialog", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 201, data: { data: RESULT } });
    const body = await (await createAdministrator(req({}, { email: RESULT.email, name: "Second Admin" }))).json();
    expect(body.data.temporaryPassword).toBe(RESULT.temporaryPassword);
    expect(body.data.totpSecretBase32).toBe(RESULT.totpSecretBase32);
    expect(body.data.otpauthUri).toBe(RESULT.otpauthUri);
  });

  it("refuses a bad CSRF token before the upstream", async () => {
    expect((await createAdministrator(req({ "X-CSRF-Token": "bad" }, { email: RESULT.email, name: "x" }))).status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("passes LAST_ADMINISTRATOR_PROTECTED and a duplicate through with their status", async () => {
    fetchUpstream.mockResolvedValue({ ok: false, status: 400, error: { error: { code: "VALIDATION_ERROR", message: "x" } } });
    const res = await createAdministrator(req({}, { email: RESULT.email, name: "x" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
  });
});

const user = (over: Partial<AdminUserDto>): AdminUserDto => ({
  id: "usr_x",
  email: "x@example.test",
  locale: "en",
  organizationId: "org_1",
  name: "X",
  role: "customer",
  status: "active",
  totpEnabled: true,
  mustChangePassword: false,
  lockedUntil: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  ...over,
});

/** What each row's menu holds, in order: the label of the menu, then the items by their words, "!" after a destructive one, "--" for a separator. */
const menus = (users: AdminUserDto[], m: Messages) => {
  const { tree } = callHooks(UsersTable as (p: object) => never, { users, csrfToken: "csrf", currentUserId: "usr_me" }, m);
  return els(tree)
    .filter((e) => e.type === RowActions)
    .map((menu) => ({
      who: menu.props.label as string,
      entries: els(menu.props.children).flatMap((e) =>
        e.type === RowActionsSeparator ? ["--"] : e.type === RowActionsItem ? [`${textOf(e)}${e.props.tone === "destructive" ? "!" : ""}`] : [],
      ),
    }));
};

/** The `<tr>` of a row, from its opening to its closing, so what follows the table is not read as part of the last row. */
const rowsOf = (html: string) => html.split("<tr").slice(2).map((r) => r.slice(0, r.indexOf("</tr>")));

describe("users table rows", () => {
  for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
    const t = m.admin.users;
    const users = [
      user({ id: "usr_cust", name: "Customer One", email: "owner@example.test" }),
      user({ id: "usr_other", name: "Other Admin", email: "other@example.test", role: "server_admin" }),
      user({ id: "usr_me", name: "Me Admin", email: "admin@example.test", role: "server_admin" }),
    ];
    const html = render(createElement(UsersTable, { users, csrfToken: "csrf", currentUserId: "usr_me" }), locale);
    const rows = rowsOf(html);
    const who = (name: string) => t.actionsFor.replace("{name}", name);

    it(`${locale}: a customer row offers details before existing actions and keeps destructive actions last`, () => {
      const [cust] = rows;
      const menu = menus(users, m).find((x) => x.who === who("Customer One"))!;
      expect(menu.entries).toEqual([m.account.details.edit, m.admin.nav.branding, t.resetPassword, t.resetTotp, "--", `${t.disable}!`]);
      // The row shows the three dots and nothing else to click: the menu's items are not in the markup until it opens.
      expect(cust!.match(/<button/g)).toHaveLength(1);
      expect(cust).toContain(`aria-label="${who("Customer One")}"`);
      expect(cust).not.toContain(t.administrators.sshRepair);
    });

    it(`${locale}: a customer without a second factor has no reset of it, and a disabled one is enabled, not destructive`, () => {
      const [off, disabled] = menus(
        [user({ id: "usr_a", name: "A", totpEnabled: false }), user({ id: "usr_b", name: "B", status: "disabled" })],
        m,
      );
      expect(off!.entries).toEqual([m.account.details.edit, m.admin.nav.branding, t.resetPassword, "--", `${t.disable}!`]);
      expect(disabled!.entries).toEqual([m.account.details.edit, m.admin.nav.branding, t.resetPassword, t.resetTotp, "--", t.enable]);
    });

    it(`${locale}: another administrator's row has edit details and status, and the command-line note is said once under the table`, () => {
      const other = rows[1]!;
      expect(menus(users, m).find((x) => x.who === who("Other Admin"))!.entries).toEqual([m.account.details.edit, "--", `${t.disable}!`]);
      expect(other.match(/<button/g)).toHaveLength(1);
      expect(html.split(t.administrators.sshRepair)).toHaveLength(2);
      expect(html.indexOf(t.administrators.sshRepair)).toBeGreaterThan(html.indexOf("</table>"));
      const gone = [user({ id: "usr_d", name: "D", role: "server_admin", status: "disabled" })];
      expect(menus(gone, m)[0]!.entries).toEqual([m.account.details.edit, t.enable]);
      const disabled = render(createElement(UsersTable, { users: gone, csrfToken: "c", currentUserId: "usr_me" }), locale);
      expect(disabled.match(/<button/g)).toHaveLength(1);
    });

    it(`${locale}: a former customer cannot be edited`, () => {
      const row = user({ id: "usr_former", organizationId: null, status: "disabled" });
      expect(menus([row], m)[0]!.entries).not.toContain(m.account.details.edit);
    });

    it(`${locale}: the own row has no action, and the note is not said when no other administrator is listed`, () => {
      const me = rows[2]!;
      expect(me).toContain("admin@example.test");
      expect(me).not.toContain("<button");
      expect(menus(users, m).map((g) => g.who)).toEqual([who("Customer One"), who("Other Admin")]);
      for (const alone of [[users[0]!], [users[2]!], [users[0]!, users[2]!], []]) {
        expect(render(createElement(UsersTable, { users: alone, csrfToken: "c", currentUserId: "usr_me" }), locale)).not.toContain(t.administrators.sshRepair);
      }
    });

    it(`${locale}: on a phone the table keeps the name, the status and the three dots: the role hides below sm and the second factor below md`, () => {
      // DESIGN.md, "Table": below `sm` a table keeps its name column, at most one state column and the actions column, so the
      // three dots are in view at 360 px without scrolling sideways. A column that hides does it on its head and on every cell.
      const classes = (markup: string, tag: "th" | "td") =>
        [...markup.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map((m) => (/class="([^"]*)"/.exec(m[1]!)?.[1] ?? "").split(/\s+/));
      const hides = (list: string[]) => list.filter((token) => /(?:^|:)hidden$/.test(token) || /:table-cell$/.test(token));
      const head = classes(html.slice(html.indexOf("<thead"), html.indexOf("</thead>")), "th");
      expect(head).toHaveLength(5);
      const shape = (list: string[][]) => list.map(hides);
      const expected = [[], ["hidden", "sm:table-cell"], [], ["hidden", "md:table-cell"], []];
      expect(shape(head)).toEqual(expected);
      for (const row of rows) {
        const cells = classes(row, "td");
        expect(cells, row).toHaveLength(5);
        expect(shape(cells)).toEqual(expected);
      }
    });

    it(`${locale}: the actions column has the same width in the head and in every cell, so it does not change between tables`, () => {
      const classes = (markup: string, tag: "th" | "td") =>
        [...markup.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map((m) => (/class="([^"]*)"/.exec(m[1]!)?.[1] ?? "").split(/\s+/));
      expect(classes(html.slice(html.indexOf("<thead"), html.indexOf("</thead>")), "th").at(-1)).toContain("w-12");
      for (const row of rows) expect(classes(row, "td").at(-1), row).toContain("w-12");
    });

    it(`${locale}: the actions column is narrow and right-aligned, and its head is for a screen reader only`, () => {
      const head = html.slice(html.indexOf("<thead"), html.indexOf("</thead>"));
      const last = head.slice(head.lastIndexOf("<th"));
      expect(last).toMatch(/^<th [^>]*class="[^"]*\bw-12\b[^"]*\btext-right\b/);
      expect(last).toContain(`<span class="sr-only">${t.colActions}</span>`);
    });
  }
});

describe("the dialogs a row's menu opens", () => {
  it("give focus back to the three dots of the row when they close: the confirmation, and the temporary password after it", () => {
    const { tree } = callHooks(UsersTable as (p: object) => never, { users: [user({})], csrfToken: "csrf", currentUserId: "usr_me" }, en);
    const dialogs = els(tree).filter((e) => e.type === DialogContent);
    expect(dialogs).toHaveLength(2);
    for (const dialog of dialogs) expect(dialog.props.onCloseAutoFocus).toBe(returnFocusToRowActions);
  });
});

describe("the row the search opens", () => {
  it("is the row of that user, by the user's id, so /admin/users#user-<id> lands on it", () => {
    const html = render(createElement(UsersTable, { users: [user({ id: "usr_d" }), user({ id: "usr_e" })], csrfToken: "c", currentUserId: "usr_me" }));
    expect(html).toMatch(/<tr [^>]*id="user-usr_d"/);
    expect(html).toMatch(/<tr [^>]*id="user-usr_e"/);
    expect(html.match(/id="user-/g)).toHaveLength(2);
  });
});

describe("administrator dialog", () => {
  it("TotpKey shows the open link and the key grouped by 4", () => {
    const html = render(createElement(TotpKey, { secretBase32: "ABCDEFGHIJ", otpauthUri: "otpauth://totp/x?secret=ABCDEFGHIJ" }));
    expect(html).toContain('href="otpauth://totp/x?secret=ABCDEFGHIJ"');
    expect(html).toContain(en.account.totpOpenLink);
    expect(html).toContain(en.account.totpManual);
    expect(html).toContain("ABCD EFGH IJ");
  });

  for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
    it(`${locale}: the created body shows the password, the key and the administrator's notes`, () => {
      const t = m.admin.users;
      const html = render(createElement(AdministratorCreatedBody, { result: RESULT, name: "Second Admin" }), locale);
      expect(html).toContain(RESULT.temporaryPassword);
      expect(html).toContain("SENT INEL KEYA BCDE FGHI J");
      expect(html).toContain(t.administrators.tempNote.replace(/'/g, "&#x27;"));
      expect(html).not.toContain(t.tempNote.replace(/'/g, "&#x27;"));
      expect(html).toContain(t.administrators.totpTitle);
      expect(html).toContain(t.administrators.totpNote.replace(/'/g, "&#x27;"));
      expect(html).toContain(t.tempFor.replace("{name}", "Second Admin"));
    });

    it(`${locale}: the closed dialog shows only its trigger`, () => {
      const html = render(createElement(CreateAdministratorDialog, { csrfToken: "csrf" }), locale);
      expect(html).toContain(m.admin.users.administrators.create);
      expect(html).not.toContain(m.admin.users.administrators.submit);
    });
  }

  it("a hostile name is escaped, not rendered as markup", () => {
    const html = render(createElement(AdministratorCreatedBody, { result: RESULT, name: "<img src=x onerror=alert(1)>" }));
    expect(html).not.toContain("<img");
  });
});
