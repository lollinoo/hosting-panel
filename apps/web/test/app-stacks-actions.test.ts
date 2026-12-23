import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_STACK_ALLOWED_ACTION_KINDS,
  APP_STACK_PROCESS_MARKS,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_STACK_SECRET_MIN_LENGTH,
  APP_STACK_STATUSES,
  appStackEnqueueTarget,
  type AppStackAllowedAction,
  type AppStackPlanDiffDto,
  type AppStackStatus,
  type OperationDto,
} from "@hosting-panel/contracts";

const keyedSend = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/apps/stk_a1" }));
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
import { Dialog } from "@/components/ui/dialog";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { appStackChangeRefusalText, appStackRefusalText, appStackSecretRefusalText } from "@/components/app-stacks/app-stack-view";
import {
  APP_STACK_POLL_LIMIT,
  APP_STACK_POLL_MS,
  AppStackProgress,
  useOperationPoll,
} from "@/components/app-stacks/app-stack-progress";
import { AppStackActions, stackActionEnabled } from "@/components/app-stacks/app-stack-actions";
import { AppStackDelete, canConfirmDelete } from "@/components/app-stacks/app-stack-delete";

const NOW = "2026-11-22T10:00:00.000Z";
const ORG = "org_a1";
const BASE = "/api/bff/orgs/org_a1/app-stacks/stk_a1";
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
type Effect = () => void | (() => void);
/** Calls a component (or hook) once with stand-in hooks; `state` overrides the initial value of a useState slot, `refs` keeps useRef slots across calls. */
function callHooks<P, R>(C: (p: P) => R, props: P, m: Messages = en, state: Record<number, unknown> = {}, refs: Array<{ current: unknown }> = []) {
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
    useEffect: (f: Effect) => void effects.push(f),
    useContext: () => ctx,
  };
  try {
    return { out: C(props), sets, effects };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
/** Elements of a tree; a closed dialog hides its content. */
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const e = node as El;
  if (e.type === Dialog && !e.props.open) return [e];
  return [e, ...els(e.props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";
const button = (tree: unknown, text: string) => els(tree).find((e) => e.type === Button && textOf(e) === text);
const click = (e: El | undefined) => (e!.props.onClick as () => Promise<void> | void)();
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const wrap = (m: Messages, child: ReactElement) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const html = (tree: ReactNode) => decode(renderToStaticMarkup(createElement(React.Fragment, null, tree)));
const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const accepted = { ok: true, data: { data: { stackId: "stk_a1", operationId: "op_9", deploymentId: "dep_9", status: "queued" } } };

const UPGRADE = { templateVersionId: "atv_notes_3", versionNumber: 3 };
const ROLLBACK = { revisionId: "srev_a1", revisionNumber: 1, templateVersionNumber: 1 };
/** What the API lists for an owner when nothing holds the application and its stored status is `status`. */
// The kinds a customer is offered: the seven of the application, never the backup ones (their own table) or the administrator's.
const acceptedFrom = (status: AppStackStatus): AppStackAllowedAction[] =>
  APP_STACK_ALLOWED_ACTION_KINDS.filter((k) => k !== "stack.backup" && k !== "stack.restore" && appStackEnqueueTarget(k, status) !== null);
const actionProps = (status: AppStackStatus, over: Record<string, unknown> = {}) => ({
  title: "Status",
  description: "Notes, version 2",
  orgId: ORG,
  stackId: "stk_a1",
  csrfToken: "csrf",
  status,
  actions: acceptedFrom(status),
  upgrade: UPGRADE,
  rollback: ROLLBACK,
  ...over,
});
const DIFF: AppStackPlanDiffDto = {
  planHash: `sha256:${"a".repeat(64)}`,
  fromRevisionId: "srev_a2",
  fromVersionNumber: 2,
  toTemplateVersionId: "atv_notes_3",
  toVersionNumber: 3,
  newRevision: true,
  components: [
    { key: "web", change: "updated", restart: true, newImageOnData: false },
    { key: "cache", change: "added", restart: false, newImageOnData: false },
  ],
  volumes: [
    { key: "notes", change: "unchanged" },
    { key: "uploads", change: "removed" },
  ],
  parameters: [{ key: "title", label: "Site title", change: "updated" }],
  newSecrets: [],
  ingress: [
    { componentKey: "web", port: 8080, change: "unchanged" },
    { componentKey: "web", port: 9000, change: "unchanged" },
  ],
  downtime: true,
  dataRisk: true,
};

beforeEach(() => {
  keyedSend.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("stackActionEnabled", () => {
  const actions = ["start", "stop", "restart", "deploy", "upgrade", "rollback"] as const;

  it("follows the list of actions the API accepts, whatever the status shown", () => {
    for (const a of actions) {
      expect(stackActionEnabled(a, [`stack.${a}`]), a).toBe(true);
      expect(stackActionEnabled(a, APP_STACK_ALLOWED_ACTION_KINDS.filter((k) => k !== `stack.${a}`)), a).toBe(false);
    }
    expect(actions.map((a) => stackActionEnabled(a, []))).toEqual(actions.map(() => false));
  });

  it("issue #106: a crashed application reads failed while the API keeps its stored running: start is not offered, restart is", () => {
    const { out } = callHooks(AppStackActions, actionProps("failed", { actions: acceptedFrom("running") }));
    // What the state does not allow is not drawn.
    expect(button(out, en.apps.actions.start)).toBeUndefined();
    expect(button(out, en.apps.actions.restart)!.props.disabled).toBe(false);
    expect(button(out, en.apps.actions.stop)!.props.disabled).toBe(false);
    // A stale reading (shown «to be verified») offers what the stored status allows, not what «unknown» would.
    const stale = callHooks(AppStackActions, actionProps("unknown", { actions: acceptedFrom("degraded") })).out;
    expect(button(stale, en.apps.actions.start)).toBeUndefined();
    expect(button(stale, en.apps.actions.restart)!.props.disabled).toBe(false);
  });

  it("while an operation holds the application the API lists nothing and no action is drawn", () => {
    for (const status of ["running", "stopping", "failed"] as const) {
      const { out } = callHooks(AppStackActions, actionProps(status, { actions: [] }));
      expect(els(out).filter((e) => e.type === Button), status).toEqual([]);
    }
  });

  it("draws each of the six buttons exactly when the action may be queued", () => {
    const labels = (status: AppStackStatus) => ({
      start: en.apps.actions.start,
      stop: en.apps.actions.stop,
      restart: en.apps.actions.restart,
      deploy: status === "draft" ? en.apps.actions.install : en.apps.actions.reinstall,
      upgrade: format(en.apps.upgrade.open, { n: 3 }),
      rollback: format(en.apps.rollback.open, { n: 1 }),
    });
    for (const status of APP_STACK_STATUSES) {
      const { out } = callHooks(AppStackActions, actionProps(status));
      for (const [a, label] of Object.entries(labels(status))) {
        const b = button(out, label);
        const allowed = appStackEnqueueTarget(`stack.${a}` as never, status) !== null;
        expect(b !== undefined, `${a} ${status}`).toBe(allowed);
        if (b) expect(b.props.disabled, `${a} ${status}`).toBe(false);
      }
    }
  });

  it("offers no upgrade or rollback without a target", () => {
    const { out } = callHooks(AppStackActions, actionProps("running", { upgrade: null, rollback: null }));
    expect(els(out).filter((e) => e.type === Button).map(textOf)).toEqual(
      ["restart", "stop", "reinstall"].map((k) => en.apps.actions[k as "stop"]),
    );
  });
});

describe("AppStackActions live region", () => {
  it("keeps the notice and the error drawn once the refresh leaves no action to offer", () => {
    const notice = html(callHooks(AppStackActions, actionProps("running", { actions: [] }), en, { 1: en.apps.actions.accepted }).out);
    expect(notice).toContain(en.apps.actions.accepted);
    expect(notice).toContain('aria-live="polite"');
    expect(notice).not.toContain("<button");
    const refused = html(callHooks(AppStackActions, actionProps("running", { actions: [] }), en, { 2: en.apps.reasons.plan_changed }).out);
    expect(refused).toContain('role="alert"');
  });

  it("draws no body when there is no action, no line, no notice and no error", () => {
    const h = html(callHooks(AppStackActions, actionProps("running", { actions: [] })).out);
    expect(h).not.toContain("p-5");
    expect(h).not.toContain("aria-live");
  });
});

describe("AppStackActions requests", () => {
  it("start, restart and (re)install send {} with a key and refresh on an accepted 202", async () => {
    keyedSend.mockResolvedValue(accepted);
    for (const [status, label, action] of [
      ["stopped", en.apps.actions.start, "start"],
      ["running", en.apps.actions.restart, "restart"],
      ["draft", en.apps.actions.install, "deploy"],
      ["failed", en.apps.actions.reinstall, "deploy"],
    ] as const) {
      keyedSend.mockClear();
      router.refresh.mockClear();
      const { out, sets } = callHooks(AppStackActions, actionProps(status));
      await click(button(out, label));
      expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", `${action}:${status}`, "POST", `${BASE}/${action}`, {});
      expect(sets).toContainEqual([1, en.apps.actions.accepted]);
      expect(router.refresh).toHaveBeenCalledTimes(1);
    }
  });

  it("one change at a time: a second click while a request is out sends nothing", async () => {
    let release!: (v: unknown) => void;
    keyedSend.mockReturnValue(new Promise((r) => (release = r)));
    const { out } = callHooks(AppStackActions, actionProps("running"));
    const first = click(button(out, en.apps.actions.restart));
    void click(button(out, en.apps.actions.reinstall));
    expect(keyedSend).toHaveBeenCalledTimes(1);
    release(accepted);
    await first;
  });

  it.each(locales)("a refusal reads as its sentence, a status refusal names the status, no refresh (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "running" });
    const { out, sets } = callHooks(AppStackActions, actionProps("running"), m);
    await click(button(out, m.apps.actions.restart));
    const text = appStackRefusalText(m, "RESOURCE_LOCKED", "running", "running");
    expect(text).toBe(format(m.apps.reasons.status, { status: m.apps.status.running }));
    expect(sets).toContainEqual([2, text]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("a reinstall refused for the processor or the memory shows that sentence on the page, not the generic limit (issue #151, %s)", async (_l, m) => {
    for (const reason of ["cpu_limit_reached", "memory_limit_reached"] as const) {
      keyedSend.mockResolvedValue({ ok: false, code: "QUOTA_EXCEEDED", reason });
      const { out, sets } = callHooks(AppStackActions, actionProps("failed"), m);
      await click(button(out, m.apps.actions.reinstall));
      const shown = sets.find(([slot, v]) => slot === 2 && v !== null)?.[1];
      expect(shown, reason).not.toBe(m.apps.codes.QUOTA_EXCEEDED);
      expect(shown, reason).not.toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
      expect(shown, reason).toBe((m.apps.reasons as Record<string, string>)[reason]);
      expect(router.refresh).not.toHaveBeenCalled();
    }
  });

  it.each(locales)("issue #106: a refusal never names a status other than the one the page shows (%s)", async (_l, m) => {
    // The page read «failed» (a crashed component), the API refused from its stored «running», or the list went stale.
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "running" });
    const { out, sets } = callHooks(AppStackActions, actionProps("failed"), m);
    await click(button(out, m.apps.actions.restart));
    expect(sets).toContainEqual([2, m.apps.reasons.notNow]);
    expect(m.apps.reasons.notNow).not.toContain(m.apps.status.running);
    expect(m.apps.reasons.notNow).not.toContain(m.apps.status.failed);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("installing a draft whose version left the catalog says to remove the draft and install again (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "STACK_TEMPLATE_UNPUBLISHED" });
    const { out, sets } = callHooks(AppStackActions, actionProps("draft"), m);
    await click(button(out, m.apps.actions.install));
    expect(sets).toContainEqual([2, m.apps.reasons.draftUnpublished]);
    expect(m.apps.reasons.draftUnpublished).not.toBe(m.apps.reasons.STACK_TEMPLATE_UNPUBLISHED);
  });

  it("a kept key serves only a retry from the same status: stop (reply lost) → start → stop sends a new key", async () => {
    let lost = true;
    const used: string[] = [];
    keyedSend.mockImplementation(async (keys: Record<string, string>, _csrf: string, name: string) => {
      used.push((keys[name] ??= `key-${used.length}`));
      if (lost) return { ok: false, code: "" };
      delete keys[name];
      return accepted;
    });
    const refs: Array<{ current: unknown }> = [];
    let shown: AppStackStatus | null = null;
    // Each render with a new status runs the effects, as React does for a changed dependency.
    const render = (status: AppStackStatus, state: Record<number, unknown> = {}) => {
      const r = callHooks(AppStackActions, actionProps(status), en, state, refs);
      if (status !== shown) for (const f of r.effects) f();
      shown = status;
      return r.out;
    };
    const stop = async () => {
      const dialog = els(render("running", { 3: true })).find((e) => e.type === Dialog && e.props.open)!;
      await click(els(dialog).find((e) => e.type === Button && textOf(e) === en.apps.actions.stopConfirm));
    };
    await stop();
    await stop(); // a true retry
    expect(used[1]).toBe(used[0]);
    lost = false;
    await click(button(render("stopped"), en.apps.actions.start));
    await stop();
    expect(new Set(used).size).toBe(3);
    expect(used[3]).not.toBe(used[0]);
  });

  it("a 2xx without an operation id is not reported as accepted", async () => {
    keyedSend.mockResolvedValue({ ok: true, data: { data: {} } });
    const { out, sets } = callHooks(AppStackActions, actionProps("running"));
    await click(button(out, en.apps.actions.restart));
    expect(sets).not.toContainEqual([1, en.apps.actions.accepted]);
    expect(sets).toContainEqual([2, en.errors.generic]);
  });

  it.each(locales)("stop asks first, names the action and says the addresses go offline (%s)", async (_l, m) => {
    const closed = callHooks(AppStackActions, actionProps("running"), m);
    await click(button(closed.out, m.apps.actions.stop));
    expect(keyedSend).not.toHaveBeenCalled();
    expect(closed.sets).toEqual([[3, true]]);

    keyedSend.mockResolvedValue(accepted);
    const open = callHooks(AppStackActions, actionProps("running"), m, { 3: true });
    const markup = html(open.out);
    expect(markup).toContain(m.apps.actions.stopTitle);
    expect(markup).toContain(m.apps.actions.stopBody);
    const dialog = els(open.out).find((e) => e.type === Dialog && e.props.open)!;
    const confirm = els(dialog).find((e) => e.type === Button && textOf(e) === m.apps.actions.stopConfirm)!;
    expect(confirm.props.variant).toBe("destructive");
    await click(confirm);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "stop:running", "POST", `${BASE}/stop`, {});
    expect(open.sets).toContainEqual([3, false]);
  });

  it("a dialog refuses to close while a request is out", async () => {
    let release!: (v: unknown) => void;
    keyedSend.mockReturnValue(new Promise((r) => (release = r)));
    const { out, sets } = callHooks(AppStackActions, actionProps("running"), en, { 3: true });
    const dialog = els(out).find((e) => e.type === Dialog && e.props.open)!;
    const pending = click(els(dialog).find((e) => e.type === Button && textOf(e) === en.apps.actions.stopConfirm));
    (dialog.props.onOpenChange as (o: boolean) => void)(false);
    expect(sets).not.toContainEqual([3, false]);
    release(accepted);
    await pending;
  });

  it.each(locales)("renders the labels as words in both languages (%s)", (_l, m) => {
    const markup = wrap(m, createElement(AppStackActions, actionProps("draft", { actions: APP_STACK_ALLOWED_ACTION_KINDS })));
    for (const t of [m.apps.actions.start, m.apps.actions.stop, m.apps.actions.restart, m.apps.actions.install]) expect(markup).toContain(`>${t}<`);
    expect(markup).not.toContain(`>${m.apps.actions.reinstall}<`);
  });
});

describe("upgrade and rollback plan dialog", () => {
  const planDialog = (tree: unknown) => els(tree).find((e) => typeof e.type === "function" && e.type.name === "PlanDialog")!;
  const openDialog = (mode: "upgrade" | "rollback", m: Messages = en) => {
    const label = mode === "upgrade" ? format(m.apps.upgrade.open, { n: 3 }) : format(m.apps.rollback.open, { n: 1 });
    const closed = callHooks(AppStackActions, actionProps("running"), m);
    void click(button(closed.out, label));
    expect(closed.sets).toEqual([[4, mode]]);
    const parent = callHooks(AppStackActions, actionProps("running"), m, { 4: mode });
    return { d: planDialog(parent.out), parentSets: parent.sets };
  };
  const run = (d: El, m: Messages = en, state: Record<number, unknown> = {}) =>
    callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, state);

  for (const [mode, target] of [
    ["upgrade", { templateVersionId: "atv_notes_3" }],
    ["rollback", { revisionId: "srev_a1" }],
  ] as const) {
    it(`${mode}: opening asks the plan with ${Object.keys(target)[0]}, CSRF and no key`, async () => {
      const fetchMock = vi.fn(async () => respond(200, { data: DIFF }));
      vi.stubGlobal("fetch", fetchMock);
      const { effects, sets } = run(openDialog(mode).d);
      effects.forEach((f) => f());
      await vi.waitFor(() => expect(sets).toContainEqual([0, DIFF]));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`${BASE}/plan`);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual(target);
      const headers = init.headers as Record<string, string>;
      expect(headers["X-CSRF-Token"]).toBe("csrf");
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("idempotency-key");
    });

    it(`${mode}: confirm sends the plan hash, closes and refreshes`, async () => {
      keyedSend.mockResolvedValue(accepted);
      const { d, parentSets } = openDialog(mode);
      const blocked = run(d, en, { 0: DIFF });
      const confirmText = mode === "upgrade" ? en.apps.upgrade.confirm : en.apps.rollback.confirm;
      expect(button(blocked.out, confirmText)!.props.disabled).toBe(true); // dataRisk not acknowledged yet
      const { out } = run(d, en, { 0: DIFF, 2: true });
      const confirm = button(out, confirmText)!;
      expect(confirm.props.disabled).toBe(false);
      await click(confirm);
      expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", `${mode}:running`, "POST", `${BASE}/${mode}`, { ...target, planHash: DIFF.planHash });
      expect(router.refresh).toHaveBeenCalledTimes(1);
      expect(parentSets).toContainEqual([1, en.apps.actions.accepted]);
      expect(parentSets).toContainEqual([4, null]);
    });
  }

  it.each(locales)("shows the changes as words, the addresses, the data warnings and the acknowledgement (%s)", (_l, m) => {
    const t = m.apps.upgrade;
    const markup = html(run(openDialog("upgrade", m).d, m, { 0: DIFF }).out);
    expect(markup).toContain(t.title);
    for (const w of [t.componentsTitle, t.dataTitle, t.settingsTitle, t.addressesTitle, t.change.updated, t.change.added, t.change.removed, t.change.unchanged, t.restarts])
      expect(markup).toContain(w);
    expect(markup).toContain(t.downtime);
    expect(markup).toContain(t.dataRemoved);
    expect(markup).toContain(t.dataWarning);
    expect(markup).toMatch(/<input[^>]*id="app-plan-ack"/);
    expect(markup).toContain(`for="app-plan-ack"`);
    expect(markup).toContain(m.apps.rollback.ack);
    expect(markup).not.toContain(m.apps.rollback.body);
  });

  // The rows of one section of the dialog: the <li> texts between its title and the end of its list.
  const rows = (markup: string, title: string) =>
    [...(markup.split(`<h3 class="text-body font-medium">${title}</h3>`)[1]?.split("</ul>")[0] ?? "").matchAll(/<li[^>]*><span class="font-mono">([^<]*)<\/span><span[^>]*>(?:<span[^>]*><\/span>)?([^<]*)<\/span>/g)].map(
      (r) => [r[1], r[2]],
    );

  it.each(locales)("the settings are named by their label, not by the key the template uses for them (#108, %s)", (_l, m) => {
    const t = m.apps.upgrade;
    const markup = html(run(openDialog("upgrade", m).d, m, { 0: DIFF }).out);
    expect(rows(markup, t.settingsTitle)).toEqual([["Site title", t.change.updated]]);
    expect(markup).not.toMatch(/>title</);
    // a parameter the key names and no label does: the key is what the diff carries, and what is shown
    const bare = { ...DIFF, parameters: [{ key: "worker_interval_seconds", label: "worker_interval_seconds", change: "added" as const }] };
    expect(rows(html(run(openDialog("upgrade", m).d, m, { 0: bare }).out), t.settingsTitle)).toEqual([["worker_interval_seconds", t.change.added]]);
  });

  it.each(locales)("an address is the component, once, with no port number (#108, %s)", (_l, m) => {
    const t = m.apps.upgrade;
    const markup = html(run(openDialog("upgrade", m).d, m, { 0: DIFF }).out);
    expect(rows(markup, t.addressesTitle)).toEqual([["web", t.change.unchanged]]);
    expect(markup).not.toMatch(/web:\d/);
    expect(markup).not.toContain("8080");
    expect(markup).not.toContain("9000");
  });

  it.each(locales)("a component whose ports change differently is one address, updated; two components are two addresses, in order (#108, %s)", (_l, m) => {
    const t = m.apps.upgrade;
    const mixed = {
      ...DIFF,
      ingress: [
        { componentKey: "admin", port: 8081, change: "added" as const },
        { componentKey: "admin", port: 8082, change: "added" as const },
        { componentKey: "web", port: 8080, change: "unchanged" as const },
        { componentKey: "web", port: 9000, change: "removed" as const },
      ],
    };
    expect(rows(html(run(openDialog("upgrade", m).d, m, { 0: mixed }).out), t.addressesTitle)).toEqual([
      ["admin", t.change.added],
      ["web", t.change.updated],
    ]);
  });

  it.each(locales)("a quiet plan: no downtime, nothing removed, no acknowledgement, the data warning stays (%s)", (_l, m) => {
    const quiet = { ...DIFF, downtime: false, dataRisk: false, volumes: [{ key: "notes", change: "unchanged" as const }] };
    const { out } = run(openDialog("rollback", m).d, m, { 0: quiet });
    const markup = html(out);
    expect(markup).toContain(m.apps.rollback.title);
    expect(markup).toContain(m.apps.rollback.body);
    expect(markup).toContain(m.apps.upgrade.dataWarning);
    expect(markup).not.toContain(m.apps.upgrade.downtime);
    expect(markup).not.toContain(m.apps.upgrade.dataRemoved);
    expect(markup).not.toContain("app-plan-ack");
    expect(button(out, m.apps.rollback.confirm)!.props.disabled).toBe(false);
  });

  describe("what an update leaves as it is (issue #178)", () => {
    // Two phrases of the sentence, one for what is replaced and one for the examples of what is not.
    const KEPT = { en: "its pages, themes and plugins", it: "pagine, temi e plugin" } as const;
    const REPLACED = { en: "replaces the programs the application runs", it: "sostituisce i programmi che l'applicazione esegue" } as const;
    const noChange = { ...DIFF, components: [{ key: "web", change: "unchanged" as const, restart: false, newImageOnData: false }, { key: "cache", change: "added" as const, restart: false, newImageOnData: false }] };

    it.each(locales)("an update that changes a component says its own data and code stay as they are, and where to update them (%s)", (l, m) => {
      const markup = html(run(openDialog("upgrade", m).d, m, { 0: DIFF }).out);
      expect(markup).toContain(KEPT[l]);
      expect(markup).toContain(REPLACED[l]);
      // It reads before the warning about the data, and never names an image, a container or a volume.
      expect(markup.indexOf(KEPT[l])).toBeLessThan(markup.indexOf(m.apps.upgrade.dataWarning));
      expect(markup).not.toMatch(/docker|image|immagine|volume|container/i);
    });

    it.each(locales)("a plan that changes no component says nothing about it (%s)", (l, m) => {
      const markup = html(run(openDialog("upgrade", m).d, m, { 0: noChange }).out);
      expect(markup).not.toContain(KEPT[l]);
    });

    it.each(locales)("going back to an earlier version is not an update: the dialog does not say it (%s)", (l, m) => {
      const markup = html(run(openDialog("rollback", m).d, m, { 0: DIFF }).out);
      expect(markup).not.toContain(KEPT[l]);
    });
  });

  describe("a component that keeps data and gets another image (#214)", () => {
    const WORDS = {
      en: { upgrade: "keeps data and the new version runs it with another program version. Make a backup first: going back may not bring the data back.", rollback: "keeps data and the version you go back to runs it with another program version. Make a backup first: the data may already have changed in a way that version cannot read." },
      it: { upgrade: "conserva dei dati e la nuova versione li usa con un'altra versione del programma. Fai prima un backup: tornare indietro potrebbe non riportare indietro i dati.", rollback: "conserva dei dati e la versione a cui torni li usa con un'altra versione del programma. Fai prima un backup: i dati potrebbero essere già cambiati in un modo che quella versione non sa leggere." },
    } as const;
    const marked = (...keys: string[]): AppStackPlanDiffDto => ({
      ...DIFF,
      components: [
        { key: "db", change: "updated", restart: true, newImageOnData: keys.includes("db") },
        { key: "cache", change: "updated", restart: true, newImageOnData: keys.includes("cache") },
        { key: "web", change: "updated", restart: true, newImageOnData: keys.includes("web") },
      ],
    });
    const lines = (markup: string, text: string) => markup.split(text).length - 1;

    for (const mode of ["upgrade", "rollback"] as const) {
      it.each(locales)(`the ${mode} review says it once for each marked component, naming the component (%s)`, (l, m) => {
        const markup = html(run(openDialog(mode, m).d, m, { 0: marked("db", "web") }).out);
        const sentence = m.apps[mode].newImageOnData;
        for (const key of ["db", "web"]) expect(markup).toContain(format(sentence, { component: key }));
        expect(markup).not.toContain(format(sentence, { component: "cache" }));
        expect(lines(markup, WORDS[l][mode])).toBe(2);
        expect(sentence).toContain(WORDS[l][mode]);
        // in the customer's words: no image, tag, digest, container, volume or Docker
        expect(markup).not.toMatch(/docker|image|immagine|volume|container|sha256|digest|tag\b/i);
      });

      it.each(locales)(`the ${mode} review says nothing more when no component is marked (%s)`, (l, m) => {
        const markup = html(run(openDialog(mode, m).d, m, { 0: marked() }).out);
        expect(markup).not.toContain(WORDS[l][mode]);
      });
    }

    it.each(locales)("the acknowledgement stays: a marked review has the data risk, the checkbox, and a confirm that waits for it (%s)", (_l, m) => {
      const risky = marked("db");
      expect(risky.dataRisk).toBe(true);
      const { out } = run(openDialog("upgrade", m).d, m, { 0: risky });
      expect(html(out)).toMatch(/<input[^>]*id="app-plan-ack"/);
      expect(button(out, m.apps.upgrade.confirm)!.props.disabled).toBe(true);
    });
  });

  it("a plan refusal shows its sentence and keeps confirm disabled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => respond(400, { error: { code: "VALIDATION_ERROR", details: [{ reason: "STACK_IMAGE_NOT_ALLOWED" }] } })));
    const { d } = openDialog("upgrade");
    const { effects, sets } = run(d);
    effects.forEach((f) => f());
    await vi.waitFor(() => expect(sets).toContainEqual([1, en.apps.reasons.STACK_IMAGE_NOT_ALLOWED]));
    const { out } = run(d, en, { 1: en.apps.reasons.STACK_IMAGE_NOT_ALLOWED });
    expect(html(out)).toContain(en.apps.reasons.STACK_IMAGE_NOT_ALLOWED);
    expect(button(out, en.apps.upgrade.confirm)!.props.disabled).toBe(true);
  });

  it.each(locales)("a stale token at the opening of the review reads as a page to reload, and a plain refusal as no permission (#249, %s)", async (_l, m) => {
    const stale = { code: "PERMISSION_DENIED", details: [{ field: "X-CSRF-Token", reason: "csrf_token_stale" }] };
    for (const [error, want] of [[stale, m.errors.csrfStale], [{ code: "PERMISSION_DENIED" }, m.errors.PERMISSION_DENIED]] as const) {
      const fetchMock = vi.fn(async () => respond(403, { error }));
      vi.stubGlobal("fetch", fetchMock);
      const { effects, sets } = run(openDialog("upgrade", m).d, m);
      effects.forEach((f) => f());
      await vi.waitFor(() => expect(sets).toContainEqual([1, want]));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it.each(locales)("an address still being removed in the way reads as a wait, on the plan and on the confirm (issue #112, %s)", async (_l, m) => {
    const removing = { code: "RESOURCE_LOCKED", details: [{ field: "domains", reason: "address_removing" }] };
    vi.stubGlobal("fetch", vi.fn(async () => respond(409, { error: removing })));
    const { d } = openDialog("upgrade", m);
    const { effects, sets } = run(d, m);
    effects.forEach((f) => f());
    await vi.waitFor(() => expect(sets).toContainEqual([1, m.apps.reasons.versionAddressRemoving]));

    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "address_removing" });
    const parent = callHooks(AppStackActions, actionProps("running"), m, { 4: "upgrade" });
    const confirmed = run(planDialog(parent.out), m, { 0: DIFF, 2: true });
    await click(button(confirmed.out, m.apps.upgrade.confirm));
    // The dialog says it, and stays open (issue #136); the page behind says nothing.
    expect(confirmed.sets).toContainEqual([1, m.apps.reasons.versionAddressRemoving]);
    expect(parent.sets.filter(([k]) => k === 2)).toEqual([[2, null]]);
    expect(parent.sets).not.toContainEqual([4, null]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it.each(locales)("an upgrade or rollback confirm refused for the processor or the memory says it in the dialog and stays open (issue #151, %s)", async (_l, m) => {
    for (const mode of ["upgrade", "rollback"] as const) {
      for (const reason of ["cpu_limit_reached", "memory_limit_reached"] as const) {
        keyedSend.mockResolvedValue({ ok: false, code: "QUOTA_EXCEEDED", reason });
        const parent = callHooks(AppStackActions, actionProps("running"), m, { 4: mode });
        const confirmed = run(planDialog(parent.out), m, { 0: DIFF, 2: true });
        await click(button(confirmed.out, mode === "upgrade" ? m.apps.upgrade.confirm : m.apps.rollback.confirm));
        const shown = confirmed.sets.find(([slot, v]) => slot === 1 && v !== null)?.[1];
        expect(shown, `${mode} ${reason}`).not.toBe(m.apps.codes.QUOTA_EXCEEDED);
        expect(shown, `${mode} ${reason}`).not.toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
        expect(shown, `${mode} ${reason}`).toBe((m.apps.reasons as Record<string, string>)[reason]);
        expect(parent.sets, `${mode} ${reason}`).not.toContainEqual([4, null]);
        expect(router.refresh).not.toHaveBeenCalled();
      }
    }
  });

  it.each(locales)("a refusal that arrives when the dialog is no longer drawn goes to the page (issue #136, %s)", async (_l, m) => {
    let release!: (v: unknown) => void;
    keyedSend.mockReturnValue(new Promise((r) => (release = r)));
    const refs: Array<{ current: unknown }> = [];
    const parent = callHooks(AppStackActions, actionProps("running"), m, { 4: "upgrade" }, refs);
    const confirmed = run(planDialog(parent.out), m, { 0: DIFF, 2: true });
    const pending = click(button(confirmed.out, m.apps.upgrade.confirm));
    // The page is drawn again with no version to upgrade to: the dialog is gone while its confirm is out.
    const again = callHooks(AppStackActions, actionProps("running", { upgrade: null }), m, { 4: "upgrade" }, refs);
    expect(els(again.out).some((e) => typeof e.type === "function" && e.type.name === "PlanDialog")).toBe(false);
    release({ ok: false, code: "RESOURCE_LOCKED", reason: "address_removing" });
    await pending;
    expect(parent.sets).toContainEqual([2, m.apps.reasons.versionAddressRemoving]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  describe("private values the new version needs (issue #89)", () => {
    const ASKING: AppStackPlanDiffDto = { ...DIFF, dataRisk: false, newSecrets: [{ key: "mail_password", label: "Mail password" }] };
    const TYPED = "typed-mail-password-9c1";
    /** The dialog's only ref holds its fields: stand-ins with a value, as the browser's inputs. */
    const fields = (value: string) => {
      const input = { value };
      return { input, refs: [{ current: new Map([["mail_password", input]]) }] };
    };
    const dialog = (d: El, state: Record<number, unknown>, refs: Array<{ current: unknown }> = []) =>
      callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, state, refs);

    it.each(locales)("an upgrade shows a field for each, with its label, the required mark and the private-value note (%s)", (_l, m) => {
      const markup = html(run(openDialog("upgrade", m).d, m, { 0: ASKING }).out);
      for (const text of [m.apps.upgrade.secretsTitle, m.apps.upgrade.secretsHint, "Mail password", m.apps.secrets.required, m.apps.wizard.secretHint])
        expect(markup).toContain(text);
      const input = markup.match(/<input[^>]*id="app-upgrade-secret-mail_password"[^>]*>/)?.[0] ?? "";
      expect(input).toContain('type="password"');
      expect(input).toContain('autoComplete="new-password"');
      expect(input).toContain('aria-describedby="app-upgrade-secret-mail_password-note"');
      expect(input).toMatch(/\brequired\b/);
      expect(input).not.toMatch(/\bvalue=/);
      expect(markup).toContain('for="app-upgrade-secret-mail_password"');
    });

    it("a rollback and a plan that needs nothing show no field", () => {
      expect(html(run(openDialog("rollback").d, en, { 0: ASKING }).out)).not.toContain("app-upgrade-secret-");
      expect(html(run(openDialog("upgrade").d, en, { 0: DIFF }).out)).not.toContain(en.apps.upgrade.secretsTitle);
    });

    it("an empty field is marked as required and nothing is sent", async () => {
      const { d } = openDialog("upgrade");
      const { out, sets } = dialog(d, { 0: ASKING }, fields("").refs);
      await click(button(out, en.apps.upgrade.confirm));
      expect(sets).toContainEqual([3, { mail_password: en.apps.wizard.required }]);
      expect(keyedSend).not.toHaveBeenCalled();
    });

    it.each(locales)("a value holding a text the panel keeps is marked at its field, kept there, and nothing is sent (%s)", async (_l, m) => {
      for (const mark of APP_STACK_PROCESS_MARKS) {
        keyedSend.mockReset();
        keyedSend.mockResolvedValue(accepted);
        const typed = `pw ${mark}=x1`;
        const { d, parentSets } = openDialog("upgrade", m);
        const { input, refs } = fields(typed);
        const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, { 0: ASKING }, refs);
        await click(button(out, m.apps.upgrade.confirm));
        expect(keyedSend).not.toHaveBeenCalled();
        expect(sets).toContainEqual([3, { mail_password: m.apps.wizard.valueReserved }]);
        expect(input.value).toBe(typed); // kept, so the customer can correct it
        expect(JSON.stringify([sets, parentSets])).not.toContain(typed);
        const markup = html(callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, { 0: ASKING, 3: { mail_password: m.apps.wizard.valueReserved } }).out);
        expect(markup).toMatch(/<input[^>]*id="app-upgrade-secret-mail_password"[^>]*aria-invalid="true"/);
        expect(markup).toContain(m.apps.wizard.valueReserved);
      }
    });

    it.each(locales)("a value shorter than the log reader masks is marked at its field, kept there, and nothing is sent (%s)", async (_l, m) => {
      const text = appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short");
      expect(text).toContain(String(APP_STACK_SECRET_MIN_LENGTH));
      const typed = "Zq9ab";
      expect(typed).toHaveLength(APP_STACK_SECRET_MIN_LENGTH - 1);
      const { d, parentSets } = openDialog("upgrade", m);
      const { input, refs } = fields(typed);
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, { 0: ASKING }, refs);
      await click(button(out, m.apps.upgrade.confirm));
      expect(keyedSend).not.toHaveBeenCalled();
      expect(sets).toContainEqual([3, { mail_password: text }]);
      expect(input.value).toBe(typed);
      expect(JSON.stringify([sets, parentSets])).not.toContain(typed);
    });

    it("confirm sends the typed values with the plan hash, empties the fields and keeps no value in state", async () => {
      keyedSend.mockResolvedValue(accepted);
      const { d, parentSets } = openDialog("upgrade");
      const { input, refs } = fields(TYPED);
      const { out, sets } = dialog(d, { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "upgrade:running", "POST", `${BASE}/upgrade`, {
        templateVersionId: "atv_notes_3",
        planHash: ASKING.planHash,
        secrets: [{ parameterKey: "mail_password", value: TYPED }],
      });
      expect(input.value).toBe("");
      expect(JSON.stringify([sets, parentSets])).not.toContain(TYPED);
      expect(parentSets).toContainEqual([4, null]);
    });

    it.each([
      ["value_too_long", "VALIDATION_ERROR"],
      ["value_too_short", "VALIDATION_ERROR"],
      ["STACK_SECRET_MISSING", "VALIDATION_ERROR"],
      ["secret_not_needed", "VALIDATION_ERROR"],
    ])("a refusal of a value (%s) is shown next to its field, in the open dialog, with the field emptied", async (reason, code) => {
      keyedSend.mockResolvedValue({ ok: false, code, reason, field: "secrets.mail_password" });
      const { d, parentSets } = openDialog("upgrade");
      const { input, refs } = fields(TYPED);
      const { out, sets } = dialog(d, { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      const text = appStackSecretRefusalText(en, { code, reason });
      expect(sets).toContainEqual([3, { mail_password: text }]);
      expect(input.value).toBe("");
      expect(parentSets).not.toContainEqual([4, null]);
      expect(parentSets.filter(([k]) => k === 2)).toEqual([[2, null]]);
      const markup = html(dialog(d, { 0: ASKING, 3: { mail_password: text } }).out);
      expect(markup).toMatch(/<input[^>]*id="app-upgrade-secret-mail_password"[^>]*aria-invalid="true"/);
      expect(markup).toContain(text);
    });

    it("a confirm while another request is out sends nothing and leaves the typed value and the dialog as they are (issue #136)", async () => {
      let release!: (v: unknown) => void;
      keyedSend.mockReturnValue(new Promise((r) => (release = r)));
      const parent = callHooks(AppStackActions, actionProps("running"), en, { 4: "upgrade" });
      const restart = click(button(parent.out, en.apps.actions.restart)); // a request is out: the page's busy flag is set
      const { input, refs } = fields(TYPED);
      const { out, sets } = dialog(planDialog(parent.out), { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      expect(keyedSend).toHaveBeenCalledTimes(1);
      expect(input.value).toBe(TYPED);
      expect(sets.filter(([k, v]) => k === 1 && v !== null)).toEqual([]);
      expect(parent.sets).not.toContainEqual([4, null]);
      release(accepted);
      await restart;
    });

    it("a refusal of a value the dialog does not ask for is said in the dialog and empties no field (issue #136)", async () => {
      const refusal = { code: "VALIDATION_ERROR", reason: "value_too_long" };
      keyedSend.mockResolvedValue({ ok: false, ...refusal, field: "secrets.other_password" });
      const { d, parentSets } = openDialog("upgrade");
      const { input, refs } = fields(TYPED);
      const { out, sets } = dialog(d, { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      expect(sets).toContainEqual([1, appStackSecretRefusalText(en, refusal)]);
      expect(sets.filter(([k, v]) => k === 3 && Object.keys(v as object).length > 0)).toEqual([]);
      expect(input.value).toBe(TYPED);
      expect(parentSets).not.toContainEqual([4, null]);
      expect(parentSets.filter(([k]) => k === 2)).toEqual([[2, null]]);
    });

    it("an answer that was accepted but names no operation closes the dialog and tells the page so (issue #136)", async () => {
      keyedSend.mockResolvedValue({ ok: true, data: { data: {} } });
      const { d, parentSets } = openDialog("upgrade");
      const { input, refs } = fields(TYPED);
      const { out } = dialog(d, { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      expect(input.value).toBe("");
      expect(parentSets).toContainEqual([2, appStackRefusalText(en, "")]);
      expect(parentSets).toContainEqual([4, null]);
      expect(parentSets).not.toContainEqual([1, en.apps.actions.accepted]);
      expect(router.refresh).not.toHaveBeenCalled();
    });

    it.each(locales)("a value too long states a number of characters only for a value given in the environment (%s)", async (_l, m) => {
      const environment = format(m.apps.reasons.value_too_long, { max: APP_STACK_SECRET_ENV_LIMITS.secretBytes });
      const stored = m.apps.reasons.value_too_long_store;
      for (const [limit, text] of [
        ["environment", environment],
        ["store", stored],
        [undefined, stored], // no bound named: the sentence true for both
      ] as const) {
        keyedSend.mockReset();
        keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_long", field: "secrets.mail_password", limit });
        const { d } = openDialog("upgrade", m);
        const { refs } = fields(TYPED);
        const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, { 0: ASKING }, refs);
        await click(button(out, m.apps.upgrade.confirm));
        expect(sets, String(limit)).toContainEqual([3, { mail_password: text }]);
        const markup = html(callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, m, { 0: ASKING, 3: { mail_password: text } }).out);
        expect(markup).toMatch(/<input[^>]*id="app-upgrade-secret-mail_password"[^>]*aria-invalid="true"/);
        expect(markup).toContain(text);
      }
      expect(environment).toContain(String(APP_STACK_SECRET_ENV_LIMITS.secretBytes));
      expect(stored).not.toMatch(/\d/);
      expect(stored).not.toMatch(/byte|file|ambiente|environment|variab|secret|segret/i);
      expect(stored).not.toBe(environment);
    });

    it("a stale review (the value is stored now) loads the review again, which shows no field for it", async () => {
      // An upgrade taken back in another tab kept the value: the same plan no longer asks for it.
      const FRESH: AppStackPlanDiffDto = { ...ASKING, newSecrets: [] };
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "plan_changed", field: "planHash" });
      const fetchMock = vi.fn(async () => respond(200, { data: FRESH }));
      vi.stubGlobal("fetch", fetchMock);
      const { d, parentSets } = openDialog("upgrade");
      const { input, refs } = fields(TYPED);
      const { out, sets } = dialog(d, { 0: ASKING }, refs);
      await click(button(out, en.apps.upgrade.confirm));
      // Nothing is emptied: the field goes with its node when the fresh review drops it (issue #136).
      expect(input.value).toBe(TYPED);
      expect(sets).toContainEqual([1, en.apps.reasons.plan_changed]);
      expect(sets).toContainEqual([3, {}]);
      await vi.waitFor(() => expect(sets).toContainEqual([0, FRESH]));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Not a refusal of the value: nothing is shown next to the field the fresh review drops.
      expect(sets.filter(([k]) => k === 3)).toEqual([[3, {}], [3, {}]]);
      expect(parentSets).not.toContainEqual([4, null]);
      expect(JSON.stringify([sets, parentSets])).not.toContain(TYPED);

      const reviewed = dialog(d, { 0: FRESH, 1: en.apps.reasons.plan_changed }).out;
      const markup = html(reviewed);
      expect(markup).toContain(en.apps.reasons.plan_changed);
      expect(markup).not.toContain("app-upgrade-secret-");
      expect(markup).not.toContain(en.apps.upgrade.secretsTitle);
      expect(button(reviewed, en.apps.upgrade.confirm)!.props.disabled).toBe(false);
    });

    it.each(locales)("a value the update does not need has its own sentence (%s)", (_l, m) => {
      expect(appStackRefusalText(m, "VALIDATION_ERROR", "secret_not_needed")).toBe(m.apps.reasons.secret_not_needed);
      expect(m.apps.reasons.secret_not_needed).not.toBe(m.apps.reasons.STACK_PARAMETER_INVALID);
    });
  });

  describe("what was typed survives a refusal that is not about its value (issue #136)", () => {
    const ASKING: AppStackPlanDiffDto = { ...DIFF, dataRisk: false, newSecrets: [{ key: "mail_password", label: "Mail password" }] };
    const TWO: AppStackPlanDiffDto = { ...ASKING, newSecrets: [{ key: "mail_password", label: "Mail password" }, { key: "api_token", label: "Api token" }] };
    const TYPED = "typed-mail-password-9c1";
    const OTHER = "typed-api-token-77f";
    const inputs = (typed: Record<string, string>) => {
      const fields = Object.fromEntries(Object.entries(typed).map(([key, value]) => [key, { value }]));
      return { fields, refs: [{ current: new Map(Object.entries(fields)) }] };
    };
    const confirmOf = (m: Messages = en) => m.apps.upgrade.confirm;

    it.each([
      ["the application is busy (409)", { ok: false, code: "RESOURCE_LOCKED", reason: "failed", field: "status" }],
      ["too many requests (429)", { ok: false, code: "RATE_LIMITED" }],
      ["a server error (5xx)", { ok: false, code: "INTERNAL_ERROR" }],
      ["a lost reply", { ok: false, code: "" }],
      ["a 400 with no detail", { ok: false, code: "VALIDATION_ERROR" }],
    ])("%s: the dialog stays open with the value in its field, says why itself, and the next confirm sends the same value", async (_name, refusal) => {
      keyedSend.mockResolvedValueOnce(refusal).mockResolvedValueOnce(accepted);
      const { d, parentSets } = openDialog("upgrade");
      const { fields, refs } = inputs({ mail_password: TYPED });
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING }, refs);

      await click(button(out, confirmOf()));
      const text = appStackChangeRefusalText(en, refusal.code, (refusal as { reason?: string }).reason, "running");
      expect(fields.mail_password!.value).toBe(TYPED);
      expect(sets).toContainEqual([1, text]);
      // Said in the dialog only: the page behind keeps no copy of it, and the dialog is not closed.
      expect(parentSets.filter(([k]) => k === 2)).toEqual([[2, null]]);
      expect(parentSets).not.toContainEqual([4, null]);
      expect(router.refresh).not.toHaveBeenCalled();
      expect(html(callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING, 1: text }).out)).toContain(text);

      await click(button(out, confirmOf()));
      const bodies = keyedSend.mock.calls.map((call) => call[5]);
      expect(bodies).toEqual([
        { templateVersionId: "atv_notes_3", planHash: ASKING.planHash, secrets: [{ parameterKey: "mail_password", value: TYPED }] },
        { templateVersionId: "atv_notes_3", planHash: ASKING.planHash, secrets: [{ parameterKey: "mail_password", value: TYPED }] },
      ]);
      expect(fields.mail_password!.value).toBe(""); // stored: emptied
      expect(JSON.stringify([sets, parentSets])).not.toContain(TYPED);
      expect(parentSets).toContainEqual([4, null]);
    });

    it("a refusal replaces the one before it: a new confirm clears the sentence while it waits", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "RATE_LIMITED" });
      const { d } = openDialog("upgrade");
      const { refs } = inputs({ mail_password: TYPED });
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING, 1: "an earlier sentence" }, refs);
      await click(button(out, confirmOf()));
      expect(sets.filter(([k]) => k === 1)).toEqual([[1, null], [1, appStackChangeRefusalText(en, "RATE_LIMITED", undefined, "running")]]);
    });

    it("a rollback refused the same way stays open and says why in its own dialog", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "failed", field: "status" });
      const { d, parentSets } = openDialog("rollback");
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: { ...DIFF, dataRisk: false } });
      await click(button(out, en.apps.rollback.confirm));
      expect(sets).toContainEqual([1, appStackChangeRefusalText(en, "RESOURCE_LOCKED", "failed", "running")]);
      expect(parentSets.filter(([k]) => k === 2)).toEqual([[2, null]]);
      expect(parentSets).not.toContainEqual([4, null]);
    });

    it("a value refused as a value empties only its own field and says so there; the other keeps what was typed", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "value_too_long", field: "secrets.mail_password", limit: "store" });
      const { d, parentSets } = openDialog("upgrade");
      const { fields, refs } = inputs({ mail_password: TYPED, api_token: OTHER });
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: TWO }, refs);
      await click(button(out, confirmOf()));
      expect(fields.mail_password!.value).toBe("");
      expect(fields.api_token!.value).toBe(OTHER);
      expect(sets).toContainEqual([3, { mail_password: en.apps.reasons.value_too_long_store }]);
      expect(parentSets).not.toContainEqual([4, null]);
      expect(JSON.stringify([sets, parentSets])).not.toMatch(new RegExp(`${TYPED}|${OTHER}`));
    });

    it("plan_changed reloads the review and leaves the fields it still asks for as they are", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "plan_changed", field: "planHash" });
      const NEWER: AppStackPlanDiffDto = { ...TWO, planHash: `sha256:${"b".repeat(64)}` };
      const fetchMock = vi.fn(async () => respond(200, { data: NEWER }));
      vi.stubGlobal("fetch", fetchMock);
      const { d } = openDialog("upgrade");
      const { fields, refs } = inputs({ mail_password: TYPED });
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING }, refs);
      await click(button(out, confirmOf()));
      await vi.waitFor(() => expect(sets).toContainEqual([0, NEWER]));
      expect(fields.mail_password!.value).toBe(TYPED);
      expect(sets).toContainEqual([1, en.apps.reasons.plan_changed]);
      // The review is not cleared meanwhile: that would unmount the fields and the text typed in them.
      expect(sets).not.toContainEqual([0, null]);
      // While it loads, confirm is off and the old review is not shown as current; the field is still there.
      const loading = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING, 4: true });
      expect(button(loading.out, confirmOf())!.props.disabled).toBe(true);
      const markup = html(loading.out);
      expect(markup).toContain("app-upgrade-secret-mail_password");
      expect(markup).toContain(en.apps.upgrade.loading);
      expect(markup).not.toContain(en.apps.upgrade.componentsTitle);
    });

    it("a review that cannot be loaded again drops the old one, so confirm cannot send a stale hash", async () => {
      keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "plan_changed", field: "planHash" });
      vi.stubGlobal("fetch", vi.fn(async () => respond(400, { error: { code: "VALIDATION_ERROR", details: [{ reason: "STACK_IMAGE_NOT_ALLOWED" }] } })));
      const { d } = openDialog("upgrade");
      const { refs } = inputs({ mail_password: TYPED });
      const { out, sets } = callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 0: ASKING }, refs);
      await click(button(out, confirmOf()));
      await vi.waitFor(() => expect(sets).toContainEqual([1, en.apps.reasons.STACK_IMAGE_NOT_ALLOWED]));
      expect(sets).toContainEqual([0, null]);
      expect(button(callHooks(d.type as (p: Record<string, unknown>) => ReactNode, d.props, en, { 1: en.apps.reasons.STACK_IMAGE_NOT_ALLOWED }).out, confirmOf())!.props.disabled).toBe(true);
    });

    it("closing the dialog leaves no field: the page renders it only while a plan is open", () => {
      expect(planDialog(callHooks(AppStackActions, actionProps("running"), en, { 4: "upgrade" }).out)).toBeDefined();
      expect(els(callHooks(AppStackActions, actionProps("running"), en, { 4: null }).out).some((e) => typeof e.type === "function" && e.type.name === "PlanDialog")).toBe(false);
    });
  });

  it("plan_changed keeps the dialog open, says so and asks the plan again", async () => {
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "plan_changed" });
    const fetchMock = vi.fn(async () => respond(200, { data: DIFF }));
    vi.stubGlobal("fetch", fetchMock);
    const parent = callHooks(AppStackActions, actionProps("running"), en, { 4: "upgrade" });
    const { out, sets } = run(planDialog(parent.out), en, { 0: DIFF, 2: true });
    await click(button(out, en.apps.upgrade.confirm));
    expect(sets).toContainEqual([1, en.apps.reasons.plan_changed]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parent.sets).not.toContainEqual([4, null]);
    expect(parent.sets.filter(([k]) => k === 2)).toEqual([[2, null]]);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});

