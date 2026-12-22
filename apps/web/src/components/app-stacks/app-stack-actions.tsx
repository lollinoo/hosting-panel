"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { Children, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  APP_STACK_PROCESS_MARK_PATTERN,
  APP_STACK_SECRET_MIN_LENGTH,
  SetAppStackSecretInputSchema,
  type AppStackAllowedAction,
  type AppStackDetailDto,
  type AppStackPlanDiffDto,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import { AlertTriangle, type LucideIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Panel } from "@/components/ui/panel";
import { Toolbar } from "@/components/ui/toolbar";
import { Label } from "@/components/ui/label";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyedSend } from "@/lib/keyed-send";
import { appStackChangeRefusalText, appStackRefusalText, appStackSecretRefusalText } from "./app-stack-view";

export type StackAction = "start" | "stop" | "restart" | "deploy";
type QueuedAction = StackAction | "upgrade" | "rollback";
type Sent = Awaited<ReturnType<typeof keyedSend>>;
type PlanTarget = { templateVersionId: string } | { revisionId: string };
type TypedSecret = { parameterKey: string; value: string };
const SECRET_FIELD = "secrets.";

/** Whether the Toolbar has a button to draw: an upgrade or a rollback needs its target as well as the permission. */
export function anyStackAction(actions: readonly AppStackAllowedAction[] | undefined, upgrade: unknown, rollback: unknown): boolean {
  return (["start", "stop", "restart", "deploy"] as const).some((a) => stackActionEnabled(a, actions)) ||
    (Boolean(upgrade) && stackActionEnabled("upgrade", actions)) ||
    (Boolean(rollback) && stackActionEnabled("rollback", actions));
}

/** From the detail's `allowedActions`, never from the status shown: a crash shows failed but leaves the stored status the API decides with. */
export function stackActionEnabled(action: QueuedAction, actions: readonly AppStackAllowedAction[] | undefined): boolean {
  // No list (an API older than the page): nothing is offered.
  return (actions ?? []).includes(`stack.${action}`);
}

