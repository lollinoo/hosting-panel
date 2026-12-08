// Issue #397: the Manage card follows the operation it started the way the setup card does (#329): a read that is
// refused (401, 403, 404) ends the follow at once and says why, instead of reading again for five minutes and then
// saying the change is slow. The card is mounted with stand-in hooks that keep their state and run the mount effect, with
// fake timers and a mocked `fetch`.
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/", redirect: vi.fn() }));

import { Button } from "@/components/ui/button";
import { SiteActions } from "@/components/customer/site-actions";

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;

type El = ReactElement<Record<string, unknown>>;
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const props = node.props as Record<string, unknown>;
  // The header keeps the buttons in its `actions` prop.
  return [node as El, ...els(props.actions), ...els(props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";

const PROPS = { orgId: "o1", siteId: "s1", siteName: "wp-a.example.test", statusHint: "", status: "ready" as const, phpVersion: "8.3", csrfToken: "csrf" };

/** Mounts the card: state and refs live between renders, the mount effect runs, and `render()` reads the tree again. */
function mount(m: Messages) {
  const state: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<() => void | (() => void)> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  let first = true;
  const render = (): ReactNode => {
    let s = 0;
    let r = 0;
    const prev = internals.H;
    internals.H = {
      useState: (v: unknown) => {
        const k = s++;
        if (!(k in state)) state[k] = typeof v === "function" ? (v as () => unknown)() : v;
        return [state[k], (x: unknown) => void (state[k] = x)];
      },
      useRef: (v: unknown) => (refs[r] ??= { current: v }, refs[r++]),
      useEffect: (f: () => void | (() => void)) => {
        if (first) effects.push(f);
      },
      useCallback: (f: unknown) => f,
      useMemo: (f: () => unknown) => f(),
      useLayoutEffect: () => {},
      useContext: () => ctx,
      use: () => ctx,
      useId: () => "id",
    };
    try {
      return SiteActions(PROPS);
    } finally {
      internals.H = prev;
      first = false;
    }
  };
  let tree = render();
  const unmount = effects.map((f) => f()).filter((c): c is () => void => typeof c === "function");
  return {
    tree: () => (tree = render()),
    button: (name: string) => els(tree).find((e) => e.type === Button && textOf(e) === name)!,
    text: () => textOf(tree),
    alert: () => els(tree).find((e) => e.props.role === "alert" || e.props.role === "status"),
    unmount: () => unmount.forEach((c) => c()),
  };
}

const fetchMock = vi.fn();
const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const operation = (status: string) => ({ data: { id: "op_1", status, steps: [] } });
const isRead = (url: unknown) => String(url).includes("/operations/");
const reads = () => fetchMock.mock.calls.filter(([url]) => isRead(url)).length;
/** The action is accepted; every read of the operation answers with what `read` gives. */
const serve = (read: () => Response) =>
  fetchMock.mockImplementation(async (url: unknown) => (isRead(url) ? read() : reply(202, { data: { operationId: "op_1" } })));

const SECOND = 1000;
const FIVE_MINUTES = 5 * 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  router.refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Manage card follows the operation it started (#397)", () => {
  for (const [status, sentence] of [
    [401, (m: Messages) => m.errors.UNAUTHENTICATED],
    [403, (m: Messages) => m.site.manage.followStopped],
    [404, (m: Messages) => m.site.manage.followStopped],
  ] as const) {
    it(`stops at the first ${status}, says why and enables the buttons again`, async () => {
      for (const m of [en, itMsgs]) {
        fetchMock.mockReset();
        serve(() => reply(status, { error: { code: status === 401 ? "UNAUTHENTICATED" : "NOT_FOUND", message: "m" } }));
        const card = mount(m);
        const stop = card.button(m.site.manage.stop);
        expect(stop.props.disabled).toBe(false);
        const running = (stop.props.onClick as () => Promise<void>)();
        await vi.advanceTimersByTimeAsync(2 * SECOND);
        // Ten minutes later nothing was read again and the card never turned to the "slow" sentence.
        await vi.advanceTimersByTimeAsync(2 * FIVE_MINUTES);
        await running;
        expect(reads(), m === en ? "en" : "it").toBe(1);
        card.tree();
        expect(card.text()).toContain(sentence(m));
        expect(card.text()).not.toContain(m.site.manage.slow);
        expect(card.alert()?.props.role).toBe("alert");
        // Start is not offered while the site runs; the others are enabled again, and Change version stays off because the version did not change.
        expect(card.button(m.site.manage.start)).toBeUndefined();
        for (const name of [m.site.manage.stop, m.site.manage.restart, m.site.manage.phpApply, m.site.manage.delete]) {
          expect(card.button(name).props.disabled === true, name).toBe(name === m.site.manage.phpApply);
        }
        expect(card.text()).not.toContain(m.site.manage.working);
      }
    });
  }

  it("the sentence for a change that can no longer be followed reads as decided, in both languages", () => {
    expect(en.site.manage.followStopped).toBe("This change can no longer be followed from here. Reload the page to see where the site stands.");
    expect(itMsgs.site.manage.followStopped).toBe("Non è più possibile seguire questa modifica da qui. Ricarica la pagina per vedere lo stato del sito.");
  });

  it("keeps the 'slow' sentence for an operation that does not end in five minutes, and stops reading", async () => {
    for (const m of [en, itMsgs]) {
      fetchMock.mockReset();
      serve(() => reply(200, operation("running")));
      const card = mount(m);
      const running = (card.button(m.site.manage.stop).props.onClick as () => Promise<void>)();
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES - 4 * SECOND);
      card.tree();
      expect(card.text()).not.toContain(m.site.manage.slow);
      expect(card.button(m.site.manage.working).props.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(4 * SECOND);
      await running;
      card.tree();
      expect(card.text()).toContain(m.site.manage.slow);
      expect(card.text()).not.toContain(m.site.manage.followStopped);
      expect(card.button(m.site.manage.stop).props.disabled).toBe(false);
      const readsAtTheEnd = reads();
      expect(readsAtTheEnd).toBeGreaterThan(100);
      expect(readsAtTheEnd).toBeLessThanOrEqual(150);
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
      expect(reads()).toBe(readsAtTheEnd);
      // The page is read again once when the change starts and once when the follow ends.
      expect(router.refresh).toHaveBeenCalledTimes(2);
      router.refresh.mockReset();
    }
  });

  it("keeps trying after an answer that is not an operation, and tells done or failed as it did", async () => {
    for (const [last, text] of [
      ["succeeded", (m: Messages) => m.site.manage.done],
      ["failed", (m: Messages) => m.site.manage.failed],
    ] as const) {
      fetchMock.mockReset();
      const answers = [() => reply(500, { error: { code: "INTERNAL_ERROR" } }), () => reply(200, operation("running")), () => reply(200, operation(last))];
      let read = 0;
      serve(() => answers[Math.min(read++, answers.length - 1)]!());
      const card = mount(en);
      const running = (card.button(en.site.manage.restart).props.onClick as () => Promise<void>)();
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      await running;
      expect(reads()).toBe(3);
      card.tree();
      expect(card.text()).toContain(text(en));
      expect(card.button(en.site.manage.restart).props.disabled).toBe(false);
    }
  });

  it("stops reading when the card goes away", async () => {
    serve(() => reply(200, operation("running")));
    const card = mount(en);
    void (card.button(en.site.manage.stop).props.onClick as () => Promise<void>)();
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(reads()).toBe(1);
    card.unmount();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(reads()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
