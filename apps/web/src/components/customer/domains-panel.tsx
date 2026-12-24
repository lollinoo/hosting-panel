"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AdminSetDomainTlsRequest, SiteDomainDto, SiteDomainsDto, TlsCertificateDto } from "@hosting-panel/contracts";
import { SiteDomainsDtoSchema, suggestWwwPair, wwwPartner } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ManualDnsChallenge } from "@/components/admin/manual-dns-challenge";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorMessage, format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { TlsImportDialog } from "@/components/customer/tls-import-dialog";
import { refusalCode } from "@/lib/csrf-stale";
import { DOMAIN_TONE, domainErrorText, domainView, siteHeaderKey, type DomainLabel } from "@/lib/domain-view";
import { keyedSend } from "@/lib/keyed-send";
import { certificatesCovering, certificatesCoveringHosts, expiryText, tlsErrorText, usableVersion } from "@/lib/tls-view";

export { domainView };

const POLL_MS = 5000;
const POLL_LIMIT_MS = 10 * 60 * 1000;

/** The body of POST <domains>/<id>/tls. Never a challenge: the customer cannot pick one, the administrator has the select. */
export function tlsSwitchBody(mode: "acme"): AdminSetDomainTlsRequest;
export function tlsSwitchBody(mode: "manual", versionId: string, confirmHostname?: string): AdminSetDomainTlsRequest;
export function tlsSwitchBody(mode: "acme" | "manual", versionId?: string, confirmHostname?: string): AdminSetDomainTlsRequest {
  if (mode === "acme") return { mode };
  return confirmHostname ? { mode, versionId: versionId!, evictAcme: true, confirmHostname } : { mode, versionId: versionId! };
}

/** Administrator only: an address still on Let's Encrypt whose imported certificate was refused for the old automatic one in the way. */
export function evictionOffer(d: SiteDomainDto, certificates: TlsCertificateDto[]): { certificate: TlsCertificateDto; versionId: string } | null {
  if (d.tls.mode !== "acme") return null;
  for (const certificate of certificates) {
    const v = certificate.versions.find((x) => x.problem === "acme_eviction_required");
    if (v && certificate.coveredDomains.some((c) => c.domainId === d.id)) return { certificate, versionId: v.id };
  }
  return null;
}

/** One Idempotency-Key per (domain, body): kept for a retry after a 5xx or a lost reply, dropped after an answer. */
export function postTlsSwitch(keys: Record<string, string>, csrfToken: string, basePath: string, domainId: string, body: AdminSetDomainTlsRequest) {
  const action = `tls:${domainId}:${body.mode === "manual" ? body.versionId + ("evictAcme" in body ? ":evict" : "") : "acme"}`;
  return keyedSend(keys, csrfToken, action, "POST", `${basePath}/${domainId}/tls`, body);
}

/** Poll while the routes are pending, a name is being set up or secured, or a certificate change is applying. */
export function needsPoll(d: SiteDomainsDto, labels: readonly DomainLabel[]): boolean {
  return d.routesPending || d.domains.some((x) => x.tls.state === "applying") || labels.some((l) => l === "securing" || l === "settingUp");
}

type Pending =
  | { domain: SiteDomainDto; mode: "acme" }
  | { domain: SiteDomainDto; mode: "manual"; certificate: TlsCertificateDto; versionId: string; evict?: true };

