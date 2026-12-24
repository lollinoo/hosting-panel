"use client";

import { useEffect, useRef, useState } from "react";
import {
  CloudAppSchema, CloudApprovalSchema, CloudConnectSchema, CloudProviderSchema, type CloudConnect,
} from "@hosting-panel/contracts";
import { CopyValue } from "@/components/app-stacks/copy-value";
import { StepList } from "@/components/app-stacks/wizard-steps";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { CSRF_STALE_CODE } from "@/lib/csrf-stale";
import { keyedSend } from "@/lib/keyed-send";

type Provider = CloudConnect["provider"];
export const providers = { drive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", webdav: "WebDAV", sftp: "SFTP" };
const consoles = {
  drive: "https://console.cloud.google.com/auth/clients",
  onedrive: "https://entra.microsoft.com/",
  dropbox: "https://www.dropbox.com/developers/apps",
};
const consentHosts = { drive: "accounts.google.com", onedrive: "login.microsoftonline.com", dropbox: "www.dropbox.com" };
type Apps = { providers: string[]; redirectUri: string | null };
type Step = "provider" | "destination" | "register" | "private" | "access" | "done";
type Props = {
  csrfToken: string;
  orgId?: string;
  target?: { id: string; name: string; provider?: Provider };
  onCancel: () => void;
};

export function CloudWizard({ csrfToken, orgId, target, onCancel }: Props) {
  const m = useMessages();
  const t = m.cloud;
  const [provider, setProvider] = useState<Provider | undefined>(target?.provider);
  const [step, setStep] = useState<Step>(provider ? "destination" : "provider");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [apps, setApps] = useState<Apps | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const oauth = provider && provider !== "webdav" && provider !== "sftp" ? provider : null;
  const name = provider ? providers[provider] : "";
  const registered = oauth && apps?.providers.includes(oauth);
  const registering = oauth && !orgId && (!registered || step === "register");
  const central = apps?.redirectUri?.startsWith("https://") ? URL.parse(apps.redirectUri) : null;
  const elsewhere = central && central.origin !== window.location.origin;
  const blocked = oauth && (!central || elsewhere || (!registered && orgId));
  const title = step === "provider" ? t.choose : step === "done" ? t.connected :
    step === "private" ? t.manage : step === "register" ? t.rotate :
    registering && !blocked ? format(t.register, { provider: name }) :
    target ? format(t.reconnectTitle, { name: target.name }) : format(t.setup, { provider: name });

  useEffect(() => { heading.current?.focus(); }, [step, title]);

  useEffect(() => {
    if (!oauth || apps !== undefined) return;
    let active = true;
    void fetch("/api/cloud-backups/apps", { cache: "no-store" })
      .then(async (res) => res.ok ? (await res.json()).data : null)
      .then((data: Apps | null) => { if (active) setApps(Array.isArray(data?.providers) ? data : null); })
      .catch(() => { if (active) setApps(null); });
    return () => { active = false; };
  }, [oauth, apps]);

  function go(next: Step, message = "") {
    setError("");
    setNotice(message);
    setStep(next);
  }

  async function submit(form: HTMLFormElement, intent?: string) {
    if (busy || !provider || blocked || !form.reportValidity()) return;
    const fields = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const approval = step === "private";
    const action = registering ? "apps" : approval ? "approvals" : "connect";
    const values: Record<string, unknown> = {
      provider, ...(step === "access" && draft), ...fields,
    };
    if (action === "connect") {
      if (orgId) values.organizationId = orgId;
      if (target) Object.assign(values, { targetId: target.id, name: target.name });
    }
    if (approval) {
      if (intent !== "allow" && intent !== "revoke") return;
      values.approved = intent === "allow";
    }
    if (values.port) values.port = Number(values.port);
    for (const key of ["folder", "sharedDriveId"]) if (!values[key]) delete values[key];
    const details = step === "destination" && !registering;
    // At the details step only the location fields are present.
    const schema = registering ? CloudAppSchema : approval ? CloudApprovalSchema :
      details ? CloudConnectSchema.options.find((item) => item.shape.provider.value === provider)!.partial() : CloudConnectSchema;
    const result = schema.safeParse(values);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const key = String(issue.path[0]);
        const field = form.elements.namedItem(key);
        if (!(field instanceof HTMLInputElement)) continue;
        field.setCustomValidity(t.invalid[key as keyof typeof t.invalid] ?? t.failed);
        field.reportValidity();
        return;
      }
      return setError(t.failed);
    }
    if (details) {
      setDraft(fields);
      go(intent === "private" || intent === "register" ? intent : "access");
      return;
    }
    if (approval && !window.confirm(values.approved ? t.confirmAllow : t.confirmRevoke)) return;
    setBusy(true);
    setError("");
    const response = await keyedSend({}, csrfToken, action, "POST", "/api/cloud-backups/" + action, result.data);
    setBusy(false);
    if (!response.ok) return setError(response.code === CSRF_STALE_CODE ? m.errors.csrfStale : t.failed);
    const data = (response.data as { data?: { saved?: boolean; authorizationUrl?: string; targetId?: string } } | null)?.data;
    if (registering || approval) {
      if (!data?.saved) return setError(t.failed);
      if (registering && apps) setApps({ ...apps, providers: [...apps.providers, provider] });
      go("destination", approval ? (values.approved ? t.allowed : t.revoked) : t.registered);
    } else if (oauth) {
      const url = data?.authorizationUrl && URL.parse(data.authorizationUrl);
      if (!url || url.protocol !== "https:" || url.host !== consentHosts[oauth]) return setError(t.failed);
      window.location.assign(url.href);
    } else if (data?.targetId) go("done");
    else setError(t.failed);
  }

  const back = step === "access" || step === "private" || step === "register" ? "destination" :
    !target?.provider && step === "destination" ? "provider" : null;
  const host = draft.url ? new URL(draft.url) : null;
  const location = draft.url || (draft.host && draft.host + ":" + draft.port);
  const destination = target?.name ?? draft.name ?? name;
  return (
    <div className="space-y-4 p-4 text-body sm:p-5">
      {step !== "done" && !target && <StepList label={t.steps} steps={[t.provider, t.destination, t.access]}
        at={step === "provider" ? 0 : step === "access" ? 2 : 1} />}
      <h3 ref={heading} tabIndex={-1} className="text-section wrap-anywhere outline-none">{title}</h3>
      {notice && <p role="status" className="text-ok">{notice}</p>}
      {step === "done" ? <>
        <p role="status">{t.nextSteps}</p>
        <Button type="button" onClick={() => orgId ? window.location.reload() : window.location.assign("/admin/backups?tab=destinations")}>{t.finish}</Button>
      </> : <form key={step + title} onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ?? undefined);
      }}
        onInput={(event) => { if (event.target instanceof HTMLInputElement) event.target.setCustomValidity(""); }}>
        <fieldset className="min-w-0 space-y-4" disabled={busy}>
          {step === "provider" ? <div className="divide-y divide-border-soft">
            {CloudProviderSchema.options.map((id) => (
              <Button key={id} type="button" variant="ghost"
                className="h-auto w-full justify-between gap-3 rounded-none px-1 py-3 text-left whitespace-normal"
                onClick={() => {
                  if (id !== provider) setDraft({});
                  setProvider(id);
                  go("destination");
                }}>
                <span>
                  <span className="block text-foreground">{providers[id]}</span>
                  <span className="block text-caption font-normal text-muted">{t.hints[id]}</span>
                </span>
                <ACTION_ICON.open />
              </Button>
            ))}
          </div> : blocked ? <>
            {apps === undefined ? <p role="status">{t.loading}</p> : apps === null ? <>
              <p role="alert">{t.loadFailed}</p>
              <Button type="button" variant="outline" onClick={() => setApps(undefined)}>{t.retry}</Button>
            </> : elsewhere && central ? <>
              <p>{t.central}</p>
              <Button asChild><a href={new URL(orgId ? "/account" : "/admin/backups?tab=destinations", central).href}>{t.openMain}</a></Button>
            </> : <p>{orgId ? format(t.askAdmin, { provider: name }) : t.noCallback}</p>}
          </> : registering && central ? <>
            <ol className="list-decimal space-y-3 pl-5">
              <li>
                <a className="inline-flex items-center gap-1 font-medium text-accent underline" target="_blank" rel="noreferrer" href={consoles[oauth]}>
                  {t.console[oauth]} <ACTION_ICON.external className="inline size-4" />
                </a>
                {!registered && <p className="mt-1 wrap-anywhere text-muted">{t.instructions[oauth]}</p>}
              </li>
              {!registered && <li>{t.callback}
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <code className="select-all font-mono text-caption wrap-anywhere">{central.href}</code>
                  <CopyValue label={t.callbackLabel} value={central.href} />
                </div>
              </li>}
              <li>{registered ? t.rotateHelp : t.credentials}</li>
            </ol>
            <Label className="grid gap-1.5">{oauth === "dropbox" ? "App key" : "Client ID"}
              <Input name="clientId" required maxLength={4096} autoComplete="off" />
            </Label>
            <Label className="grid gap-1.5">{oauth === "dropbox" ? "App secret" : "Client secret"}
              <Input name="clientSecret" required type="password" maxLength={4096} autoComplete="new-password" />
            </Label>
          </> : step === "private" ? <>
            <p>{t.privateHelp}</p>
            <p className="font-mono wrap-anywhere">{name} · {host?.hostname ?? draft.host}:{host?.port || draft.port || 443}</p>
            <input type="hidden" name="host" value={host?.hostname ?? draft.host} />
            <input type="hidden" name="port" value={host?.port || draft.port || 443} />
          </> : step === "destination" ? <>
            {target ? <p>{format(t.sameLocation, { provider: name })}</p> : <>
              <div className="space-y-1.5">
                <Label className="grid gap-1.5">{t.name}
                  <Input name="name" required maxLength={128} defaultValue={destination} />
                </Label>
                <p className="text-caption text-muted">{t.nameHelp}</p>
              </div>
            </>}
            {provider === "webdav" && <Label className="grid gap-1.5">{t.webdavUrl}
              <Input name="url" required type="url" placeholder="https://cloud.example.com/dav/" defaultValue={draft.url} />
            </Label>}
            {provider === "sftp" && <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
              <Label className="grid gap-1.5">{t.host}
                <Input name="host" required placeholder="backup.example.com" defaultValue={draft.host} />
              </Label>
              <Label className="grid gap-1.5">{t.port}
                <Input name="port" type="number" required min={1} max={65535} defaultValue={draft.port ?? 22} />
              </Label>
            </div>}
            {!target && <Disclosure summary={provider === "drive" ? t.driveOptions : t.options} defaultOpen={!!(draft.folder || draft.sharedDriveId)}>
              <div className="space-y-3">
                <Label className="grid gap-1.5">{t.folder}
                  <Input name="folder" placeholder="Backups/2026" maxLength={255} defaultValue={draft.folder} />
                </Label>
                <p className="text-caption text-muted">{t.folderHelp}</p>
                {provider === "drive" && <Label className="grid gap-1.5">{t.shared}
                  <Input name="sharedDriveId" maxLength={256} defaultValue={draft.sharedDriveId} />
                </Label>}
              </div>
            </Disclosure>}
            {oauth ? !orgId && <Button variant="link" className="px-0" type="button" onClick={(e) => void submit(e.currentTarget.form!, "register")}>{t.rotate}</Button> :
              <div className="text-caption text-muted">{orgId ? t.privateOwner : t.privateAdmin}
                {!orgId && <Button type="button" onClick={(e) => void submit(e.currentTarget.form!, "private")} variant="link" size="sm" className="px-1">{t.manage}</Button>}
              </div>}
          </> : <>
            <div className="space-y-1 wrap-anywhere">
              <p className="font-medium">{t.name} · {destination}</p>
              {location && <p className="font-mono text-caption">{location}</p>}
              {draft.folder && <p>{t.folder} · {draft.folder}</p>}
              {draft.sharedDriveId && <p>{t.shared} · {draft.sharedDriveId}</p>}
              <p className="text-muted">{oauth ? format(t.consent, { provider: name }) : t.probe}</p>
            </div>
            {!oauth && <>
              <div className="grid gap-3 sm:grid-cols-2">
                <Label className="grid gap-1.5">{t.user}<Input name="user" required autoComplete="off" /></Label>
                <Label className="grid gap-1.5">{provider === "webdav" ? t.appPassword : "Password"}
                  <Input type="password" autoComplete="new-password" name="password" required maxLength={4096} />
                </Label>
              </div>
              {provider === "sftp" && <>
                <Label className="grid gap-1.5">{t.key}<Input name="hostKey" required placeholder="ssh-ed25519 …" /></Label>
                <p className="text-caption text-muted">{t.keyHelp}</p>
              </>}
            </>}
          </>}
          {error && <Alert variant="down">{error}</Alert>}
          <div className="flex flex-wrap items-center gap-2 border-t border-border-soft pt-4">
            {back && <Button type="button" variant="outline" onClick={() => go(back)}>{m.apps.wizard.back}</Button>}
            <Button type="button" variant="ghost" onClick={onCancel}>{m.common.cancel}</Button>
            {!blocked && step !== "provider" && <div className="ml-auto flex flex-wrap justify-end gap-2">
              {step === "private" && <Button type="button" variant="outline" onClick={(e) => void submit(e.currentTarget.form!, "revoke")}>{t.revoke}</Button>}
              <Button type="submit" value={step === "private" ? "allow" : "next"}>
                {busy ? t.working : registering ? t.saveApp : step === "private" ? t.allow :
                  step === "destination" ? m.apps.wizard.next : oauth ? format(t.authorize, { provider: name }) : t.test}
              </Button>
            </div>}
          </div>
        </fieldset>
      </form>}
    </div>
  );
}
