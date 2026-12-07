import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATION_CHANNEL_KINDS,
  NOTIFICATION_DELIVERY_STATUSES,
  CUSTOMER_NOTIFICATION_KINDS,
  NOTIFICATION_GROUP_OF,
  NOTIFICATION_GROUPS_OF_AUDIENCE,
  NOTIFICATION_PROBLEMS,
  findForbiddenPublicDtoKeys,
  type NotificationSettingsDto,
} from "@hosting-panel/contracts";

const fetchUpstream = vi.hoisted(() => vi.fn());
const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const session = vi.hoisted(() => ({
  accessToken: "tok",
  csrfToken: "csrf",
  activeConsole: "customer",
  user: { name: "Someone", isServerAdmin: false, mustChangePassword: false },
}));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => session,
  getSessionFromRequest: async () => session,
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/admin/notifications",
}));
// The menu's items render only when it is open: render them inline to read the account menu.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement: h, Fragment } = await import("react");
  const pass = ({ children }: { children?: ReactNode }) => h(Fragment, null, children);
  return {
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h("div", { "data-menu": "" }, children),
    DropdownMenuItem: pass,
    DropdownMenuLabel: pass,
    DropdownMenuSeparator: () => null,
    DropdownMenuRadioGroup: pass,
    DropdownMenuRadioItem: pass,
  };
});

import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { errorMessage, format } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { GET as adminGet } from "@/app/api/admin/notifications/route";
import { PUT as adminPut, DELETE as adminDelete } from "@/app/api/admin/notifications/channels/[channel]/route";
import { POST as adminTest } from "@/app/api/admin/notifications/channels/[channel]/test/route";
import { GET as orgGet } from "@/app/api/bff/orgs/[orgId]/notifications/route";
import { PUT as orgPut, DELETE as orgDelete } from "@/app/api/bff/orgs/[orgId]/notifications/channels/[channel]/route";
import { POST as orgTest } from "@/app/api/bff/orgs/[orgId]/notifications/channels/[channel]/test/route";
import AdminNotificationsPage, { generateMetadata as adminNotificationsTitle } from "@/app/admin/notifications/page";
import AccountNotificationsPage, { generateMetadata as notificationsTitle } from "@/app/(customer)/account/notifications/page";
import CustomerGroupLayout from "@/app/(customer)/layout";
import { AccountMenu } from "@/components/layout/account-menu";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import { NotificationSettings } from "@/components/shared/notification-settings";
import { NOTIFICATION_FIELDS, notificationChannelInput, notificationInputErrors, type NotificationFormValues } from "@/lib/notification-form";

const NOW = "2026-11-23T10:00:00.000Z";
const ORG = "org_a1";
const ADMIN = "v1/admin/notifications";
const OF_ORG = `v1/organizations/${ORG}/notifications`;
const SIGNING_KEY = "k".repeat(24);
const BOT_TOKEN = `123456789:${"A".repeat(35)}`;

