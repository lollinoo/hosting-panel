"use client";

import * as React from "react";
import { createPortal } from "react-dom";

/** The region of the top bar that `AppShell` leaves for the page's own controls. */
const REGION = '[data-slot="top-bar-actions"]';

/**
 * A page's own status or refresh controls, shown in the top bar and not in the page: "Checked at 15:42" and a button to check
 * again are about the page as a whole, so they sit beside the search and the breadcrumb. Its children are carried into the
 * shell's region with a portal, so they are not where the page puts them in the tree.
 *
 * The region is found once, after the first render, in an effect: the server and the first client render draw nothing, so the
 * markup agrees between them, and the controls appear as soon as the page has mounted. React takes the children out of the
 * region when the page unmounts, so they never stay on the bar of another page.
 */
export function TopBarActions({ children }: { children: React.ReactNode }) {
  const [region, setRegion] = React.useState<Element | null>(null);
  React.useEffect(() => {
    setRegion(document.querySelector(REGION));
    return () => setRegion(null);
  }, []);
  return region ? createPortal(children, region) : null;
}
