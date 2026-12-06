"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { resolveTheme } from "@/theme/theme";
import { useTheme } from "@/theme/provider";

const ICONS = { system: Monitor, light: Sun, dark: Moon } as const;
const LABELS = { system: "themeSystem", light: "themeLight", dark: "themeDark" } as const;

/** System, light or dark: the choice is kept in a cookie and read by the server on the next page. */
export function ThemeMenu({ className }: { className?: string }) {
  const m = useMessages();
  const { theme, setTheme } = useTheme();
  const Icon = ICONS[theme];
  // "name: value", like the account button beside it.
  const label = `${m.common.theme}: ${m.common[LABELS[theme]]}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className={cn("h-8 w-8", className)} aria-label={label} title={label}>
          <Icon aria-hidden className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(resolveTheme(v))}>
          <DropdownMenuRadioItem value="system">{m.common.themeSystem}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">{m.common.themeLight}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">{m.common.themeDark}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
