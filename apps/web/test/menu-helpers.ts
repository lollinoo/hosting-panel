// Readers of a client component's element tree, shared by the tests of the tables whose rows hold a `RowActions` menu.
// Static markup does not draw an item of a closed menu, so a test reads the items from the tree the component returns.
// Not a test file: vitest collects only `*.test.ts`.
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { RowActions, RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;

/** Calls a client component once with stand-in hooks, so its handlers can run without a DOM; `state` fixes the slots a visitor would have filled. */
export function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useEffect: () => {},
    useContext: () => ctx,
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}

export type El = ReactElement<Record<string, unknown>>;

/** Every element of the tree, depth first. */
export const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  return [node as El, ...els((node.props as Record<string, unknown>).children)];
};

export const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";

export interface MenuItem {
  separator: boolean;
  label: string;
  href: string | undefined;
  icon: unknown;
  disabled: boolean;
  tone: string | undefined;
  onSelect: (() => unknown) | undefined;
  describedBy: string | undefined;
}

/** Each row menu of the tree: the label of its three dots and its items in order. */
export function menusOf(tree: unknown): Array<{ label: string; items: MenuItem[] }> {
  return els(tree)
    .filter((e) => e.type === RowActions)
    .map((menu) => ({
      label: menu.props.label as string,
      items: els(menu.props.children)
        .filter((e) => e.type === RowActionsItem || e.type === RowActionsSeparator)
        .map((i) => ({
          separator: i.type === RowActionsSeparator,
          label: textOf(i.props.children),
          href: i.props.href as string | undefined,
          icon: i.props.icon,
          disabled: Boolean(i.props.disabled),
          tone: i.props.tone as string | undefined,
          onSelect: i.props.onSelect as (() => unknown) | undefined,
          describedBy: i.props["aria-describedby"] as string | undefined,
        })),
    }));
}
