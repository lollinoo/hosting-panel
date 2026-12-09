"use client";

import { useRef, useState, type FormEvent, type RefObject } from "react";
import { useRouter } from "next/navigation";
import {
  REGISTRY_LOGIN_TOKEN_MAX_LENGTH,
  REGISTRY_LOGIN_USERNAME_MAX_LENGTH,
  type RegistryLoginDto,
  type RegistryLoginsDto,
  type RegistryLoginTestResultDto,
} from "@hosting-panel/contracts";
import { formatDateTime } from "@/components/admin/backup-settings";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

const BASE = "/api/admin/registry-logins";

/** Below `sm` a row keeps its registry and its menu; the username joins at `sm`, the token, the versions and the date at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

export type LoginAction =
  | { kind: "add"; host: string; username: string; token: string }
  | { kind: "replace"; id: string; username: string; token: string }
  | { kind: "remove"; id: string }
  | { kind: "test"; id: string; image: string };

export interface LoginRequest {
  /** One Idempotency-Key is kept per name (see keyedSend). The API asks for it but keeps no answer: an add retried after a lost reply is refused as already there (409) and a removal retried after a lost reply as not found (404), so the page reads the list again after either and treats the removal as done. */
  name: string;
  method: "POST" | "PUT" | "DELETE";
  url: string;
  body: Record<string, unknown>;
}

/** The request of one action. A removal sends an empty object because the proxy asks every keyed write for a JSON body. */
export function loginRequest(action: LoginAction): LoginRequest {
  switch (action.kind) {
    case "add":
      return { name: "add", method: "POST", url: BASE, body: { host: action.host, username: action.username, token: action.token } };
    case "replace":
      return { name: `replace:${action.id}`, method: "PUT", url: `${BASE}/${encodeURIComponent(action.id)}`, body: { username: action.username, token: action.token } };
    case "remove":
      return { name: `remove:${action.id}`, method: "DELETE", url: `${BASE}/${encodeURIComponent(action.id)}`, body: {} };
    case "test":
      return { name: `test:${action.id}`, method: "POST", url: `${BASE}/${encodeURIComponent(action.id)}/test`, body: { image: action.image } };
  }
}

/** The sentence for a refusal, from the code and the first detail of the answer; a lost answer (no code) says so. */
export function registryLoginErrorText(m: Messages, failure: { code: string; field?: string; reason?: string }): string {
  const t = m.admin.registryLogins.errors;
  const { code, field, reason } = failure;
  if (code === "") return t.lost;
  if (code === "ALREADY_EXISTS") return t.exists;
  if (code === "NOT_FOUND") return t.gone;
  if (code === "NOT_SUPPORTED") return t.notSupported;
  if (code === "DOCKER_ENGINE_UNAVAILABLE") return t.lookupFailed;
  if (code === "VALIDATION_ERROR") {
    if (field === "host") return t.host;
    if (field === "username" || field === "token") return t.credentials;
    if (field === "image") return reason === "host_mismatch" ? t.imageOtherRegistry : reason === "registry_not_public" ? t.imageNotPublic : t.imageInvalid;
  }
  return errorMessage(m, code);
}

/** What the confirmation of a removal says: how many published template versions still name the registry of the login. */
export function removeBodyText(m: Messages, login: { host: string; publishedTemplateVersions: number }): string {
  const t = m.admin.registryLogins.remove;
  const { host, publishedTemplateVersions: count } = login;
  if (count === 0) return t.body;
  return count === 1 ? format(t.bodyInUseOne, { host }) : format(t.bodyInUse, { count, host });
}

type Failure = { ok: false; code: string; reason?: string; field?: string };
type OpenDialog = { kind: "replace" | "test" | "remove"; login: RegistryLoginDto };

