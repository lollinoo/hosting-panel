"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  SITE_TYPE_KEYS,
  TEMPLATE_SOURCE_MAX_BYTES,
  parseTemplateYaml,
  type SiteTemplateValidationDto,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import { CodeEditor, type CodeEditorMarker } from "@/components/admin/code-editor";
import { templateRefusalText } from "@/components/admin/site-template-detail";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { cn } from "@/lib/utils";
import { siteIssueSentence } from "@/lib/template-issues";

export type EditorTarget =
  | { kind: "create"; name: string; description: string }
  | { kind: "version"; templateId: string; archived: boolean };

type TemplatesMessages = Messages["admin"]["templates"];
type ValidationIssue = SiteTemplateValidationDto["errors"][number];

/**
 * What a problem says: the console's sentence for its code, in the console's language; the API's English `message` only
 * for a code the console does not know (a newer API, or a failure the check does not list), or for a sentence whose value
 * (the volume to mount, the PHP versions, the runtime key, the CPU range) the editor's chosen `module` cannot give, or whose
 * variable the API did not send. The variable comes from the issue's own field, never from the message.
 */
function issueMessage(t: TemplatesMessages, issue: { code: string; message: string; variable?: string }, module?: string): string {
  return siteIssueSentence(t, issue.code, module, issue.variable) ?? issue.message;
}

const markersOf = (t: TemplatesMessages, parsed: ReturnType<typeof parseTemplateYaml>): CodeEditorMarker[] =>
  parsed.ok ? [] : parsed.errors.map((e) => ({ line: e.line, message: issueMessage(t, e) }));

/** The client syntax pass: the parser's error as a marker, nothing when the source parses. */
export function syntaxMarkers(t: TemplatesMessages, source: string): CodeEditorMarker[] {
  return markersOf(t, parseTemplateYaml(source));
}

/** The limit in the unit the sentences give it, read from the contracts so the copy never holds the number. */
const SOURCE_KIB = TEMPLATE_SOURCE_MAX_BYTES / 1024;

/** The schema's bound on the source, counted the way the schema counts it: UTF-8 bytes, not characters. */
export function sourceTooLarge(source: string): boolean {
  return new TextEncoder().encode(source).length > TEMPLATE_SOURCE_MAX_BYTES;
}

/** The server's errors that have a line become markers; the others only appear in the list. */
export function validationMarkers(t: TemplatesMessages, errors: readonly ValidationIssue[], module?: string): CodeEditorMarker[] {
  return errors.flatMap((e) => (typeof e.line === "number" ? [{ line: e.line, message: issueMessage(t, e, module) }] : []));
}

/** "Riga 3, colonna 5 · services.app.ports · …": the position, the path and the sentence, whichever exist. */
export function validationErrorText(t: TemplatesMessages, e: ValidationIssue, module?: string): string {
  const at = typeof e.line === "number" ? format(t.editor.errorAt, { line: e.line, column: e.column ?? 1 }) : null;
  return [at, e.path, issueMessage(t, e, module)].filter(Boolean).join(" · ");
}

export function canSave(s: {
  source: string;
  initialSource: string;
  syntaxOk: boolean;
  target: EditorTarget;
  name: string;
  busy: boolean;
}): boolean {
  if (s.busy || !s.syntaxOk || s.source.trim() === "") return false;
  return s.target.kind === "create" ? s.name.trim() !== "" : !s.target.archived && s.source !== s.initialSource;
}

