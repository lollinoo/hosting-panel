"use client";

import Link from "next/link";
import { createContext, useContext, type ComponentProps } from "react";

export const VisitPath = createContext<{ prefix: string } | null>(null);

export function useVisitPath() {
  return useContext(VisitPath)?.prefix ?? "";
}

/** Keep customer navigation in the same visit, including links opened in another tab. */
export default function CustomerLink({ href, ...props }: ComponentProps<typeof Link>) {
  const prefix = useVisitPath();
  return <Link {...props} href={prefix && typeof href === "string" && /^\/(apps|sites)(\/|\?|$)/.test(href) ? prefix + href : href} />;
}
