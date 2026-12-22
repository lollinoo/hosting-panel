// The administrator's Email page in Catalog + Drawer layout (DESIGN.md, "Catalog and drawer"):
// a page header, then three CatalogSections (the SMTP relay catalog row whose Drawer holds the form,
// the inline test email section, and the recent problems table).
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
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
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
import { FailureTime, MailRelayForm, formatFailureTime } from "@/components/admin/mail-relay-form";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { callHooks, els } from "./hook-runtime";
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
/** One section, from its h2 title to the end of its section. */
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

  it("has one h1 with its sentence under it, then three CatalogSections 24 px apart", async () => {
    const h = await page(m);
    expect(tags(h, "h1")).toEqual([t.title]);
    expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${t.subtitle}</p>`);
    expect(tags(h, "h2")).toEqual([t.settingsTitle, t.testTitle, t.failuresTitle]);
    expect(h.match(/<section /g)).toHaveLength(3);
    expect(h).toMatch(/^<div class="[^"]*\bspace-y-6\b[^"]*"><header/);
    expect(classesOf(h, "div")).not.toContain("max-w-3xl");
  });

  it("shows relay host, status pill, sender domain, username, and 24h count in the catalog row", async () => {
    const h = await page(m);
    const account = panel(h, t.settingsTitle);
    expect(account).toContain("smtp.example.com:587");
    expect(account).toContain(t.running);
    expect(account).toContain("hotel.it");
    expect(account).toContain("apikey");
    expect(account).toContain(m.admin.mail.sentLast24h.replace("{count}", "7"));
    expect(account).toMatch(/data-tone="ok"/);
  });

  it("renders the SMTP form inside the Drawer with a NativeSelect port and Save submit button", () => {
    const { tree } = callHooks(
      MailRelayForm,
      { csrfToken: "csrf", initial: dto(), adminEmail: "root@hotel.it", initialDrawerOpen: true },
      m,
    );
    const all = els(tree);
    expect(all.some((e) => e.props.id === "mail-host")).toBe(true);
    expect(all.some((e) => e.props.id === "mail-port" && e.props.value === 587)).toBe(true);
    expect(all.some((e) => e.props.id === "mail-password" && e.props.type === "password" && e.props.placeholder === t.passwordKeep)).toBe(true);
    expect(all.some((e) => e.props.type === "submit")).toBe(true);
  });

  it("shows Remove in the catalog row with its icon only once the account is set up", async () => {
    const h = await page(m);
    const account = panel(h, t.settingsTitle);
    expect(account).toMatch(new RegExp(`<button class="[^"]*" type="button"><svg[^>]*lucide-trash-2[^>]*>.*?</svg>${t.remove}</button>`));

    const bare = await page(m, { configured: false, applied: false, relayRunning: null, sentLast24h: null, failures: [], host: null, port: null, username: null, senderDomain: null, passwordSet: false });
    expect(panel(bare, t.settingsTitle)).not.toContain(`${t.remove}</button>`);
  });

  it("says in the catalog row that the account is not set up, with what to do", async () => {
    const h = await page(m, { configured: false, applied: false, relayRunning: null, sentLast24h: null, failures: [], host: null, port: null, username: null, senderDomain: null, passwordSet: false });
    const account = panel(h, t.settingsTitle);
    expect(account).toContain(t.notSetUp);
    expect(account).toContain(t.notConfigured);
    expect(account).toMatch(/data-tone="idle"/);
    expect(account).not.toContain(t.running);
  });

  it("says the relay is starting, in the status line a screen reader hears", async () => {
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
      expect(cells[3]).toMatch(/^ class="[^"]*\bhidden\b[^"]*\bsm:table-cell\b/);
      expect(cells[3]).toContain(problem);
      const state = cells[2]!;
      expect(state).toMatch(/<\/span><div class="mt-1 sm:hidden">/);
      expect(state).toContain(`<p class="text-caption text-muted">${problem}</p>`);
      if (detail) expect(state).toContain(detail);
      else expect(state).not.toContain("font-mono");
    }
  });

  it("says so inside the section when there is no problem", async () => {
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
