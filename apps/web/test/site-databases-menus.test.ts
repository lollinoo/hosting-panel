// The row menus and the connection facts of the site's Database page (DESIGN.md, "Rows and alignment" and "Facts"). The menu's
// items are not in the markup until it opens, so they are read from the tree the component returns, called with stand-in hooks.
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SiteDatabasesDto } from "@hosting-panel/contracts";
import { SiteDatabases } from "@/components/customer/site-databases";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { menusIn } from "./backup-menus";
import { mountWithHooks } from "./hook-runtime";

const PREFIX = "wp_0123456789ab";
const dto: SiteDatabasesDto = {
  prefix: PREFIX,
  databases: [
    { name: PREFIX, sizeBytes: 1024, primary: true },
    { name: `${PREFIX}_shop`, sizeBytes: 2048, primary: false },
  ],
  users: [
    { name: PREFIX, databases: [PREFIX], primary: true },
    { name: `${PREFIX}_reader`, databases: [`${PREFIX}_shop`], primary: false },
  ],
  limits: { databases: 10, users: 10 },
  phpMyAdminAvailable: true,
};
const props = { basePath: "/api/bff/x", initial: dto, csrfToken: "csrf-secret" };

describe("site database menus", () => {
  it("gives a database one delete item and a user its three, the destructive one last", () => {
    const page = mountWithHooks(SiteDatabases as (p: typeof props) => never, props, en);
    const d = en.site.database;
    expect(menusIn(page.tree)).toEqual([
      { who: `Actions for the database ${PREFIX}_shop`, entries: [`${d.databases.remove.action}!`], disabled: [] },
      {
        who: `Actions for the user ${PREFIX}_reader`,
        entries: [d.users.grants.action, d.users.reset.action, "--", `${d.users.remove.action}!`],
        disabled: [],
      },
    ]);
    page.unmount();
  });

  it("gives the primary rows no menu and leaves out the actions column when no row has one", () => {
    const only = { ...dto, databases: [dto.databases[0]!], users: [dto.users[0]!] };
    const page = mountWithHooks(SiteDatabases as (p: typeof props) => never, { ...props, initial: only }, en);
    expect(menusIn(page.tree)).toEqual([]);
    page.unmount();
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: "it", messages: itMsgs, children: createElement(SiteDatabases, { ...props, initial: only }) })
    );
    expect(html).not.toContain(itMsgs.site.database.actions);
  });

  it("shows the primary database and user as connection facts that copy only their names", () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: "en", messages: en, children: createElement(SiteDatabases, props) })
    );
    const c = en.site.database.connection;
    expect(html).toContain(c.heading.replaceAll("'", "&#x27;"));
    expect(html).toContain(`aria-label="Copy ${c.database}"`);
    expect(html).toContain(`aria-label="Copy ${c.user}"`);
    expect(html).not.toContain("csrf-secret");
  });
});
