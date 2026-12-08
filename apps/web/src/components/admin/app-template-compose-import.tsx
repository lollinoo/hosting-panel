"use client";

import { useRef, useState } from "react";
import {
  APP_TEMPLATE_LIMITS,
  COMPOSE_IMPORT_FILLED_BY,
  appTemplateSecretGenerate,
  parseTemplateYaml,
  type AppTemplateValidationDto,
  type ComposeImportDto,
  type ComposeImportFilledBy,
  type ComposeImportLevel,
  type ComposeImportNoteDto,
  type ImportComposeParameter,
} from "@hosting-panel/contracts";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";
import { appTemplateRefusalText } from "@/components/admin/app-template-text";
import { CodeEditor } from "@/components/admin/code-editor";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";

const IMPORT_URL = "/api/admin/app-templates/import-compose";

/** Most serious first: what stops the import, what the draft lost, what it changed, what is only a remark. */
const LEVEL_ORDER: readonly ComposeImportLevel[] = ["refused", "dropped", "changed", "info"];

/** "services.db.image · IMAGE_PINNED · <message>"; a note about the whole file has no path. */
export function composeNoteText(note: ComposeImportNoteDto): string {
  return [note.path, note.code, note.message].filter(Boolean).join(" · ");
}

/** The notes of a report by level, most serious first, each level in the importer's order; an empty level is left out. */
export function composeReportGroups(report: readonly ComposeImportNoteDto[]): { level: ComposeImportLevel; notes: ComposeImportNoteDto[] }[] {
  return LEVEL_ORDER.map((level) => ({ level, notes: report.filter((note) => note.level === level) })).filter((group) => group.notes.length > 0);
}

/** The limit in the unit the sentences give it, read from the contracts so the copy never holds the number. */
const SOURCE_KIB = APP_TEMPLATE_LIMITS.sourceBytes / 1024;

/** The API's bound on the file, counted the way the API counts it. */
export function composeTooLarge(compose: string): boolean {
  return new TextEncoder().encode(compose).length > APP_TEMPLATE_LIMITS.sourceBytes;
}

export function canImportCompose(s: { compose: string; busy: boolean }): boolean {
  return !s.busy && s.compose.trim() !== "" && !composeTooLarge(s.compose);
}

/** A name or a label as the API takes it: no control character, no space at either end. */
const plainText = (text: string): string => text.replace(/\p{Cc}+/gu, " ").trim();

/**
 * The request for the pasted file: a blank name and the «from the file» category are not sent, so the file's own apply.
 * The administrator's choices about the parameters go along only when there are some.
 */
export function composeImportBody(s: {
  compose: string;
  name: string;
  category: string;
  parameters?: readonly ImportComposeParameter[] | undefined;
}): { compose: string; name?: string; category?: string; parameters?: ImportComposeParameter[] } {
  const name = plainText(s.name);
  return {
    compose: s.compose,
    ...(name === "" ? {} : { name }),
    ...(s.category === "" ? {} : { category: s.category }),
    ...(s.parameters === undefined || s.parameters.length === 0 ? {} : { parameters: [...s.parameters] }),
  };
}

type DraftParameter = AppTemplateValidationDto["parameters"][number];
/** What the Parameters step edits: the label of a parameter and, for a secret, who fills it in (null: not a secret). */
export type ComposeParameterRow = { key: string; label: string; filledBy: ComposeImportFilledBy | null };

/** One row per parameter of the draft, as the draft has it now. */
export function composeParameterRows(parameters: readonly DraftParameter[]): ComposeParameterRow[] {
  return parameters.map((p) => ({
    key: p.key,
    label: p.label,
    filledBy: p.type !== "secret" ? null : appTemplateSecretGenerate(p) === null ? "customer" : "platform",
  }));
}

/** The choices of the step as the import takes them: the label for every parameter, who fills in for every secret. */
export function composeOverrides(rows: readonly ComposeParameterRow[]): ImportComposeParameter[] {
  return rows.map((row) => ({ key: row.key, label: plainText(row.label), ...(row.filledBy === null ? {} : { filledBy: row.filledBy }) }));
}

