import { cookies } from "next/headers";
import { resolveTheme, THEME_COOKIE, type ThemeChoice } from "./theme";

// Server-only: kept apart from theme.ts so client components can import theme.ts.
export async function getRequestTheme(): Promise<ThemeChoice> {
  return resolveTheme((await cookies()).get(THEME_COOKIE)?.value);
}
