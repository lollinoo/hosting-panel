"use client";

import * as React from "react";
import Link from "next/link";
import { Bell, UserCog } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { FOCUS_RING } from "@/components/ui/focus";
import { useMessages } from "@/i18n/provider";
import { initials } from "@/lib/initials";
import { cn } from "@/lib/utils";

/**
 * The person block of the sidebar footer and the menu it opens (DESIGN.md, "The shell"): the account, the notifications
 * of a customer, and sign out. The trigger is the avatar with the person's initials, the name and the role or customer,
 * and the names are cut with an ellipsis (the full text is the tooltip) so a long one never widens the sidebar.
 */
export function AccountMenu({
  name,
  email,
  role,
  csrfToken,
  notifications,
}: {
  name: string;
  email?: string;
  role: string | null;
  csrfToken: string;
  notifications: boolean;
}) {
  const m = useMessages();
  const [leaving, setLeaving] = React.useState(false);

  async function logout() {
    setLeaving(true);
    try {
      await fetch("/api/session/logout", { method: "POST", headers: { "X-CSRF-Token": csrfToken } });
    } finally {
      // Hard navigation: the root layout drops the account's language with the session.
      window.location.assign("/login");
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`${m.shell.accountMenu}: ${name}`}
          disabled={leaving}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 rounded-md p-1.5 text-left hover:bg-hover disabled:pointer-events-none disabled:opacity-50",
            FOCUS_RING,
          )}
        >
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-label text-accent">
            {initials(name)}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span title={name} className="truncate text-body font-medium">
              {name}
            </span>
            {role && (
              <span title={role} className="truncate text-caption text-muted-2">
                {role}
              </span>
            )}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-56">
        {email && (
          <DropdownMenuLabel title={email} className="truncate font-normal">
            {email}
          </DropdownMenuLabel>
        )}
        <DropdownMenuItem asChild>
          <Link href="/account">
            <UserCog aria-hidden className="h-4 w-4" />
            {m.shell.account}
          </Link>
        </DropdownMenuItem>
        {notifications && (
          <DropdownMenuItem asChild>
            <Link href="/account/notifications">
              <Bell aria-hidden className="h-4 w-4" />
              {m.shell.notifications}
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={logout}>
          <ACTION_ICON.leave aria-hidden className="h-4 w-4" />
          {m.common.logout}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
