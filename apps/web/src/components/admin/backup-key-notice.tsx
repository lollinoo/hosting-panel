"use client";

import { KeyRound } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Disclosure } from "@/components/ui/disclosure";
import { useMessages } from "@/i18n/provider";

/**
 * The one notice a backups page opens on: the key that encrypts every backup, with the file to copy in one sentence and
 * the rest of what it protects behind a disclosure. It is a warning the person reads once, so it is a note, not an alert.
 */
export function BackupKeyNotice() {
  const t = useMessages().admin.backups;
  return (
    <Alert variant="warning" role="note">
      <KeyRound aria-hidden="true" className="size-4" />
      <AlertDescription className="space-y-2">
        <p>{t.keyWarning}</p>
        <Disclosure summary={t.keyWarningMoreLabel}>
          <p>{t.keyWarningMore}</p>
        </Disclosure>
      </AlertDescription>
    </Alert>
  );
}
