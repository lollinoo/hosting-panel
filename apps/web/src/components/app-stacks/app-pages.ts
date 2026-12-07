import type { Messages } from "@/i18n";

/** The pages of an application that is a stack, in the order the sidebar lists them (the logs last, as a site's pages do). `path` is what follows the application's address. */
export const APP_PAGES = [
  { key: "overview", path: "" },
  { key: "domains", path: "/domains" },
  { key: "data", path: "/data" },
  { key: "tasks", path: "/tasks" },
  { key: "settings", path: "/settings" },
  { key: "logs", path: "/logs" },
] as const satisfies readonly { key: keyof Messages["apps"]["pages"]; path: string }[];

/** One page of an application: the key of its name (`apps.pages`) and its address. */
export type AppPage = { key: keyof Messages["apps"]["pages"]; href: string };

/**
 * The pages of one application stack. Every page holds something for every stack in every status (the tasks page always has the
 * deployment history), so none is left out; the list is a function of the stack so a page that a kind hides can be dropped here
 * and nowhere else. This file holds only types and data, so the browser can read it.
 */
export function appPages(stackId: string): AppPage[] {
  const home = `/apps/${encodeURIComponent(stackId)}`;
  return APP_PAGES.map((p): AppPage => ({ key: p.key, href: `${home}${p.path}` }));
}