export function AppStackActions({
  orgId,
  stackId,
  csrfToken,
  status,
  actions,
  upgrade,
  rollback,
  title,
  description,
  children,
}: {
  /** The Status panel is drawn here, so the live region stays mounted while the actions come and go. */
  title: string;
  description: string;
  /** What the panel says about the release, under the toolbar. */
  children?: ReactNode;
  orgId: string;
  stackId: string;
  csrfToken: string;
  status: AppStackStatus;
  actions?: readonly AppStackAllowedAction[];
  upgrade: AppStackDetailDto["upgrade"];
  rollback: AppStackDetailDto["rollback"];
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.actions;
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const busyRef = useRef(false);
  const [busy, setBusy] = useState<QueuedAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [plan, setPlan] = useState<"upgrade" | "rollback" | null>(null);
  // A key kept after a lost reply serves only a retry from the status it was sent from: the API replays a known key forever.
  useEffect(() => {
    keys.current = {};
  }, [status]);
  const base = `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}`;
  const target: PlanTarget | null =
    plan === "upgrade" && upgrade ? { templateVersionId: upgrade.templateVersionId } : plan === "rollback" && rollback ? { revisionId: rollback.revisionId } : null;
  // Read when an answer arrives, by the closure of the render that sent it: the dialog may be gone by then.
  const dialogDrawn = useRef(false);
  dialogDrawn.current = plan !== null && target !== null;

  // One change at a time: null when another request is still out.
  async function run(action: QueuedAction, body: object): Promise<Sent | null> {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(action);
    setNotice(null);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, `${action}:${status}`, "POST", `${base}/${action}`, body);
    busyRef.current = false;
    setBusy(null);
    if (sent.ok && typeof (sent.data as { data?: { operationId?: unknown } } | null)?.data?.operationId === "string") {
      setNotice(t.accepted);
      router.refresh();
    } else if (sent.ok) setError(appStackRefusalText(m, ""));
    // The plan dialog shows the refusal of its own confirm, next to what was typed: the page behind says nothing, unless the dialog is gone.
    else if (!((action === "upgrade" || action === "rollback") && dialogDrawn.current)) setError(appStackChangeRefusalText(m, sent.code, sent.reason, status));
    return sent;
  }

  // Only what the state allows is drawn, as a site's Overview does; a change in flight disables the rest.
  const button = (action: QueuedAction, label: string, Icon: LucideIcon, onClick: () => unknown) =>
    stackActionEnabled(action, actions) && (
      <Button type="button" variant="outline" disabled={busy !== null} onClick={onClick}>
        <Icon aria-hidden />
        {label}
      </Button>
    );
  const anyAction = anyStackAction(actions, upgrade, rollback);

  // The body is drawn only when something is in it, so a panel with nothing to show is its header alone; the body stays
  // mounted while a notice or an error is shown, even after the action that sent it is gone.
  const hasBody = anyAction || notice !== null || error !== null || Children.toArray(children).length > 0;
  return (
    <>
      <Panel title={title} description={description}>
        {hasBody ? (
          <div className="p-5 [&>:not(:empty)~:not(:empty)]:mt-3">
            {anyAction && (
              <Toolbar>
                {button("start", t.start, ACTION_ICON.start, () => run("start", {}))}
                {button("restart", t.restart, ACTION_ICON.restart, () => run("restart", {}))}
                {button("stop", t.stop, ACTION_ICON.stop, () => setStopping(true))}
                {button("deploy", status === "draft" ? t.install : t.reinstall, ACTION_ICON.update, () => run("deploy", {}))}
                {upgrade && button("upgrade", format(m.apps.upgrade.open, { n: upgrade.versionNumber }), ACTION_ICON.update, () => setPlan("upgrade"))}
                {rollback && button("rollback", format(m.apps.rollback.open, { n: rollback.templateVersionNumber }), ACTION_ICON.rollback, () => setPlan("rollback"))}
              </Toolbar>
            )}
            {children}
            <div aria-live="polite">
              {notice && (
                <p role="status" className="text-body">
                  {notice}
                </p>
              )}
              {error && (
                <Alert variant="destructive" role="alert">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </div>
          </div>
        ) : null}
      </Panel>
      <Dialog open={stopping} onOpenChange={(o) => !o && !busyRef.current && setStopping(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.stopTitle}</DialogTitle>
            <DialogDescription>{t.stopBody}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setStopping(false)}>
              {t.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy !== null}
              onClick={async () => {
                await run("stop", {});
                setStopping(false);
              }}
            >
              {t.stopConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {plan && target && (
        <PlanDialog
          mode={plan}
          base={base}
          csrfToken={csrfToken}
          target={target}
          status={status}
          busy={busy !== null}
          onSend={(planHash, secrets) => run(plan, { ...target, planHash, ...(secrets.length > 0 ? { secrets } : {}) })}
          onClose={() => !busyRef.current && setPlan(null)}
        />
      )}
    </>
  );
}

/** Upgrade and rollback: the plan is asked on open, the confirm echoes its hash with the private values the new version needs. */
function PlanDialog({
  mode,
  base,
  csrfToken,
  target,
  status,
  busy,
  onSend,
  onClose,
}: {
  mode: "upgrade" | "rollback";
  base: string;
  csrfToken: string;
  target: PlanTarget;
  status: AppStackStatus;
  busy: boolean;
  onSend: (planHash: string, secrets: TypedSecret[]) => Promise<Sent | null>;
  onClose: () => void;
}) {
  const m = useMessages();
  const [diff, setDiff] = useState<AppStackPlanDiffDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  // A typed private value lives only in its field, which is emptied once it is stored or refused as a value.
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const asked = mode === "upgrade" ? (diff?.newSecrets ?? []) : [];

  // A review asked again keeps the old one until the new one arrives: clearing it would unmount the fields and the text typed in them.
  async function load() {
    setLoading(true);
    setAck(false);
    setFieldErrors({});
    try {
      const res = await fetch(`${base}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(target),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.data) setDiff(body.data);
      else {
        setDiff(null);
        const reason = body?.error?.details?.[0]?.reason;
        setError(appStackChangeRefusalText(m, refusalCode(body?.error?.code, reason), reason));
      }
    } catch {
      setDiff(null);
      setError(appStackRefusalText(m, ""));
    }
    setLoading(false);
  }

  // Once per opening: the dialog mounts when it opens.
  useEffect(() => {
    void load();
  }, []);

  async function confirm() {
    if (!diff) return;
    const secrets = asked.map((wanted) => ({ parameterKey: wanted.key, value: inputs.current.get(wanted.key)?.value ?? "" }));
    // The server refuses a value holding a text the panel keeps with no reason a page can show: say it here (ADR-0041),
    // and one shorter than the log reader masks (BUG-43), as the server would.
    const problems = secrets.flatMap((typed): [string, string][] =>
      !typed.value
        ? [[typed.parameterKey, m.apps.wizard.required]]
        : typed.value.length < APP_STACK_SECRET_MIN_LENGTH
          ? [[typed.parameterKey, appStackRefusalText(m, "VALIDATION_ERROR", "value_too_short")]]
          : APP_STACK_PROCESS_MARK_PATTERN.test(typed.value)
            ? [[typed.parameterKey, m.apps.wizard.valueReserved]]
            : [],
    );
    if (problems.length > 0) return setFieldErrors(Object.fromEntries(problems));
    setFieldErrors({});
    setError(null);
    const sent = await onSend(diff.planHash, secrets);
    // Another request was still out: nothing was sent, and nothing leaves a field.
    if (!sent) return;
    if (sent.ok) {
      for (const input of inputs.current.values()) input.value = "";
      return onClose();
    }
    // A value refused as a value leaves its own field only; the others keep what was typed, as on any refusal that is not about a value.
    if (sent.field?.startsWith(SECRET_FIELD)) {
      const key = sent.field.slice(SECRET_FIELD.length);
      const text = appStackSecretRefusalText(m, sent);
      const input = inputs.current.get(key);
      if (input) input.value = "";
      if (asked.some((wanted) => wanted.key === key)) setFieldErrors({ [key]: text });
      else setError(text);
      return;
    }
    if (sent.reason === "plan_changed") {
      setError(m.apps.reasons.plan_changed);
      return load();
    }
    setError(appStackChangeRefusalText(m, sent.code, sent.reason, status));
  }

  const t = mode === "upgrade" ? m.apps.upgrade : m.apps.rollback;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.title}</DialogTitle>
          {mode === "rollback" && <DialogDescription>{m.apps.rollback.body}</DialogDescription>}
        </DialogHeader>
        {(loading || (!diff && !error)) && (
          <p role="status" className="text-body text-muted">
            {m.apps.upgrade.loading}
          </p>
        )}
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {diff && !loading && <PlanDiff diff={diff} m={m} mode={mode} />}
        {asked.length > 0 && (
          <fieldset className="space-y-3">
            <legend className="text-label font-medium text-text-2">{m.apps.upgrade.secretsTitle}</legend>
            <p className="text-body text-muted">{m.apps.upgrade.secretsHint}</p>
            {asked.map((wanted) => {
              const id = `app-upgrade-secret-${wanted.key}`;
              const fieldError = fieldErrors[wanted.key];
              return (
                <div key={wanted.key} className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor={id}>{wanted.label}</Label>
                    <span className="text-body text-muted">{m.apps.secrets.required}</span>
                  </div>
                  <Input
                    id={id}
                    ref={(el) => {
                      if (el) inputs.current.set(wanted.key, el);
                      else inputs.current.delete(wanted.key);
                    }}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    required
                    maxLength={SetAppStackSecretInputSchema.shape.value.maxLength ?? undefined}
                    readOnly={busy}
                    aria-describedby={`${id}-note`}
                    aria-invalid={fieldError !== undefined || undefined}
                  />
                  <p id={`${id}-note`} className="text-body text-muted">
                    {m.apps.wizard.secretHint}
                  </p>
                  {fieldError && (
                    <p role="alert" className="text-body text-down">
                      {fieldError}
                    </p>
                  )}
                </div>
              );
            })}
          </fieldset>
        )}
        {diff?.dataRisk && (
          <div className="flex items-center gap-2">
            <input id="app-plan-ack" type="checkbox" required checked={ack} onChange={(e) => setAck(e.target.checked)} disabled={busy} />
            <Label htmlFor="app-plan-ack">{m.apps.rollback.ack}</Label>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {m.apps.actions.cancel}
          </Button>
          <Button type="button" disabled={busy || loading || !diff || (diff.dataRisk && !ack)} onClick={confirm}>
            {t.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type DiffChange = AppStackPlanDiffDto["components"][number]["change"];

/**
 * The addresses of the plan as the customer reads them: one row per component, with no port number, in the order the
 * components first appear. A component whose routes changed in different ways is one row, updated.
 */
function planAddressRows(ingress: AppStackPlanDiffDto["ingress"]): { key: string; change: DiffChange }[] {
  const byComponent = new Map<string, DiffChange>();
  for (const route of ingress) {
    const seen = byComponent.get(route.componentKey);
    byComponent.set(route.componentKey, seen === undefined || seen === route.change ? route.change : "updated");
  }
  return [...byComponent].map(([key, change]) => ({ key, change }));
}

function PlanDiff({ diff, m, mode }: { diff: AppStackPlanDiffDto; m: Messages; mode: "upgrade" | "rollback" }) {
  const t = m.apps.upgrade;
  // `key` identifies a row; `text` is what it says when that is not the key (two settings may share a label, never a key).
  const list = (title: string, rows: { key: string; text?: string; change: keyof typeof t.change; note?: string }[]) =>
    rows.length > 0 && (
      <div className="space-y-1">
        <h3 className="text-body font-medium">{title}</h3>
        <ul className="space-y-1 text-body">
          {rows.map((r) => (
            <li key={r.key} className="flex flex-wrap items-center gap-2">
              <span className="font-mono">{r.text ?? r.key}</span>
              <Tag>{t.change[r.change]}</Tag>
              {r.note && <span className="text-muted">{r.note}</span>}
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className="space-y-3">
      {list(t.componentsTitle, diff.components.map((c) => ({ key: c.key, change: c.change, note: c.restart ? t.restarts : undefined })))}
      {list(t.dataTitle, diff.volumes)}
      {/* A setting is named by its label (the new version's), never by the key the template uses for it. */}
      {list(t.settingsTitle, diff.parameters.map((p) => ({ key: p.key, text: p.label, change: p.change })))}
      {list(t.addressesTitle, planAddressRows(diff.ingress))}
      {diff.downtime && (
        <Alert variant="warning" role="status">
          <AlertDescription>{t.downtime}</AlertDescription>
        </Alert>
      )}
      {/* A component that keeps data and runs another program version: one line each, by the name the list above shows (issue #214). */}
      {diff.components
        .filter((c) => c.newImageOnData)
        .map((c) => (
          <Alert key={c.key} variant="warning" role="status">
            <AlertTriangle aria-hidden className="h-4 w-4" />
            <AlertDescription>{format(m.apps[mode].newImageOnData, { component: c.key })}</AlertDescription>
          </Alert>
        ))}
      {diff.volumes.some((v) => v.change === "removed") && (
        <Alert variant="destructive" role="status">
          <AlertTriangle aria-hidden className="h-4 w-4" />
          <AlertDescription>{t.dataRemoved}</AlertDescription>
        </Alert>
      )}
      {/* An update replaces the programs, never the data the application keeps (issue #178); going back is not an update. */}
      {mode === "upgrade" && diff.components.some((c) => c.change === "updated") && <p className="text-body text-muted">{t.dataKept}</p>}
      <p className="text-body text-muted">{t.dataWarning}</p>
    </div>
  );
}
