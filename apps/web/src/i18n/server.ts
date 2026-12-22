import { LOCALE_COOKIE, resolveLocale, type Locale } from "./index";

// Server-only: kept apart from index.ts so client components can import index.
export async function getRequestLocale(): Promise<Locale> {
  const [{ cookies }, { readAccount }] = await Promise.all([
    import("next/headers"),
    import("@/lib/server-api"),
  ]);
  const account = await readAccount();
  const locale = account?.response.ok && account.response.data?.data?.user?.locale;
  if (locale === "it" || locale === "en") return locale;
  return resolveLocale(account?.session ?? null, (await cookies()).get(LOCALE_COOKIE)?.value);
}
