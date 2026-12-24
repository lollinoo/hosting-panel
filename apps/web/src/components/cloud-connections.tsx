"use client";
import { useEffect, useRef, useState } from "react";
import type { AdminBackupTargetDto, BackupTargetChoiceDto, SiteBackupPolicyDto } from "@hosting-panel/contracts";
import { BackupSchedule } from "@/components/backup-schedule";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Disclosure } from "@/components/ui/disclosure";
import { Panel } from "@/components/ui/panel";
import { CloudWizard, providers } from "@/components/cloud-wizard";
import { useMessages } from "@/i18n/provider";
import { choiceLabels } from "@/lib/backup-copies";
import { CHUNK_BYTES, toBase64 } from "@/lib/file-browser";
import { keyedSend } from "@/lib/keyed-send";

type Target = { id: string; name: string; provider?: AdminBackupTargetDto["provider"]; archiveVersion?: number; disconnected?: boolean };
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
  const [setup, setSetup] = useState<Target | "new" | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const [policy, setPolicy] = useState<Choices | null>(null);
  const [templates, setTemplates] = useState<{id: string; name: string; enabled: boolean}[]>([]);
  const [proof, setProof] = useState<{id: string; challenge: string} | null>(null);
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
      const url = new URL(window.location.href);
      const outcome = url.searchParams.get("cloud");
      if (outcome === "ok" || outcome === "error") {
        setNotice(outcome === "ok" ? t.connected + ". " + t.nextSteps : t.callbackError);
        url.searchParams.delete("cloud");
        window.history.replaceState(window.history.state, "", url);
      }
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
  }, [base, orgId, path, stackId, m.errors.generic, t]);

  if (orgId && !targets) return null;
  const choices = site?.policy ?? policy;
  const labels = choiceLabels(m.site.backups.target, choices?.choices ?? []);
  const owned: Target[] = globals?.filter((x) => x.kind === "cloud" && !x.archivedAt) ?? targets ?? [];
  async function send(url: string, method: string, body: unknown) {
    setBusy(true);
    setNotice("");
    const result = await keyedSend({}, csrfToken, url, method, url, body);
    setBusy(false);
    if (!result.ok) return setNotice(t.failed);
    const challenge = (result.data as { data?: { challenge?: string } })?.data?.challenge;
    if (challenge) return setProof({ id: (body as {targetId: string}).targetId, challenge });
    window.location.reload();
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
  function start(button: HTMLButtonElement, target: Target | "new") {
    opener.current = button;
    setNotice("");
    setSetup(target);
  }

  return <Panel title={t.title} description={orgId ? t.privateIntro : t.sharedIntro}
    actions={!setup && <Button ref={add} type="button" variant="outline" disabled={busy} onClick={(event) => start(event.currentTarget, "new")}>
      <ACTION_ICON.add />{t.connect}
    </Button>}>
    {setup && <CloudWizard key={orgId} csrfToken={csrfToken} orgId={orgId} target={setup === "new" ? undefined : setup}
      onCancel={() => {
        setSetup(null);
        requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : add.current)?.focus());
      }} />}
    <div hidden={!!setup} className="space-y-4 p-5 text-body empty:hidden">
      {notice && <p role="status">{notice}</p>}
      {owned.map((target) => <div key={target.id} className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 wrap-anywhere font-medium">{target.name}</span>
        {target.provider && <span className="text-caption text-muted">{providers[target.provider]}</span>}
        {target.disconnected && <span className="text-caption text-muted">{t.disconnected}</span>}
        {orgId && !target.disconnected && <BackupSchedule targetId={target.id} orgId={orgId} csrfToken={csrfToken} />}
        <Button type="button" variant="outline" size="sm" disabled={busy}
          onClick={(event) => start(event.currentTarget, target)}>{t.reconnect}</Button>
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
      {!orgId && templates.length > 0 && <Disclosure summary={t.allowArchives}>
        <p>{t.allowWarning}</p>
        {templates.map((template) => <label key={template.id} className="flex items-center gap-2">
          <input type="checkbox" checked={template.enabled} disabled={busy} onChange={(event) =>
            void send("/api/cloud-backups/archives", "POST", {
              action: "template", templateId: template.id, enabled: event.target.checked,
            })} />{template.name}
        </label>)}
      </Disclosure>}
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
    </div>
  </Panel>;
}
