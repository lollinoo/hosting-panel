import { describe, expect, it } from "vitest";
import { appPages } from "@/components/app-stacks/app-pages";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

describe("appPages", () => {
  it("lists the pages of an application in the order the sidebar shows them, with the overview at the application's own address", () => {
    expect(appPages("st1")).toEqual([
      { key: "overview", href: "/apps/st1" },
      { key: "domains", href: "/apps/st1/domains" },
      { key: "data", href: "/apps/st1/data" },
      { key: "tasks", href: "/apps/st1/tasks" },
      { key: "settings", href: "/apps/st1/settings" },
      { key: "logs", href: "/apps/st1/logs" },
    ]);
  });

  it("escapes the id the way the application's own address does", () => {
    expect(appPages("a b").map((p) => p.href)).toEqual(["/apps/a%20b", "/apps/a%20b/domains", "/apps/a%20b/data", "/apps/a%20b/tasks", "/apps/a%20b/settings", "/apps/a%20b/logs"]);
  });

  it("has a name in each language for every page, and the address segment is the page's key", () => {
    for (const p of appPages("x").slice(1)) expect(p.href.endsWith(`/${p.key}`), p.key).toBe(true);
    for (const m of [en, itMsgs]) expect(Object.keys(m.apps.pages)).toEqual(appPages("x").map((p) => p.key));
  });
});