/** The YAML editor of a template: instant syntax feedback, the server's validation with a preview, and the save. */
export function SiteTemplateEditor({
  csrfToken,
  module,
  initialSource,
  target,
}: {
  csrfToken: string;
  module: SiteTypeKey;
  initialSource: string;
  target: EditorTarget;
}) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.templates;
  const e = t.editor;
  const keys = useRef<Record<string, string>>({});
  const [source, setSource] = useState(initialSource);
  const [name, setName] = useState(target.kind === "create" ? target.name : "");
  const [description, setDescription] = useState(target.kind === "create" ? target.description : "");
  const [chosen, setChosen] = useState<SiteTypeKey>(module);
  const [makeDefault, setMakeDefault] = useState(true);
  const [busy, setBusy] = useState<"validate" | "save" | null>(null);
  const [result, setResult] = useState<SiteTemplateValidationDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const parsed = parseTemplateYaml(source);
  const tooLarge = sourceTooLarge(source);
  const tooLargeText = format(e.tooLarge, { sourceKiB: SOURCE_KIB });
  // The parser refuses a source over the bound too, in English: the editor says it in the reader's language.
  const syntax = tooLarge ? [{ line: 1, message: tooLargeText }] : markersOf(t, parsed);
  const syntaxOk = parsed.ok;
  const archived = target.kind === "version" && target.archived;

  // A result describes the source it was made for: any edit drops it, so a stale preview is never shown.
  function edit(change: () => void) {
    change();
    setResult(null);
    setError(null);
  }

  /** Asks the server to validate the source; keeps its answer on the page, or the reason it could not. Resolves to the answer, or null. */
  async function check() {
    // The schema refuses it, so sending it only brings back a sentence that does not say why.
    if (tooLarge) {
      setError(tooLargeText);
      return null;
    }
    try {
      const res = await fetch("/api/admin/site-templates/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ module: chosen, source }),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: SiteTemplateValidationDto;
        error?: { code?: string; details?: { reason?: string }[] };
      } | null;
      if (res.ok && body?.data) {
        setResult(body.data);
        return body.data;
      }
      setError(errorMessage(m, refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason)));
    } catch {
      setError(errorMessage(m, ""));
    }
    return null;
  }

  async function validate() {
    setBusy("validate");
    setError(null);
    await check();
    setBusy(null);
  }

  async function save() {
    setBusy("save");
    setError(null);
    if ((await check())?.valid) {
      // The key is named by the body: a retry sends the same key, an edited body a new one. Only the version route replays it;
      // the create route ignores it, so a create sent again after a lost reply may find the template already there (below).
      const body =
        target.kind === "create"
          ? { module: chosen, name: name.trim(), description: description.trim() || undefined, source }
          : { source, makeDefault };
      const url = target.kind === "create" ? "/api/admin/site-templates" : `/api/admin/site-templates/${target.templateId}/versions`;
      const action = `${url}:${JSON.stringify(body)}`;
      const retried = Object.hasOwn(keys.current, action); // an earlier attempt of this very save got no answer
      const sent = await keyedSend(keys.current, csrfToken, action, "POST", url, body);
      if (sent.ok) {
        // Stay busy while the page changes, so a second click cannot save twice.
        if (target.kind === "create") {
          const id = (sent.data as { data?: { id?: string } } | null)?.data?.id;
          router.push(id ? `/admin/templates/${id}` : "/admin/templates");
        } else {
          router.push(`/admin/templates/${target.templateId}`);
          router.refresh();
        }
        return;
      }
      // A refusal the check did not see: ask again, so the located errors show.
      if (sent.code === "VALIDATION_ERROR") await check();
      // The name is taken by the template the lost attempt created, most likely: not a clash to fix by renaming (that would add a copy).
      else if (target.kind === "create" && retried && sent.code === "ALREADY_EXISTS" && sent.reason === "name_taken") setError(e.createRetried);
      else setError(templateRefusalText(m, sent));
    }
    setBusy(null);
  }

  const markers = [...syntax, ...(result ? validationMarkers(t, result.errors, chosen) : [])];
  const syntaxError = parsed.ok ? null : parsed.errors[0];

  return (
    <div className="max-w-3xl space-y-6">
      {target.kind === "create" && (
        <div className="space-y-4">
          <FieldRow columns="minmax(0,1fr) minmax(0,16rem)">
            <FieldRowField label={e.name} htmlFor="template-name">
              <Input id="template-name" value={name} maxLength={80} onChange={(ev) => setName(ev.target.value)} />
            </FieldRowField>
            <FieldRowField label={e.module} htmlFor="template-module">
              <NativeSelect id="template-module" value={chosen} onChange={(ev) => edit(() => setChosen(ev.target.value as SiteTypeKey))}>
                {SITE_TYPE_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {(t.modules as Record<string, string>)[key] ?? key}
                  </option>
                ))}
              </NativeSelect>
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="minmax(0,1fr)">
            <FieldRowField label={e.description} htmlFor="template-description">
              <Textarea
                id="template-description"
                rows={2}
                maxLength={500}
                value={description}
                onChange={(ev) => setDescription(ev.target.value)}
              />
            </FieldRowField>
          </FieldRow>
        </div>
      )}
      <div>
        <Label htmlFor="template-source" className="mb-1.5">
          {e.source}
        </Label>
        <CodeEditor
          id="template-source"
          value={source}
          onChange={(next) => edit(() => setSource(next))}
          markers={markers}
          label={e.source}
          describedBy="template-source-hint template-source-status"
          // Read-only while a request is out, so an answer never describes text that has changed since.
          readOnly={archived || busy !== null}
        />
        <p id="template-source-hint" className="mt-1.5 text-caption text-muted">
          {e.keyboardHint}
        </p>
        <p id="template-source-status" role="status" className={cn("mt-1.5 text-caption", tooLarge || syntaxError ? "text-down" : "text-muted")}>
          {tooLarge
            ? tooLargeText
            : syntaxError
              ? format(e.syntaxError, { line: syntaxError.line, column: syntaxError.column, message: issueMessage(t, syntaxError) })
              : e.syntaxOk}
        </p>
      </div>
      {target.kind === "version" &&
        (archived ? (
          <Alert variant="warn" role="status">
            <AlertDescription>{t.detail.archivedNotice}</AlertDescription>
          </Alert>
        ) : (
          <div className="flex items-center gap-2">
            <input type="checkbox" id="template-make-default" checked={makeDefault} onChange={(ev) => setMakeDefault(ev.target.checked)} />
            <Label htmlFor="template-make-default">{e.makeDefault}</Label>
          </div>
        ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy !== null || !syntaxOk} onClick={validate}>
          {busy === "validate" ? e.validating : e.validate}
        </Button>
        <Button
          type="button"
          disabled={!canSave({ source, initialSource, syntaxOk, target, name, busy: busy !== null })}
          onClick={save}
        >
          {busy === "save" ? e.saving : target.kind === "create" ? e.saveCreate : e.save}
        </Button>
      </div>
      {error && (
        <Alert variant="down" role="alert">
          <AlertDescription>
            {error}
            {error === e.createRetried && (
              <>
                {" "}
                <Link href="/admin/templates" className="underline">
                  {t.back}
                </Link>
              </>
            )}
          </AlertDescription>
        </Alert>
      )}
      {result &&
        (result.valid ? (
          <div className="space-y-6">
            <Alert variant="ok" role="status">
              <AlertDescription>{e.valid}</AlertDescription>
            </Alert>
            <Panel title={e.preview}>
              <pre className="max-h-96 overflow-auto p-5 font-mono text-caption text-foreground">{JSON.stringify(result.preview, null, 2)}</pre>
            </Panel>
          </div>
        ) : (
          <Alert variant="down" role="alert">
            <AlertDescription>
              <p>{e.invalid}</p>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {result.errors.map((issue, i) => (
                  <li key={i}>{validationErrorText(t, issue, chosen)}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ))}
    </div>
  );
}
