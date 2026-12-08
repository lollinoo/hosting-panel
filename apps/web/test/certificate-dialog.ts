// The certificate dialog of an address in the domains table, read without a DOM: each row's menu item is selected on a
// panel mounted with stand-in hooks, and what the dialog then holds is rendered to markup (the dialog is a portal, which a
// static render of the panel does not draw). `null` for a row whose menu has no such item.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { DomainsPanel } from "@/components/customer/domains-panel";
import { els, mountWithHooks, textOf } from "./hook-runtime";

type Props = Parameters<typeof DomainsPanel>[0];

/** The menu items of every row, by the host of the row: their labels, in order. */
export function rowItems(props: Props, locale: "en" | "it" = "en"): Record<string, string[]> {
  const m = locale === "en" ? en : itMsgs;
  const mount = mountWithHooks(DomainsPanel, props, m);
  try {
    const out: Record<string, string[]> = {};
    for (const menu of els(mount.tree).filter((e) => e.type === RowActions)) {
      out[String(menu.props.label)] = els(menu.props.children).filter((e) => e.type === RowActionsItem).map((e) => textOf(e));
    }
    return out;
  } finally {
    mount.unmount();
  }
}

/** The markup of the certificate dialog of each row that has one, joined (`host` picks one row). */
export function certificateDialogs(props: Props, locale: "en" | "it" = "en", host?: string): string | null {
  const m = locale === "en" ? en : itMsgs;
  const label = m.site.domains.certificateItem;
  const hosts = props.initial.domains.map((d) => d.hostname).filter((h) => !host || h === host);
  const parts: string[] = [];
  for (const h of hosts) {
    const mount = mountWithHooks(DomainsPanel, props, m);
    try {
      const menu = els(mount.tree).find((e) => e.type === RowActions && String(e.props.label).endsWith(` ${h}`) || (e.type === RowActions && String(e.props.label).endsWith(h)));
      const item = menu && els(menu.props.children).find((e) => e.type === RowActionsItem && textOf(e) === label);
      if (!item) continue;
      (item.props.onSelect as () => void)();
      const tree = mount.render();
      const dialog = els(tree).find((e) => e.type === Dialog && e.props.open === true);
      const content = dialog && els(dialog.props.children).find((e) => e.type === DialogContent);
      if (content) parts.push(renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: createElement(Dialog, { open: true, children: content.props.children as import("react").ReactNode }) })));
    } finally {
      mount.unmount();
    }
  }
  return parts.length ? parts.join("\n") : null;
}
