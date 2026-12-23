// Redesign step 6, page group 8: the Users header, the Activity log (filters, record columns, details, pager) and the Logs panel.
import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AuditEventDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { auditWord } from "@/lib/audit-text";
import { AuditFilters } from "@/components/admin/audit-filters";
import { AuditTable } from "@/components/admin/audit-table";
import { CreateAdministratorDialog } from "@/components/admin/create-administrator-dialog";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { Pager } from "@/components/ui/pager";
import { DialogContent } from "@/components/ui/dialog";
import { LogView } from "@/components/ui/log-view";
import { RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }), usePathname: () => "/x" }));

const render = (el: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: locale === "en" ? en : itMsgs, children: el }));

const event = (over: Partial<AuditEventDto> = {}): AuditEventDto => ({
  id: "aud_1",
  timestamp: "2026-01-01T10:00:00.000Z",
  actorType: "user",
  actorId: "usr_infra",
  organizationId: "org_1",
  action: "auth.login.success",
  targetType: "platform_installation",
  targetId: "inst_local_01",
  details: { jti: "abc", nested: { a: 1 } },
  ...over,
});

describe("the action phrases", () => {
  it("reads a known code as its phrase and an unknown one, or a name from Object.prototype, as the code", () => {
    expect(auditWord(en.admin.audit.actions, "auth.login.success")).toBe("Signed in");
    expect(auditWord(itMsgs.admin.audit.actions, "auth.login.success")).toBe("Accesso riuscito");
    expect(auditWord(en.admin.audit.actions, "something.new.happened")).toBe("something.new.happened");
    expect(auditWord(en.admin.audit.actions, "constructor")).toBe("constructor");
  });

  it("is in both languages with the same codes, each a phrase of its own, about a hundred of them", () => {
    const [e, i] = [Object.keys(en.admin.audit.actions), Object.keys(itMsgs.admin.audit.actions)];
    expect(e).toEqual(i);
    expect(e.length).toBeGreaterThanOrEqual(100);
    expect(new Set(Object.values(en.admin.audit.actions)).size).toBe(e.length);
    expect(Object.keys(en.admin.audit.targets)).toEqual(Object.keys(itMsgs.admin.audit.targets));
  });
});

describe("the activity table", () => {
  const html = render(createElement(AuditTable, { initialEvents: [event(), event({ id: "aud_2", action: "x.y.z", actorId: null, actorType: "system", targetId: null, organizationId: null })] }));

  it("puts the phrase first and the code under it, for the action and for the subject; an unknown code stands alone", () => {
    expect(html).toContain("Signed in");
    expect(html).toMatch(/font-mono[^>]*>auth\.login\.success</);
    expect(html).toContain("Panel installation");
    expect(html).toMatch(/font-mono[^>]*>inst_local_01</);
    expect(html).not.toContain("platform_installation");
    expect(html).toMatch(/>x\.y\.z</);
    expect(html).toMatch(/>User<[\s\S]*font-mono[^>]*>usr_infra</);
    expect(html).toContain(">System<");
  });

  it("has no JSON column, and no button in a cell but the row's three dots", () => {
    expect(html).not.toContain("jti");
    expect(html).not.toContain(en.admin.audit.colDetails);
    const cells = [...html.matchAll(/<td\b[\s\S]*?<\/td>/g)].map((m) => m[0]);
    for (const cell of cells) if (cell.includes("<button")) expect(cell).toContain(`aria-label="Actions for the event`);
    expect(html.match(/<button/g)).toHaveLength(2);
  });

  it("right-aligns the time with tabular figures, head and cells, and hides the secondary columns on a phone", () => {
    const heads = [...html.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th>/g)];
    const time = heads.find((h) => h[2]!.includes(en.admin.audit.colTime))!;
    expect(time[1]).toMatch(/text-right/);
    expect(html).toMatch(/<td[^>]*class="[^"]*text-right[^"]*tabular-nums/);
    expect(heads.map((h) => /class="([^"]*)"/.exec(h[1]!)?.[1] ?? "").filter((c) => c.includes("hidden")).length).toBe(4);
  });

  it("marks the time for hydration, as the browser's zone is not the server's", () => {
    expect(html).toMatch(/<time[^>]*dateTime="2026-01-01T10:00:00.000Z"/);
  });

  it("says no event matches when there is none, with no table", () => {
    const empty = render(createElement(AuditTable, { initialEvents: [] }));
    expect(empty).toContain(en.admin.audit.empty);
    expect(empty).not.toContain("<table");
  });
});

