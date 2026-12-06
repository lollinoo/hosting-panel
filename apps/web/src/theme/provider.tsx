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
  // `from` is the server's value the choice was made against. When that value changes (another tab picked a
  // theme and this page refreshed) the server's value wins, until the next choice made here.
  const [state, setState] = useState({ choice: initial, from: initial });
  let current = state;
  if (state.from !== initial) {
    current = { choice: initial, from: initial };
    setState(current);
  }
  const theme = current.choice;
  const value = useMemo<ThemeValue>(
    () => ({
      theme,
      setTheme: (next) => {
        applyTheme(next, document);
        setState((s) => ({ ...s, choice: next }));
      },
    }),
    [theme],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useTheme = (): ThemeValue => useContext(Ctx);
