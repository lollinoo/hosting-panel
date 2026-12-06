export const THEME_COOKIE = "hp_theme";
export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

// An exact match only. The result is always a member of THEME_CHOICES, never the input, so a cookie value
// cannot reach the markup.
export function resolveTheme(value: string | null | undefined): ThemeChoice {
  return THEME_CHOICES.find((choice) => choice === value) ?? "system";
}

// Same form as the locale cookie.
export function themeCookie(choice: ThemeChoice): string {
  return `${THEME_COOKIE}=${choice}; path=/; max-age=31536000; samesite=lax`;
}

export function applyTheme(
  choice: ThemeChoice,
  doc: { cookie: string; documentElement: { dataset: DOMStringMap } },
): void {
  doc.cookie = themeCookie(choice);
  doc.documentElement.dataset.theme = choice;
}
