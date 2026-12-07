"use client";

import type { BackupTestResultDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t.testTitle}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {!configured ? (
          <p className="text-sm text-muted-foreground">{t.testSaveFirst}</p>
        ) : (
          <>
              <p className="text-sm text-muted-foreground">{t.testHelp}</p>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={onRun}
              >
                {testing ? t.testing : t.testButton}
              </Button>
              {result && (
                <Alert
                  variant={result.outcome === "ok" ? "default" : "destructive"}
                  role={result.outcome === "ok" ? "status" : "alert"}
                >
                  <AlertDescription>
                    {result.outcome === "ok"
                      ? t.outcome.ok
                      : backupProblemText(t, result.problem)}
                  </AlertDescription>
                </Alert>
              )}
              {error && (
                <Alert variant="destructive" role="alert">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
