import type { Metadata } from "next";
import { getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";

/**
 * The title of a page's tab, from the text the page already shows, in the language in force. The root layout's template
 * adds " - <panel name>", so a page gives only its own words.
 */
export async function pageTitle(pick: (m: Messages) => string): Promise<Metadata> {
  return { title: pick(getMessages(await getRequestLocale())) };
}
