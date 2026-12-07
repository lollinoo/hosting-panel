"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_BRANDING, type BrandingDto } from "@hosting-panel/contracts";

// The root layout reads the name and accent once and hands them down. Without a provider (a component rendered on
// its own) the panel's defaults apply, as the theme's context does.
const Ctx = createContext<BrandingDto>(DEFAULT_BRANDING);

export function BrandingProvider({ branding, children }: { branding: BrandingDto; children: ReactNode }) {
  return <Ctx.Provider value={branding}>{children}</Ctx.Provider>;
}

export const useBranding = (): BrandingDto => useContext(Ctx);
