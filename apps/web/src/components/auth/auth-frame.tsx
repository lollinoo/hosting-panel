"use client";

import type { ReactNode } from "react";
import { useBranding } from "@/branding/provider";
import { brandMark } from "@/lib/initials";

/** The panel's mark and name, as they stand at the top of a sidebar, centred above a sign-in card. */
export function SignInHeader() {
  const { name } = useBranding();
  return (
    <div className="flex w-full max-w-sm min-w-0 items-center justify-center gap-2.5">
      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent text-label font-semibold">
        {brandMark(name)}
      </span>
      <p title={name} className="min-w-0 truncate text-body font-semibold">
        {name}
      </p>
    </div>
  );
}

/** The ground of the pages a person sees before they reach the panel: the header, then the card. */
export function AuthFrame({ children }: { children?: ReactNode }) {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-6 bg-surface-2/30 px-6 py-12">
      <SignInHeader />
      {children}
    </main>
  );
}
