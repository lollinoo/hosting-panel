"use client";
import { BackupSchedule } from "@/components/backup-schedule";

import { useEffect, useState, type FormEvent } from "react";
import type { AdminBackupTargetDto, BackupTargetChoiceDto, SiteBackupPolicyDto } from "@hosting-panel/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { useMessages } from "@/i18n/provider";
import { choiceLabels } from "@/lib/backup-copies";
import { CHUNK_BYTES, toBase64 } from "@/lib/file-browser";
import { keyedSend } from "@/lib/keyed-send";

const providers = { drive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", webdav: "WebDAV", sftp: "SFTP" };
type Target = { id: string; name: string; provider?: string; archiveVersion?: number; disconnected?: boolean };
type Choices = { choices: BackupTargetChoiceDto[]; targetIds: string[] | null; mandatory?: number };
type Props = {
  csrfToken: string;
  orgId?: string;
  globals?: AdminBackupTargetDto[];
  stackId?: string;
  site?: { id: string; policy: SiteBackupPolicyDto; path: string };
};

async function read<T,>(url: string): Promise<T | null> {
  const res = await fetch(url, { cache: "no-store" });
  return res.ok ? (await res.json()).data : null;
}

export function CloudConnections({ csrfToken, orgId, globals, stackId, site }: Props) {
  const m = useMessages();
  const t = m.cloud;
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [apps, setApps] = useState<{ providers: string[]; redirectUri: string | null } | null>(null);
  const [policy, setPolicy] = useState<Choices | null>(null);
  const [templates, setTemplates] = useState<{id: string; name: string; enabled: boolean}[]>([]);
  const [proof, setProof] = useState<{id: string; challenge: string} | null>(null);
  const [provider, setProvider] = useState("drive");
  const [action, setAction] = useState("connect");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const base = "/api/bff/orgs/" + encodeURIComponent(orgId ?? "");
  const path = site?.path ?? base + "/app-stacks/" + encodeURIComponent(stackId ?? "") + "/backup-targets";
  useEffect(() => {
    let active = true;
    async function load() {
      const owned = orgId ? await read<Target[]>(base + "/backup-targets") : [];
      if (!owned || !active) return;
      setTargets(owned);
      const registered = await read<NonNullable<typeof apps>>("/api/cloud-backups/apps");
      if (active) setApps(registered);
      if (!orgId) {
        const list = await read<typeof templates>("/api/cloud-backups/archives");
        if (active && list) setTemplates(list);
      }
      if (stackId) {
        const choices = await read<Choices>(path);
        if (active) setPolicy(choices);
      }
    }
    void load().catch(() => { if (active) setNotice(m.errors.generic); });
    return () => { active = false; };
  }, [base, orgId, path, stackId, m.errors.generic]);

  if (orgId && !targets) return null;
  const choices = site?.policy ?? policy;
  const labels = choiceLabels(m.site.backups.target, choices?.choices ?? []);
  const owned: Target[] = globals?.filter((x) => x.kind === "cloud" && !x.archivedAt) ?? targets ?? [];
  const oauth = !["sftp", "webdav"].includes(provider);
  // The callback authenticates the same host-bound session that started consent.
  const central = apps?.redirectUri ? new URL(apps.redirectUri) : null;
  const needsLogin = central && central.origin !== window.location.origin;
  const approval = action === "approvals";
  const registration = action === "apps";
  const connect = action === "connect";
  async function send(url: string, method: string, body: unknown) {
    setBusy(true);
    setNotice("");
    const result = await keyedSend({}, csrfToken, action, method, url, body);
    setBusy(false);
    if (!result.ok) return setNotice(t.failed);
    const challenge = (result.data as { data?: { challenge?: string } })?.data?.challenge;
    if (challenge) return setProof({ id: (body as {targetId: string}).targetId, challenge });
    const redirect = (result.data as { data?: { authorizationUrl?: string } })?.data?.authorizationUrl;
    if (redirect) {
      const url = new URL(redirect);
      if (url.protocol !== "https:" || !["accounts.google.com", "login.microsoftonline.com", "www.dropbox.com"].includes(url.hostname)) return setNotice(t.failed);
      window.location.assign(redirect);
    } else window.location.reload();
  }
  async function upload(file: File, targetId: string) {
    const filename = file.name;
    if (!/^v[1-9][0-9]{0,9}-[a-f0-9]{64}\.(?:tar|zip)$/.test(filename) ||
      !filename.endsWith(stackId ? ".tar" : ".zip") || !file.size || file.size > 2 ** 31) return setNotice(t.badFile);
    const input = { organizationId: orgId, targetId, resourceId: stackId ?? site?.id, filename };
    const url = "/api/cloud-backups/archives";
    setBusy(true);
    try {
      for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
        const last = offset + CHUNK_BYTES >= file.size;
        const dataBase64 = await toBase64(file.slice(offset, offset + CHUNK_BYTES));
        const result = await keyedSend({}, csrfToken, "upload", "POST", url, {
          ...input, action: "upload", offset, last, dataBase64,
        });
        if (!result.ok || (last && !(result.data as {data: {verified: boolean}}).data.verified)) return setNotice(t.badFile);
        setNotice(Math.min(100, Math.floor(100 * (offset + CHUNK_BYTES) / file.size)) + "%");
      }
      setNotice("");
      if (window.confirm(t.confirmImport)) await send(url, "POST", { ...input, action: "import", confirmed: true });
    } catch {
      setNotice(t.failed);
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data: Record<string, unknown> = Object.fromEntries(new FormData(e.currentTarget));
    for (const key of Object.keys(data)) if (!data[key]) delete data[key];
    if (data.port) data.port = Number(data.port);
    if (approval) data.approved = data.approved === "on";
    if (orgId) data.organizationId = orgId;
    void send("/api/cloud-backups/" + action, "POST", { ...data, provider });
  }
  return <div>
    <h3 className="font-medium">{t.title}</h3>
    <div className="space-y-4 p-5 text-body">
      {owned.map((target) => <div key={target.id} className="flex flex-wrap items-center gap-2">
        <span>{target.name}</span>
        {orgId && !target.disconnected && <BackupSchedule targetId={target.id} orgId={orgId} csrfToken={csrfToken} />}
        {target.disconnected && <span>{t.disconnected}</span>}
        {orgId && !target.disconnected && <Button variant="outline" type="button" disabled={busy} onClick={() => {
          if (window.confirm(t.confirm)) void send(base + "/backup-targets/" + target.id, "DELETE", {});
        }}>{t.disconnect}</Button>}
      </div>)}
      {orgId && targets?.filter((target) => !target.disconnected).map((target) => <details key={target.id}>
        <summary className="cursor-pointer">{target.name} · {t.archive} {target.archiveVersion && "v" + target.archiveVersion}</summary>
        {target.archiveVersion && (site || stackId) && <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          const file = new FormData(event.currentTarget).get("archive");
          if (file instanceof File) void upload(file, target.id);
        }}>
          <p>{t.importHelp}</p>
          <label>{t.decrypted}<Input type="file" name="archive" required accept={stackId ? ".tar" : ".zip"} /></label>
          <Button type="submit" variant="outline" disabled={busy}>{t.checkImport}</Button>
        </form>}
        <p>{t.archiveWarning}</p>
        <form className="mt-3 space-y-2" onSubmit={(event) => {
          event.preventDefault();
          const fields = Object.fromEntries(new FormData(event.currentTarget));
          void send("/api/cloud-backups/archives", "POST", {
            organizationId: orgId, targetId: target.id, action: fields.answer ? "verify" : "challenge", ...fields,
          });
        }}>
          {proof?.id === target.id ? <>
            <p>{t.decrypt}</p>
            <a className="underline" href={"data:text/plain;charset=utf-8," + encodeURIComponent(proof.challenge)}
              download="challenge.age">{t.download}</a>
            <code className="block break-all">age -d -i key.txt challenge.age</code>
            <label>{t.answer}<Input required type="password" autoComplete="off" name="answer" pattern="[0-9a-f]{64}" /></label>
            <Button disabled={busy} type="submit">{t.enable}</Button>
            <Button type="button" variant="outline" onClick={() => setProof(null)}>{t.restart}</Button>
          </> : <>
            <code className="block break-all">age-keygen -o key.txt</code>
            <label>{t.recipient}<Input required name="recipient" placeholder="age1…" pattern="age1[a-z0-9]+" /></label>
            <Button disabled={busy} type="submit">{t.challenge}</Button>
          </>}
        </form>
      </details>)}
      {!orgId && templates.length > 0 && <details>
        <summary className="cursor-pointer">{t.allowArchives}</summary>
        <p>{t.allowWarning}</p>
        {templates.map((template) => <label key={template.id} className="flex items-center gap-2">
          <input type="checkbox" checked={template.enabled} disabled={busy} onChange={(event) =>
            void send("/api/cloud-backups/archives", "POST", {
              action: "template", templateId: template.id, enabled: event.target.checked,
            })} />{template.name}
        </label>)}
      </details>}
      {choices && <form className="space-y-2" onSubmit={(e) => {
        e.preventDefault();
        const ids = new FormData(e.currentTarget).getAll("target");
        if (ids.length > 2) return setNotice(t.limit);
        void send(path, site ? "PATCH" : "PUT", { targetIds: ids.length ? ids : null });
      }}>
        <p>{t.limit}</p>
        {choices.choices.map((choice, i) => <label className="flex items-center gap-2" key={choice.id}>
          <input type="checkbox" name="target" value={choice.id} defaultChecked={!site?.policy.inherited && choices.targetIds?.includes(choice.id)} />
          {owned.find((x) => x.id === choice.id)?.name ?? labels[i]}
        </label>)}
        <Button type="submit" disabled={busy}>{t.save}</Button>
      </form>}
      <details>
        <summary className="cursor-pointer">{t.connect}</summary>
        <form className="mt-3 space-y-3" onSubmit={submit}>
          <label>{t.provider}<NativeSelect value={provider} onChange={(e) => { setProvider(e.target.value); setAction("connect"); }}>
            {Object.entries(providers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </NativeSelect></label>
          {!orgId && <label>{t.action}<NativeSelect value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="connect">{t.connect}</option>
            {oauth ? <option value="apps">{t.register}</option> : <option value="approvals">{t.approve}</option>}
          </NativeSelect></label>}
          <fieldset key={action + provider} className="space-y-2" disabled={busy}>
            {registration && <>
              <p className="break-all">{t.callback} {apps?.redirectUri ?? t.missing}</p>
              <label>Client ID<Input name="clientId" required /></label>
              <label>Client secret<Input name="clientSecret" required type="password" autoComplete="new-password" /></label>
            </>}
            {connect && <>
              <label>{t.connection}<NativeSelect name="targetId"><option value="">{t.new}</option>
                {owned.filter((x: Target) => !x.provider || x.provider === provider).map((x) => <option value={x.id} key={x.id}>{x.name}</option>)}
              </NativeSelect></label>
              <label>{t.name}<Input name="name" required maxLength={128} /></label>
              <label>{t.folder}<Input name="folder" /></label>
              {provider === "drive" && <label>{t.shared}<Input name="sharedDriveId" /></label>}
              {provider === "webdav" && <label>URL HTTPS<Input name="url" required type="url" /></label>}
              {!oauth && <>
                <label>{t.user}<Input name="user" required /></label>
                <label>Password<Input type="password" autoComplete="new-password" name="password" required /></label>
                {provider === "sftp" && <label>{t.key}<Input name="hostKey" required placeholder="ssh-ed25519 …" /></label>}
              </>}
            </>}
            {(approval || provider === "sftp") && <>
              <label>Host<Input name="host" required /></label>
              <label>{t.port}<Input name="port" type="number" defaultValue={provider === "sftp" ? 22 : 443} required /></label>
            </>}
            {approval && <label><input type="checkbox" name="approved" /> {t.allow}</label>}
            {connect && oauth && needsLogin && central ? <a className="underline" href={new URL(orgId ? "/account" : "/admin/backups", central).href}>{t.central}</a> :
              connect && oauth && (!central || !apps?.providers.includes(provider)) ? <p>{t.missing}</p> :
              <Button type="submit">{connect && oauth ? t.authorize : t.save}</Button>}
          </fieldset>
        </form>
      </details>
      <p role="status">{notice}</p>
    </div>
  </div>;
}
