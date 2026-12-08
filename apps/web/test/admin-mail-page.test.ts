// The administrator's Email page (DESIGN.md, "Email, backup and notification pages"): a page header, then three panels (the
// account with its status on top, the test email, the recent problems), the port a labelled select, "Save" at the form's
// end and no icon on it, and every date in the person's own zone marked so the browser does not warn about it.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailRelaySettingsDto } from "@hosting-panel/contracts";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const settings = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async () => ({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => ({ csrfToken: "csrf", user: { email: "root@hotel.it", isServerAdmin: true } }),
}));
vi.mock("@/lib/server-api", () => ({ fetchServerAdminMailRelay: async () => settings.current }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/mail",
  useParams: () => ({}),
}));

import AdminMailPage, { generateMetadata } from "@/app/admin/mail/page";
import { FailureTime, formatFailureTime } from "@/components/admin/mail-relay-form";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { classesOf } from "./markup-helpers";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const markup = (m: Messages, child: ReactNode) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const dto = (over: Partial<MailRelaySettingsDto> = {}): MailRelaySettingsDto => ({
  configured: true,
  host: "smtp.example.com",
  port: 587,
  username: "apikey",
  senderDomain: "hotel.it",
  passwordSet: true,
  updatedAt: "2026-11-09T10:00:00Z",
  applied: true,
  relayRunning: true,
  sentLast24h: 7,
  failures: [
    { at: "2026-11-09T11:00:00Z", recipient: "guest@example.org", status: "deferred", problem: "auth_failed", detail: "535 5.7.8 rejected" },
    { at: "2026-11-09T09:30:00Z", recipient: "other@example.org", status: "bounced", problem: "rejected", detail: "" },
  ],
  ...over,
});
const page = async (m: Messages, over: Partial<MailRelaySettingsDto> = {}) => {
  locale.current = m === en ? "en" : "it";
  settings.current = dto(over);
  return markup(m, await AdminMailPage());
};
const tags = (h: string, tag: string) => [...h.matchAll(new RegExp(`<${tag}[\\s>][^>]*>(.*?)</${tag}>`, "g"))].map((x) => x[1]!.replace(/<[^>]*>/g, ""));
/** One panel, from its title to the end of its section. */
const panel = (h: string, title: string) => {
  const from = h.indexOf(`>${title}</h2>`);
  expect(from, title).toBeGreaterThan(-1);
  return h.slice(from, h.indexOf("</section>", from));
};

beforeEach(() => {
  locale.current = "en";
  settings.current = dto();
});

