// The part a page uses to put its own status or refresh controls in the top bar (DESIGN.md, "Top bar"). The bar's region is
// in the shell, which the page is not part of, so the part carries its children there with a portal once it has mounted.
// The test environment has no DOM: the region is a stand-in the part finds through `document`, and the part's hooks run on
// the stand-in runtime of `hook-runtime.ts`. What React then does with a portal (puts the children in the region, takes
// them out when the part unmounts) is React's own and is not repeated here.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";
import { TopBarActions } from "@/components/layout/top-bar-actions";
import { mountWithHooks } from "./hook-runtime";

const PORTAL = Symbol.for("react.portal");
type Portal = { $$typeof: symbol; containerInfo: unknown; children: unknown };

/** The element a page puts in the bar. */
const CHILD = createElement("span", null, "Checked at 15:42");
/** What a region of the shell is to `createPortal`: an element node. */
const region = () => ({ nodeType: 1 });

function withDocument(found: unknown) {
  const querySelector = vi.fn(() => found);
  vi.stubGlobal("document", { querySelector });
  return querySelector;
}

const mount = () => mountWithHooks(TopBarActions, { children: CHILD }, en);

afterEach(() => vi.unstubAllGlobals());

describe("TopBarActions", () => {
  it("draws nothing on the server, where there is no region to carry the children to", () => {
    expect(renderToStaticMarkup(createElement(TopBarActions, null, CHILD))).toBe("");
  });

  it("draws nothing on its first render, before the region is looked for, so the markup of the server and the first render agree", () => {
    withDocument(region());
    expect(mount().tree).toBeNull();
  });

  it("carries its children to the region of the top bar once it has mounted", () => {
    const slot = region();
    const querySelector = withDocument(slot);
    const mounted = mount();
    const portal = mounted.render() as unknown as Portal;
    expect(portal.$$typeof).toBe(PORTAL);
    expect(portal.containerInfo).toBe(slot);
    expect(portal.children).toBe(CHILD);
    expect(querySelector).toHaveBeenCalledWith('[data-slot="top-bar-actions"]');
  });

  it("looks for the region once, not at every render", () => {
    const querySelector = withDocument(region());
    const mounted = mount();
    mounted.render();
    mounted.render();
    mounted.render();
    expect(querySelector).toHaveBeenCalledTimes(1);
  });

  it("follows the children the page passes next", () => {
    withDocument(region());
    const mounted = mount();
    mounted.render();
    const next = createElement("span", null, "Checked at 15:43");
    mounted.setProps({ children: next });
    expect((mounted.render() as unknown as Portal).children).toBe(next);
  });

  it("is gone after it unmounts: it holds no region any more, so a later render carries nothing", () => {
    withDocument(region());
    const mounted = mount();
    expect(mounted.render()).not.toBeNull();
    mounted.unmount();
    expect(mounted.render()).toBeNull();
  });

  it("draws nothing on a page that has no region", () => {
    withDocument(null);
    const mounted = mount();
    mounted.render();
    expect(mounted.render()).toBeNull();
  });
});
