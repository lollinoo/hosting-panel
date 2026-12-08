import Link from "next/link";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerHosts } from "@/lib/server-api";
import { hostModeLabel, hostStatusView } from "@/lib/host-status";
import { pageTitle } from "@/lib/page-title";
import { cn } from "@/lib/utils";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Facts } from "@/components/ui/facts";
import { EmptyState } from "@/components/ui/states";
import { FOCUS_RING } from "@/components/ui/focus";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table";
import { Tag } from "@/components/ui/badge";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.hosts.title);

/** Below `sm` the table keeps the name and the status; the address and the mode join it at `sm`, the rest at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

export default async function AdminHostsPage() {
  const [m, hosts] = await Promise.all([getRequestLocale().then(getMessages), fetchServerHosts()]);
  const t = m.admin.hosts;
  // A failed read is not "no server": no count, no empty row, until the list is read.
  if (hosts === null) return <PageLoadError title={t.title} m={m} />;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />

      <Panel title={t.listTitle} description={t.listHint}>
        <Facts
          items={[
            { label: t.total, value: hosts.length, context: t.totalNote },
            { label: t.cpu, value: format(t.vcpu, { n: hosts.reduce((acc, h) => acc + h.totalCpuMilli, 0) / 1000 }), context: t.cpuNote },
            { label: t.mode, value: t.modeValue, context: t.modeNote },
          ]}
        />
        <div className="border-t">
          {hosts.length === 0 ? (
            <div className="p-4">
              <EmptyState title={t.empty} />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.colHost}</TableHead>
                  <TableHead className={FROM_SM}>{t.colIp}</TableHead>
                  <TableHead>{t.colStatus}</TableHead>
                  <TableHead className={FROM_SM}>{t.colMode}</TableHead>
                  <TableHead className={FROM_MD}>{t.colHardware}</TableHead>
                  <TableHead className={FROM_MD}>{t.colSecurity}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hosts.map((host) => {
                  const status = hostStatusView(t, host.status);
                  return (
                    <TableRow key={host.id}>
                      <TableCell>
                        <Link href={`/admin/hosts/${host.id}`} className={cn("font-medium text-foreground hover:underline", FOCUS_RING)}>
                          {host.name}
                        </Link>
                        <div className="font-mono text-caption text-muted">{host.hostname}</div>
                      </TableCell>
                      <TableCell className={cn("font-mono", FROM_SM)}>{host.ipv4Address}</TableCell>
                      <TableCell>
                        <StatusPill tone={status.tone}>{status.label}</StatusPill>
                      </TableCell>
                      <TableCell className={FROM_SM}>
                        <Tag>{hostModeLabel(t, host.hostingMode)}</Tag>
                      </TableCell>
                      <TableCell className={cn("text-muted", FROM_MD)}>
                        <div>{format(t.vcpu, { n: host.totalCpuMilli / 1000 })}</div>
                        <div>{format(t.ram, { n: (Number(host.totalMemoryBytes) / (1024 * 1024 * 1024)).toFixed(1) })}</div>
                      </TableCell>
                      <TableCell className={FROM_MD}>
                        <StatusPill tone={host.securityReviewed ? "ok" : "warn"}>{host.securityReviewed ? t.reviewed : t.pending}</StatusPill>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
      </Panel>
    </div>
  );
}
