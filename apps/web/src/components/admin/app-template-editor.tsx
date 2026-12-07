"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SLUG_PATTERN,
  appTemplateSecretGenerate,
  isBuiltInAppTemplateSlug,
  parseTemplateYaml,
  type AppTemplateIssue,
  type AppTemplateValidationDto,
} from "@hosting-panel/contracts";
import { CodeEditor, type CodeEditorMarker } from "@/components/admin/code-editor";
import { appTemplateRefusalText } from "@/components/admin/app-template-text";
import { createInAppNavigationHandler } from "@/components/customer/file-uploads";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Panel } from "@/components/ui/panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appIssueSentence } from "@/lib/template-issues";
import { cn } from "@/lib/utils";

export type AppEditorTarget = { kind: "create" } | { kind: "version"; templateId: string; archived: boolean };

type AppTemplatesMessages = Messages["admin"]["appTemplates"];
type EditorMessages = AppTemplatesMessages["editor"];

/** The limit in the unit the sentences give it, read from the contracts so the copy never holds the number. */
const SOURCE_KIB = APP_TEMPLATE_LIMITS.sourceBytes / 1024;

/** The schema's bound on the source, counted the way the schema counts it: UTF-8 bytes, not characters. */
export function appSourceTooLarge(source: string): boolean {
  return new TextEncoder().encode(source).length > APP_TEMPLATE_LIMITS.sourceBytes;
}

/**
 * What an issue says: the console's sentence for its code, in the console's language; the API's English `message` only for
 * a code the console does not know (a newer API).
 */
function appIssueMessage(t: AppTemplatesMessages, i: Pick<AppTemplateIssue, "code" | "message">): string {
  return appIssueSentence(t, i.code) ?? i.message;
}

/** Gutter markers of the server issues that carry a line. */
export function appIssueMarkers(t: AppTemplatesMessages, issues: readonly AppTemplateIssue[]): CodeEditorMarker[] {
  return issues.flatMap((i) => (i.line !== undefined ? [{ line: i.line, message: `${i.code}: ${appIssueMessage(t, i)}` }] : []));
}

/** "Riga 3, colonna 5 · services.web.image · IMAGE_NOT_ALLOWLISTED · <sentence>"; missing parts omitted, column only with a line. */
export function appIssueText(t: AppTemplatesMessages, i: AppTemplateIssue): string {
  const at =
    i.line === undefined
      ? null
      : [format(t.editor.line, { line: i.line }), i.column === undefined ? null : format(t.editor.column, { column: i.column })]
          .filter(Boolean)
          .join(", ");
  return [at, i.path, i.code, appIssueMessage(t, i)].filter(Boolean).join(" · ");
}

export function canSaveAppTemplate(s: { source: string; syntaxOk: boolean; busy: boolean; archived: boolean; slug: string | null }): boolean {
  if (s.busy || !s.syntaxOk || s.archived || s.source.trim() === "") return false;
  return s.slug === null || (APP_TEMPLATE_SLUG_PATTERN.test(s.slug) && !isBuiltInAppTemplateSlug(s.slug));
}

/** The «default» cell of a parameter: never the value of a secret, and for a secret the platform generates, how it is made. */
export function appParameterDefaultText(t: EditorMessages, p: AppTemplateValidationDto["parameters"][number]): string {
  if (p.type !== "secret") return String(p.default);
  const generate = appTemplateSecretGenerate(p);
  return generate === null ? t.secretNoDefault : format(t.secretGenerated, { kind: generate.kind, length: generate.length });
}

/** The issues as a list; also shown by the edit page for a stored version that no longer passes. */
export function AppIssueList({ issues }: { issues: readonly AppTemplateIssue[] }) {
  const t = useMessages().admin.appTemplates;
  return (
    <ul className="mt-2 list-disc space-y-1 pl-5">
      {issues.map((issue, i) => (
        <li key={i}>{appIssueText(t, issue)}</li>
      ))}
    </ul>
  );
}