export function DomainsPanel({
  basePath,
  csrfToken,
  initial,
  challenge,
  tls,
}: {
  basePath: string;
  csrfToken: string;
  initial: SiteDomainsDto;
  /** Admin only: lets the infrastructure admin pick how each certificate is obtained. */
  challenge?: { dnsAvailable: boolean };
  /** Imported certificates. Absent, or `manualAvailable` false: the panel is exactly as before. */
  tls?: { certificates: TlsCertificateDto[] | null; manualAvailable: boolean };
}) {
  const m = useMessages();
  const t = m.site.domains;
  const locale = useLocale();
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SiteDomainDto | null>(null);
  // The address whose certificate dialog is open (read from the list again on each render, so a poll updates it).
  const [certFor, setCertFor] = useState<string | null>(null);
  const [hostname, setHostname] = useState("");
  const [www, setWww] = useState<boolean | null>(null); // null = follow the suggestion
  const router = useRouter();
  // Each accepted change starts its own follow of POLL_LIMIT_MS: the counter is in the effect's dependencies, so the
  // timer is made again, whatever the page has been doing before (issue #327). `followStopped` is the limit being reached.
  const [followRun, setFollowRun] = useState(0);
  const [followStopped, setFollowStopped] = useState(false);
  // What the site's header (drawn by the layout from the list read at page load) shows of the list on this tab (issue #328).
  const headerKey = useRef(siteHeaderKey(initial.domains, new Date()));
  const manualOn = tls?.manualAvailable === true;
  const [certificates, setCertificates] = useState<TlsCertificateDto[]>(tls?.certificates ?? []);
  const [choosing, setChoosing] = useState<Set<string>>(new Set()); // rows whose "imported certificate" radio is picked but not confirmed
  const [pending, setPending] = useState<Pending | null>(null);
  const [typed, setTyped] = useState("");
  // The add the API refused because an imported certificate of the organisation would take the address over (`captures_host`).
  const [captured, setCaptured] = useState<{ hostname: string; includeWww: boolean } | null>(null);
  const [importing, setImporting] = useState<{ domain: SiteDomainDto; certificate?: TlsCertificateDto } | null>(null);
  const tlsKeys = useRef<Record<string, string>>({});
  const siteBase = basePath.replace(/\/domains$/, "");

  const primary = data.domains.find((d) => d.isPrimary) ?? data.domains[0];
  const now = new Date();
  const views = new Map(data.domains.map((d) => [d.id, domainView(d, primary!, now)]));
  const polling = needsPoll(data, [...views.values()].map((v) => v.label));

  useEffect(() => {
    if (!polling) return;
    const startedAt = Date.now();
    let live = true;
    const timer = setInterval(async () => {
      if (Date.now() - startedAt > POLL_LIMIT_MS) {
        clearInterval(timer);
        setFollowStopped(true);
        return;
      }
      try {
        const res = await fetch(basePath, { cache: "no-store" });
        const body = await res.json().catch(() => null);
        // An answer that lands after a newer follow started, or after the panel went, is an older list.
        if (!live) return;
        if (res.ok && body?.data) {
          setData(body.data);
          // The header only changes with the main address or its certificate label: that is when it is read again.
          const key = siteHeaderKey((body.data as SiteDomainsDto).domains, new Date());
          if (key !== headerKey.current) {
            headerKey.current = key;
            router.refresh();
          }
        }
        if (challenge && manualOn) await refreshCertificates();
      } catch {
        // the next tick tries again
      }
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [polling, basePath, followRun]);

  /** An accepted change: the list it answered with, a fresh follow, and the site's header read again. */
  const accepted = (next?: SiteDomainsDto | null) => {
    if (next) {
      setData(next);
      headerKey.current = siteHeaderKey(next.domains, new Date());
    }
    setFollowStopped(false);
    setFollowRun((n) => n + 1);
    router.refresh();
  };

  async function send(
    name: string,
    method: string,
    url: string,
    body?: unknown,
    errorText?: (code: string, details: { reason?: string }[]) => string | null,
    onRefused?: (code: string, details: { field?: string; reason?: string }[]) => void,
  ): Promise<boolean> {
    setBusy(name);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.data) {
        accepted(json.data);
        return true;
      }
      const details = json?.error?.details ?? [];
      const code = refusalCode(json?.error?.code, details[0]?.reason);
      setError(errorText?.(code, details) ?? tlsErrorText(m, code, details) ?? domainErrorText(t, code, details) ?? errorMessage(m, code));
      onRefused?.(code, details);
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(null);
    }
    return false;
  }

  // Moving the main address is only offered to a name with working HTTPS, or while no name has it yet.
  const onHttp = !data.domains.some((d) => d.certificate.status === "active");
  const when = (iso: string | null) =>
    iso ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "";
  const hintText = (d: SiteDomainDto) => {
    const key = views.get(d.id)!.hint;
    if (!key) return null;
    const time = when(d.certificate.retryAt ?? d.dns.nextCheckAt);
    const noTime = t.hintNoTime as Partial<Record<typeof key, string>>;
    const text = (!time && noTime[key]) || t.hint[key];
    return format(text, { host: d.hostname, ip: data.serverIpv4, seen: d.dns.observedA.join(", "), time });
  };
  const adminError = (code: string, details: { reason?: string }[]) =>
    code === "VALIDATION_ERROR" && details.some((x) => x.reason === "dns_provider_missing") ? m.admin.sites.challenge.noProvider : null;
  const refreshCertificates = async () => {
    try {
      const res = await fetch(`${siteBase}/tls-certificates`, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.data)) setCertificates(body.data);
    } catch {
      // the list is refreshed on the next change
    }
  };
  const confirmSwitch = async () => {
    const p = pending!;
    setBusy(`tls:${p.domain.id}`);
    setError(null);
    const body = p.mode === "manual" ? tlsSwitchBody("manual", p.versionId, p.evict ? typed.trim().toLowerCase() : undefined) : tlsSwitchBody("acme");
    const res = await postTlsSwitch(tlsKeys.current, csrfToken, basePath, p.domain.id, body);
    setBusy(null);
    setPending(null);
    if (!res.ok) {
      const details = res.reason ? [{ reason: res.reason }] : [];
      setError(tlsErrorText(m, res.code, details) ?? domainErrorText(t, res.code, details) ?? errorMessage(m, res.code));
      return;
    }
    setChoosing((c) => (c.delete(p.domain.id), new Set(c)));
    await takeDomains(res.data);
    void refreshCertificates();
  };
  // The domains an accepted change answered with; when the answer is not the expected shape, the list is read again.
  const takeDomains = async (answer: unknown) => {
    const parsed = SiteDomainsDtoSchema.safeParse((answer as { data?: unknown } | null)?.data);
    if (parsed.success) return accepted(parsed.data);
    const again = await fetch(basePath, { cache: "no-store" }).catch(() => null);
    const json = await again?.json().catch(() => null);
    accepted(again?.ok && json?.data ? json.data : null);
  };
  const suggested = suggestWwwPair(hostname.trim().toLowerCase());
  const includeWww = www ?? suggested;
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
  // The way out of that refusal (issue #280): the certificates that cover the refused address, and its www partner when
  // that was asked for. Only while the form still holds the address that was refused.
  const offers =
    manualOn && captured && captured.hostname === hostname.trim().toLowerCase() && captured.includeWww === includeWww
      ? certificatesCoveringHosts(certificates, [captured.hostname, ...(captured.includeWww ? [wwwPartner(captured.hostname)] : [])].filter((h): h is string => h !== null), Date.now())
      : [];
  // The same add with the version of the chosen certificate. One Idempotency-Key per address, www choice and version.
  const addWithCertificate = async (versionId: string) => {
    const { hostname: host, includeWww: withWww } = captured!;
    setBusy("add");
    setError(null);
    const res = await keyedSend(tlsKeys.current, csrfToken, `add:${host}:${withWww}:${versionId}`, "POST", basePath, {
      hostname: host,
      includeWww: withWww,
      tlsVersionId: versionId,
    });
    setBusy(null);
    if (!res.ok) {
      const details = res.reason || res.field ? [{ field: res.field, reason: res.reason }] : [];
      setError(tlsErrorText(m, res.code, details) ?? domainErrorText(t, res.code, details) ?? errorMessage(m, res.code));
      return;
    }
    setCaptured(null);
    setHostname("");
    setWww(null);
    await takeDomains(res.data);
    void refreshCertificates();
  };

  function pickCertificate(domain: SiteDomainDto, certificate: TlsCertificateDto) {
    const version = usableVersion(certificate);
    if (version && certificate.id !== domain.tls.certificateId) {
      setCertFor(null);
      setPending({ domain, mode: "manual", certificate, versionId: version.id });
    }
  }

  /** What the certificate dialog of one address holds: how it is secured, the progress of a change and the way out of a refusal. */
  const notes = (d: SiteDomainDto, offer: ReturnType<typeof evictionOffer>) => (
    <div className="space-y-3">
            {offer && (
              <Alert variant="warning" role="alert">
                <AlertDescription className="space-y-2">
                  <p>{format(m.admin.sites.tlsEvict.offer, { host: d.hostname, name: offer.certificate.name })}</p>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => {
                      setTyped("");
                      setCertFor(null);
                      setPending({ domain: d, mode: "manual", certificate: offer.certificate, versionId: offer.versionId, evict: true });
                    }}
                  >
                    {m.admin.sites.tlsEvict.open}
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {manualOn && (
              <TlsSource
                d={d}
                certificates={certificates}
                choosing={choosing.has(d.id)}
                disabled={busy !== null}
                when={now}
                onAcme={() => {
                  if (d.tls.mode === "manual") {
                    setCertFor(null);
                    setPending({ domain: d, mode: "acme" });
                  }
                  else setChoosing((c) => (c.delete(d.id), new Set(c)));
                }}
                onManual={() => setChoosing((c) => new Set(c).add(d.id))}
                onPick={(c) => pickCertificate(d, c)}
                onImport={(c) => {
                  setCertFor(null);
                  setImporting({ domain: d, certificate: c });
                }}
              />
            )}
            {manualOn && d.tls.mode === "manual" ? null : challenge ? (
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={`challenge-${d.id}`}>{m.admin.sites.challenge.label}</Label>
                <NativeSelect
                  id={`challenge-${d.id}`}
                  wrapperClassName="w-56"
                  value={d.challenge}
                  disabled={busy !== null}
                  onChange={(e) => send(`challenge:${d.id}`, "PATCH", `${basePath}/${d.id}`, { challenge: e.target.value }, adminError)}
                >
                  <option value="http-01">{m.admin.sites.challenge["http-01"]}</option>
                  <option value="dns-01" disabled={!challenge.dnsAvailable && d.challenge !== "dns-01"}>
                    {m.admin.sites.challenge["dns-01"]}
                  </option>
                </NativeSelect>
              </div>
            ) : (
              <p className="text-caption">{t.challenge[d.challenge]}</p>
            )}
            {challenge && manualOn && (
              <ManualDnsChallenge
                key={d.id}
                url={`${basePath}/${d.id}/manual-dns`}
                csrfToken={csrfToken}
                disabled={busy !== null || d.tls.state === "applying"}
                routed={d.routed}
                onStored={(cert) => setCertificates((list) => [...list.filter((c) => c.id !== cert.id), cert])}
                onApply={(cert) => pickCertificate(d, cert)}
              />
            )}
    </div>
  );

  /** The lines under an address that say what is going on with its certificate: they are not controls. */
  const progress = (d: SiteDomainDto) =>
    manualOn && d.tls.state === "applying" ? (
      <p role="status" className="text-caption text-muted">
        {t.tls.applying}
      </p>
    ) : manualOn && d.tls.state === "failed" ? (
      <p role="alert" className="text-caption text-down">
        {t.tls.failed} {d.tls.problem && Object.hasOwn(t.tls.problem, d.tls.problem) ? (t.tls.problem as Record<string, string>)[d.tls.problem] : t.tls.problem.other}
      </p>
    ) : null;

  const External = ACTION_ICON.external;
  const dialogOpen = certFor !== null || pending !== null;
  const dialogError = error && (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
  return (
    <div className="space-y-6">
      {/* While a dialog is open the refusal is shown inside it, where the person is looking, and not twice. */}
      {error && !dialogOpen && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {followStopped && polling && (
        <Alert role="status">
          <AlertDescription>{t.followSlow}</AlertDescription>
        </Alert>
      )}

      {data.routesPending && (
        <Alert role="status">
          <AlertDescription>{t.pending}</AlertDescription>
        </Alert>
      )}

      {challenge && !challenge.dnsAvailable && (
        <Alert role="note">
          <AlertDescription>{m.admin.sites.challenge.noProvider}</AlertDescription>
        </Alert>
      )}

      <Panel title={t.title}>
        <div className="space-y-3 border-b px-5 py-4">
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const body = { hostname: hostname.trim().toLowerCase(), includeWww };
              setCaptured(null);
              const refused = (code: string, details: { reason?: string }[]) => {
                if (code === "CERTIFICATE_IN_USE" && details.some((x) => x.reason === "captures_host")) setCaptured(body);
              };
              if (await send("add", "POST", basePath, body, undefined, refused)) {
                setHostname("");
                setWww(null);
              }
            }}
          >
            <FieldRow>
              <FieldRowField label={t.hostname} htmlFor="domain-hostname" help={t.hostnameHint}>
                <Input id="domain-hostname" value={hostname} onChange={(e) => setHostname(e.target.value)} autoComplete="off" required />
              </FieldRowField>
              <FieldRowActions>
                <Button type="submit" disabled={busy !== null}>
                  {busy === "add" ? t.adding : t.add}
                </Button>
              </FieldRowActions>
            </FieldRow>
            <label className="flex items-center gap-2 text-body">
              <input type="checkbox" checked={includeWww} onChange={(e) => setWww(e.target.checked)} />
              {t.alsoWww}
            </label>
          </form>
          {offers.length > 0 && (
            <div className="space-y-2">
              <p className="text-body">{t.tls.addCovered}</p>
              <div className="flex flex-wrap gap-2">
                {offers.map(({ certificate, version }) => (
                  <Button key={certificate.id} type="button" variant="outline" disabled={busy !== null} onClick={() => addWithCertificate(version.id)}>
                    {format(t.tls.addWith, { name: certificate.name, date: day(version.notAfter) })}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.hostname}</TableHead>
              <TableHead>{t.colState}</TableHead>
              <TableHead className="hidden sm:table-cell">{t.colUse}</TableHead>
              <TableHead className="w-12 text-right">
                <span className="sr-only">{t.actions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.domains.map((d) => {
              const v = views.get(d.id)!;
              const hint = hintText(d);
              const canMakeMain = !d.isPrimary && (v.label === "secure" || onHttp);
              return (
                <TableRow key={d.id}>
                    <TableCell className="font-medium">
                      <a
                        href={`${v.label === "secure" ? "https" : "http"}://${d.hostname}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 hover:underline"
                      >
                        {d.hostname}
                        <External aria-hidden className="size-3.5 text-muted-2" />
                        <span className="sr-only"> {m.site.opensNewTab}</span>
                      </a>
                      {hint && <p className="mt-0.5 text-caption font-normal text-muted">{hint}</p>}
                      {progress(d)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={DOMAIN_TONE[v.tone]}>{t.state[v.label]}</Badge>
                    </TableCell>
                    <TableCell className="hidden text-muted sm:table-cell">
                      {d.isPrimary ? <Tag>{t.mainAddress}</Tag> : format(t.redirectsTo, { host: primary!.hostname })}
                    </TableCell>
                    <TableCell className="w-12 text-right">
                      <RowActions label={format(t.actionsFor, { host: d.hostname })}>
                        {canMakeMain && (
                          <RowActionsItem icon={ACTION_ICON.apply} disabled={busy !== null} onSelect={() => send(`primary:${d.id}`, "POST", `${basePath}/${d.id}/primary`)}>
                            {t.makeMain}
                          </RowActionsItem>
                        )}
                        {/* Only where the dialog holds a control: with just the read-only sentence the row's badge and progress already say it. */}
                        {(manualOn || challenge) && (
                          <RowActionsItem icon={ACTION_ICON.certificate} disabled={busy !== null} onSelect={() => {
                              // An older refusal (a check, a change of main address) is not this dialog's own.
                              setError(null);
                              setCertFor(d.id);
                            }}>
                            {t.certificateItem}
                          </RowActionsItem>
                        )}
                        <RowActionsItem icon={ACTION_ICON.refresh} disabled={busy !== null} onSelect={() => send(`check:${d.id}`, "POST", `${basePath}/${d.id}/check`)}>
                          {busy === `check:${d.id}` ? t.checking : t.checkNow}
                        </RowActionsItem>
                        {!d.isPrimary && <RowActionsSeparator />}
                        {!d.isPrimary && (
                          <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" disabled={busy !== null} onSelect={() => setRemoving(d)}>
                            {t.remove}
                          </RowActionsItem>
                        )}
                      </RowActions>
                    </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Panel>

      <Panel title={t.recordsTitle} description={t.recordsIntro}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.type}</TableHead>
              <TableHead>{t.name}</TableHead>
              <TableHead>{t.value}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.domains.map((d) => (
              <TableRow key={d.id}>
                <TableCell>A</TableCell>
                <TableCell className="font-mono">{d.hostname}</TableCell>
                <TableCell>
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{data.serverIpv4}</span>
                    <CopyValue value={data.serverIpv4} label={format(t.valueFor, { host: d.hostname })} />
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Panel>

      <Alert role="note">
        <AlertDescription>
          {data.mail.configured && data.mail.fromAddress
            ? format(t.mail.configured, { from: data.mail.fromAddress })
            : t.mail.notConfigured}
        </AlertDescription>
      </Alert>

      <Dialog open={certFor !== null} onOpenChange={(o) => !o && setCertFor(null)}>
        <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto" onCloseAutoFocus={returnFocusToRowActions}>
          {(() => {
            const d = data.domains.find((x) => x.id === certFor);
            if (!d) return null;
            return (
              <>
                <DialogHeader>
                  <DialogTitle>{format(t.certificateTitle, { host: d.hostname })}</DialogTitle>
                  <DialogDescription>{t.certificateIntro}</DialogDescription>
                </DialogHeader>
                {dialogError}
                {notes(d, challenge && manualOn ? evictionOffer(d, certificates) : null)}
                <div className="flex justify-end">
                  <Button type="button" variant="outline" onClick={() => setCertFor(null)}>
                    {t.close}
                  </Button>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      <Dialog open={pending !== null} onOpenChange={(o) => !o && busy === null && setPending(null)}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{format(pending?.mode === "manual" && pending.evict ? m.admin.sites.tlsEvict.title : t.tls.confirmTitle, { host: pending?.domain.hostname ?? "" })}</DialogTitle>
            <DialogDescription>
              {pending?.mode === "manual" && pending.evict
                ? format(m.admin.sites.tlsEvict.body, { host: pending.domain.hostname, name: pending.certificate.name })
                : pending?.mode === "manual"
                ? format(t.tls.confirmBodyManual, { host: pending.domain.hostname, name: pending.certificate.name })
                : format(t.tls.confirmBodyAcme, { host: pending?.domain.hostname ?? "" })}
            </DialogDescription>
          </DialogHeader>
          {pending !== null && dialogError}
          {pending?.mode === "manual" && pending.evict && (
            <div className="space-y-1.5">
              <Label htmlFor="tls-evict-confirm">{format(m.admin.sites.tlsEvict.type, { host: pending.domain.hostname })}</Label>
              <Input id="tls-evict-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setPending(null)}>
              {t.tls.cancel}
            </Button>
            <Button
              type="button"
              disabled={busy !== null || (pending?.mode === "manual" && pending.evict === true && typed.trim().toLowerCase() !== pending.domain.hostname.toLowerCase())}
              onClick={confirmSwitch}
            >
              {busy?.startsWith("tls:") ? t.tls.confirming : t.tls.confirm}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {importing && (
        <TlsImportDialog
          basePath={siteBase}
          csrfToken={csrfToken}
          certificateId={importing.certificate?.id}
          certificateName={importing.certificate?.name}
          initialDomainId={importing.domain.id}
          domains={data.domains}
          onDone={(next) => {
            accepted(next);
            void refreshCertificates();
          }}
          onClose={() => setImporting(null)}
          onCloseAutoFocus={returnFocusToRowActions}
        />
      )}

      <Dialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{format(t.removeTitle, { host: removing?.hostname ?? "" })}</DialogTitle>
            <DialogDescription>{format(t.removeConfirm, { host: removing?.hostname ?? "" })}</DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setRemoving(null)}>
              {t.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy !== null}
              onClick={async () => {
                const d = removing!;
                await send(`remove:${d.id}`, "DELETE", `${basePath}/${d.id}`);
                setRemoving(null);
              }}
            >
              {busy?.startsWith("remove:") ? t.removing : t.remove}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The source choice of one address: Let's Encrypt or an imported certificate, with the certificate select. */
function TlsSource({
  d,
  certificates,
  choosing,
  disabled,
  when,
  onAcme,
  onManual,
  onPick,
  onImport,
}: {
  d: SiteDomainDto;
  certificates: TlsCertificateDto[];
  choosing: boolean;
  disabled: boolean;
  when: Date;
  onAcme: () => void;
  onManual: () => void;
  onPick: (c: TlsCertificateDto) => void;
  onImport: (c?: TlsCertificateDto) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const t = m.site.domains.tls;
  const isManual = d.tls.mode === "manual";
  const manualChecked = isManual || choosing;
  const covering = certificatesCovering(certificates, d.id).filter((c) => c.versions.some((v) => v.id === c.activeVersionId || v.status === "pending"));
  const current = certificates.find((c) => c.id === d.tls.certificateId);
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-label font-medium text-text-2">{t.sourceLegend}</legend>
      <div className="flex flex-wrap gap-4 text-body">
        <label className="flex items-center gap-2" htmlFor={`tls-mode-${d.id}-acme`}>
          <input type="radio" id={`tls-mode-${d.id}-acme`} name={`tls-mode-${d.id}`} checked={!manualChecked} onChange={onAcme} />
          {t.acme}
        </label>
        <label className="flex items-center gap-2" htmlFor={`tls-mode-${d.id}-manual`}>
          <input type="radio" id={`tls-mode-${d.id}-manual`} name={`tls-mode-${d.id}`} checked={manualChecked} onChange={onManual} />
          {t.manual}
        </label>
      </div>
      {manualChecked && (
        <div className="space-y-2">
          {covering.length === 0 ? (
            <p className="text-caption">{t.noCovering}</p>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor={`tls-cert-${d.id}`}>{format(t.selectCertificate, { host: d.hostname })}</Label>
              <NativeSelect
                id={`tls-cert-${d.id}`}
                wrapperClassName="w-72 max-w-full"
                value={covering.some((c) => c.id === d.tls.certificateId) ? d.tls.certificateId! : ""}
                onChange={(e) => {
                  const c = covering.find((x) => x.id === e.target.value);
                  if (c) onPick(c);
                }}
              >
                <option value="" disabled>
                  {format(t.selectCertificate, { host: d.hostname })}
                </option>
                {covering.map((c) => {
                  const v = c.versions.find((x) => x.id === c.activeVersionId) ?? c.versions.find((x) => x.status === "pending")!;
                  return (
                    <option key={c.id} value={c.id}>
                      {format(t.option, { name: c.name, date: day(v.notAfter) })}
                    </option>
                  );
                })}
              </NativeSelect>
            </div>
          )}
          {current && isManual && (
            <p className="text-caption">
              {current.name} · {expiryText(m, current.versions.find((v) => v.id === d.tls.versionId)?.notAfter ?? current.versions.at(-1)!.notAfter, when, locale)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => onImport()}>
              <ACTION_ICON.import aria-hidden />
              {t.importNew}
            </Button>
            {isManual && current && (
              <Button type="button" variant="outline" onClick={() => onImport(current)}>
                <ACTION_ICON.import aria-hidden />
                {t.replace}
              </Button>
            )}
          </div>
        </div>
      )}
    </fieldset>
  );
}