describe("the details of an event", () => {
  const props = { initialEvents: [event()] };

  it("open from the row's menu: one item, with the view icon, and nothing else in the cell", () => {
    const { tree, sets } = callHooks(AuditTable as (p: object) => never, props, en);
    const items = els(tree).filter((e) => e.type === RowActionsItem);
    expect(items).toHaveLength(1);
    expect(textOf(items[0]!.props.children)).toBe("Show details");
    (items[0]!.props.onSelect as () => void)();
    expect(sets).toEqual([props.initialEvents[0]]);
  });

  it("show the whole JSON, pretty-printed, in a log view under a title that is the action's phrase", () => {
    const { tree } = callHooks(AuditTable as (p: object) => never, props, en, { 0: props.initialEvents[0] });
    const dialog = els(tree).find((e) => e.type === DialogContent)!;
    expect(textOf(dialog.props.children)).toContain("Signed in");
    const view = els(dialog).find((e) => e.type === LogView)!;
    expect((view.props.lines as string[]).join("\n")).toBe(JSON.stringify(props.initialEvents[0]!.details, null, 2));
    expect(dialog.props.onCloseAutoFocus).toBe(returnFocusToRowActions);
  });
});

describe("the filter row", () => {
  it("clears every unapplied edit on the unfiltered page before Apply", () => {
    const form = mountWithHooks(AuditFilters, { initial: {} }, en);
    const controls = () => els(form.tree).filter((e) => e.props.onChange);
    const drafts = ["org_a", "site.create", "true", "2026-02-01T10:00", "2026-02-02T18:00"];
    controls().forEach((e, i) => (e.props.onChange as (event: unknown) => void)({ target: { value: drafts[i] } }));
    form.render();
    expect(controls().map((e) => e.props.value)).toEqual(drafts);
    const clear = els(form.tree).find((e) => e.props.type === "button")!;
    (clear.props.onClick as () => void)();
    form.render();
    expect(controls().map((e) => e.props.value)).toEqual(["", "", "", "", ""]);
    const submit = els(form.tree).find((e) => e.type === "form")!.props.onSubmit as (event: unknown) => void;
    submit({ preventDefault: vi.fn() });
    expect(push.mock.calls).toEqual([["/admin/audit"], ["/admin/audit"]]);
    form.unmount();
  });

  const html = render(createElement(AuditFilters, { initial: {} }));

  it("has a label above every field and every control is 34 px", () => {
    for (const id of ["audit-org", "audit-action", "audit-from", "audit-to"]) {
      expect(html).toMatch(new RegExp(`<label[^>]*for="${id}"`));
      expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"`));
    }
    for (const input of html.match(/<input[^>]*>/g)!) expect(input).toContain("h-8.5");
    const buttons = html.match(/<button[^>]*>/g)!;
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toContain("h-8.5");
  });

  it("ends with Apply, the primary button, after Clear, each with its icon; the search fields are at least w-48 wide", () => {
    expect(html.indexOf(en.admin.audit.clear)).toBeLessThan(html.indexOf(en.admin.audit.apply));
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*><svg[^>]*lucide-funnel[^>]*>[\s\S]*Apply<\/button>/);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*><svg[^>]*lucide-x[^>]*>[\s\S]*Clear filters<\/button>/);
    expect(html.match(/min-w-48/g)).toHaveLength(2);
    expect(html).toContain("flex-wrap");
  });
});