describe.each(locales)("the Email page (%s)", (_l, m) => {
  const t = m.admin.mail;

  it("has one h1 with its sentence under it, then three panels 24 px apart and no card", async () => {
    const h = await page(m);
    expect(tags(h, "h1")).toEqual([t.title]);
    expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${t.subtitle}</p>`);
    expect(tags(h, "h2")).toEqual([t.settingsTitle, t.testTitle, t.failuresTitle]);
    expect(h.match(/<section /g)).toHaveLength(3);
    expect(h).not.toContain("<h3");
    expect(h).toMatch(/^<div class="[^"]*\bspace-y-6\b[^"]*"><header/);
    // The page keeps the admin page's width: no width of its own on the wrapper.
    expect(classesOf(h, "div")).not.toContain("max-w-3xl");
  });

  it("puts the status at the top of the account panel as facts, not in a panel of its own", async () => {
    const h = await page(m);
    expect(tags(h, "h2")).not.toContain(t.statusTitle);
    const account = panel(h, t.settingsTitle);
    const body = account.slice(account.indexOf('<div class="[&_tr'));
    expect(body).toMatch(/^<div class="[^"]*">\s*<dl /);
    const dl = body.slice(0, body.indexOf("</dl>"));
    expect(tags(dl, "dt")).toEqual([t.statusTitle, t.failuresTitle]);
    expect(dl).toContain(t.running);
    expect(dl).toContain(m.admin.mail.sentLast24h.replace("{count}", "7"));
    expect(dl).toMatch(/data-tone="ok"/);
    // Two messages did not go out.
    expect(tags(dl, "dd")).toContain("2");
    // The form comes after the facts.
    expect(body.indexOf("<form")).toBeGreaterThan(body.indexOf("</dl>"));
  });

  it("keeps the form at a form's width, with the port as a labelled select, not a hand-made one", async () => {
    const h = await page(m);
    const account = panel(h, t.settingsTitle);
    expect(account).toMatch(/<form class="max-w-2xl space-y-4"/);
    expect(account).toMatch(new RegExp(`<label[^>]*for="mail-port"[^>]*>${t.port}</label>`));
    const select = /<select[^>]*id="mail-port"[^>]*>/.exec(account)![0];
    expect(select).toContain("appearance-none");
    expect(select).toContain("h-8.5");
    expect(select).not.toMatch(/\bh-9\b/);
    expect(account).toContain('<option value="587" selected="">587</option>');
  });

  it("ends the form with Save on the right, with no icon", async () => {
    const h = await page(m);
    const account = panel(h, t.settingsTitle);
    expect(account).toMatch(new RegExp(`<div class="flex justify-end"><button class="[^"]*" type="submit">${t.save}</button></div></form>`));
  });

  it("puts Remove in the panel's header with its icon, only once the account is set up", async () => {
    const h = await page(m);
    const account = panel(h, t.settingsTitle);
    const header = account.slice(0, account.indexOf('<div class="[&_tr'));
    expect(header).toMatch(new RegExp(`<button class="[^"]*" type="button"><svg[^>]*lucide-trash-2[^>]*>.*?</svg>${t.remove}</button>`));
    expect(account.slice(header.length)).not.toContain(`>${t.remove}</button>`);

    const bare = await page(m, { configured: false, applied: false, relayRunning: null, sentLast24h: null, failures: [], host: null, port: null, username: null, senderDomain: null, passwordSet: false });
    expect(panel(bare, t.settingsTitle)).not.toContain(`${t.remove}</button>`);
  });

  it("says in the facts that the account is not set up, with what to do", async () => {
    const h = await page(m, { configured: false, applied: false, relayRunning: null, sentLast24h: null, failures: [], host: null, port: null, username: null, senderDomain: null, passwordSet: false });
    const dl = panel(h, t.settingsTitle);
    expect(dl).toContain(t.notSetUp);
    expect(dl).toContain(t.notConfigured);
    expect(dl).toMatch(/data-tone="idle"/);
    expect(dl).not.toContain(t.running);
  });

  it("says the relay is starting, in the status line a screen reader hears, and when it gave up", async () => {
    const starting = await page(m, { applied: false, relayRunning: null, sentLast24h: null });
    expect(starting).toContain(`<span role="status">${t.starting}</span>`);
    expect(starting).toContain(t.statusStarting);
    expect(starting).toMatch(/data-tone="busy"/);
  });

  it("sends the test email from a field row, the button with no icon (the form's own submit) and off until the relay runs", async () => {
    const h = await page(m);
    const test = panel(h, t.testTitle);
    expect(test).toMatch(new RegExp(`<label[^>]*for="mail-to"[^>]*>${t.testTo}</label>`));
    expect(test).toMatch(new RegExp(`<div class="flex items-center sm:col-start-\\[-2\\] sm:row-start-2"><button class="[^"]*" type="submit">${t.testSend}</button>`));
    expect(test).not.toContain("<svg");
    expect(test).toContain('value="root@hotel.it"');
    expect(test).toContain('<div role="status"');
    const waiting = await page(m, { applied: false, relayRunning: null, sentLast24h: null });
    expect(panel(waiting, t.testTitle)).toMatch(/type="submit" disabled=""/);
  });

  it("lists the problems in a table: a pill for the state, the time where the column of its own is hidden", async () => {
    const h = await page(m);
    const failures = panel(h, t.failuresTitle);
    expect(failures).toMatch(new RegExp(`<th class="[^"]*\\bhidden\\b[^"]*\\bsm:table-cell\\b[^"]*">${t.colWhen}</th>`));
    expect(failures).toContain("guest@example.org");
    expect(failures).toContain("other@example.org");
    expect(failures).toMatch(new RegExp(`data-tone="warn"[^>]*>.*?${t.state.deferred}`));
    expect(failures).toMatch(new RegExp(`data-tone="down"[^>]*>.*?${t.state.bounced}`));
    expect(failures).toContain("535 5.7.8 rejected");
    // The time is written twice per row: in its own column from sm, under the recipient below it.
    expect(failures.match(/<time /g)).toHaveLength(4);
    expect(failures).toMatch(/<time [^>]*class="block text-caption text-muted sm:hidden"/);
  });

  it("hides the problem column on a phone and says the problem under the state pill instead", async () => {
    const h = await page(m);
    const failures = panel(h, t.failuresTitle);
    expect(failures).toMatch(new RegExp(`<th class="[^"]*\\bhidden\\b[^"]*\\bsm:table-cell\\b[^"]*">${t.colProblem}</th>`));
    const rows = failures.split("<tr").slice(2);
    expect(rows).toHaveLength(2);
    for (const [row, problem, detail] of [
      [rows[0]!, t.problem.auth_failed, "535 5.7.8 rejected"],
      [rows[1]!, t.problem.rejected, ""],
    ] as const) {
      const cells = row.split("<td").slice(1);
      expect(cells).toHaveLength(4);
      // The problem's own cell is the last one, hidden below sm.
      expect(cells[3]).toMatch(/^ class="[^"]*\bhidden\b[^"]*\bsm:table-cell\b/);
      expect(cells[3]).toContain(problem);
      // Under the pill, a block that is there below sm only, with the same problem.
      const state = cells[2]!;
      expect(state).toMatch(/<\/span><div class="mt-1 sm:hidden">/);
      expect(state).toContain(`<p class="text-caption text-muted">${problem}</p>`);
      if (detail) expect(state).toContain(detail);
      else expect(state).not.toContain("font-mono");
    }
  });

  it("says so inside the panel when there is no problem", async () => {
    const h = await page(m, { failures: [] });
    const failures = panel(h, t.failuresTitle);
    expect(failures).toContain(t.noFailures);
    expect(failures).not.toContain("<table");
  });
});

describe("the Email page's tab", () => {
  it("is titled with the page's name, then the panel's, in the language in force", async () => {
    locale.current = "en";
    expect(await generateMetadata()).toEqual({ title: { absolute: `${en.admin.mail.title} - Studio Rossi` } });
    locale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: `${itMsgs.admin.mail.title} - Studio Rossi` } });
  });
});

describe("the date of a problem", () => {
  const at = "2026-11-09T11:00:00Z";

  it("is the one text of a time element that the browser may write differently from the server", () => {
    const el = FailureTime({ at, locale: "en" }) as ReactElement<{ suppressHydrationWarning?: boolean; dateTime?: string; children?: ReactNode }>;
    expect(isValidElement(el)).toBe(true);
    expect(el.type).toBe("time");
    expect(el.props.suppressHydrationWarning).toBe(true);
    expect(el.props.dateTime).toBe(at);
    expect(el.props.children).toBe(formatFailureTime(at, "en"));
  });

  it("is written in the language in force", () => {
    expect(formatFailureTime(at, "en")).not.toBe(formatFailureTime(at, "it"));
  });
});