/**
 * The editor of an application template source (HCP-STACK/v1 or v2): instant syntax feedback, the server's validation
 * with the sanitised plan, and the save. `initialResult` is the server's verdict on `initialSource` when the caller
 * already has it (the Compose import): the editor then opens with it, and the first edit drops it like any other.
 * A source that differs from `initialSource` is never dropped without a confirm: closing the page and following a
 * link ask, and `onDirtyChange` tells the parent, which asks before it removes the editor itself.
 * `saveBlockedReason` lets the parent hold the save back: given the parameters of a valid verdict, it answers why the
 * template cannot be created yet, or null. The reason is shown and the save stays off while it holds.
 */
export function AppTemplateEditor({
  csrfToken,
  initialSource,
  initialResult = null,
  target,
  onDirtyChange,
  saveBlockedReason,
}: {
  csrfToken: string;
  initialSource: string;
  initialResult?: AppTemplateValidationDto | null;
  target: AppEditorTarget;
  onDirtyChange?: (dirty: boolean) => void;
  saveBlockedReason?: (parameters: AppTemplateValidationDto["parameters"]) => string | null;
}) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.appTemplates;
  const e = t.editor;
  const [source, setSource] = useState(initialSource);
  const [result, setResult] = useState<AppTemplateValidationDto | null>(initialResult);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"validate" | "save" | null>(null);
  const [makeDefault, setMakeDefault] = useState(true);
  const [slug, setSlug] = useState("");
  const [unchanged, setUnchanged] = useState(false);
  const keys = useRef<Record<string, string>>({});
  const leaving = useRef(false);

  const dirty = source !== initialSource;
  // The parent hears it while the editor is on the page, and hears "clean" when the editor goes.
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty]);
  // Like the upload guard: the browser asks before the page closes, a capture-phase click asks before a link of the app.
  useEffect(() => {
    if (!dirty) return;
    const warn = (ev: BeforeUnloadEvent) => {
      if (leaving.current) return;
      ev.preventDefault();
      ev.returnValue = e.discard;
    };
    const guard = createInAppNavigationHandler({
      hasActive: () => !leaving.current,
      getWarning: () => e.discard,
      confirm: (message) => window.confirm(message),
      currentOrigin: window.location.origin,
      currentHref: window.location.href,
    });
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", guard, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", guard, true);
    };
  }, [dirty, e.discard]);

  const parsed = parseTemplateYaml(source);
  const syntaxError = parsed.ok ? null : parsed.errors[0];
  const tooLarge = appSourceTooLarge(source);
  const tooLargeText = format(e.tooLarge, { sourceKiB: SOURCE_KIB });
  const archived = target.kind === "version" && target.archived;
  // Taken: the server said so, or the slug is a built-in's (reserved, as the server knows it too: no request needed).
  const slugRefused = error === t.reasons.slug_taken;
  const slugTaken = slugRefused || (target.kind === "create" && isBuiltInAppTemplateSlug(slug));
  const slugInvalid = slugTaken || (slug !== "" && !APP_TEMPLATE_SLUG_PATTERN.test(slug));
  // Known only for a verdict: after an edit the next check decides, and save() asks again on its fresh answer.
  const heldBack = result?.valid ? (saveBlockedReason?.(result.parameters) ?? null) : null;

  // A result describes the source it was made for: any edit drops it, so a stale preview is never shown.
  function edit(next: string) {
    setSource(next);
    setResult(null);
    setError(null);
    setUnchanged(false);
  }

  /** Asks the server to validate the source; keeps its answer on the page, or the reason it could not. Resolves to the answer, or null. */
  async function check() {
    // The schema refuses it, so sending it only brings back a sentence that does not say why.
    if (tooLarge) {
      setError(tooLargeText);
      return null;
    }
    try {
      const res = await fetch("/api/admin/app-templates/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ source }),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: AppTemplateValidationDto;
        error?: { code?: string; details?: { reason?: string }[] };
      } | null;
      if (res.ok && body?.data) {
        setResult(body.data);
        return body.data;
      }
      const reason = body?.error?.details?.[0]?.reason;
      setError(appTemplateRefusalText(m, refusalCode(body?.error?.code, reason), reason));
    } catch {
      setError(m.errors.generic);
    }
    return null;
  }

  async function validate() {
    setBusy("validate");
    setError(null);
    await check();
    setBusy(null);
  }

  /** The source is stored and the page is about to change by itself: nothing is lost, so nothing asks. */
  function leave() {
    leaving.current = true;
    onDirtyChange?.(false);
  }

  async function save() {
    setBusy("save");
    setError(null);
    setUnchanged(false);
    const checked = await check();
    if (checked?.valid && (saveBlockedReason?.(checked.parameters) ?? null) === null) {
      // The key is named by the body: a retry after a lost reply sends the same key, an edited body a new one.
      const body = target.kind === "create" ? { slug, source } : { source, makeDefault };
      const url = target.kind === "create" ? "/api/admin/app-templates" : `/api/admin/app-templates/${target.templateId}/versions`;
      const action = `${url}:${JSON.stringify(body)}`;
      const retried = Object.hasOwn(keys.current, action);
      const sent = await keyedSend(keys.current, csrfToken, action, "POST", url, body);
      if (sent.ok) {
        const data = (sent.data as { data?: { id?: string; created?: boolean } } | null)?.data;
        // Stay busy while the page changes, so a second click cannot save twice.
        if (target.kind === "create") {
          leave();
          return router.push(`/admin/templates/apps/${encodeURIComponent(data?.id ?? "")}`);
        }
        if (data?.created !== false) {
          leave();
          router.push(`/admin/templates/apps/${encodeURIComponent(target.templateId)}`);
          return router.refresh();
        }
        setUnchanged(true);
      } else if (sent.code === "VALIDATION_ERROR") await check();
      // After a lost reply the slug is most likely taken by the template that attempt created.
      else if (sent.code === "ALREADY_EXISTS" && sent.reason === "slug_taken") setError(retried ? e.createRetried : t.reasons.slug_taken);
      else setError(appTemplateRefusalText(m, sent.code, sent.reason));
    }
    setBusy(null);
  }

  // The parser's own message is English: the editor says what is wrong in the reader's language, by the error's code.
  const syntaxMessage = syntaxError ? appIssueMessage(t, syntaxError) : "";
  // The parser refuses a source over the bound too, in English: the editor says it in the reader's language.
  const markers = [
    ...(tooLarge ? [{ line: 1, message: tooLargeText }] : syntaxError ? [{ line: syntaxError.line, message: syntaxMessage }] : []),
    ...(result ? appIssueMarkers(t, result.issues) : []),
  ];

  return (
    <div className="max-w-3xl space-y-6">
      {target.kind === "create" && (
        <FieldRow columns="minmax(0,24rem)">
          <FieldRowField
            label={e.slug}
            htmlFor="app-template-slug"
            help={e.slugHint}
            helpId="app-template-slug-hint"
            // A taken slug is the server's answer to a click on the save, so it is announced; a malformed one shows the rule in the error colour.
            error={slugTaken ? <span role="alert">{t.reasons.slug_taken}</span> : slugInvalid ? e.slugHint : null}
            errorId="app-template-slug-error"
          >
            <Input
              id="app-template-slug"
              value={slug}
              maxLength={48}
              spellCheck={false}
              aria-invalid={slugInvalid}
              aria-describedby={slugInvalid ? "app-template-slug-error" : "app-template-slug-hint"}
              onChange={(ev) => {
                setSlug(ev.target.value);
                setError(null);
              }}
            />
          </FieldRowField>
        </FieldRow>
      )}
      <div>
        <Label htmlFor="app-template-source" className="mb-1.5">
          {e.source}
        </Label>
        <CodeEditor
          id="app-template-source"
          value={source}
          onChange={edit}
          markers={markers}
          label={e.source}
          describedBy="app-template-source-hint app-template-source-status"
          // Read-only while a request is out, so an answer never describes text that has changed since.
          readOnly={archived || busy !== null}
        />
        <p id="app-template-source-hint" className="mt-1.5 text-caption text-muted">
          {format(e.sourceHint, { sourceKiB: SOURCE_KIB })}
        </p>
        <p id="app-template-source-status" role="status" className={cn("mt-1.5 text-caption", tooLarge || syntaxError ? "text-down" : "text-muted")}>
          {tooLarge
            ? tooLargeText
            : syntaxError
              ? format(e.syntaxError, { line: syntaxError.line, column: syntaxError.column, message: syntaxMessage })
              : e.syntaxOk}
        </p>
      </div>
      {target.kind === "version" &&
        (archived ? (
          <Alert variant="warn" role="status">
            <AlertDescription>{e.archived}</AlertDescription>
          </Alert>
        ) : (
          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="app-template-make-default"
              checked={makeDefault}
              onChange={(ev) => setMakeDefault(ev.target.checked)}
            />
            <Label htmlFor="app-template-make-default">{e.makeDefault}</Label>
          </div>
        ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy !== null || syntaxError !== null} onClick={validate}>
          {busy === "validate" ? e.validating : e.validate}
        </Button>
        <Button
          type="button"
          disabled={
            heldBack !== null ||
            !canSaveAppTemplate({
              source,
              syntaxOk: syntaxError === null,
              busy: busy !== null,
              archived,
              slug: target.kind === "create" ? slug : null,
            })
          }
          onClick={save}
        >
          {busy === "save" ? e.saving : target.kind === "create" ? e.saveCreate : e.save}
        </Button>
      </div>
      {heldBack !== null && (
        <Alert variant="warn" role="status">
          <AlertDescription>{heldBack}</AlertDescription>
        </Alert>
      )}
      {unchanged && (
        <Alert role="status">
          <AlertDescription>{e.unchanged}</AlertDescription>
        </Alert>
      )}
      {error && !slugRefused && (
        <Alert variant="down" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {result &&
        (result.valid ? (
          <div className="space-y-6">
            <Alert variant="ok" role="status">
              <AlertDescription>{e.valid}</AlertDescription>
            </Alert>
            {result.parameters.length > 0 && (
              <Panel title={e.parameters}>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{e.paramKey}</TableHead>
                      <TableHead className="hidden sm:table-cell">{e.paramLabel}</TableHead>
                      <TableHead className="hidden sm:table-cell">{e.paramType}</TableHead>
                      <TableHead>{e.paramCustomer}</TableHead>
                      <TableHead className="hidden md:table-cell">{e.paramDefault}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.parameters.map((p) => (
                      <TableRow key={p.key}>
                        <TableCell className="font-mono">{p.key}</TableCell>
                        <TableCell className="hidden sm:table-cell">{p.label}</TableCell>
                        <TableCell className="hidden font-mono sm:table-cell">{p.type}</TableCell>
                        <TableCell>{p.customer ? e.customerYes : e.customerNo}</TableCell>
                        <TableCell className="hidden font-mono md:table-cell">{appParameterDefaultText(e, p)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Panel>
            )}
            <Panel title={e.preview}>
              <pre className="max-h-96 overflow-auto p-5 font-mono text-caption text-foreground">{JSON.stringify(result.preview, null, 2)}</pre>
              <p className="border-t px-5 py-3 text-caption text-muted">{e.previewHint}</p>
            </Panel>
          </div>
        ) : (
          <Alert variant="down" role="alert">
            <AlertDescription>
              <p>{e.invalid}</p>
              <AppIssueList issues={result.issues} />
            </AlertDescription>
          </Alert>
        ))}
    </div>
  );
}