const req = (method: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  new Request("http://localhost:3000/x", {
    method,
    // What the page sends (components/shared/notification-settings.tsx): a string body alone would go as text/plain.
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
const admin = (channel: string) => ({ params: Promise.resolve({ channel }) });
const org = (channel: string, orgId: string = ORG) => ({ params: Promise.resolve({ orgId, channel }) });
const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const fail = (status: number, code: string) => ({ ok: false, status, error: { error: { code } } });
const answer = (byPath: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (path: string) => byPath[path] ?? fail(404, "NOT_FOUND"));
const reads = () => fetchUpstream.mock.calls.map(([p]) => String(p));
const html = (m: typeof en, node: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })).replace(/&#x27;/g, "'");
const count = (h: string, part: string) => h.split(part).length - 1;

const settings = (over: Partial<NotificationSettingsDto> = {}): NotificationSettingsDto => ({
  audience: "server",
  mailReady: true,
  groups: ["availability", "backups", "certificates", "server"],
  channels: {
    email: { enabled: true, groups: ["availability", "server"], updatedAt: NOW, lastTestedAt: null, recipients: ["ops@example.org", "second@example.org"] },
    webhook: { enabled: false, groups: ["backups"], updatedAt: NOW, lastTestedAt: NOW, host: "hooks.example.org", signed: true },
    telegram: { enabled: true, groups: ["certificates"], updatedAt: NOW, lastTestedAt: null, chat: "-1001234500000" },
  },
  deliveries: [
    { id: "nd_1", channel: "webhook", createdAt: NOW, finishedAt: NOW, status: "failed", problem: "server_error", httpStatus: 502, attempts: 4, test: false, opened: 2, closed: 1, recipient: null },
    { id: "nd_2", channel: "email", createdAt: NOW, finishedAt: NOW, status: "sent", problem: null, httpStatus: null, attempts: 1, test: true, opened: 0, closed: 0, recipient: "ops@example.org" },
    { id: "nd_3", channel: "telegram", createdAt: NOW, finishedAt: null, status: "pending", problem: "unreachable", httpStatus: null, attempts: 2, test: false, opened: 1, closed: 0, recipient: null },
  ],
  ...over,
});
const ofCustomer = (over: Partial<NotificationSettingsDto> = {}) =>
  settings({
    audience: "customer",
    groups: ["availability", "backups", "certificates"],
    channels: { email: { enabled: true, groups: ["availability"], updatedAt: NOW, lastTestedAt: null, recipients: null }, webhook: null, telegram: null },
    deliveries: [],
    ...over,
  });
const values = (over: Partial<NotificationFormValues> = {}): NotificationFormValues => ({
  enabled: true,
  groups: ["availability"],
  recipients: "",
  url: "",
  signingKey: "",
  dropKey: false,
  botToken: "",
  chat: "",
  ...over,
});

beforeEach(() => {
  fetchUpstream.mockReset();
  locale.current = "en";
  session.activeConsole = "customer";
  session.user = { name: "Someone", isServerAdmin: false, mustChangePassword: false };
});

describe("notifications BFF", () => {
  it("a write without the right CSRF token is refused and nothing reaches the API", async () => {
    const bad = { "X-CSRF-Token": "bad" };
    const answers = await Promise.all([
      adminPut(req("PUT", bad), admin("webhook")),
      adminDelete(req("DELETE", bad), admin("webhook")),
      adminTest(req("POST", bad), admin("webhook")),
      orgPut(req("PUT", bad), org("webhook")),
      orgDelete(req("DELETE", bad), org("webhook")),
      orgTest(req("POST", bad), org("webhook")),
    ]);
    expect(answers.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("the eight calls go to the API's paths with their methods, and a save carries its body", async () => {
    fetchUpstream.mockResolvedValue(ok({}));
    const body = { enabled: true, groups: ["backups"], chat: "@ops_alerts" };
    await adminGet(req("GET"));
    await adminPut(req("PUT", {}, body), admin("telegram"));
    await adminDelete(req("DELETE"), admin("email"));
    await adminTest(req("POST"), admin("webhook"));
    await orgGet(req("GET"), { params: Promise.resolve({ orgId: ORG }) });
    await orgPut(req("PUT", {}, body), org("telegram"));
    await orgDelete(req("DELETE"), org("email"));
    await orgTest(req("POST"), org("webhook"));
    expect(fetchUpstream.mock.calls.map(([p, o]) => [p, o.method])).toEqual([
      [ADMIN, "GET"],
      [`${ADMIN}/channels/telegram`, "PUT"],
      [`${ADMIN}/channels/email`, "DELETE"],
      [`${ADMIN}/channels/webhook/test`, "POST"],
      [OF_ORG, "GET"],
      [`${OF_ORG}/channels/telegram`, "PUT"],
      [`${OF_ORG}/channels/email`, "DELETE"],
      [`${OF_ORG}/channels/webhook/test`, "POST"],
    ]);
    expect(fetchUpstream.mock.calls[1]![1].body).toEqual(body);
    expect(fetchUpstream.mock.calls[5]![1].body).toEqual(body);
    for (const [, o] of fetchUpstream.mock.calls) expect(o.accessToken).toBe("tok");
  });

  it("a save waits 20 s for the address to be looked up, a test 45 s, the rest the usual time", async () => {
    fetchUpstream.mockResolvedValue(ok({}));
    const save = { enabled: true, groups: ["availability"] };
    await adminPut(req("PUT", {}, save), admin("webhook"));
    await orgPut(req("PUT", {}, save), org("webhook"));
    await adminTest(req("POST"), admin("webhook"));
    await orgTest(req("POST"), org("webhook"));
    await adminGet(req("GET"));
    await orgDelete(req("DELETE"), org("webhook"));
    expect(fetchUpstream.mock.calls.map(([, o]) => o.timeoutMs)).toEqual([20_000, 20_000, 45_000, 45_000, undefined, undefined]);
  });

  it("a path part that is not a plain name is refused before anything is forwarded", async () => {
    const answers = await Promise.all([
      adminPut(req("PUT"), admin("web.hook")),
      adminDelete(req("DELETE"), admin("../email")),
      adminTest(req("POST"), admin("a/b")),
      orgGet(req("GET"), { params: Promise.resolve({ orgId: "org.1" }) }),
      orgPut(req("PUT"), org("webhook", "..")),
      orgDelete(req("DELETE"), org("web hook")),
      orgTest(req("POST"), org("webhook", "a/b")),
    ]);
    expect(answers.map((r) => r.status)).toEqual([400, 400, 400, 400, 400, 400, 400]);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a save for a channel of no known kind, or with a body the API would refuse, is a 400 and nothing goes upstream", async () => {
    const good = { enabled: true, groups: ["availability"] };
    const refused: [string, unknown][] = [
      ["sms", good],
      ["webhook", { enabled: true }],
      ["webhook", { ...good, surprise: 1 }],
      ["telegram", good],
      ["email", [good]],
    ];
    for (const [channel, body] of refused) {
      for (const res of [await adminPut(req("PUT", {}, body), admin(channel)), await orgPut(req("PUT", {}, body), org(channel))]) {
        expect(res.status, `${channel} ${JSON.stringify(body)}`).toBe(400);
        expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
      }
    }
    expect((await adminPut(req("PUT", {}, undefined), admin("webhook"))).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a save with a wrong value names the field of it, in the API's own paths", async () => {
    type Detail = { field?: string; message: string; reason?: string };
    const refuse = async (res: Response) => {
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { code: string; message: string; details: Detail[] } };
      expect(json.error.code).toBe("VALIDATION_ERROR");
      return json.error.details;
    };
    const wrong: [string, Record<string, unknown>, string][] = [
      ["webhook", { enabled: true, groups: ["availability"], url: "http://hooks.example.org" }, "url"],
      ["webhook", { enabled: true, groups: ["availability"], signingKey: "short" }, "signingKey"],
      ["telegram", { enabled: true, groups: ["availability"], chat: "ops alerts" }, "chat"],
      ["email", { enabled: true, groups: [] }, "groups"],
    ];
    for (const [channel, body, field] of wrong) {
      for (const res of [await adminPut(req("PUT", {}, body), admin(channel)), await orgPut(req("PUT", {}, body), org(channel))]) {
        const details = await refuse(res);
        expect(details.map((d) => d.field), `${channel} ${JSON.stringify(body)}`).toContain(field);
        for (const d of details) expect(d.message.length).toBeGreaterThan(0);
        expect(details.every((d) => typeof d.reason === "string")).toBe(true);
      }
    }
    // A recipient that is not an address is named with its place in the list.
    const bad = { enabled: true, groups: ["availability"], recipients: ["ops@example.org", "not an address"] };
    expect((await refuse(await adminPut(req("PUT", {}, bad), admin("email")))).map((d) => d.field)).toEqual(["recipients.1"]);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a channel of no known kind, and a body the check only answers yes or no about, are refused with no details", async () => {
    const good = { enabled: true, groups: ["availability"] };
    for (const res of [await adminPut(req("PUT", {}, good), admin("sms")), await orgPut(req("PUT", {}, good), org("sms"))]) {
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { code: string; details: unknown[] } };
      expect(json.error.code).toBe("VALIDATION_ERROR");
      expect(json.error.details).toEqual([]);
    }
    // A test message takes no body at all: a body with a key is refused, and there is no field to name.
    for (const res of [await adminTest(req("POST", {}, { to: "x@example.org" }), admin("webhook")), await orgTest(req("POST", {}, { to: "x@example.org" }), org("webhook"))]) {
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { code: string; details: unknown[] } };
      expect(json.error.code).toBe("VALIDATION_ERROR");
      expect(json.error.details).toEqual([]);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("a save is checked against the schema of its audience: the server's email has recipients, a customer's has none", async () => {
    fetchUpstream.mockResolvedValue(ok({}));
    const withRecipients = { enabled: true, groups: ["availability"], recipients: ["ops@example.org"] };
    expect((await adminPut(req("PUT", {}, withRecipients), admin("email"))).status).toBe(200);
    expect((await orgPut(req("PUT", {}, withRecipients), org("email"))).status).toBe(400);
    expect((await orgPut(req("PUT", {}, { enabled: true, groups: ["availability"] }), org("email"))).status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it("a test message takes no body: none, or {}, still reaches the API; a body with a key does not", async () => {
    fetchUpstream.mockResolvedValue(ok({}));
    // What the page sends: a POST with no body at all.
    const bare = () =>
      new Request("http://localhost:3000/x", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf" },
      });
    expect((await adminTest(bare(), admin("webhook"))).status).toBe(200);
    expect((await orgTest(bare(), org("webhook"))).status).toBe(200);
    expect((await adminTest(req("POST", {}, {}), admin("webhook"))).status).toBe(200);
    expect((await orgTest(req("POST", {}, {}), org("webhook"))).status).toBe(200);
    expect(fetchUpstream.mock.calls.map(([p]) => p)).toEqual([
      `${ADMIN}/channels/webhook/test`,
      `${OF_ORG}/channels/webhook/test`,
      `${ADMIN}/channels/webhook/test`,
      `${OF_ORG}/channels/webhook/test`,
    ]);
    fetchUpstream.mockClear();
    expect((await adminTest(req("POST", {}, { to: "x@example.org" }), admin("webhook"))).status).toBe(400);
    expect((await orgTest(req("POST", {}, { to: "x@example.org" }), org("webhook"))).status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("the settings come back whole: none of their keys is one the BFF blanks", async () => {
    expect(findForbiddenPublicDtoKeys({ data: settings() })).toEqual([]);
    fetchUpstream.mockResolvedValue(ok(settings()));
    const res = await adminGet(req("GET"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: settings() });
  });

  it("the API's refusals pass through with their status", async () => {
    fetchUpstream.mockResolvedValue(fail(429, "RATE_LIMITED"));
    expect((await orgTest(req("POST"), org("email"))).status).toBe(429);
    fetchUpstream.mockResolvedValue(fail(404, "NOT_FOUND"));
    expect((await orgGet(req("GET"), { params: Promise.resolve({ orgId: ORG }) })).status).toBe(404);
    fetchUpstream.mockResolvedValue(fail(401, "UNAUTHENTICATED"));
    expect((await adminGet(req("GET"))).status).toBe(401);
  });
});

describe("what the form sends", () => {
  const all = NOTIFICATION_GROUPS_OF_AUDIENCE.server;

  it("the server's email carries the typed addresses, a customer's none; the groups keep the scope's order", () => {
    const typed = values({ groups: ["server", "availability"], recipients: " ops@example.org\nsecond@example.org ; third@example.org,\n" });
    expect(notificationChannelInput("email", "server", all, typed)).toEqual({
      enabled: true,
      groups: ["availability", "server"],
      recipients: ["ops@example.org", "second@example.org", "third@example.org"],
    });
    expect(notificationChannelInput("email", "customer", NOTIFICATION_GROUPS_OF_AUDIENCE.customer, typed)).toEqual({
      enabled: true,
      groups: ["availability"],
    });
  });

  it("a secret field left empty is left out, so the API keeps what it has", () => {
    expect(notificationChannelInput("webhook", "server", all, values({ enabled: false }))).toEqual({ enabled: false, groups: ["availability"] });
    expect(notificationChannelInput("telegram", "server", all, values({ chat: " @ops_alerts " }))).toEqual({
      enabled: true,
      groups: ["availability"],
      chat: "@ops_alerts",
    });
    expect(
      notificationChannelInput("webhook", "customer", all, values({ url: " https://hooks.example.org/a?k=1 ", signingKey: SIGNING_KEY })),
    ).toEqual({ enabled: true, groups: ["availability"], url: "https://hooks.example.org/a?k=1", signingKey: SIGNING_KEY });
    expect(notificationChannelInput("telegram", "customer", all, values({ chat: "-100123", botToken: ` ${BOT_TOKEN} ` }))).toEqual({
      enabled: true,
      groups: ["availability"],
      chat: "-100123",
      botToken: BOT_TOKEN,
    });
  });

  it("removing the signing key wins over a key typed in the same form", () => {
    expect(notificationChannelInput("webhook", "server", all, values({ dropKey: true, signingKey: SIGNING_KEY }))).toEqual({
      enabled: true,
      groups: ["availability"],
      signingKey: null,
    });
  });

  it("the first save of a webhook needs its address and of Telegram its bot token; a later one does not", () => {
    const hook = notificationChannelInput("webhook", "server", all, values());
    expect(notificationInputErrors("webhook", "server", true, hook)).toEqual({ fields: { url: "address_required" }, other: false });
    expect(notificationInputErrors("webhook", "server", false, hook)).toEqual({ fields: {}, other: false });
    const bot = notificationChannelInput("telegram", "server", all, values({ chat: "-100123" }));
    expect(notificationInputErrors("telegram", "server", true, bot)).toEqual({ fields: { botToken: "bot_token_required" }, other: false });
    expect(notificationInputErrors("telegram", "server", false, bot)).toEqual({ fields: {}, other: false });
  });

  it("a value of the wrong form is told on its own field, before any call", () => {
    const errorsOf = (kind: "email" | "webhook" | "telegram", v: Partial<NotificationFormValues>, audience: "server" | "customer" = "server") =>
      notificationInputErrors(kind, audience, false, notificationChannelInput(kind, audience, all, values(v)));
    expect(errorsOf("email", { recipients: "ops@example.org" })).toEqual({ fields: {}, other: false });
    expect(errorsOf("email", {}, "customer")).toEqual({ fields: {}, other: false });
    expect(errorsOf("email", { recipients: "" }).fields).toEqual({ recipients: "recipients" });
    expect(errorsOf("email", { recipients: "not an address" }).fields).toEqual({ recipients: "recipients" });
    expect(errorsOf("email", { recipients: "a@example.org a@example.org" }).fields).toEqual({ recipients: "recipients" });
    expect(errorsOf("email", { recipients: [1, 2, 3, 4, 5, 6].map((n) => `u${n}@example.org`).join("\n") }).fields).toEqual({ recipients: "recipients" });
    expect(errorsOf("email", { groups: [], recipients: "ops@example.org" }).fields).toEqual({ groups: "groups" });
    expect(errorsOf("webhook", { url: "http://hooks.example.org/a" }).fields).toEqual({ url: "url" });
    expect(errorsOf("webhook", { url: "https://user:pw@hooks.example.org/a" }).fields).toEqual({ url: "url" });
    expect(errorsOf("webhook", { signingKey: "short" }).fields).toEqual({ signingKey: "signingKey" });
    expect(errorsOf("webhook", { url: "https://hooks.example.org/a", signingKey: SIGNING_KEY })).toEqual({ fields: {}, other: false });
    expect(errorsOf("telegram", { chat: "my chat" }).fields).toEqual({ chat: "chat" });
    expect(errorsOf("telegram", { chat: "@ops_alerts", botToken: "123:abc" }).fields).toEqual({ botToken: "botToken" });
    expect(errorsOf("telegram", { chat: "@ops_alerts", botToken: BOT_TOKEN })).toEqual({ fields: {}, other: false });
  });

  it("a body wrong in a way no field explains is told as such", () => {
    expect(notificationInputErrors("email", "customer", false, { enabled: true, groups: ["availability"], recipients: [] })).toEqual({
      fields: {},
      other: true,
    });
  });

  it("every word the check or the API can give has a text, in both languages", () => {
    const fromApi = ["address_required", "address_not_allowed", "address_unreachable", "bot_token_required", "group_not_available"];
    for (const m of [en, itMsgs]) {
      for (const key of [...NOTIFICATION_FIELDS, ...fromApi]) expect(Object.keys(m.notifications.field), key).toContain(key);
    }
  });
});

describe("notification settings", () => {
  it("shows what is saved of each channel and never a stored secret", () => {
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      const h = html(m, createElement(NotificationSettings, { csrfToken: "c", initial: settings(), base: "/api/admin/notifications" }));
      for (const text of [
        "ops@example.org\nsecond@example.org",
        format(t.webhook.urlStored, { host: "hooks.example.org" }),
        format(t.webhook.keyIs, { state: t.webhook.keySet }),
        t.webhook.keyKeep,
        t.webhook.dropKey,
        format(t.telegram.tokenIs, { state: t.telegram.tokenSet }),
        t.telegram.tokenKeep,
        'value="-1001234500000"',
        t.state.on,
        t.state.off,
        t.group.server.server,
      ]) {
        expect(h, text).toContain(text);
      }
      expect(h).not.toMatch(/type="password"[^>]*value="[^"]/);
      expect(h).toMatch(/type="url"[^>]*value=""/);
      expect(count(h, `>${t.test}<`)).toBe(3);
      expect(count(h, `>${t.remove}<`)).toBe(3);
      expect(count(h, 'type="checkbox"')).toBe(4 * 3 + 3 + 1); // the groups and the switch of each channel, and "remove the key"
      expect(count(h, 'checked=""')).toBe(2 + 1 + 1 + 0 + 1 + 1); // email: two groups, on; webhook: one group, off; Telegram: one group, on
    }
  });

  it("lists the latest messages with what they told, to whom and how they ended", () => {
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      const h = html(m, createElement(NotificationSettings, { csrfToken: "c", initial: settings(), base: "/api/admin/notifications" }));
      const rows = h.slice(h.indexOf("<tbody"), h.indexOf("</tbody>")).split("<tr").slice(1);
      expect(rows).toHaveLength(3);
      for (const text of [t.webhook.title, format(t.deliveries.events, { opened: 2, closed: 1 }), t.deliveries.status.failed, t.problem.server_error, format(t.httpStatus, { status: 502 })]) {
        expect(rows[0], text).toContain(text);
      }
      for (const text of [t.email.title, t.deliveries.test, "ops@example.org", t.deliveries.status.sent]) expect(rows[1], text).toContain(text);
      expect(rows[1]).not.toContain(format(t.deliveries.attempts, { count: 1 }));
      for (const text of [t.telegram.title, t.deliveries.status.pending, t.problem.unreachable, format(t.deliveries.attempts, { count: 2 })]) {
        expect(rows[2], text).toContain(text);
      }
      // A mail keeps its address; a webhook or a chat message keeps none, and its channel may point elsewhere now.
      const toCell = (row: string) => row.split("<td")[4]!;
      expect(toCell(rows[0]!)).toContain(`>${t.webhook.title}<`);
      expect(toCell(rows[1]!)).toContain(">ops@example.org<");
      expect(toCell(rows[2]!)).toContain(`>${t.telegram.title}<`);
      expect(rows[0]).not.toContain("hooks.example.org");
      expect(rows[2]).not.toContain("-1001234500000");
    }
  });

  it("does not name the channel's current destination for a message sent before the channel was changed", () => {
    const later = "2026-11-23T12:00:00.000Z";
    const before = settings();
    const changed = settings({
      channels: {
        ...before.channels,
        webhook: { ...before.channels.webhook!, updatedAt: later, host: "elsewhere.example.org" },
        telegram: { ...before.channels.telegram!, updatedAt: later, chat: "-1009876500000" },
      },
    });
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      const h = html(m, createElement(NotificationSettings, { csrfToken: "c", initial: changed, base: "/api/admin/notifications" }));
      const rows = h.slice(h.indexOf("<tbody"), h.indexOf("</tbody>")).split("<tr").slice(1);
      const toCell = (row: string) => row.split("<td")[4]!;
      expect(toCell(rows[0]!)).toContain(`>${t.webhook.title}<`);
      expect(toCell(rows[2]!)).toContain(`>${t.telegram.title}<`);
      for (const row of rows) for (const now of ["elsewhere.example.org", "-1009876500000"]) expect(row).not.toContain(now);
    }
  });

  it("a customer types no address for the mail, sees only their own kinds of alert and is told when mail does not leave", () => {
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      const h = html(m, createElement(NotificationSettings, { csrfToken: "c", initial: ofCustomer({ mailReady: false }), base: "/x" }));
      expect(h).not.toContain("<textarea");
      expect(h).toContain(t.email.intro.customer);
      expect(h).toContain(t.mailNotReady.customer);
      expect(h).toContain(t.group.customer.certificates);
      expect(h).not.toContain(t.group.server.server);
      expect(count(h, 'type="checkbox"')).toBe(3 * 3 + 3);
      expect(count(h, `>${t.state.none}<`)).toBe(2);
      expect(count(h, `>${t.test}<`)).toBe(1);
      expect(h).toContain(format(t.webhook.keyIs, { state: t.webhook.keyNotSet }));
      expect(h).toContain(format(t.telegram.tokenIs, { state: t.telegram.tokenNotSet }));
      expect(h).not.toContain(t.webhook.dropKey);
      expect(h).toContain(t.deliveries.empty);
      expect(html(m, createElement(NotificationSettings, { csrfToken: "c", initial: ofCustomer(), base: "/x" }))).not.toContain(t.mailNotReady.customer);
    }
  });

  it("with nothing saved every kind of alert is ticked and there is nothing to test or remove", () => {
    const t = en.notifications;
    const h = html(en, createElement(NotificationSettings, { csrfToken: "c", initial: settings({ channels: { email: null, webhook: null, telegram: null }, deliveries: [] }), base: "/x" }));
    expect(count(h, `>${t.state.none}<`)).toBe(3);
    expect(count(h, 'checked=""')).toBe(4 * 3 + 3);
    expect(h).not.toContain(`>${t.test}<`);
    expect(h).not.toContain(`>${t.remove}<`);
    expect(h).not.toContain(t.testHint);
  });
});

const tagsOf = (h: string, tag: string) => [...h.matchAll(new RegExp(`<${tag}[\\s>][^>]*>(.*?)</${tag}>`, "g"))].map((x) => x[1]!.replace(/<[^>]*>/g, ""));

/** The customer's page as the router serves it: its content inside the shared layout of the customer's pages. */
const customerPage = async () => CustomerGroupLayout({ children: await AccountNotificationsPage() });

describe("notification pages", () => {
  it("the administrator's page reads the server's settings and says when it cannot", async () => {
    session.activeConsole = "admin";
    session.user = { name: "Root", isServerAdmin: true, mustChangePassword: false };
    answer({ [ADMIN]: ok(settings()) });
    const h = html(en, await AdminNotificationsPage());
    expect(reads()).toEqual([ADMIN]);
    for (const text of [en.notifications.title, en.admin.notifications.intro, "hooks.example.org"]) expect(h).toContain(text);

    answer({ [ADMIN]: fail(500, "INTERNAL_ERROR") });
    const broken = html(en, await AdminNotificationsPage());
    expect(broken).toContain(en.errors.generic);
    expect(broken).not.toContain(en.notifications.deliveries.title);
  });

  it("the administrator's page has the page header, with no width wrapper or heading of its own, and is titled in its tab", async () => {
    session.activeConsole = "admin";
    session.user = { name: "Root", isServerAdmin: true, mustChangePassword: false };
    for (const [code, m] of [["en", en], ["it", itMsgs]] as const) {
      locale.current = code;
      answer({ [ADMIN]: ok(settings()) });
      const h = html(m, await AdminNotificationsPage());
      expect(tagsOf(h, "h1")).toEqual([m.notifications.title]);
      expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${m.admin.notifications.intro}</p>`);
      expect(h).toMatch(/^<div class="space-y-6"><header/);
      // The channels have the customer's page's width, the header does not: the two pages look alike.
      expect(h).toMatch(/<\/header><div class="max-w-3xl">/);
      expect(h).not.toMatch(/^<div class="max-w-3xl/);
      expect(h).not.toContain("text-2xl");
      // The channels follow the header, as the customer's page has them.
      expect(tagsOf(h, "h2")).toEqual([m.notifications.email.title, m.notifications.webhook.title, m.notifications.telegram.title, m.notifications.deliveries.title]);
    }
    locale.current = "en";
    expect(await adminNotificationsTitle()).toEqual({ title: { absolute: "Notifications - Hosting Panel" } });
    locale.current = "it";
    expect(await adminNotificationsTitle()).toEqual({ title: { absolute: "Notifiche - Hosting Panel" } });
    locale.current = "en";
  });

  it("the administrator's intro is one sentence in both languages", () => {
    for (const m of [en, itMsgs]) {
      const text = m.admin.notifications.intro;
      expect(text.match(/[.!?](\s|$)/g)).toHaveLength(1);
      expect(text.endsWith(".")).toBe(true);
    }
  });

  it("the administrator's page keeps the header when the settings cannot be read", async () => {
    session.activeConsole = "admin";
    session.user = { name: "Root", isServerAdmin: true, mustChangePassword: false };
    answer({ [ADMIN]: fail(500, "INTERNAL_ERROR") });
    const h = html(en, await AdminNotificationsPage());
    expect(tagsOf(h, "h1")).toEqual([en.notifications.title]);
    expect(h).toContain(en.errors.generic);
    expect(h).toMatch(/<\/header><div class="max-w-3xl"><div[^>]*role="alert"/);
  });

  it("the customer's page reads the settings of the customer's own account", async () => {
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: ok(ofCustomer()) });
    const h = html(en, await customerPage());
    // The page sits in the customer's frame, which reads the person and the applications beside the settings.
    expect(new Set(reads())).toEqual(new Set(["v1/me", OF_ORG, `v1/organizations/${ORG}/sites?limit=100`]));
    expect(h.match(/<main/g)).toHaveLength(1);
    for (const text of [en.notifications.intro, en.notifications.email.intro.customer]) expect(h, text).toContain(text);
    expect(h).not.toContain(en.admin.notifications.intro);
  });

  it("a member who is not an owner is told who can set the notifications, not shown an error", async () => {
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: fail(403, "PERMISSION_DENIED") });
    const h = html(en, await customerPage());
    expect(h).toContain(en.notifications.notAllowed);
    expect(h).not.toContain(en.shell.loadErrorBody);
    expect(h).not.toContain(en.notifications.deliveries.title);
  });

  it("a read that fails, or an account without a customer, shows the load error", async () => {
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: fail(500, "INTERNAL_ERROR") });
    expect(html(en, await customerPage())).toContain(en.shell.loadErrorBody);
    fetchUpstream.mockClear();
    answer({ "v1/me": ok({ memberships: [] }) });
    const h = html(en, await customerPage());
    expect(h).toContain(en.shell.loadErrorBody);
    expect(h).not.toContain(en.notifications.notAllowed);
    expect(new Set(reads())).toEqual(new Set(["v1/me"]));
  });

  it("a server administrator is sent to the server's page, a temporary password to its change first", async () => {
    session.user = { name: "Root", isServerAdmin: true, mustChangePassword: false };
    await expect(AccountNotificationsPage()).rejects.toThrow("REDIRECT /admin/notifications");
    session.user = { name: "Someone", isServerAdmin: false, mustChangePassword: false };
    session.activeConsole = "admin";
    await expect(AccountNotificationsPage()).rejects.toThrow("REDIRECT /admin/notifications");
    session.activeConsole = "customer";
    session.user = { name: "Someone", isServerAdmin: false, mustChangePassword: true };
    await expect(AccountNotificationsPage()).rejects.toThrow("REDIRECT /account/change-password");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("where the pages are linked", () => {
  it("the administrator's menu lists the notifications right after the backups", () => {
    for (const m of [en, itMsgs]) {
      const h = html(m, createElement(SidebarNav));
      expect(h).toContain('href="/admin/notifications"');
      expect(h).toContain(m.admin.nav.notifications);
      const hrefs = [...h.matchAll(/href="(\/admin[^"]*)"/g)].map((x) => x[1]);
      expect(hrefs.indexOf("/admin/notifications")).toBe(hrefs.indexOf("/admin/backups") + 1);
    }
  });

  it("the customer's account menu lists them after the account", () => {
    for (const m of [en, itMsgs]) {
      const h = html(m, createElement(AccountMenu, { name: "Someone", role: null, csrfToken: "csrf", notifications: true }));
      const menu = h.slice(h.lastIndexOf("data-menu"));
      const link = menu.match(/<a[^>]*href="\/account\/notifications"[^>]*>.*?<\/a>/)?.[0];
      expect(link).toContain(m.shell.notifications);
      expect(menu.indexOf('href="/account"')).toBeGreaterThan(-1);
      expect(menu.indexOf('href="/account/notifications"')).toBeGreaterThan(menu.indexOf('href="/account"'));
    }
  });
});

describe("notification copy", () => {
  it("the intro and the groups that hold alerts about applications name applications as well as sites, in both languages (BUG-245)", () => {
    const sites = /\b(sites?|sit[oi])\b/i;
    const apps = /\b(applications?|applicazion[ei])\b/i;
    // From the contract: the groups of the customer's alerts that are about applications.
    const groups = new Set(CUSTOMER_NOTIFICATION_KINDS.filter((kind) => kind.startsWith("app_")).map((kind) => NOTIFICATION_GROUP_OF[kind]));
    expect([...groups].sort()).toEqual(["availability", "certificates"]);
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      const texts: Array<[string, string]> = [
        ["intro", t.intro],
        ["server availability", t.group.server.availability],
        ...[...groups].map((group): [string, string] => [`customer ${group}`, t.group.customer[group as keyof typeof t.group.customer]]),
      ];
      for (const [name, text] of texts) {
        expect(text, `${name} names sites`).toMatch(sites);
        expect(text, `${name} names applications`).toMatch(apps);
      }
    }
  });

  it("every channel, group, outcome and problem of the contract has its own text in both languages", () => {
    for (const m of [en, itMsgs]) {
      const t = m.notifications;
      for (const kind of NOTIFICATION_CHANNEL_KINDS) expect(t[kind].title, kind).toBeTruthy();
      expect(Object.keys(t.group.server)).toEqual([...NOTIFICATION_GROUPS_OF_AUDIENCE.server]);
      expect(Object.keys(t.group.customer)).toEqual([...NOTIFICATION_GROUPS_OF_AUDIENCE.customer]);
      expect(Object.keys(t.deliveries.status)).toEqual([...NOTIFICATION_DELIVERY_STATUSES]);
      expect(Object.keys(t.problem)).toEqual([...NOTIFICATION_PROBLEMS]);
      expect(new Set(Object.values(t.problem)).size).toBe(NOTIFICATION_PROBLEMS.length);
      expect(new Set(Object.values(t.field)).size).toBe(Object.keys(t.field).length);
    }
    for (const key of NOTIFICATION_PROBLEMS) expect(en.notifications.problem[key], key).not.toBe(itMsgs.notifications.problem[key]);
  });

  it("the test's own refusals do not borrow the texts of another page", () => {
    for (const m of [en, itMsgs]) {
      expect(m.notifications.testTooSoon).not.toBe(errorMessage(m, "RATE_LIMITED"));
      expect(m.notifications.testNoRecipient).not.toBe(errorMessage(m, "NOT_SUPPORTED"));
    }
  });
});

// The restyle of step 6, group 1 (#505): the customer's page is a page header and one panel for each channel, and the
// channels' blocks are the same on the administrator's page, which shares them.
describe("the notification settings, restyled", () => {
  const tags = (h: string, tag: string) => [...h.matchAll(new RegExp(`<${tag}[\\s>][^>]*>(.*?)</${tag}>`, "g"))].map((x) => x[1]!.replace(/<[^>]*>/g, ""));
  const sections = (h: string) => h.split("<section ").slice(1).map((x) => x.slice(0, x.indexOf("</section>")));
  const withSaved = (m: typeof en) => html(m, createElement(NotificationSettings, { csrfToken: "c", initial: settings(), base: "/x" }));

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: one panel for each channel and one for the latest messages, each named by its h2, no card", (_l, m) => {
    const t = m.notifications;
    const h = withSaved(m);
    expect(tags(h, "h2")).toEqual([t.email.title, t.webhook.title, t.telegram.title, t.deliveries.title]);
    expect(sections(h)).toHaveLength(4);
    expect(h).not.toContain("<h3");
    expect(h).toMatch(/^<div class="space-y-6"><section /);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a channel's state is its pill in the panel's header, and its words are the same", (_l, m) => {
    const t = m.notifications;
    const channels = sections(withSaved(m)).slice(0, 3);
    const header = (s: string) => s.slice(0, s.indexOf('<div class="[&amp;_tr'));
    const body = (s: string) => s.slice(s.indexOf('<div class="[&amp;_tr'));
    // On, off and on: the saved settings of the three channels.
    expect(channels.map((s) => /data-tone="(\w+)"[^>]*>.*?<\/span>([^<]*)<\/span>/.exec(header(s))?.slice(1))).toEqual([
      ["ok", t.state.on],
      ["idle", t.state.off],
      ["ok", t.state.on],
    ]);
    const none = sections(html(m, createElement(NotificationSettings, { csrfToken: "c", initial: settings({ channels: { email: null, webhook: null, telegram: null } }), base: "/x" })));
    expect(none.slice(0, 3).map((s) => /data-tone="(\w+)"/.exec(header(s))?.[1])).toEqual(["idle", "idle", "idle"]);
    for (const s of channels) expect(body(s)).not.toContain("data-tone=");
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: the kinds of alert are a fieldset with a legend, in the look of a label", (_l, m) => {
    const h = withSaved(m);
    const fields = [...h.matchAll(/<fieldset[^>]*>(.*?)<\/fieldset>/g)].map((x) => x[1]!);
    expect(fields).toHaveLength(3);
    for (const f of fields) expect(f).toMatch(new RegExp(`^<legend class="[^"]*\\btext-label\\b[^"]*">${m.notifications.groupsLegend}</legend>`));
    expect(h).not.toMatch(/\btext-(xs|sm)\b/);
    expect(h).not.toMatch(/text-(muted-foreground|destructive)/);
  });

  it("the polite status region of each channel stays in the accessibility tree while it is empty", () => {
    const h = withSaved(en);
    const regions = [...h.matchAll(/<div role="status" class="([^"]*)"/g)].map((x) => x[1]!.split(/\s+/));
    expect(regions).toHaveLength(3);
    for (const classes of regions) {
      expect(classes).toContain("empty:sr-only");
      expect(classes).not.toContain("empty:hidden");
    }
  });

  it("each help line sits under its own field, before the next field", () => {
    const h = withSaved(en);
    const hint = (field: string) => new RegExp(`id="notify-${field}"[^>]*><(?:p|div) id="notify-${field}-hint" class="text-caption text-muted"`);
    for (const field of ["webhook-url", "webhook-signingKey", "telegram-botToken", "telegram-chat"]) expect(h, field).toMatch(hint(field));
    // A server's addresses are a textarea, which has its text inside it.
    expect(h).toMatch(/<textarea[^>]*id="notify-email-recipients"[^>]*>[^<]*<\/textarea><p id="notify-email-recipients-hint" class="text-caption text-muted">/);
  });

  it("a channel's buttons are at the form's end, the plain Save last, and the test's hint is with them", () => {
    const t = en.notifications;
    const form = sections(withSaved(en))[0]!;
    const buttons = [...form.matchAll(/<button class="[^"]*" type="(\w+)"[^>]*>([^<]*)<\/button>/g)].map((x) => [x[1], x[2]]);
    expect(buttons).toEqual([
      ["button", t.test],
      ["button", t.remove],
      ["submit", t.save],
    ]);
    expect(form).toMatch(new RegExp(`${t.testHint}</p><div class="[^"]*justify-end[^"]*"><button`));
    // Nothing saved: only Save, and no hint about a test.
    const bare = sections(html(en, createElement(NotificationSettings, { csrfToken: "c", initial: settings({ channels: { email: null, webhook: null, telegram: null } }), base: "/x" })))[0]!;
    expect([...bare.matchAll(/<button class="[^"]*" type="(\w+)"[^>]*>([^<]*)<\/button>/g)].map((x) => [x[1], x[2]])).toEqual([["submit", t.save]]);
    expect(bare).not.toContain(t.testHint);
  });

  it("the intro of a channel is in the body, as help, and not in the one-line description of the header", () => {
    const t = en.notifications;
    const channel = sections(html(en, createElement(NotificationSettings, { csrfToken: "c", initial: settings(), base: "/x" })))[1]!;
    expect(channel).toContain(`<p class="text-body text-muted">${t.webhook.intro}</p>`);
    expect(channel.slice(0, channel.indexOf(t.webhook.intro))).toContain("</h2></div>");
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: the latest messages are a panel with the sentence as its description, a pill for the outcome, and the columns a phone keeps", (_l, m) => {
    const t = m.notifications;
    const panel = sections(withSaved(m))[3]!;
    expect(panel).toContain(`<p class="text-caption text-muted">${t.deliveries.hint}</p>`);
    const rows = panel.slice(panel.indexOf("<tbody"), panel.indexOf("</tbody>")).split("<tr").slice(1);
    expect(rows.map((r) => /data-tone="(\w+)"[^>]*>.*?<\/span>([^<]*)<\/span>/.exec(r)?.slice(1))).toEqual([
      ["down", t.deliveries.status.failed],
      ["ok", t.deliveries.status.sent],
      ["busy", t.deliveries.status.pending],
    ]);
    // Channel and outcome stay below `sm`; when, what and to are hidden together with their heads.
    const heads = [...panel.matchAll(/<th class="([^"]*)"[^>]*>([^<]*)<\/th>/g)].map((x) => [x[2], /hidden (sm|md):table-cell/.exec(x[1]!)?.[0] ?? null]);
    expect(heads).toEqual([
      [t.deliveries.colWhen, "hidden sm:table-cell"],
      [t.deliveries.colChannel, null],
      [t.deliveries.colWhat, "hidden md:table-cell"],
      [t.deliveries.colTo, "hidden sm:table-cell"],
      [t.deliveries.colOutcome, null],
    ]);
    const cells = rows[0]!.split("<td").slice(1).map((c) => /class="([^"]*)"/.exec(c)?.[1] ?? "");
    expect(cells.map((c) => /hidden (sm|md):table-cell/.exec(c)?.[0] ?? null)).toEqual(["hidden sm:table-cell", null, "hidden md:table-cell", "hidden sm:table-cell", null]);
    // The time is not lost on a phone: it sits under the channel's name there.
    expect(rows[0]!.split("<td")[2]).toMatch(/sm:hidden/);
  });

  it("the empty list says so inside its panel", () => {
    const panel = sections(html(en, createElement(NotificationSettings, { csrfToken: "c", initial: ofCustomer(), base: "/x" })))[3]!;
    expect(panel).toContain(en.notifications.deliveries.empty);
    expect(panel).not.toContain("<table");
  });
});

describe("the customer's notifications page, restyled", () => {
  const tags = (h: string, tag: string) => [...h.matchAll(new RegExp(`<${tag}[\\s>][^>]*>(.*?)</${tag}>`, "g"))].map((x) => x[1]!.replace(/<[^>]*>/g, ""));
  const sectionsOf = (h: string) => tags(h, "h2");
  const read = async (m: typeof en) => {
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: ok(ofCustomer()) });
    locale.current = m === en ? "en" : "it";
    return html(m, await AccountNotificationsPage());
  };

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("%s: a page header with one sentence under it, then the channels, with no way back of its own", async (_l, m) => {
    const h = await read(m);
    const t = m.notifications;
    expect(tags(h, "h1")).toEqual([t.title]);
    expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${t.intro}</p>`);
    expect(sectionsOf(h)).toEqual([t.email.title, t.webhook.title, t.telegram.title, t.deliveries.title]);
    expect(h).not.toMatch(/←|>Back to your account<|>Torna al tuo account</);
    expect(h).toMatch(/^<div class="max-w-3xl space-y-6"><header/);
    expect(t).not.toHaveProperty("back");
  });

  it("keeps the header and its words when the settings cannot be shown", async () => {
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: fail(403, "PERMISSION_DENIED") });
    const denied = html(en, await AccountNotificationsPage());
    expect(tags(denied, "h1")).toEqual([en.notifications.title]);
    expect(denied).toContain(en.notifications.notAllowed);
    answer({ "v1/me": ok({ memberships: [{ organizationId: ORG }] }), [OF_ORG]: fail(500, "INTERNAL_ERROR") });
    expect(tags(html(en, await AccountNotificationsPage()), "h1")).toEqual([en.notifications.title]);
  });

  it("is titled in its tab with the page's name", async () => {
    expect(await notificationsTitle()).toEqual({ title: { absolute: "Notifications - Hosting Panel" } });
    locale.current = "it";
    expect(await notificationsTitle()).toEqual({ title: { absolute: "Notifiche - Hosting Panel" } });
  });

  it("has an intro of one sentence in both languages, which still names sites and applications", () => {
    for (const m of [en, itMsgs]) {
      const text = m.notifications.intro;
      expect(text.match(/[.!?](\s|$)/g)).toHaveLength(1);
      expect(text.endsWith(".")).toBe(true);
    }
  });
});
