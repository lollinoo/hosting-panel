import { useEffect, useState } from "react";

/**
 * The row that an address points to (`/admin/users#user-<id>`) is lit by an id the page holds, not by CSS `:target`. The
 * browser makes an element the target only on a load or a fragment navigation, and the search sends a pick through the
 * router, which pushes a history entry the browser does not count as one. So the page reads the fragment on a load and on
 * `hashchange`, and hears this event, which the search sends after a pick with the fragment of the address it picked.
 * DESIGN.md, "Table", "Target".
 */
export const TARGET_EVENT = "hosting-panel:target";

/** What the helper uses of the window, so a test can give it a plain one. */
interface TargetWindow {
  location: { hash: string };
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  dispatchEvent(event: Event): boolean;
}

/** The id that the fragment of an address names, decoded as the row's id is: "" when the address has no fragment. */
export function hashTarget(href: string): string {
  const at = href.indexOf("#");
  if (at === -1) return "";
  const raw = href.slice(at + 1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The search's side: says which row the address it just picked names ("" when none), so the page that is open lights it. */
export function announceTarget(win: Pick<TargetWindow, "dispatchEvent">, href: string): void {
  win.dispatchEvent(new CustomEvent<string>(TARGET_EVENT, { detail: hashTarget(href) }));
}

/**
 * The page's side: calls `onChange` now with the id of the address it is on, then at every fragment navigation and every
 * announced pick. It returns what stops it.
 */
export function watchTarget(win: TargetWindow, onChange: (id: string) => void): () => void {
  const fromAddress = () => onChange(hashTarget(win.location.hash));
  const fromPick = (event: Event) => onChange(String((event as CustomEvent<string>).detail ?? ""));
  fromAddress();
  win.addEventListener("hashchange", fromAddress);
  win.addEventListener(TARGET_EVENT, fromPick);
  return () => {
    win.removeEventListener("hashchange", fromAddress);
    win.removeEventListener(TARGET_EVENT, fromPick);
  };
}

/** The id the page is pointed at: "" on the server and on the first render (so both match), then what the address and the picks say. */
export function useTargetId(): string {
  const [id, setId] = useState("");
  useEffect(() => watchTarget(window, setId), []);
  return id;
}

/** The props of a table row that a pick can name: its id, and `data-target` while the page is pointed at it. */
export function targetRow(target: string, rowId: string): { id: string; "data-target": "" | undefined } {
  return { id: rowId, "data-target": target === rowId ? "" : undefined };
}
