"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { applyTheme, type ThemeChoice } from "./theme";

type ThemeValue = { theme: ThemeChoice; setTheme(next: ThemeChoice): void };

// Without a provider the choice is "system", and setTheme still writes the cookie and the attribute.
const Ctx = createContext<ThemeValue>({
  theme: "system",
  setTheme: (next) => applyTheme(next, document),
});

export function ThemeProvider({ theme: initial, children }: { theme: ThemeChoice; children: ReactNode }) {
  const [theme, setThemeState] = useState(initial);
  const value = useMemo<ThemeValue>(
    () => ({
      theme,
      setTheme: (next) => {
        applyTheme(next, document);
        setThemeState(next);
      },
    }),
    [theme],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useTheme = (): ThemeValue => useContext(Ctx);