/** The parameters whose label is still one the importer wrote (a variable name), by key: the customer must not read it. */
export function composeRawLabelKeys(raw: ReadonlySet<string>, parameters: readonly DraftParameter[]): string[] {
  return parameters.filter((p) => raw.has(p.label)).map((p) => p.key);
}

/** The API refuses a blank label, so the step does not send one. */
export function canApplyCompose(rows: readonly ComposeParameterRow[]): boolean {
  return rows.length > 0 && rows.every((row) => plainText(row.label) !== "");
}

const asMap = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The top-level key of a draft source as the template reader sees it; undefined when the source does not parse. */
function draftSection(source: string, key: string): unknown {
  const parsed = parseTemplateYaml(source);
  return parsed.ok ? asMap(parsed.value)?.[key] : undefined;
}

/** The labels the importer gave to the parameters of a draft source (the names of the variables of the file), valid or not. */
export function composeDraftLabels(source: string): string[] {
  const parameters = draftSection(source, "x-hp-parameters");
  if (!Array.isArray(parameters)) return [];
  return parameters.flatMap((p) => {
    const label = asMap(p)?.label;
    return typeof label === "string" ? [label] : [];
  });
}

/** The category of a draft source: the file's own or the one the administrator asked for. */
export function composeDraftCategory(source: string): string | null {
  const category = asMap(draftSection(source, "x-hp-stack"))?.category;
  return typeof category === "string" ? category : null;
}

/** Why an import gave no report. The import stores nothing, so an answer that never arrived lost nothing. */
export function composeImportRefusalText(m: Messages, status: number, code: string, reason?: string): string {
  const i = m.admin.appTemplates.importer;
  if (code === "DOCKER_ENGINE_UNAVAILABLE") return i.lookupFailed;
  if (status === 502 || status === 504) return i.noAnswer;
  return appTemplateRefusalText(m, code, reason);
}

