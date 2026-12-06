import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The hook stand-in of the other key tests: while a slot is active a component is a plain function whose state and
// refs live on the slot, so its handlers can be driven without a DOM.
const hooks = vi.hoisted(() => ({
  active: null as null | { state: unknown[]; refs: { current: unknown }[]; i: number; r: number; ctx: unknown },
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const useState = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useState(init);
    const i = h.i++;
    if (!(i in h.state)) h.state[i] = typeof init === "function" ? (init as () => unknown)() : init;
    return [h.state[i], (v: unknown) => (h.state[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(h.state[i]) : v)];
  };
  const useRef = (init: unknown) => {
    const h = hooks.active;
    if (!h) return real.useRef(init);
    const i = h.r++;
    h.refs[i] ??= { current: init };
    return h.refs[i];
  };
  const useEffect = (fn: () => void, deps?: unknown[]) => (hooks.active ? undefined : real.useEffect(fn, deps));
  const useCallback = <T,>(fn: T, deps: unknown[]) => (hooks.active ? fn : real.useCallback(fn as never, deps));
  const useMemo = <T,>(fn: () => T, deps: unknown[]) => (hooks.active ? fn() : real.useMemo(fn, deps));
  const useContext = (c: never) => (hooks.active ? hooks.active.ctx : real.useContext(c));
  const useId = () => (hooks.active ? "id" : real.useId());
  const patched = { useState, useRef, useEffect, useCallback, useMemo, useContext, useId };
  return { ...real, ...patched, default: { ...real, ...patched } };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));

import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { HostDetailActions } from "@/components/admin/host-detail-actions";

afterEach(() => vi.unstubAllGlobals());

type El = ReactElement<Record<string, unknown>>;
function walk(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n as ReactNode, out));
  else if (isValidElement(node)) {
    out.push(node as El);
    walk((node.props as { children?: ReactNode }).children, out);
  }
  return out;
}
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join("")
      : isValidElement(node)
        ? textOf((node.props as Record<string, unknown>).children)
        : "";

/** The server page's actions on one hook slot: each render keeps the state of the one before. */
function serverPage(m: Messages) {
  const h = { state: [] as unknown[], refs: [] as { current: unknown }[], i: 0, r: 0, ctx: { locale: m === en ? "en" : "it", messages: m } };
  return () => {
    hooks.active = h;
    h.i = 0;
    h.r = 0;
    try {
      return walk(HostDetailActions({ hostId: "h1", csrfToken: "csrf-1" }));
    } finally {
      hooks.active = null;
    }
  };
}
const click = async (el: El) => void (await (el.props.onClick as () => unknown)());
const buttonsOf = (tree: El[], label: string) => tree.filter((e) => e.type === Button && textOf(e) === label);
const dialogOf = (tree: El[]) => tree.find((e) => e.type === Dialog);

/** A stand-in `fetch` that accepts every request; the bodies it received, as objects. */
function accepting() {
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ data: { operationId: "op_1", status: "queued" } }), { status: 202, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, posted: () => fetchMock.mock.calls.map((c) => ({ url: String(c[0]), body: JSON.parse(String(c[1]?.body)) as { policyRef: string } })) };
}

const APPLY = "apply_dedicated_nftables_22_80_443";
const VERIFY = "verify_baseline_firewall";
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

describe("the server page asks before it loads the base firewall rules (issue #387)", () => {
  // The two cards, in the order of the page: the check, then the apply.
  const runPolicy = (m: Messages, tree: El[]) => buttonsOf(tree, m.admin.actions.runPolicy);

  it.each(locales)("a click on the apply card opens the Firewall page's dialog and sends nothing; its confirm sends the policy once (%s)", async (_l, m) => {
    const { fetchMock, posted } = accepting();
    const render = serverPage(m);
    expect(dialogOf(render())).toBeUndefined();

    await click(runPolicy(m, render())[1]!);
    expect(fetchMock).not.toHaveBeenCalled();
    const open = render();
    const dialog = dialogOf(open)!;
    expect(dialog.props.open).toBe(true);
    // The Firewall page's title and buttons; the body is its own sentence, which names the Firewall page instead of "this page".
    const t = m.admin.firewall.base;
    expect(textOf(open.find((e) => e.type === DialogTitle))).toBe(t.applyTitle);
    expect(textOf(open.find((e) => e.type === DialogDescription))).toBe(t.applyBodyFromServer);
    expect(t.applyBodyFromServer).toContain("SSH");
    expect(t.applyBodyFromServer).toContain("Firewall");
    expect(t.applyBodyFromServer).not.toBe(t.applyBody);
    expect(t.applyBodyFromServer).not.toMatch(/\b(this page|questa pagina|stored here|salvati qui)\b/);
    expect(buttonsOf(open, t.applyConfirm)).toHaveLength(1);
    expect(buttonsOf(open, m.common.cancel)).toHaveLength(1);

    await click(buttonsOf(open, t.applyConfirm)[0]!);
    expect(posted()).toEqual([{ url: "/api/bff/hosts/h1/security", body: expect.objectContaining({ policyRef: APPLY }) }]);
    expect(dialogOf(render())).toBeUndefined();
  });

  it("Cancel, and a close from the dialog itself, send nothing; asking again then confirming sends once", async () => {
    const { fetchMock, posted } = accepting();
    const render = serverPage(en);

    await click(runPolicy(en, render())[1]!);
    await click(buttonsOf(render(), en.common.cancel)[0]!);
    expect(dialogOf(render())).toBeUndefined();

    await click(runPolicy(en, render())[1]!);
    (dialogOf(render())!.props.onOpenChange as (open: boolean) => void)(false);
    expect(dialogOf(render())).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    await click(runPolicy(en, render())[1]!);
    await click(buttonsOf(render(), en.admin.firewall.base.applyConfirm)[0]!);
    expect(posted().map((p) => p.body.policyRef)).toEqual([APPLY]);
  });

  it("the check of the baseline only reads: one click sends it, and no dialog opens", async () => {
    const { fetchMock, posted } = accepting();
    const render = serverPage(en);
    await click(runPolicy(en, render())[0]!);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(posted()[0]!.body.policyRef).toBe(VERIFY);
    expect(dialogOf(render())).toBeUndefined();
  });
});
