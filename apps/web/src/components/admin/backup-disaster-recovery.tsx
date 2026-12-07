import type { ReactNode } from "react";
import type { AdminBackupTargetDto } from "@hosting-panel/contracts";
import { Panel } from "@/components/ui/panel";
import { format, type Messages } from "@/i18n";

const BACKUP_KEY_PATH = "/etc/hosting-panel/backup.key";

/** `--prefix` with nothing after it is dropped: a destination without a path takes no such flag. */
const withoutEmptyPrefix = (command: string) => command.replace(/\s+--prefix\s*$/, "");

function Command({ children }: { children: string }) {
  return <pre className="overflow-x-auto rounded-md bg-surface-2 px-3 py-2 font-mono text-body">{children}</pre>;
}

/** One step of the recovery: a small title, and what to read or run under it. */
function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 px-5 py-4">
      <h3 className="text-body font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** The Lost-server tab: text only, with the real destination details filled into each command. One panel, one step each. */
export function BackupDisasterRecovery({ m, targets }: { m: Messages; targets: AdminBackupTargetDto[] }) {
  const t = m.admin.backups.recovery;
  const live = targets.filter((x) => !x.archivedAt);
  const s3 = live.filter((x) => x.kind === "s3" && x.s3);
  const local = live.filter((x) => x.kind === "local");
  return (
    <Panel title={t.title} description={t.intro}>
      <div className="divide-y divide-border-soft">
        <p className="px-5 py-4 text-body text-muted">{t.introMore}</p>
        <Step title={t.key.title}>
          <p className="text-body">{format(t.key.body, { backupKeyPath: BACKUP_KEY_PATH })}</p>
        </Step>
        {s3.length === 0 ? (
          <p className="px-5 py-4 text-body text-muted">{t.s3.empty}</p>
        ) : (
          s3.map((x) => (
            <Step key={x.id} title={format(t.s3.title, { targetId: x.id })}>
              <p className="text-body">{t.s3.body}</p>
              <Command>
                {withoutEmptyPrefix(
                  format(t.s3.command, {
                    endpoint: x.s3!.endpoint,
                    region: x.s3!.region,
                    bucket: x.s3!.bucket,
                    prefix: x.s3!.prefix,
                  }),
                )}
              </Command>
              {x.s3!.prefix === "" && <p className="text-body">{t.s3.noPrefix}</p>}
            </Step>
          ))
        )}
        {local.length === 0 ? (
          <p className="px-5 py-4 text-body text-muted">{t.local.empty}</p>
        ) : (
          local.map((x) => (
            <Step key={x.id} title={format(t.local.title, { targetId: x.id })}>
              <p className="text-body">{t.local.body}</p>
              <Command>{format(t.local.command, { root: x.local?.root ?? "<root>", targetId: x.id })}</Command>
              <p className="text-body">{t.local.exits}</p>
              <p className="text-body">{t.local.lostDisk}</p>
            </Step>
          ))
        )}
      </div>
    </Panel>
  );
}
