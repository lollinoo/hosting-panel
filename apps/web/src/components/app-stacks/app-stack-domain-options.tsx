"use client";

import { useRef, useState } from "react";
import {
  APP_ROUTE_PATH_PREFIX_MAX,
  APP_ROUTE_PATH_PREFIX_PATTERN,
  APP_ROUTE_USERNAME_PATTERN,
  MAX_APP_ROUTE_PATHS,
  appRoutePasswordProblem,
  type AppStackDetailDto,
  type AppStackDomainDto,
  type UpdateAppStackDomainInput,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Disclosure } from "@/components/ui/disclosure";
import { NativeSelect } from "@/components/ui/native-select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { RoutePasswordSuggest } from "./route-password-suggest";

/** A path as the form holds it: the target is `component:port`, so a target the application no longer has stays visible. */
export interface PathDraft {
  pathPrefix: string;
  target: string;
  stripPrefix: boolean;
  /** Made when the row is, and kept until it is removed, so a row keeps its element and its ids while others come and go. */
  uid: number;
}

type Problem = "username" | "password" | "weakPassword" | "passwordRequired" | "path" | "pathTwice";

const targetKey = (to: { componentKey: string; port: number }) => `${to.componentKey}:${String(to.port)}`;

/**
 * What the form sends, or the fields to correct. The same rules as UpdateAppStackDomainInputSchema, checked here
 * because a body the schema refuses comes back without saying which field is wrong. A new password is judged by the
 * one rule of the contracts (#347); the one already stored is not looked at again.
 */
export function buildDomainOptions(
  form: { redirectTo: string; compression: boolean; protect: boolean; username: string; password: string; paths: readonly Omit<PathDraft, "uid">[] },
  hasPassword: boolean,
): { ok: true; body: UpdateAppStackDomainInput } | { ok: false; problems: Record<string, Problem> } {
  if (form.redirectTo !== "") {
    return { ok: true, body: { redirectToDomainId: form.redirectTo, compression: form.compression, protection: null, pathRoutes: [] } };
  }
  const problems: Record<string, Problem> = {};
  const username = form.username.trim();
  if (form.protect) {
    if (!APP_ROUTE_USERNAME_PATTERN.test(username)) problems.username = "username";
    if (form.password === "") {
      if (!hasPassword) problems.password = "passwordRequired";
    } else {
      const why = appRoutePasswordProblem(form.password, username);
      if (why !== null) problems.password = why === "weak" ? "weakPassword" : "password";
    }
  }
  const seen = new Set<string>();
  const pathRoutes = form.paths.map((path, i) => {
    const pathPrefix = path.pathPrefix.trim();
    const cut = path.target.lastIndexOf(":");
    if (pathPrefix.length > APP_ROUTE_PATH_PREFIX_MAX || !APP_ROUTE_PATH_PREFIX_PATTERN.test(pathPrefix)) problems[`path:${String(i)}`] = "path";
    else if (seen.has(pathPrefix)) problems[`path:${String(i)}`] = "pathTwice";
    seen.add(pathPrefix);
    return { pathPrefix, componentKey: path.target.slice(0, cut), port: Number(path.target.slice(cut + 1)), stripPrefix: path.stripPrefix };
  });
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  const protection = form.protect ? { username, ...(form.password === "" ? {} : { password: form.password }) } : null;
  return { ok: true, body: { redirectToDomainId: null, compression: form.compression, protection, pathRoutes } };
}

/**
 * Options of one web address: redirect, password, compression, paths. The four are sent together. The password is
 * write-only: it lives in its field until the dialog closes and is never shown again.
 */