/** The registry logins of the installation: list, add, replace, test and remove. A token is only ever typed in and sent. */
export function RegistryLogins({ csrfToken, initial }: { csrfToken: string; initial: RegistryLoginsDto }) {
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const t = m.admin.registryLogins;
  const keys = useRef<Record<string, string>>({});
  const busyRef = useRef(false);
  const replaceUsername = useRef<HTMLInputElement>(null);
  const replaceToken = useRef<HTMLInputElement>(null);
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [image, setImage] = useState("");
  const [result, setResult] = useState<RegistryLoginTestResultDto | null>(null);

  async function reload() {
    try {
      const res = await fetch(BASE, { headers: { Accept: "application/json" } });
      const body = (await res.json().catch(() => null)) as { data?: RegistryLoginsDto } | null;
      if (res.ok && body?.data) return setData(body.data);
    } catch {
      /* fall through to a server refresh */
    }
    router.refresh();
  }

  /** One write at a time; null when another one is still running. */
  async function run(action: LoginAction) {
    if (busyRef.current) return null;
    busyRef.current = true;
    const req = loginRequest(action);
    setBusy(req.name);
    const sent = await keyedSend(keys.current, csrfToken, req.name, req.method, req.url, req.body);
    busyRef.current = false;
    setBusy(null);
    return sent;
  }

  const failed = (sent: Failure) => registryLoginErrorText(m, sent);

  function open(kind: OpenDialog["kind"], login: RegistryLoginDto) {
    setDialogError(null);
    setNotice(null);
    setImage("");
    setResult(null);
    setDialog({ kind, login });
  }

  function close() {
    if (!busyRef.current) setDialog(null);
  }

  async function add(input: { host: string; username: string; token: string }): Promise<boolean> {
    setAddError(null);
    setNotice(null);
    const sent = await run({ kind: "add", ...input });
    if (sent === null) return false;
    if (!sent.ok) {
      setAddError(failed(sent));
      // A retry after a lost answer finds the login already stored: the list shows it.
      if (sent.code === "ALREADY_EXISTS") await reload();
      return false;
    }
    setNotice(t.add.done);
    await reload();
    return true;
  }

  async function replace(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    const username = replaceUsername.current?.value ?? "";
    const token = replaceToken.current?.value ?? "";
    if (username.trim() === "" || token.trim() === "") return setDialogError(t.errors.credentials);
    setDialogError(null);
    const sent = await run({ kind: "replace", id: dialog.login.id, username, token });
    if (sent === null) return;
    if (!sent.ok) return setDialogError(failed(sent));
    // The token leaves its field once it is stored; a refusal or a lost reply keeps it for the next send.
    if (replaceToken.current) replaceToken.current.value = "";
    setDialog(null);
    setNotice(t.replace.done);
    await reload();
  }

  async function test(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    setDialogError(null);
    setResult(null);
    const sent = await run({ kind: "test", id: dialog.login.id, image });
    if (sent === null) return;
    const answer = sent.ok ? (sent.data as { data?: Partial<RegistryLoginTestResultDto> } | null)?.data : undefined;
    if (!sent.ok) return setDialogError(failed(sent));
    if (typeof answer?.ok !== "boolean") return setDialogError(t.errors.lost);
    setResult({ ok: answer.ok, digest: typeof answer.digest === "string" ? answer.digest : null });
  }

  async function remove() {
    if (!dialog) return;
    setDialogError(null);
    const sent = await run({ kind: "remove", id: dialog.login.id });
    if (sent === null) return;
    // Not found after a retry whose first answer was lost: the login is gone, which is what was asked.
    if (!sent.ok && sent.code !== "NOT_FOUND") return setDialogError(failed(sent));
    setDialog(null);
    setNotice(t.remove.done);
    await reload();
  }

  const of = (kind: OpenDialog["kind"]) => (dialog?.kind === kind ? dialog.login : null);
  const rowBusy = busy !== null;

  return (
    <div className="space-y-6">
      <Panel title={t.saved}>
        <div className="space-y-1 px-5 py-4 text-body text-muted">
          <p>{t.intro}</p>
          <p>{t.tokenNote}</p>
        </div>
        {notice && (
          <div className="px-5 pb-4">
            <Alert role="status">
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          </div>
        )}
        {data.logins.length === 0 ? (
          <div className="px-5 pb-5">
            <EmptyState title={t.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.columns.registry}</TableHead>
                <TableHead className={FROM_SM}>{t.columns.username}</TableHead>
                <TableHead className={FROM_MD}>{t.columns.token}</TableHead>
                <TableHead className={`${FROM_MD} text-right`}>{t.columns.templates}</TableHead>
                <TableHead className={`${FROM_MD} text-right`}>{t.columns.updated}</TableHead>
                <TableHead className="w-12 text-right">
                  <span className="sr-only">{t.columns.actions}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.logins.map((login) => (
                <TableRow key={login.id}>
                  <TableCell className="font-medium">{login.host}</TableCell>
                  <TableCell className={FROM_SM}>{login.username}</TableCell>
                  <TableCell className={FROM_MD}>
                    <Tag>{t.tokenSet}</Tag>
                  </TableCell>
                  <TableCell className={`${FROM_MD} text-right tabular-nums`}>{login.publishedTemplateVersions}</TableCell>
                  <TableCell className={`${FROM_MD} text-right tabular-nums`} suppressHydrationWarning>
                    {formatDateTime(login.updatedAt, locale)}
                  </TableCell>
                  <TableCell className="w-12 text-right">
                    <RowActions label={format(t.actionsFor, { host: login.host })}>
                      <RowActionsItem icon={ACTION_ICON.check} disabled={rowBusy} onSelect={() => open("test", login)}>
                        {t.test.button}
                      </RowActionsItem>
                      <RowActionsItem icon={ACTION_ICON.edit} disabled={rowBusy} onSelect={() => open("replace", login)}>
                        {t.replace.button}
                      </RowActionsItem>
                      <RowActionsSeparator />
                      <RowActionsItem icon={ACTION_ICON.delete} tone="destructive" disabled={rowBusy} onSelect={() => open("remove", login)}>
                        {t.remove.button}
                      </RowActionsItem>
                    </RowActions>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Panel title={t.add.title}>
        <div className="p-5">
          <AddLoginForm busy={busy === "add"} disabled={rowBusy} error={addError} onAdd={add} />
        </div>
      </Panel>

      <ReplaceLoginDialog
        login={of("replace")}
        busy={rowBusy}
        error={dialogError}
        usernameRef={replaceUsername}
        tokenRef={replaceToken}
        onSubmit={replace}
        onClose={close}
      />
      <TestLoginDialog
        login={of("test")}
        busy={rowBusy}
        error={dialogError}
        image={image}
        result={result}
        onImage={setImage}
        onSubmit={test}
        onClose={close}
      />
      <RemoveLoginDialog login={of("remove")} busy={rowBusy} error={dialogError} onConfirm={remove} onClose={close} />
    </div>
  );
}

/**
 * The form that adds a login. The username and the token are read from their fields when the form is sent and never held
 * in state; the token field is cleared once the login is stored.
 */
export function AddLoginForm({
  busy,
  disabled,
  error,
  onAdd,
}: {
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onAdd: (input: { host: string; username: string; token: string }) => Promise<boolean>;
}) {
  const t = useMessages().admin.registryLogins;
  const usernameRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const [host, setHost] = useState("");
  const [local, setLocal] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const username = usernameRef.current?.value ?? "";
    const token = tokenRef.current?.value ?? "";
    if (host.trim() === "") return setLocal(t.errors.host);
    if (username.trim() === "" || token.trim() === "") return setLocal(t.errors.credentials);
    setLocal(null);
    if (await onAdd({ host: host.trim(), username, token })) {
      setHost("");
      if (usernameRef.current) usernameRef.current.value = "";
      if (tokenRef.current) tokenRef.current.value = "";
    }
  }

  const shown = local ?? error;
  return (
    <form className="space-y-4" onSubmit={submit}>
      {shown && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{shown}</AlertDescription>
        </Alert>
      )}
      <FieldRow columns="1fr 1fr 1fr auto">
        <FieldRowField label={t.add.host} htmlFor="registry-login-host" help={t.add.hostHint} helpId="registry-login-host-hint">
          <Input id="registry-login-host" value={host} maxLength={255} autoComplete="off" spellCheck={false} aria-describedby="registry-login-host-hint" onChange={(e) => setHost(e.target.value)} />
        </FieldRowField>
        <FieldRowField label={t.add.username} htmlFor="registry-login-username">
          <Input id="registry-login-username" ref={usernameRef} maxLength={REGISTRY_LOGIN_USERNAME_MAX_LENGTH} autoComplete="off" spellCheck={false} />
        </FieldRowField>
        <FieldRowField label={t.add.token} htmlFor="registry-login-token" help={t.add.tokenHint} helpId="registry-login-token-hint">
          <Input
            id="registry-login-token"
            ref={tokenRef}
            type="password"
            maxLength={REGISTRY_LOGIN_TOKEN_MAX_LENGTH}
            autoComplete="new-password"
            spellCheck={false}
            aria-describedby="registry-login-token-hint"
          />
        </FieldRowField>
        <FieldRowActions>
          <Button type="submit" disabled={disabled}>
            {busy ? t.add.submitting : t.add.submit}
          </Button>
        </FieldRowActions>
      </FieldRow>
    </form>
  );
}

function DialogError({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{text}</AlertDescription>
    </Alert>
  );
}

/** Replaces the username and the token of a login. The token field starts empty: the stored one is never sent to the page. */
export function ReplaceLoginDialog({
  login,
  busy,
  error,
  usernameRef,
  tokenRef,
  onSubmit,
  onClose,
}: {
  login: RegistryLoginDto | null;
  busy: boolean;
  error: string | null;
  usernameRef: RefObject<HTMLInputElement | null>;
  tokenRef: RefObject<HTMLInputElement | null>;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}) {
  const t = useMessages().admin.registryLogins.replace;
  return (
    <Dialog open={login !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        {login && (
          <form key={login.id} className="space-y-4" onSubmit={onSubmit}>
            <DialogHeader>
              <DialogTitle>{format(t.title, { host: login.host })}</DialogTitle>
              <DialogDescription>{t.body}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="registry-replace-username">{t.username}</Label>
              <Input id="registry-replace-username" ref={usernameRef} defaultValue={login.username} maxLength={REGISTRY_LOGIN_USERNAME_MAX_LENGTH} autoComplete="off" spellCheck={false} readOnly={busy} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="registry-replace-token">{t.token}</Label>
              <Input
                id="registry-replace-token"
                ref={tokenRef}
                type="password"
                maxLength={REGISTRY_LOGIN_TOKEN_MAX_LENGTH}
                autoComplete="new-password"
                spellCheck={false}
                readOnly={busy}
                aria-describedby="registry-replace-token-hint"
              />
              <p id="registry-replace-token-hint" className="text-caption text-muted-foreground">
                {t.tokenHint}
              </p>
            </div>
            <DialogError text={error} />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t.submitting : t.submit}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One digest lookup of an image the administrator names, under this login; the answer says whether the registry found it. */
export function TestLoginDialog({
  login,
  busy,
  error,
  image,
  result,
  onImage,
  onSubmit,
  onClose,
}: {
  login: RegistryLoginDto | null;
  busy: boolean;
  error: string | null;
  image: string;
  result: RegistryLoginTestResultDto | null;
  onImage: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}) {
  const t = useMessages().admin.registryLogins.test;
  return (
    <Dialog open={login !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        {login && (
          <form key={login.id} className="space-y-4" onSubmit={onSubmit}>
            <DialogHeader>
              <DialogTitle>{format(t.title, { host: login.host })}</DialogTitle>
              <DialogDescription>{t.body}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="registry-test-image">{t.image}</Label>
              <Input
                id="registry-test-image"
                value={image}
                maxLength={255}
                autoComplete="off"
                spellCheck={false}
                readOnly={busy}
                aria-describedby="registry-test-image-hint"
                onChange={(e) => onImage(e.target.value)}
              />
              <p id="registry-test-image-hint" className="text-caption text-muted-foreground">
                {format(t.imageHint, { host: login.host })}
              </p>
            </div>
            <DialogError text={error} />
            {result && (
              <Alert variant={result.ok ? "default" : "destructive"} role={result.ok ? "status" : "alert"}>
                <AlertDescription>
                  {result.ok ? t.ok : t.notOk}
                  {result.ok && result.digest && <code className="mt-1 block break-all text-caption">{format(t.digest, { digest: result.digest })}</code>}
                </AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t.close}
              </Button>
              <Button type="submit" disabled={busy || image.trim() === ""}>
                {busy ? t.testing : t.submit}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The confirmation of a removal: it says how many published template versions still use images from this registry. */
export function RemoveLoginDialog({
  login,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  login: RegistryLoginDto | null;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const m = useMessages();
  const t = m.admin.registryLogins.remove;
  return (
    <Dialog open={login !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        {login && (
          <>
            <DialogHeader>
              <DialogTitle>{format(t.title, { host: login.host })}</DialogTitle>
              <DialogDescription>{removeBodyText(m, login)}</DialogDescription>
            </DialogHeader>
            <DialogError text={error} />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t.cancel}
              </Button>
              <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
                {t.confirm}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
