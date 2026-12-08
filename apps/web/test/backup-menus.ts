// What the row menus of the admin Backups page hold. The items of a menu are not in the markup until it opens, so a test
// reads them from the tree the components return: the page is called once to see what it gives BackupSiteStatus, and
// that part is called with the same props. The destinations part is a component of its own, so it is called directly.
import type { AdminBackupTargetDto, AdminSiteBackupStatusDto, BackupSettingsDto, BackupTargetsDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { BackupSettings } from "@/components/admin/backup-settings";
import { BackupTargets } from "@/components/admin/backup-targets";
import { BackupSiteStatus } from "@/components/admin/backup-site-status";
import { SiteBackups } from "@/components/customer/site-backups";
import { RowActions, RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";

export type RowMenu = {
  /** The name of the menu, as a screen reader hears it: "Actions for Alpha". */
  who: string;
  /** The items in order by their words, "!" after a destructive one, "--" for a separator. */
  entries: string[];
  /** The words of the items that cannot be chosen. */
  disabled: string[];
};

/** Every menu found in `tree`, in the order of its rows. */
export const menusIn = (tree: unknown): RowMenu[] =>
  els(tree)
    .filter((e) => e.type === RowActions)
    .map((menu) => {
      const items = els(menu.props.children);
      return {
        who: menu.props.label as string,
        entries: items.flatMap((e) =>
          e.type === RowActionsSeparator ? ["--"] : e.type === RowActionsItem ? [`${textOf(e)}${e.props.tone === "destructive" ? "!" : ""}`] : [],
        ),
        disabled: items.filter((e) => e.type === RowActionsItem && e.props.disabled === true).map((e) => textOf(e)),
      };
    });

type PageProps = {
  csrfToken: string;
  initial: BackupSettingsDto;
  sites: AdminSiteBackupStatusDto[] | null;
  targets?: AdminBackupTargetDto[] | null;
};

/** What the sites part returns for the props the page gives it. */
export const siteStatusTree = (props: PageProps, m: Messages) => {
  const page = mountWithHooks(BackupSettings as (p: PageProps) => never, props, m);
  const part = els(page.tree).find((e) => e.type === BackupSiteStatus);
  page.unmount();
  if (!part) return null;
  return callHooks(BackupSiteStatus as unknown as (p: object) => never, part.props, m).tree;
};

/** The menu of each site row of the page. */
export const siteMenus = (props: PageProps, m: Messages): RowMenu[] => menusIn(siteStatusTree(props, m));

type TargetsProps = { csrfToken: string; initial: BackupTargetsDto; localAvailable: boolean };

/** The menu of each destination row, in the order of the rows. An archived row with nothing to offer has none. */
export const targetMenus = (props: TargetsProps, m: Messages): RowMenu[] => {
  const page = mountWithHooks(BackupTargets as (p: TargetsProps) => never, props, m);
  const menus = menusIn(page.tree);
  page.unmount();
  return menus;
};

type SiteBackupsProps = { basePath: string; initial: unknown; csrfToken: string; siteName: string; policy?: unknown };

/** The menu of each run row of the customer's backups page, in the order of the rows. A row with nothing to offer has none. */
export const siteBackupMenus = (props: SiteBackupsProps, m: Messages): RowMenu[] => {
  const page = mountWithHooks(SiteBackups as unknown as (p: SiteBackupsProps) => never, props, m);
  const menus = menusIn(page.tree);
  page.unmount();
  return menus;
};

/** The `aria-describedby` of each item of each row menu of the customer's Backups part, by the item's words. */
export const siteBackupDescribedBy = (props: SiteBackupsProps, m: Messages): Array<Record<string, string>> => {
  const page = mountWithHooks(SiteBackups as unknown as (p: SiteBackupsProps) => never, props, m);
  const out = els(page.tree)
    .filter((e) => e.type === RowActions)
    .map((menu) =>
      Object.fromEntries(
        els(menu.props.children)
          .filter((e) => e.type === RowActionsItem && e.props["aria-describedby"])
          .map((e) => [textOf(e), e.props["aria-describedby"] as string]),
      ),
    );
  page.unmount();
  return out;
};
