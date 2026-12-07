"use client";

import type { BackupTestResultDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { useMessages } from "@/i18n/provider";
import { backupProblemText } from "@/components/admin/backup-settings-lib";

/** The connection test of the saved S3 destination: its button and its result. The request is the page's. */
export function BackupConnectionTest({
  configured,
  busy,
  testing,
  result,
  error,
  onRun,
}: {
  configured: boolean;
  /** True while any request of the page runs. */
  busy: boolean;
  /** True while this test runs. */
  testing: boolean;
  result: BackupTestResultDto | null;
  error: string | null;
  onRun: () => void;
}) {
  const t = useMessages().admin.backups;

  const TestIcon = ACTION_ICON.check;

  return (
    <Panel
      title={t.testTitle}
      actions={
        configured ? (
          <Button type="button" variant="outline" disabled={busy} onClick={onRun}>
            <TestIcon aria-hidden />
            {testing ? t.testing : t.testButton}
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="text-body text-muted">{configured ? t.testHelp : t.testSaveFirst}</p>
        {configured && result && (
          <Alert variant={result.outcome === "ok" ? "default" : "destructive"} role={result.outcome === "ok" ? "status" : "alert"}>
            <AlertDescription>{result.outcome === "ok" ? t.outcome.ok : backupProblemText(t, result.problem)}</AlertDescription>
          </Alert>
        )}
        {configured && error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </div>
    </Panel>
  );
}