export function AppStackDomainOptions({
  domain,
  rows,
  ingress,
  busy,
  error,
  onSave,
  onClose,
}: {
  domain: AppStackDomainDto;
  rows: readonly AppStackDomainDto[];
  ingress: AppStackDetailDto["ingress"];
  busy: boolean;
  error: string | null;
  onSave: (body: UpdateAppStackDomainInput) => void | Promise<void>;
  onClose: () => void;
}) {
  const m = useMessages();
  const t = m.apps.domains.options;
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const [redirectTo, setRedirectTo] = useState(domain.redirectToDomainId ?? "");
  const [compression, setCompression] = useState(domain.compression);
  const [protect, setProtect] = useState(domain.protection !== null);
  const [username, setUsername] = useState(domain.protection?.username ?? "");
  const nextPathUid = useRef(domain.pathRoutes.length);
  const [paths, setPaths] = useState<PathDraft[]>(domain.pathRoutes.map((p, i) => ({ pathPrefix: p.pathPrefix, target: targetKey(p), stripPrefix: p.stripPrefix, uid: i })));
  const [problems, setProblems] = useState<Record<string, keyof typeof t.problems>>({});

  // A destination shows the application itself: an address that redirects, this one, or one being removed cannot be chosen.
  const destinations = rows.filter((r) => r.id !== domain.id && r.redirectToDomainId === null && !r.removing);
  const isDestination = rows.some((r) => r.redirectToDomainId === domain.id);
  const redirecting = redirectTo !== "";
  const hasPassword = domain.protection !== null;
  const targets = ingress.map((to) => ({ key: targetKey(to), text: format(m.apps.wizard.target, { component: to.componentKey, port: to.port }) }));
  const firstTarget = targets.some((to) => to.key === targetKey(domain)) ? targetKey(domain) : (targets[0]?.key ?? "");
  const setPath = (i: number, path: PathDraft) => setPaths(paths.map((p, j) => (j === i ? path : p)));
  const problem = (field: string) => {
    const kind = problems[field];
    return kind ? t.problems[kind] : null;
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const built = buildDomainOptions({ redirectTo, compression, protect, username, password: passwordRef.current?.value ?? "", paths }, hasPassword);
    if (!built.ok) return setProblems(built.problems);
    setProblems({});
    // The page closes this dialog when the save is accepted, which takes the field with it; after a refusal the field
    // keeps what was typed, so the next Save sends the same password.
    await onSave(built.body);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>{format(t.title, { hostname: domain.hostname })}</DialogTitle>
            <DialogDescription>{t.intro}</DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            {isDestination || destinations.length === 0 ? (
              <>
                <p className="text-body font-medium">{t.redirect}</p>
                <p className="text-body text-muted">{isDestination ? t.redirectIsTarget : t.redirectNoTarget}</p>
              </>
            ) : (
              <>
                <Label htmlFor="app-domain-redirect">{t.redirect}</Label>
                <NativeSelect
                  id="app-domain-redirect"
                  value={redirectTo}
                  onChange={(e) => setRedirectTo(e.target.value)}
                  disabled={busy}
                  aria-describedby="app-domain-redirect-note"
                >
                  <option value="">{t.redirectNone}</option>
                  {destinations.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.hostname}
                    </option>
                  ))}
                </NativeSelect>
                <p id="app-domain-redirect-note" className="text-body text-muted">
                  {redirecting ? t.redirectOn : t.redirectHint}
                </p>
              </>
            )}
          </div>

          {!redirecting && (
            <>
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    id="app-domain-protect"
                    type="checkbox"
                    checked={protect}
                    onChange={(e) => setProtect(e.target.checked)}
                    disabled={busy}
                    aria-describedby="app-domain-protect-note"
                  />
                  <Label htmlFor="app-domain-protect" className="text-body font-normal">{t.protect}</Label>
                </div>
                <p id="app-domain-protect-note" className="text-body text-muted">
                  {t.protectHint} {t.protectSelfCalls}
                </p>
                {protect && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="app-domain-username">{t.username}</Label>
                      <Input
                        id="app-domain-username"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={32}
                        readOnly={busy}
                        aria-invalid={problems.username !== undefined || undefined}
                        aria-describedby={problems.username ? "app-domain-username-problem" : undefined}
                      />
                      {problem("username") && (
                        <p id="app-domain-username-problem" role="alert" className="text-body text-down">
                          {problem("username")}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="app-domain-password">{t.password}</Label>
                      <Input
                        id="app-domain-password"
                        ref={passwordRef}
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        maxLength={128}
                        readOnly={busy}
                        aria-invalid={problems.password !== undefined || undefined}
                        aria-describedby={`app-domain-password-note${problems.password ? " app-domain-password-problem" : ""}`}
                      />
                      <p id="app-domain-password-note" className="text-body text-muted">
                        {hasPassword ? t.passwordKeep : t.passwordNew}
                      </p>
                      <RoutePasswordSuggest
                        id="app-domain-password"
                        fieldRef={passwordRef}
                        busy={busy}
                        onSuggest={() => setProblems(Object.fromEntries(Object.entries(problems).filter(([field]) => field !== "password")))}
                      />
                      {problem("password") && (
                        <p id="app-domain-password-problem" role="alert" className="text-body text-down">
                          {problem("password")}
                        </p>
                      )}
                    </div>
                    {domain.certificateStatus !== "active" && (
                      <p role="status" className="text-body font-medium sm:col-span-2">
                        {t.insecure}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <input
                    id="app-domain-compression"
                    type="checkbox"
                    checked={compression}
                    onChange={(e) => setCompression(e.target.checked)}
                    disabled={busy}
                    aria-describedby="app-domain-compression-note"
                  />
                  <Label htmlFor="app-domain-compression" className="text-body font-normal">{t.compression}</Label>
                </div>
                <p id="app-domain-compression-note" className="text-body text-muted">
                  {t.compressionHint}
                </p>
              </div>

              {targets.length > 0 && (
                <Disclosure summary={t.pathsAdvanced} defaultOpen={domain.pathRoutes.length > 0} className="rounded-md border p-3">
                  <p id="app-domain-paths-note" className="text-body text-muted">
                    {t.pathsHint}
                  </p>
                  <div className="mt-3 space-y-4">
                    {paths.map((path, i) => {
                      const id = `app-domain-path-${String(path.uid)}`;
                      const n = i + 1;
                      const known = targets.some((to) => to.key === path.target);
                      return (
                        <div key={path.uid} className="space-y-2">
                          <FieldRow columns="1fr 1fr auto">
                            <FieldRowField
                              label={format(t.path, { n })}
                              htmlFor={id}
                              errorId={`${id}-problem`}
                              error={problem(`path:${String(i)}`) ? <span role="alert">{problem(`path:${String(i)}`)}</span> : undefined}
                            >
                              <Input
                                id={id}
                                value={path.pathPrefix}
                                onChange={(e) => setPath(i, { ...path, pathPrefix: e.target.value })}
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={APP_ROUTE_PATH_PREFIX_MAX}
                                readOnly={busy}
                                aria-invalid={problems[`path:${String(i)}`] !== undefined || undefined}
                                aria-describedby={`app-domain-paths-note${problems[`path:${String(i)}`] ? ` ${id}-problem` : ""}`}
                              />
                            </FieldRowField>
                            <FieldRowField label={format(t.pathTarget, { n })} htmlFor={`${id}-target`}>
                              <NativeSelect
                                id={`${id}-target`}
                                value={path.target}
                                onChange={(e) => setPath(i, { ...path, target: e.target.value })}
                                disabled={busy}
                              >
                                {!known && <option value={path.target}>{t.pathTargetGone}</option>}
                                {targets.map((to) => (
                                  <option key={to.key} value={to.key}>
                                    {to.text}
                                  </option>
                                ))}
                              </NativeSelect>
                            </FieldRowField>
                            <FieldRowActions>
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                disabled={busy}
                                aria-label={format(t.pathRemove, { n })}
                                title={format(t.pathRemove, { n })}
                                onClick={() => {
                                  setPaths(paths.filter((_, j) => j !== i));
                                  setProblems({});
                                }}
                              >
                                <ACTION_ICON.delete aria-hidden />
                              </Button>
                            </FieldRowActions>
                          </FieldRow>
                          <div className="flex items-center gap-2">
                            <input
                              id={`${id}-strip`}
                              type="checkbox"
                              checked={path.stripPrefix}
                              onChange={(e) => setPath(i, { ...path, stripPrefix: e.target.checked })}
                              disabled={busy}
                            />
                            <Label htmlFor={`${id}-strip`} className="text-body font-normal">{format(t.pathStrip, { n })}</Label>
                          </div>
                        </div>
                      );
                    })}
                    {paths.length < MAX_APP_ROUTE_PATHS && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setPaths([...paths, { pathPrefix: "", target: firstTarget, stripPrefix: false, uid: nextPathUid.current++ }])}
                      >
                        <ACTION_ICON.add aria-hidden />
                        {t.pathAdd}
                      </Button>
                    )}
                  </div>
                </Disclosure>
              )}
            </>
          )}

          {error && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {m.apps.actions.cancel}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? t.saving : t.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