describe("the pager", () => {
  const html = render(
    createElement(Pager, { label: "Pages", page: "Page 2", previous: { href: "/a", label: "Previous" }, next: { href: "/b", label: "Next" } }),
  );

  it("says the page on the left and the two steps on the right, each with its arrow, previous first", () => {
    expect(html.indexOf("Page 2")).toBeLessThan(html.indexOf("Previous"));
    expect(html.indexOf("Previous")).toBeLessThan(html.indexOf("Next"));
    expect(html).toMatch(/<a [^>]*href="\/a"[^>]*><svg[^>]*lucide-arrow-left[^>]*>[\s\S]*Previous<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/b"[^>]*>Next<svg[^>]*lucide-arrow-right/);
    expect(html).toContain('aria-label="Pages"');
    expect(html).toContain("justify-between");
    for (const a of html.match(/<a [^>]*>/g)!) expect(a).toContain("h-8.5");
  });

  it("draws a step only when it has an address", () => {
    const first = render(createElement(Pager, { label: "Pages", page: "Page 1", next: { href: "/b", label: "Next" } }));
    expect(first).not.toContain("Previous");
    expect(first).toContain("Next");
  });
});

describe("the buttons that create an account", () => {
  it("are 34 px with the add icon, and are not small", () => {
    for (const el of [createElement(CreateAdministratorDialog, { csrfToken: "c" }), createElement(CreateCustomerDialog, { csrfToken: "c" })]) {
      const button = render(el).match(/<button[^>]*>[\s\S]*?<\/button>/)![0];
      expect(button).toContain("h-8.5");
      expect(button).not.toContain("h-7.5");
      expect(button).toMatch(/<svg[^>]*lucide-plus/);
    }
  });
});

describe("the outcome, the actor type and the organisation", () => {
  const row = (action: string, details: unknown, over: Partial<AuditEventDto> = {}) =>
    render(createElement(AuditTable, { initialEvents: [event({ action, details: details as never, ...over })] }), "it");

  it("shows a denied or failed attempt beside the phrase, and nothing for any other outcome", () => {
    const denied = row("site.create", { outcome: "denied" });
    expect(denied).toContain("Sito creato");
    expect(denied).toMatch(/data-tone="warn"[^>]*>(?:<span[^>]*><\/span>)?Rifiutata/);
    expect(row("site.create", { outcome: "failed" })).toMatch(/data-tone="down"[^>]*>(?:<span[^>]*><\/span>)?Non riuscita/);
    for (const d of [{ outcome: "succeeded" }, { outcome: "requested" }, {}, null, "denied", { outcome: { a: 1 } }]) {
      expect(row("site.create", d)).not.toContain("data-tone");
    }
  });

  it("names every actor type as a word with the id under it, and an unknown one as it is", () => {
    expect(row("site.create", {}, { actorType: "service_account", actorId: "svc_1" })).toMatch(/Account di servizio<[\s\S]*>svc_1</);
    expect(row("site.create", {}, { actorType: "system", actorId: null })).toContain(">Sistema<");
    expect(row("site.create", {}, { actorType: "robot" as never })).toContain(">robot<");
    expect(Object.keys(en.admin.audit.actorTypes)).toEqual(["user", "system", "service_account"]);
  });

  it("draws the organisation column only when some row has one", () => {
    expect(row("site.create", {}, { organizationId: null })).not.toContain("Organizzazione");
    expect(row("site.create", {})).toContain("Organizzazione");
  });

  it("names a row's menu by the phrase and the event's id, so no two buttons read alike", () => {
    expect(row("site.create", {})).toContain("Azioni per l&#x27;evento Sito creato, aud_1");
  });

  it("says a queued operation was started, not done", () => {
    expect(en.admin.audit.actions["admin.update.site_image"]).toBe("Site software update started");
    expect(itMsgs.admin.audit.actions["site.wordpress.refresh"]).toBe("Aggiornamento dei dati del sito avviato");
  });
});
