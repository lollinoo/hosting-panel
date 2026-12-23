import type { Metadata } from "next";
import { getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getBranding } from "@/lib/branding";

/**
 * The title of a page's tab: the text the page already shows, in the language in force, then " - <panel name>". The
 * title is `absolute` and joined here, not through a template in the root layout: Next fills every %s of a template
 * with the page's title, so a name that held a %s would be rewritten.
 */
export async function pageTitle(pick: (m: Messages) => string, scope?: "account" | "public"): Promise<Metadata> {
  const page = pick(getMessages(await getRequestLocale(scope)));
  const { name } = await getBranding();
  return { title: { absolute: `${page} - ${name}` } };
}
