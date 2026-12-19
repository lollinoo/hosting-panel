"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_BRANDING, normalizePublicBranding, type BrandingDto } from "@hosting-panel/contracts";

// The root layout reads the public branding once and hands it down. Without a provider (a component rendered on
// its own) the panel's defaults apply, as the theme's context does.
const Ctx = createContext<BrandingDto>(DEFAULT_BRANDING);

export function BrandingProvider({
  branding,
  children,
}: {
  branding: Partial<BrandingDto> & Pick<BrandingDto, "name" | "accent">;
  children: ReactNode;
}) {
  return <Ctx.Provider value={normalizePublicBranding(branding)}>{children}</Ctx.Provider>;
}

export const useBranding = (): BrandingDto => useContext(Ctx);