describe("AppStackDelete", () => {
  const props = (hasData = true, status: AppStackStatus = "running", actions: readonly AppStackAllowedAction[] = acceptedFrom(status)) => ({
    orgId: ORG,
    stackId: "stk_a1",
    csrfToken: "csrf",
    stackName: "team-notes",
    hasData,
    status,
    actions,
  });
  const submit = async (tree: unknown) => {
    const form = els(tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} });
  };

  it("canConfirmDelete: exact, case-sensitive, untrimmed, never while busy", () => {
    expect(canConfirmDelete("team-notes", "team-notes", false)).toBe(true);
    for (const typed of ["", "Team-notes", " team-notes", "team-notes ", "team-note"]) expect(canConfirmDelete(typed, "team-notes", false), typed).toBe(false);
    expect(canConfirmDelete("team-notes", "team-notes", true)).toBe(false);
  });

  it.each(locales)("opens from a destructive button that names the action (%s)", (_l, m) => {
    const { out, sets } = callHooks(AppStackDelete, props(), m);
    const open = button(out, m.apps.delete.open)!;
    expect(open.props.variant).toBe("destructive");
    void click(open);
    expect(sets).toContainEqual([0, true]);
  });

  it("the delete button is enabled exactly when the API lists a delete", () => {
    for (const status of APP_STACK_STATUSES) {
      const open = button(callHooks(AppStackDelete, props(true, status)).out, en.apps.delete.open)!;
      expect(open.props.disabled, status).toBe(appStackEnqueueTarget("stack.delete", status) === null);
    }
    expect(button(callHooks(AppStackDelete, props(true, "deleting")).out, en.apps.delete.open)!.props.disabled).toBe(true);
    // Held by an operation, or for a caller without app.delete: not offered, whatever the status.
    expect(button(callHooks(AppStackDelete, props(true, "running", [])).out, en.apps.delete.open)!.props.disabled).toBe(true);
    expect(button(callHooks(AppStackDelete, { ...props(), actions: undefined }).out, en.apps.delete.open)!.props.disabled).toBe(true);
  });

  it.each(locales)("a delete refused from another status than the one shown reads neutrally (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "RESOURCE_LOCKED", reason: "deleting" });
    const { out, sets } = callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes" });
    await submit(out);
    expect(sets).toContainEqual([4, m.apps.reasons.notNow]);
  });

  it.each(locales)("issue #106: a listed delete can still be refused for its own reason, and the dialog says it: a database in use (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "database_in_use" });
    const { out, sets } = callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes" });
    expect(button(out, m.apps.delete.open)!.props.disabled).toBe(false);
    await submit(out);
    expect(sets).toContainEqual([4, m.apps.reasons.database_in_use]);
  });

  it.each(locales)("asks the typed name and a separate, unticked data checkbox with its keep note (%s)", (_l, m) => {
    const t = m.apps.delete;
    const { out } = callHooks(AppStackDelete, props(), m, { 0: true });
    const markup = html(out);
    expect(markup).toContain("<strong>team-notes</strong>");
    expect(markup).toContain(`for="app-delete-name"`);
    expect(markup).toContain(format(t.typeName, { name: "team-notes" }));
    expect(markup.match(/<input[^>]*id="app-delete-name"[^>]*>/)![0]).toMatch(/autocomplete="off"/i);
    expect(markup).toContain(`for="app-delete-data"`);
    const box = markup.match(/<input[^>]*id="app-delete-data"[^>]*>/)![0];
    expect(box).toContain('type="checkbox"');
    expect(box).not.toContain("checked");
    expect(box).toContain('aria-describedby="app-delete-data-note"');
    expect(markup).toContain(`id="app-delete-data-note"`);
    expect(markup).toContain(t.keepNote);
    expect(markup).not.toContain(t.destroyWarning);
    const confirm = els(out).find((e) => e.type === Button && e.props.type === "submit")!;
    expect(textOf(confirm)).toBe(t.confirm);
    expect(confirm.props.disabled).toBe(true);
    expect(confirm.props.variant).toBe("destructive");
  });

  it.each(locales)("ticking the data box adds a warning sentence with an icon and renames the confirm (%s)", (_l, m) => {
    const t = m.apps.delete;
    const { out } = callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes", 2: true });
    const markup = html(out);
    expect(markup).toContain(t.destroyWarning);
    expect(markup).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(button(out, t.confirmWithData)!.props.disabled).toBe(false);
  });

  // #267: the copies of the data in the application's backups outlive the volumes until they expire (ADR-0038 K7), so the
  // warning about the data being gone for good is followed by a sentence on them, and only when the box is ticked.
  const BACKUPS_NOTE = {
    en: "Backups stay in storage until they expire. New application lists the copies you can restore. The panel retains the encrypted credentials those copies need.",
    it: "I backup restano disponibili fino alla scadenza. In Nuova applicazione trovi le copie che puoi ripristinare. Il pannello conserva le credenziali cifrate necessarie per queste copie.",
  } as const;

  it.each(locales)("issue #267: with the data box ticked the dialog says its backups keep copies until they expire (%s)", (l, m) => {
    const { out } = callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes", 2: true });
    const markup = html(out);
    expect(markup).toContain(m.apps.delete.destroyWarning);
    expect(markup).toContain(BACKUPS_NOTE[l]);
    // The warning comes first and the sentence on the backups follows it.
    expect(markup.indexOf(BACKUPS_NOTE[l])).toBeGreaterThan(markup.indexOf(m.apps.delete.destroyWarning));
  });

  it.each(locales)("issue #267: with the box unticked the dialog says neither the warning nor the backups sentence (%s)", (l, m) => {
    const markup = html(callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes" }).out);
    expect(markup).not.toContain(m.apps.delete.destroyWarning);
    expect(markup).not.toContain(BACKUPS_NOTE[l]);
  });

  it("without stored data there is no data checkbox", () => {
    const markup = html(callHooks(AppStackDelete, props(false), en, { 0: true }).out);
    expect(markup).not.toContain("app-delete-data");
    expect(markup).not.toContain(en.apps.delete.destroyData);
  });

  it("sends {confirmName, destroyData:false} by default, then goes to /apps", async () => {
    keyedSend.mockResolvedValue(accepted);
    const { out } = callHooks(AppStackDelete, props(), en, { 0: true, 1: "team-notes" });
    await submit(out);
    expect(keyedSend).toHaveBeenCalledWith(expect.any(Object), "csrf", "delete", "DELETE", BASE, { confirmName: "team-notes", destroyData: false });
    expect(router.push).toHaveBeenCalledWith("/apps");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("sends destroyData:true only after the box is ticked", async () => {
    keyedSend.mockResolvedValue(accepted);
    const { out } = callHooks(AppStackDelete, props(), en, { 0: true, 1: "team-notes", 2: true });
    await submit(out);
    expect(keyedSend.mock.calls[0]![5]).toEqual({ confirmName: "team-notes", destroyData: true });
  });

  it("sends nothing until the exact name is typed", async () => {
    const { out } = callHooks(AppStackDelete, props(), en, { 0: true, 1: "Team-notes" });
    await submit(out);
    expect(keyedSend).not.toHaveBeenCalled();
  });

  it.each(locales)("a refusal stays in the dialog as an alert (%s)", async (_l, m) => {
    keyedSend.mockResolvedValue({ ok: false, code: "VALIDATION_ERROR", reason: "confirmation_mismatch" });
    const { out, sets } = callHooks(AppStackDelete, props(), m, { 0: true, 1: "team-notes" });
    await submit(out);
    expect(sets).toContainEqual([4, m.apps.reasons.confirmation_mismatch]);
    expect(router.push).not.toHaveBeenCalled();
    const shown = html(callHooks(AppStackDelete, props(), m, { 0: true, 4: m.apps.reasons.confirmation_mismatch }).out);
    expect(shown).toMatch(new RegExp(`role="alert"[^>]*>[\\s\\S]*${m.apps.reasons.confirmation_mismatch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  });

  it("refuses to close while the request is out", () => {
    const { out, sets } = callHooks(AppStackDelete, props(), en, { 0: true, 3: true });
    const dialog = els(out).find((e) => e.type === Dialog)!;
    (dialog.props.onOpenChange as (o: boolean) => void)(false);
    expect(sets).not.toContainEqual([0, false]);
  });
});

describe("useOperationPoll", () => {
  const op = (status: OperationDto["status"], over: Partial<OperationDto> = {}): OperationDto => ({
    id: "op_1",
    organizationId: ORG,
    kind: "stack.deploy",
    status,
    resourceType: "stack",
    resourceId: "stk_a1",
    requestedByUserId: "usr_1",
    errorCode: null,
    errorMessage: null,
    submittedAt: NOW,
    startedAt: NOW,
    completedAt: null,
    updatedAt: NOW,
    steps: [],
    ...over,
  });
  const start = () => {
    const r = callHooks(() => useOperationPoll(ORG, "op_1"), {});
    expect(r.effects).toHaveLength(1);
    const stop = r.effects[0]!() as () => void;
    expect(r.sets).toEqual([
      [0, null],
      [1, "polling"],
      [2, false],
    ]); // a new operation id starts clean
    r.sets.length = 0;
    return { ...r, stop };
  };
  beforeEach(() => vi.useFakeTimers());

  it("polls every 2 s after each answer, through the operations route", async () => {
    expect(APP_STACK_POLL_MS).toBe(2_000);
    const fetchMock = vi.fn(async () => respond(200, { data: op("processing") }));
    vi.stubGlobal("fetch", fetchMock);
    const { stop } = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/bff/orgs/org_a1/operations/op_1", { cache: "no-store" });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never overlaps: no new poll while an answer is out", async () => {
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops at a terminal status with one refresh", async () => {
    const answers = [op("processing"), op("succeeded")];
    const fetchMock = vi.fn(async () => respond(200, { data: answers.shift() ?? op("succeeded") }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sets).toContainEqual([0, op("succeeded")]);
    expect(sets).toContainEqual([1, "done"]);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("an unknown outcome is not terminal: it keeps polling without a refresh", async () => {
    const fetchMock = vi.fn(async () => respond(200, { data: op("unknown") }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sets).not.toContainEqual([1, "done"]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("401 stops with signedOut", async () => {
    const fetchMock = vi.fn(async () => respond(401, { error: { code: "UNAUTHORIZED" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sets).toContainEqual([1, "signedOut"]);
  });

  it("a failed read or a lost reply flags pollError and keeps going; a good answer clears it", async () => {
    const answers = [Promise.resolve(respond(500, null)), Promise.reject(new Error("offline")), Promise.resolve(respond(200, { data: op("processing") }))];
    answers[1]!.catch(() => {});
    const fetchMock = vi.fn(() => answers.shift() ?? new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sets.filter(([k]) => k === 2)).toEqual([
      [2, true],
      [2, true],
      [2, false],
    ]);
  });

  it(`gives up after ${APP_STACK_POLL_LIMIT} polls (10 min) with slow`, async () => {
    expect(APP_STACK_POLL_LIMIT).toBe(300);
    const fetchMock = vi.fn(async () => respond(200, { data: op("processing") }));
    vi.stubGlobal("fetch", fetchMock);
    const { sets } = start();
    await vi.advanceTimersByTimeAsync(APP_STACK_POLL_MS * APP_STACK_POLL_LIMIT + 10_000);
    expect(fetchMock).toHaveBeenCalledTimes(APP_STACK_POLL_LIMIT);
    expect(sets).toContainEqual([1, "slow"]);
  });
});

describe("AppStackProgress", () => {
  const steps = [
    { id: "st1", key: "validate", label: "Check the request", status: "succeeded", message: "ok", startedAt: NOW, completedAt: NOW },
    { id: "st2", key: "pull", label: "Pull images", status: "running", message: null, startedAt: NOW, completedAt: null },
    { id: "st3", key: "mystery", label: "Mystery step", status: "pending", message: null, startedAt: null, completedAt: null },
  ] as OperationDto["steps"];
  const operation = (status: OperationDto["status"], kind: OperationDto["kind"] = "stack.upgrade") =>
    ({ id: "op_1", kind, status, steps, errorMessage: "Engine said no" }) as OperationDto;
  const render = (m: Messages, state: Record<number, unknown>) =>
    html(callHooks(AppStackProgress, { orgId: ORG, operationId: "op_1" }, m, state).out);

  it.each(locales)("names the steps from the catalog with a status word, never the API's label (%s)", (_l, m) => {
    const markup = render(m, { 0: operation("processing") });
    expect(markup).toContain(m.apps.progress.title.upgrade);
    expect(markup).toContain(m.apps.steps.validate);
    expect(markup).toContain(m.apps.steps.pull);
    expect(markup).toContain(m.apps.steps.settle);
    for (const w of [m.apps.stepStatus.succeeded, m.apps.stepStatus.running, m.apps.stepStatus.pending]) expect(markup).toContain(w);
    expect(markup).toMatch(/<ol[^>]*aria-live="polite"/);
    expect(markup).toMatch(/<li[^>]*aria-current="step"[^>]*>[\s\S]*?<\/li>/);
    expect(markup.match(/<li[^>]*aria-current="step"[^>]*>[\s\S]*?<\/li>/)![0]).toContain(m.apps.steps.pull);
    for (const english of ["Check the request", "Pull images", "Mystery step", "Engine said no"]) expect(markup).not.toContain(english);
  });

  it.each(locales)("an unknown outcome reads «to be verified», never failed (%s)", (_l, m) => {
    const markup = render(m, { 0: operation("unknown") });
    expect(markup).toContain(m.apps.progress.unknown);
    expect(markup).not.toContain(m.apps.progress.failed);
    expect(markup).not.toContain('role="alert"');
    expect(itMsgs.apps.progress.unknown).toMatch(/^Esito da verificare/);
  });

  it.each(locales)("terminal texts: succeeded is a status, failed and cancelled are alerts (%s)", (_l, m) => {
    expect(render(m, { 0: operation("succeeded"), 1: "done" })).toMatch(new RegExp(`role="status"[^>]*>${m.apps.progress.succeeded}`));
    for (const s of ["failed", "cancelled"] as const) {
      const markup = render(m, { 0: operation(s), 1: "done" });
      expect(markup).toContain('role="alert"');
      expect(markup).toContain(m.apps.progress.failed);
    }
  });

  it.each(locales)("a backup and a restore have their own title, step words and failure line (%s)", (_l, m) => {
    const own = [
      { id: "b1", key: "stop", label: "Stop", status: "succeeded", message: null, startedAt: NOW, completedAt: NOW },
      { id: "b2", key: "copy", label: "Copy", status: "running", message: null, startedAt: NOW, completedAt: null },
      { id: "b3", key: "restore", label: "Restore", status: "pending", message: null, startedAt: null, completedAt: null },
      { id: "b4", key: "expire", label: "Expire", status: "pending", message: null, startedAt: null, completedAt: null },
    ] as OperationDto["steps"];
    const of = (kind: OperationDto["kind"], status: OperationDto["status"]) => ({ ...operation(status, kind), steps: own }) as OperationDto;
    const t = m.apps.progress;
    const running = render(m, { 0: of("stack.backup", "processing") });
    expect(running).toContain(`>${t.title.backup}<`);
    for (const w of [m.apps.steps.stop, m.apps.backups.steps.copy, m.apps.backups.steps.restore, m.apps.backups.steps.expire]) expect(running).toContain(w);
    for (const english of ["Copy<", "Restore<", "Expire<"]) expect(running).not.toContain(`>${english}`);
    expect(render(m, { 0: of("stack.restore", "processing") })).toContain(`>${t.title.restore}<`);
    expect(render(m, { 0: of("stack.prune", "processing") })).toContain(`>${t.title.prune}<`);

    const backup = render(m, { 0: of("stack.backup", "failed"), 1: "done" });
    expect(backup).toContain('role="alert"');
    expect(backup).toContain(t.backupFailed);
    expect(backup).not.toContain(t.failed);
    expect(backup).not.toContain(t.restoreFailed);
    for (const s of ["failed", "cancelled"] as const) {
      const restore = render(m, { 0: of("stack.restore", s), 1: "done" });
      expect(restore).toContain('role="alert"');
      expect(restore).toContain(t.restoreFailed);
      expect(restore).not.toContain(t.failed);
      expect(restore).not.toContain(t.backupFailed);
    }
    expect(new Set([t.failed, t.backupFailed, t.restoreFailed]).size).toBe(3);
  });

  it.each(locales)("says a backup or a restore can take a while only while it is followed, and only for those two (%s)", (_l, m) => {
    const note = m.apps.progress.longNote;
    for (const kind of ["stack.backup", "stack.restore"] as const) {
      expect(render(m, { 0: operation("processing", kind) }), kind).toContain(note);
      expect(render(m, { 0: operation("succeeded", kind), 1: "done" }), kind).not.toContain(note);
      expect(render(m, { 0: operation("processing", kind), 1: "slow" }), kind).not.toContain(note);
    }
    for (const kind of ["stack.upgrade", "stack.deploy", "stack.prune"] as const) expect(render(m, { 0: operation("processing", kind) }), kind).not.toContain(note);
    expect(render(m, { 0: null })).not.toContain(note);
  });

  it.each(locales)("poll error, slow and signed-out lines; an unknown kind falls back to the install title (%s)", (_l, m) => {
    expect(render(m, { 0: null, 2: true })).toContain(m.apps.progress.pollError);
    expect(render(m, { 0: null })).toContain(m.apps.progress.title.deploy);
    expect(render(m, { 0: operation("processing"), 1: "slow" })).toContain(m.apps.progress.slow);
    const out = render(m, { 0: null, 1: "signedOut" });
    expect(out).toContain(m.apps.progress.signedOut);
    expect(out).toContain('href="/login"');
  });
});