/** What the importer did with the file, grouped by how much it matters. */
export function ComposeReport({ report }: { report: readonly ComposeImportNoteDto[] }) {
  const i = useMessages().admin.appTemplates.importer;
  return (
    <div className="space-y-3">
      {composeReportGroups(report).map(({ level, notes }) => (
        <div key={level} className="space-y-1.5">
          <p className="text-body font-medium">{format(i.level[level], { n: notes.length })}</p>
          <ul className="list-disc space-y-1 pl-5 text-body">
            {notes.map((note, index) => (
              <li key={index}>{composeNoteText(note)}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/**
 * The step between the report and the draft: the importer labels a parameter with the name of the variable of the file,
 * and the customer reads the label. The administrator writes the labels and chooses who fills in each secret; Apply
 * imports the file again with those choices, so the source stays what the importer wrote and nobody edits YAML.
 */
export function ComposeParameters({ parameters, onApply }: { parameters: readonly DraftParameter[]; onApply: (overrides: ImportComposeParameter[]) => void }) {
  const t = useMessages().admin.appTemplates;
  const i = t.importer;
  const [rows, setRows] = useState(composeParameterRows(parameters));
  const change = (key: string, part: Partial<ComposeParameterRow>) => setRows(rows.map((row) => (row.key === key ? { ...row, ...part } : row)));
  const filledByText = { platform: i.filledByPlatform, customer: i.filledByCustomer } satisfies Record<ComposeImportFilledBy, string>;
  return (
    <Panel title={i.parameters}>
      <p className="border-b px-5 py-3 text-caption text-muted">{i.parametersHint}</p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="hidden sm:table-cell">{t.editor.paramKey}</TableHead>
            <TableHead>{t.editor.paramLabel}</TableHead>
            <TableHead>{i.filledBy}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="hidden font-mono sm:table-cell">{row.key}</TableCell>
              <TableCell>
                <Input
                  value={row.label}
                  maxLength={APP_TEMPLATE_LIMITS.parameterLabel}
                  aria-label={format(i.labelOf, { key: row.key })}
                  onChange={(ev) => change(row.key, { label: ev.target.value })}
                />
                {/* The key column waits for sm, so on a phone the key is a line under the label: every row names its parameter. */}
                <p className="mt-1 break-all font-mono text-caption text-muted sm:hidden">{row.key}</p>
              </TableCell>
              <TableCell>
                {row.filledBy === null ? (
                  <span className="text-muted">{i.notSecret}</span>
                ) : (
                  <NativeSelect
                    value={row.filledBy}
                    aria-label={format(i.filledByOf, { key: row.key })}
                    onChange={(ev) => change(row.key, { filledBy: ev.target.value as ComposeImportFilledBy })}
                  >
                    {COMPOSE_IMPORT_FILLED_BY.map((who) => (
                      <option key={who} value={who}>
                        {filledByText[who]}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="flex justify-end border-t px-5 py-3">
        <Button type="button" disabled={!canApplyCompose(rows)} onClick={() => onApply(composeOverrides(rows))}>
          {i.apply}
        </Button>
      </div>
    </Panel>
  );
}

/**
 * «Importa da Compose»: the administrator pastes a Compose file, the API answers with a draft template and the report of
 * what it changed, and the draft continues in the template editor, which is where it is saved. Nothing is stored before
 * that, here or on the server.
 */
export function AppTemplateComposeImport({ csrfToken }: { csrfToken: string }) {
  const m = useMessages();
  const t = m.admin.appTemplates;
  const i = t.importer;
  const [compose, setCompose] = useState("");
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<ComposeImportDto | null>(null);
  // Whether the editor holds a source that differs from the draft; it tells us, and a ref needs no render.
  const edited = useRef(false);
  // The labels the importer wrote for the file as pasted: the variable names. They stay the ones to replace through every Apply.
  const rawLabels = useRef<ReadonlySet<string>>(new Set());
  // The choices of the last Apply: a new import of the same file (another category) keeps them.
  const applied = useRef<readonly ImportComposeParameter[] | undefined>(undefined);

  // A report describes the file it was made for: an edit drops it.
  function edit(next: string) {
    setCompose(next);
    setAnswer(null);
    setError(null);
  }

  async function run(parameters?: readonly ImportComposeParameter[]) {
    applied.current = parameters;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const res = await fetch(IMPORT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(composeImportBody({ compose, name, category, parameters })),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: ComposeImportDto;
        error?: { code?: string; details?: { reason?: string }[] };
      } | null;
      const reason = body?.error?.details?.[0]?.reason;
      if (res.ok && body?.data) {
        if (parameters === undefined) rawLabels.current = new Set(body.data.source === null ? [] : composeDraftLabels(body.data.source));
        setAnswer(body.data);
      } else setError(composeImportRefusalText(m, res.status, refusalCode(body?.error?.code, reason), reason));
    } catch {
      setError(m.errors.generic);
    }
    setBusy(false);
  }

  // The import runs again and replaces the draft, so what was edited in it would be lost.
  function importAgain(parameters?: readonly ImportComposeParameter[]) {
    if (edited.current && !window.confirm(t.editor.discard)) return;
    return run(parameters);
  }

  if (answer !== null && answer.source !== null) {
    const invalid = answer.validation !== null && !answer.validation.valid;
    const draftCategory = composeDraftCategory(answer.source);
    const unknownCategory = draftCategory !== null && !Object.hasOwn(t.category, draftCategory) ? draftCategory : null;
    return (
      <div className="max-w-3xl space-y-6">
        <Alert variant={invalid ? "warn" : "ok"} role="status">
          <AlertDescription>{invalid ? i.draftInvalid : i.draftReady}</AlertDescription>
        </Alert>
        {answer.report.length > 0 && (
          <Panel title={i.report}>
            <div className="p-5">
              <ComposeReport report={answer.report} />
            </div>
          </Panel>
        )}
        {answer.validation !== null && answer.validation.parameters.length > 0 && (
          <ComposeParameters parameters={answer.validation.parameters} onApply={importAgain} />
        )}
        {unknownCategory !== null && (
          <Panel title={i.categoryChoose}>
            <div className="space-y-4 p-5">
              <Alert variant="warn" role="status">
                <AlertDescription>{format(i.categoryUnknown, { category: unknownCategory })}</AlertDescription>
              </Alert>
              <FieldRow columns="minmax(0,24rem)">
                <FieldRowField label={i.category} htmlFor="compose-import-draft-category">
                  <NativeSelect id="compose-import-draft-category" value={category} onChange={(ev) => setCategory(ev.target.value)}>
                    <option value="">{i.categoryChoose}</option>
                    {Object.entries(t.category).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </NativeSelect>
                </FieldRowField>
              </FieldRow>
              <div className="flex justify-end">
                <Button type="button" variant="outline" disabled={category === ""} onClick={() => importAgain(applied.current)}>
                  <ACTION_ICON.retry aria-hidden />
                  {i.categoryAgain}
                </Button>
              </div>
            </div>
          </Panel>
        )}
        <div>
          <Button type="button" variant="outline" onClick={() => { if (!edited.current || window.confirm(t.editor.discard)) setAnswer(null); }}>
            <ACTION_ICON.import aria-hidden />
            {i.again}
          </Button>
        </div>
        <section className="space-y-4" aria-labelledby="compose-import-draft">
          <h2 id="compose-import-draft" className="text-section font-semibold text-foreground">
            {i.draft}
          </h2>
          <AppTemplateEditor
            csrfToken={csrfToken}
            target={{ kind: "create" }}
            initialSource={answer.source}
            initialResult={answer.validation}
            onDirtyChange={(dirty) => {
              edited.current = dirty;
            }}
            saveBlockedReason={(parameters) => {
              const keys = composeRawLabelKeys(rawLabels.current, parameters);
              return keys.length === 0 ? null : format(i.rawLabels, { keys: keys.join(", ") });
            }}
          />
        </section>
      </div>
    );
  }

  const tooLarge = composeTooLarge(compose);
  return (
    <div className="max-w-3xl space-y-6">
      <Panel title={i.compose}>
        <div className="space-y-4 p-5">
          {/* The panel's title is the editor's visible name; the label is for the people who read the page aloud. */}
          <div>
            <Label htmlFor="compose-import-file" className="sr-only">
              {i.compose}
            </Label>
            <CodeEditor
              id="compose-import-file"
              value={compose}
              onChange={edit}
              label={i.compose}
              describedBy={tooLarge ? "compose-import-file-error" : "compose-import-file-hint"}
              rows={18}
              // Read-only while the request is out, so the report never describes text that has changed since.
              readOnly={busy}
            />
            {tooLarge ? (
              <p id="compose-import-file-error" role="alert" className="mt-1.5 text-caption text-down">
                {format(i.tooLarge, { sourceKiB: SOURCE_KIB })}
              </p>
            ) : (
              <p id="compose-import-file-hint" className="mt-1.5 text-caption text-muted">
                {format(i.composeHint, { sourceKiB: SOURCE_KIB })}
              </p>
            )}
          </div>
          <FieldRow>
            <FieldRowField label={i.name} htmlFor="compose-import-name" help={i.nameHint} helpId="compose-import-name-hint">
              <Input
                id="compose-import-name"
                value={name}
                maxLength={APP_TEMPLATE_LIMITS.stackName}
                disabled={busy}
                aria-describedby="compose-import-name-hint"
                onChange={(ev) => setName(ev.target.value)}
              />
            </FieldRowField>
            <FieldRowField label={i.category} htmlFor="compose-import-category">
              <NativeSelect id="compose-import-category" value={category} disabled={busy} onChange={(ev) => setCategory(ev.target.value)}>
                <option value="">{i.categoryFromFile}</option>
                {Object.entries(t.category).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
            </FieldRowField>
          </FieldRow>
          <div className="flex flex-wrap items-center justify-end gap-3">
            <p className="mr-auto text-caption text-muted">{i.introNote}</p>
            <p role="status" className="text-caption text-muted">
              {busy ? i.runningHint : null}
            </p>
            <Button type="button" disabled={!canImportCompose({ compose, busy })} onClick={() => run()}>
              {busy ? i.running : i.run}
            </Button>
          </div>
        </div>
      </Panel>
      {error && (
        <Alert variant="down" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {answer !== null && (
        <Alert variant="down" role="alert">
          <AlertDescription>
            <p>{i.refused}</p>
            <div className="mt-2">
              <ComposeReport report={answer.report} />
            </div>
            <p className="mt-2">{i.refusedHint}</p>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
