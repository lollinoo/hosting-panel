"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Clock } from "lucide-react";
import {
  TLS_INVENTORY_FILTERS,
  type AdminTlsInventoryItemDto,
  type SiteDomainDto,
  type TlsCertificateDto,
  type TlsInventoryFilter,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/states";
import { Toolbar } from "@/components/ui/toolbar";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { TlsImportDialog } from "@/components/customer/tls-import-dialog";
import { format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { expiryView, type ExpiryIcon } from "@/lib/tls-view";

export interface InventoryQuery {
  filter: TlsInventoryFilter;
  q: string;
}
export interface InventorySite {
  id: string;
  name: string;
  owner: string | null;
}

const PAGE = "/admin/certificates";
const SearchIcon = ACTION_ICON.search;
const ClearIcon = ACTION_ICON.clear;
const ImportIcon = ACTION_ICON.import;

/** Below `sm` a row keeps its name and its state; the site and the expiry join at `sm`, the rest at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

/** The state of a certificate as a pill: in use is ok, a failure is down, work under way is busy, the rest is idle. */
const STATE_TONE: Record<AdminTlsInventoryItemDto["status"], Tone> = {
  none: "idle",
  requested: "busy",
  pending: "busy",
  applying: "busy",
  active: "ok",
  inactive: "idle",
  failed: "down",
};
const ICONS = { ok: CheckCircle2, clock: Clock, alert: AlertTriangle } as const satisfies Record<ExpiryIcon, unknown>;

/** The inventory URL for a filter, search text and chosen site; defaults are left out. */
export function inventoryHref(query: InventoryQuery, siteId: string | null): string {
  const qs = new URLSearchParams();
  if (query.filter !== "all") qs.set("filter", query.filter);
  if (query.q) qs.set("q", query.q);
  if (siteId) qs.set("site", siteId);
  return qs.size > 0 ? `${PAGE}?${qs}` : PAGE;
}

const siteDomainsHref = (siteId: string) => `/admin/sites/${siteId}/domains`;

function Expiry({ notAfter, now }: { notAfter: string | null; now: Date }) {
  const t = useMessages().admin.certificates.inventory;
  const locale = useLocale();
  if (notAfter === null) return <span className="text-muted">{t.expiry.unknown}</span>;
  const v = expiryView(notAfter, now);
  const Icon = ICONS[v.icon];
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(notAfter));
  return (
    <Badge variant={v.variant} className="gap-1 whitespace-nowrap">
      <Icon aria-hidden className="h-3 w-3" />
      {format(t.expiry[v.textKey], { date, n: v.daysLeft })}
    </Badge>
  );
}

function RowDetails({ row, cert }: { row: AdminTlsInventoryItemDto; cert: TlsCertificateDto | undefined }) {
  const t = useMessages().admin.certificates.inventory;
  const locale = useLocale();
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
  const current = cert ? (cert.versions.find((v) => v.id === cert.activeVersionId) ?? cert.versions.at(-1)) : undefined;
  return (
    <details className="text-caption">
      <summary className="cursor-pointer text-muted">{t.details.summary}</summary>
      <dl className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-[max-content_1fr]">
        {current && (
          <>
            <dt className="font-medium">{t.details.names}</dt>
            <dd className="font-mono">{current.sanDns.join(", ")}</dd>
            <dt className="font-medium">{t.details.fingerprint}</dt>
            <dd className="break-all font-mono">{current.fingerprintSha256}</dd>
            <dt className="font-medium">{t.details.serial}</dt>
            <dd className="break-all font-mono">{current.serialNumber}</dd>
            <dt className="font-medium">{t.details.key}</dt>
            <dd className="font-mono">{`${current.keyType.toUpperCase()} ${current.keyBits}`}</dd>
          </>
        )}
        {cert && (
          <>
            <dt className="font-medium">{t.details.versions}</dt>
            <dd>
              <ul>
                {cert.versions.map((v) => (
                  <li key={v.id}>{format(t.details.versionLine, { status: t.state[v.status], from: day(v.notBefore), to: day(v.notAfter) })}</li>
                ))}
              </ul>
            </dd>
          </>
        )}
        <dt className="font-medium">{t.details.hosts}</dt>
        <dd>
          {row.hostnames.length === 0 ? (
            t.details.noHosts
          ) : (
            <ul className="font-mono">
              {row.hostnames.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
          )}
          {row.siteId ? (
            <Link href={siteDomainsHref(row.siteId)} className="mt-1 inline-block underline">
              {format(t.details.openSite, { site: row.siteName ?? "" })}
            </Link>
          ) : (
            <span className="text-muted">{t.details.noSite}</span>
          )}
        </dd>
      </dl>
    </details>
  );
}

/** The administrator's certificate inventory: one panel with its filter bar and table, and a dialog to import for one site. */
export function CertificateInventory({
  items,
  sites,
  siteId,
  domains,
  certificates,
  siteReadFailed = false,
  query,
  manualAvailable,
  csrfToken,
  now,
}: {
  items: AdminTlsInventoryItemDto[];
  sites: InventorySite[];
  /** The chosen site (from the URL), or null. */
  siteId: string | null;
  /** Domains of the chosen site, for the wizard's review step. */
  domains: SiteDomainDto[];
  /** Imported certificates of the chosen site: they add versions, fingerprint, serial and key to their rows. */
  certificates: TlsCertificateDto[];
  /** The read of the site list, or of the chosen site's domains or certificates, failed: the lists are not "none", and import is not offered. */
  siteReadFailed?: boolean;
  query: InventoryQuery;
  /** null = the account read failed, so it is not known whether import is available: the load alert says so. */
  manualAvailable: boolean | null;
  csrfToken: string;
  /** ISO time the page was rendered at, so server and browser agree on the expiry texts. */
  now: string;
}) {
  const m = useMessages();
  const t = m.admin.certificates.inventory;
  const router = useRouter();
  const [choosing, setChoosing] = React.useState(false);
  const [pick, setPick] = React.useState("");
  const [importing, setImporting] = React.useState(false);
  // The site a person chose in the dialog while the page loads it: the wizard opens once the page has it.
  const [awaiting, setAwaiting] = React.useState<string | null>(null);
  const at = new Date(now);
  const canImport = manualAvailable === true && siteId !== null && !siteReadFailed;
  const canChoose = manualAvailable === true && !siteReadFailed && sites.length > 0;
  const readFailed = siteReadFailed || manualAvailable === null;
  // The reason the import is off, as a line under the filter bar. A failed read has its alert instead.
  const importNote =
    manualAvailable === false ? t.importUnavailable : manualAvailable === true && !siteReadFailed && sites.length === 0 ? t.importNoSites : "";

  React.useEffect(() => {
    if (awaiting === null || awaiting !== siteId) return;
    setAwaiting(null);
    if (canImport) setImporting(true);
  }, [awaiting, siteId, canImport]);

  function openChooser() {
    setPick(siteId ?? "");
    setChoosing(true);
  }

  function choose(e: React.FormEvent) {
    e.preventDefault();
    if (!pick) return;
    setChoosing(false);
    if (pick === siteId) setImporting(true);
    else {
      setAwaiting(pick);
      router.push(inventoryHref(query, pick));
    }
  }

  return (
    <Panel
      title={t.title}
      description={format(t.total, { n: items.length })}
      actions={
        <Button type="button" disabled={!canChoose} onClick={openChooser}>
          <ImportIcon aria-hidden />
          {t.importTitle}
        </Button>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <form method="get" action={PAGE}>
          {siteId ? <input type="hidden" name="site" value={siteId} /> : null}
          <Toolbar>
            <NativeSelect
              name="filter"
              aria-label={t.filterLabel}
              value={query.filter}
              wrapperClassName="w-full sm:w-44"
              onChange={(e) => router.push(inventoryHref({ ...query, filter: e.target.value as TlsInventoryFilter }, siteId))}
            >
              {TLS_INVENTORY_FILTERS.map((f) => (
                <option key={f} value={f}>
                  {t.filters[f]}
                </option>
              ))}
            </NativeSelect>
            <Input name="q" type="search" defaultValue={query.q} maxLength={128} aria-label={t.searchLabel} placeholder={t.searchPlaceholder} className="w-full sm:w-auto sm:min-w-64 sm:flex-1" />
            <Button type="submit">
              <SearchIcon aria-hidden />
              {t.searchSubmit}
            </Button>
            <Button asChild variant="outline">
              <Link href={inventoryHref({ filter: query.filter, q: "" }, siteId)}>
                <ClearIcon aria-hidden />
                {t.searchClear}
              </Link>
            </Button>
          </Toolbar>
        </form>
        {importNote ? <p className="text-caption text-muted">{importNote}</p> : null}
        {readFailed && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{m.errors.generic}</AlertDescription>
          </Alert>
        )}
      </div>

      {items.length === 0 ? (
        <EmptyState title={t.empty} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.columns.name}</TableHead>
              <TableHead className={FROM_MD}>{t.columns.source}</TableHead>
              <TableHead className={FROM_SM}>{t.columns.site}</TableHead>
              <TableHead className={FROM_MD}>{t.columns.hostnames}</TableHead>
              <TableHead className={FROM_MD}>{t.columns.issuer}</TableHead>
              <TableHead className={FROM_MD}>{t.columns.wildcard}</TableHead>
              <TableHead className={FROM_SM}>{t.columns.expiry}</TableHead>
              <TableHead>{t.columns.state}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((row, i) => (
              <React.Fragment key={`${row.certificateId ?? row.source}:${row.siteId ?? ""}:${i}`}>
                <TableRow className="border-b-0">
                  <TableCell className="font-medium">{row.name ?? row.hostnames[0] ?? ""}</TableCell>
                  <TableCell className={FROM_MD}>{row.source === "manual" ? t.source.manual : t.source.acme}</TableCell>
                  <TableCell className={FROM_SM}>{row.siteName ?? ""}</TableCell>
                  <TableCell className={`${FROM_MD} break-words whitespace-normal font-mono text-caption`}>{row.hostnames.join(", ")}</TableCell>
                  <TableCell className={FROM_MD}>{row.issuer ?? ""}</TableCell>
                  <TableCell className={FROM_MD}>{row.wildcard ? t.wildcard.yes : t.wildcard.no}</TableCell>
                  <TableCell className={FROM_SM}>
                    <Expiry notAfter={row.notAfter} now={at} />
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={STATE_TONE[row.status]}>{t.state[row.status]}</StatusPill>
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell colSpan={8} className="pt-0">
                    <RowDetails row={row} cert={certificates.find((c) => c.id === row.certificateId)} />
                  </TableCell>
                </TableRow>
              </React.Fragment>
            ))}
          </TableBody>
        </Table>
      )}

      <Dialog open={choosing} onOpenChange={setChoosing}>
        <DialogContent>
          <form onSubmit={choose} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t.importTitle}</DialogTitle>
              <DialogDescription>{t.importHint}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="tls-site">{t.siteLabel}</Label>
              <NativeSelect id="tls-site" value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">{t.chooseSite}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.owner ? `${s.name} (${s.owner})` : s.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setChoosing(false)}>
                {m.common.cancel}
              </Button>
              <Button type="submit" disabled={!pick}>
                {t.importContinue}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {importing && siteId !== null && (
        <TlsImportDialog
          basePath={`/api/admin/sites/${siteId}`}
          csrfToken={csrfToken}
          domains={domains}
          onDone={() => router.refresh()}
          onClose={() => setImporting(false)}
        />
      )}
    </Panel>
  );
}
