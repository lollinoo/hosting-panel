"use client";

import Link from "@/components/customer/visit-path";
import { useParams } from "next/navigation";
import { Building2, Check, ChevronsUpDown } from "lucide-react";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { PLATFORM_OPS_ORG_ID, type SupportAccessDto } from "@hosting-panel/contracts";
import { appHref, type AppLink } from "@/components/app-stacks/app-stack-view";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FOCUS_RING } from "@/components/ui/focus";
import { useBranding } from "@/branding/provider";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { brandMark, initials } from "@/lib/initials";
import { cn } from "@/lib/utils";
import { useLeaveVisit } from "./support-banner";

/** How many applications the person has, in words: "No applications", "1 application", "3 applications". */
export function switcherCount(m: Messages, n: number): string {
  const t = m.shell.switcher;
  return n === 0 ? t.countNone : n === 1 ? t.countOne : format(t.countMany, { count: n });
}

/**
 * The items of the menu that lists the applications: the label ("Applications" in a support visit, "Your applications"
 * otherwise), each application with its kind and a mark on the one the person is in, then "New application". With no
 * application there is only the last. It goes inside a `DropdownMenuContent`.
 */
export function AppMenuItems({ apps, current, visit = false }: { apps: readonly AppLink[]; current: AppLink | undefined; visit?: boolean }) {
  const m = useMessages();
  return (
    <>
      {apps.length > 0 ? (
        <>
          <DropdownMenuLabel>{visit ? m.apps.nav : m.shell.yourSites}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {apps.map((a) => (
            <DropdownMenuItem key={`${a.kind}:${a.id}`} asChild>
              <Link href={appHref(a.kind, a.id)} aria-current={a === current ? "page" : undefined}>
                <span title={a.name} className="flex-1 truncate">
                  {a.name}
                </span>
                {a.label && <span className="text-caption text-muted-2">{a.label}</span>}
                {a === current && <Check aria-hidden className="size-4" />}
              </Link>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
        </>
      ) : null}
      <DropdownMenuItem asChild>
        <Link href="/apps/new">
          <ACTION_ICON.add aria-hidden />
          {m.shell.newSite}
        </Link>
      </DropdownMenuItem>
    </>
  );
}

/**
 * The block at the top of the customer's sidebar (DESIGN.md, "The shell"): the customer's mark, name and how many applications
 * they have, as the button of a menu of those applications. It always shows, so a customer with none still finds "New
 * application". During a support visit it names the visited customer, and the menu ends with the way back to the administration.
 */
export function CustomerSwitcher({
  customerName,
  canSwitch = false,
  apps,
  support,
  csrfToken,
}: {
  customerName: string | null;
  canSwitch?: boolean;
  apps: readonly AppLink[];
  support: SupportAccessDto | null;
  csrfToken: string;
}) {
  const m = useMessages();
  const t = m.shell.switcher;
  const branding = useBranding();
  const { siteId, stackId } = useParams<{ siteId?: string; stackId?: string }>();
  const { busy, error, leave } = useLeaveVisit(csrfToken);
  const current = apps.find((a) => a.id === (a.kind === "site" ? siteId : stackId));
  // The visited customer is named from the visit itself, never from the membership of the person who is visiting.
  const unassigned = support?.organizationId === PLATFORM_OPS_ORG_ID;
  const name = support ? (unassigned ? t.unassigned : support.organizationName) : customerName || branding.name;
  // The panel's own name is drawn as the panel's mark (the sidebar and the sign-in pages show the same letters); a
  // customer's name, or a visited one, is a person-sized name and keeps its first and last word.
  const mark = support || customerName ? initials(name) : brandMark(name);

  return (
    <div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${m.shell.switchSite}: ${name}`}
            className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-md p-1.5 text-left hover:bg-hover", FOCUS_RING)}
          >
            <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent text-label font-semibold">
              {mark}
            </span>
            <span className="block min-w-0 flex-1">
              <span title={name} className="block truncate text-body font-semibold">
                {name}
              </span>
              <span className="block truncate text-caption text-muted-2">{switcherCount(m, apps.length)}</span>
            </span>
            <ChevronsUpDown aria-hidden className="size-4 shrink-0 text-muted-2" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {canSwitch && (
            <>
              <DropdownMenuItem asChild>
                <Link href="/organizations"><Building2 aria-hidden />{t.switchOrganization}</Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <AppMenuItems apps={apps} current={current} visit={support !== null} />
          {support ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={leave} disabled={busy}>
                <ACTION_ICON.leave aria-hidden className="size-4" />
                {t.endVisit}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {error ? <p role="alert" className="px-1.5 pt-1 text-caption text-destructive">{error}</p> : null}
    </div>
  );
}
