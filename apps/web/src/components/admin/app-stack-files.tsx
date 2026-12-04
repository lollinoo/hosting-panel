"use client";

import { Suspense, useState } from "react";
import type { AppStackStatus } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { FilesPanel } from "@/components/customer/files-panel";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import type { FileErrorOverride } from "@/lib/file-browser";

/** The BFF base of one volume of one application: the file browser appends `/files...` to it. */
export function adminAppFilesBase(stackId: string, volumeKey: string): string {
  return `/api/admin/app-stacks/${stackId}/volumes/${volumeKey}`;
}

/**
 * The administrator's own words for the refusals the site's file browser words for a site's customer ("your site",
 * "contact your hosting provider", "ask your administrator"): the API answers most executor failures with
 * `DOCKER_ENGINE_UNAVAILABLE`. Every other refusal keeps `fileErrorText`'s sentence. A `PERMISSION_DENIED` is the files
 * helper's only with the reason `protected` (the only reason that maps to it): the API's own refusal of a session
 * that lost its rights carries none, and keeps the sentence that says "no permission".
 */
export const appFilesErrorText: FileErrorOverride = (m: Messages, { code, reason }) => {
  const errors = m.admin.appStack.files.errors;
  if (code === "PERMISSION_DENIED") return reason === "protected" ? errors.PERMISSION_DENIED : null;
  return code === "DOCKER_ENGINE_UNAVAILABLE" || code === "NOT_SUPPORTED" ? errors[code] : null;
};

/** Another volume starts at its root: the folder of the address belonged to the one before. */
export function forgetFolder(win: Window = window): void {
  win.history.replaceState(null, "", win.location.pathname);
}

/**
 * The files of one customer's application for the server administrator (ADR-0045): the site's file browser on one
 * volume at a time, without zip, unzip or SFTP. They open only while the application is stopped; in any other state
 * the section is one sentence and offers nothing. The API and the executor check this again on every call, so a
 * page that was loaded before the application started is refused there, in words (`fileErrorText`, and
 * `appFilesErrorText` where the site's words would speak to a customer).
 */
export function AdminAppStackFiles({
  stackId,
  status,
  volumes,
  csrfToken,
}: {
  stackId: string;
  status: AppStackStatus;
  /** The keys of the volumes that exist, as the page of the application lists them. */
  volumes: ReadonlyArray<{ key: string }>;
  csrfToken: string;
}) {
  const m = useMessages();
  const t = m.admin.appStack.files;
  const [chosen, setChosen] = useState(volumes[0]?.key ?? "");

  if (status !== "stopped") {
    return (
      <Alert role="status">
        <AlertDescription>{t.notStopped}</AlertDescription>
      </Alert>
    );
  }
  if (volumes.length === 0) {
    return <p className="text-sm text-muted-foreground">{t.noVolumes}</p>;
  }

  // A key that is no longer listed (the list changed under the page) falls back to the first one.
  const volume = volumes.some((v) => v.key === chosen) ? chosen : volumes[0]!.key;
  return (
    <div className="space-y-4">
      {volumes.length > 1 && (
        <div className="space-y-1">
          <Label htmlFor="app-files-volume">{t.volume}</Label>
          <select
            id="app-files-volume"
            value={volume}
            onChange={(e) => {
              forgetFolder();
              setChosen(e.target.value);
            }}
            className="flex h-9 rounded-md border border-input bg-transparent px-3 text-sm"
          >
            {volumes.map((v) => (
              <option key={v.key} value={v.key}>
                {v.key}
              </option>
            ))}
          </select>
        </div>
      )}
      <Suspense>
        <FilesPanel
          // A new volume is a new browser: nothing selected, nothing uploading, nothing kept of the one before.
          key={volume}
          apiBase={adminAppFilesBase(stackId, volume)}
          csrfToken={csrfToken}
          archives={false}
          rootLabel={format(t.volumeName, { volume })}
          notReadyText={t.gone}
          errorText={appFilesErrorText}
        />
      </Suspense>
    </div>
  );
}
