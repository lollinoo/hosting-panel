// A component called with stand-in hooks, so a client component can be driven without a DOM: state and refs keep their
// values between renders (positional, as in React), an effect runs after a render when its dependencies changed, and
// its cleanup runs before the next run or on unmount. A state setter does not render by itself: a test calls `render()`
// once the timers or the answers it waits for have run, which is the moment React would have rendered.
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;

type Cleanup = void | (() => void);
type EffectSlot = { deps: readonly unknown[] | undefined; cleanup: Cleanup };

export function mountWithHooks<P>(C: (p: P) => ReactNode, first: P, m: Messages) {
  const states: unknown[] = [];
  const seenState = new Set<number>();
  const refs: unknown[] = [];
  const seenRef = new Set<number>();
  const effects: (EffectSlot | undefined)[] = [];
  const ctx = { locale: m.common.dateLocale.startsWith("it") ? "it" : "en", messages: m };
  let props = first;
  let tree: ReactNode = null;

  const render = (): ReactNode => {
    let s = 0;
    let r = 0;
    let e = 0;
    const due: (() => void)[] = [];
    const prev = internals.H;
    internals.H = {
      useState: (init: unknown) => {
        const k = s++;
        if (!seenState.has(k)) {
          seenState.add(k);
          states[k] = typeof init === "function" ? (init as () => unknown)() : init;
        }
        return [states[k], (x: unknown) => void (states[k] = typeof x === "function" ? (x as (v: unknown) => unknown)(states[k]) : x)];
      },
      useRef: (v: unknown) => {
        const k = r++;
        if (!seenRef.has(k)) {
          seenRef.add(k);
          refs[k] = { current: v };
        }
        return refs[k];
      },
      useEffect: (fn: () => Cleanup, deps?: readonly unknown[]) => {
        const k = e++;
        const slot = effects[k];
        const same = slot !== undefined && deps !== undefined && slot.deps !== undefined && deps.length === slot.deps.length && deps.every((d, i) => Object.is(d, slot.deps![i]));
        if (same) return;
        due.push(() => {
          if (typeof slot?.cleanup === "function") slot.cleanup();
          effects[k] = { deps, cleanup: fn() };
        });
      },
      useLayoutEffect: () => {},
      useCallback: (f: unknown) => f,
      useMemo: (f: () => unknown) => f(),
      useContext: () => ctx,
      use: () => ctx,
      useId: () => "test-id",
    };
    try {
      tree = C(props);
    } finally {
      internals.H = prev;
    }
    for (const run of due) run();
    return tree;
  };

  render();
  return {
    render,
    /** The props a parent would pass on its next render, as a refresh of the server page does. */
    setProps(next: P) {
      props = next;
    },
    unmount() {
      for (const slot of effects) if (typeof slot?.cleanup === "function") slot.cleanup();
    },
    get tree() {
      return tree;
    },
  };
}

type El = ReactElement<Record<string, unknown>>;
// A part that keeps a slot of its own in a prop (a panel's `actions`) is walked through that prop as well as its children.
export const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const props = node.props as Record<string, unknown>;
  return [node as El, ...els(props.actions), ...els(props.children)];
};
export const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";

// Calls a client component once with stand-in hooks so its handlers can run without a DOM; `state` sets the first value of a slot,
// and `pending` is what `useTransition` reports (its `startTransition` runs the callback at once).
export function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}, pending = false) {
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
    useTransition: () => [pending, (run: () => void) => run()],
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}
