"use client";

import { Fragment, useRef, useState } from "react";
import {
  APP_SINGLE_IMAGE_DEFAULT_COMPONENT_KEY,
  APP_SINGLE_IMAGE_SETTINGS_MAX,
  buildAppSingleImageTemplate,
  type AppSingleImageHealth,
  type AppSingleImageProblem,
  type AppSingleImageSetting,
  type AppSingleImageTemplateInput,
} from "@hosting-panel/contracts";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";

const Add = ACTION_ICON.add;
const Remove = ACTION_ICON.delete;

export interface AppImageFormSetting {
  kind: AppSingleImageSetting["kind"];
  name: string;
  /** The fixed value, or the default of a value the customer chooses. */
  value: string;
  label: string;
  required: boolean;
}

/** What the administrator typed, as typed. */
export interface AppImageFormFields {
  name: string;
  category: string;
  description: string;
  repository: string;
  tag: string;
  digest: string;
  port: string;
  webAddress: boolean;
  health: AppSingleImageHealth["kind"];
  healthPath: string;
  settings: AppImageFormSetting[];
  dataPath: string;
  cpus: string;
  memoryMb: string;
}

export function emptyAppImageForm(repository: string, category: string): AppImageFormFields {
  return {
    name: "",
    category,
    description: "",
    repository,
    tag: "",
    digest: "",
    port: "",
    webAddress: false,
    health: "none",
    healthPath: "/",
    settings: [],
    dataPath: "",
    cpus: "0.5",
    memoryMb: "256",
  };
}

const whole = (text: string): number => (/^[0-9]{1,9}$/.test(text.trim()) ? Number(text.trim()) : Number.NaN);

/** The typed fields as the input of the template writer: an empty box is "none", a number that cannot be read is NaN. */
export function appImageFormInput(f: AppImageFormFields): AppSingleImageTemplateInput {
  const cpus = /^[0-9]{1,2}(\.[0-9]{1,3})?$/.test(f.cpus.trim()) ? Math.round(Number(f.cpus.trim()) * 1000) : Number.NaN;
  return {
    name: f.name.trim(),
    category: f.category,
    description: f.description.trim(),
    componentKey: APP_SINGLE_IMAGE_DEFAULT_COMPONENT_KEY,
    repository: f.repository,
    tag: f.tag.trim() === "" ? null : f.tag.trim(),
    digest: f.digest.trim(),
    port: f.port.trim() === "" ? null : whole(f.port),
    webAddress: f.webAddress,
    health: f.health === "http" ? { kind: "http", path: f.healthPath.trim() } : { kind: f.health },
    settings: f.settings.map((s): AppSingleImageSetting => {
      const name = s.name.trim();
      if (s.kind === "fixed") return { kind: "fixed", name, value: s.value };
      if (s.kind === "customer") return { kind: "customer", name, label: s.label.trim(), default: s.value };
      return { kind: "private", name, label: s.label.trim(), required: s.required };
    }),
    dataPath: f.dataPath.trim() === "" ? null : f.dataPath.trim(),
    cpuMilli: cpus,
    memoryMb: whole(f.memoryMb),
  };
}

/**
 * The one-image form of the administrator (ADR-0043): a few fields become the source of a one-component template, which
 * opens in the usual editor. Nothing is saved or sent from here: the editor validates on the server and saves.
 */
export function AppTemplateImageForm({
  csrfToken,
  repositories,
  categories,
}: {
  csrfToken: string;
  /** The repositories of the allowlist, as the server knows them. */
  repositories: readonly string[];
  categories: readonly string[];
}) {
  const m = useMessages();
  const t = m.admin.appTemplates.imageForm;
  const [fields, setFields] = useState<AppImageFormFields>(emptyAppImageForm(repositories[0] ?? "", categories[0] ?? ""));
  const [problems, setProblems] = useState<readonly AppSingleImageProblem[]>([]);
  const [source, setSource] = useState<string | null>(null);
  // Whether the editor holds a source that differs from the one written here; it tells us, and a ref needs no render.
  const edited = useRef(false);
  const set = (change: Partial<AppImageFormFields>) => setFields({ ...fields, ...change });
  const setSetting = (index: number, change: Partial<AppImageFormSetting>) =>
    set({ settings: fields.settings.map((s, i) => (i === index ? { ...s, ...change } : s)) });
  const problemsOf = (field: string) => problems.filter((p) => p.field === field);
  const categoryLabels: Record<string, string> = m.admin.appTemplates.category;
  const problemTexts: Record<string, string> = t.problem;

  function write(e: React.FormEvent) {
    e.preventDefault();
    const built = buildAppSingleImageTemplate(appImageFormInput(fields), repositories.map((repository) => ({ repository, runAsUser: null, note: "" })));
    if (built.ok) {
      setProblems([]);
      setSource(built.source);
    } else setProblems(built.problems);
  }

  /** The problems of a field, in the help's place and in words; each is announced when it appears. */
  const errors = (field: string) =>
    problemsOf(field).length === 0
      ? null
      : problemsOf(field).map((p, i) => (
          <Fragment key={`${p.code}-${String(i)}`}>
            {i > 0 && " "}
            <span role="alert">{problemTexts[p.code] ?? t.problem.other}</span>
          </Fragment>
        ));
  const invalid = (field: string) => (problemsOf(field).length > 0 ? true : undefined);
  /** What a field's label, help and problems need: the ids are the control's `aria-describedby`, the problem taking the help's place. */
  const around = (id: string, field: string, help?: string) => ({
    htmlFor: id,
    help,
    helpId: `${id}-hint`,
    error: errors(field),
    errorId: `${id}-error`,
  });
  const describedBy = (id: string, field: string, help?: string) => (invalid(field) ? `${id}-error` : help ? `${id}-hint` : undefined);

  if (source !== null) {
    return (
      <div className="max-w-3xl space-y-6">
        <Alert role="status">
          <AlertDescription>{t.written}</AlertDescription>
        </Alert>
        <div>
          <Button type="button" variant="outline" onClick={() => { if (!edited.current || window.confirm(m.admin.appTemplates.editor.discard)) setSource(null); }}>
            <ACTION_ICON.back aria-hidden />
            {t.backToForm}
          </Button>
        </div>
        <AppTemplateEditor
          csrfToken={csrfToken}
          target={{ kind: "create" }}
          initialSource={source}
          onDirtyChange={(dirty) => {
            edited.current = dirty;
          }}
        />
      </div>
    );
  }

  if (repositories.length === 0) {
    return (
      <Alert variant="warn" role="status">
        <AlertDescription>{t.noSoftware}</AlertDescription>
      </Alert>
    );
  }

  // One Panel per section, each with a padded body; the one button is under the last, on the left (DESIGN.md, "Form page").
  const body = "space-y-4 p-5";

  return (
    <form onSubmit={write} className="max-w-3xl space-y-6" noValidate>
      <Panel title={t.section.about}>
        <div className={body}>
          <FieldRow columns="1fr">
            <FieldRowField label={t.name} {...around("image-form-name", "name")}>
              <Input
                id="image-form-name"
                value={fields.name}
                maxLength={80}
                aria-invalid={invalid("name")}
                aria-describedby={describedBy("image-form-name", "name")}
                onChange={(e) => set({ name: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="1fr">
            <FieldRowField label={t.category} {...around("image-form-category", "category")}>
              <NativeSelect
                id="image-form-category"
                value={fields.category}
                aria-invalid={invalid("category")}
                aria-describedby={describedBy("image-form-category", "category")}
                onChange={(e) => set({ category: e.target.value })}
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {categoryLabels[c] ?? c}
                  </option>
                ))}
              </NativeSelect>
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="1fr">
            <FieldRowField label={t.description} {...around("image-form-description", "description")}>
              <Input
                id="image-form-description"
                value={fields.description}
                maxLength={500}
                aria-invalid={invalid("description")}
                aria-describedby={describedBy("image-form-description", "description")}
                onChange={(e) => set({ description: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
        </div>
      </Panel>

      <Panel title={t.section.software}>
        <div className={body}>
          <FieldRow columns="1fr">
            <FieldRowField label={t.repository} {...around("image-form-repository", "repository", t.repositoryHint)}>
              <NativeSelect
                id="image-form-repository"
                value={fields.repository}
                aria-invalid={invalid("repository")}
                aria-describedby={describedBy("image-form-repository", "repository", t.repositoryHint)}
                onChange={(e) => set({ repository: e.target.value })}
              >
                {repositories.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </NativeSelect>
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="1fr">
            <FieldRowField label={t.tag} {...around("image-form-tag", "tag", t.tagHint)}>
              <Input
                id="image-form-tag"
                value={fields.tag}
                autoComplete="off"
                aria-invalid={invalid("tag")}
                aria-describedby={describedBy("image-form-tag", "tag", t.tagHint)}
                onChange={(e) => set({ tag: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="1fr">
            <FieldRowField label={t.digest} {...around("image-form-digest", "digest", t.digestHint)}>
              <Input
                id="image-form-digest"
                value={fields.digest}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={invalid("digest")}
                aria-describedby={describedBy("image-form-digest", "digest", t.digestHint)}
                onChange={(e) => set({ digest: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
        </div>
      </Panel>

      <Panel title={t.section.network}>
        <div className={body}>
          <FieldRow columns="1fr">
            <FieldRowField label={t.port} {...around("image-form-port", "port", t.portHint)}>
              <Input
                id="image-form-port"
                value={fields.port}
                inputMode="numeric"
                aria-invalid={invalid("port")}
                aria-describedby={describedBy("image-form-port", "port", t.portHint)}
                onChange={(e) => set({ port: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                id="image-form-web"
                type="checkbox"
                aria-describedby={invalid("webAddress") ? "image-form-web-error" : undefined}
                checked={fields.webAddress}
                onChange={(e) => set({ webAddress: e.target.checked, ...(e.target.checked && fields.health === "none" ? { health: "http" as const } : {}) })}
              />
              <Label htmlFor="image-form-web">{t.webAddress}</Label>
            </div>
            {invalid("webAddress") && (
              <p id="image-form-web-error" className="text-caption text-down">
                {errors("webAddress")}
              </p>
            )}
          </div>
          <FieldRow columns="1fr">
            <FieldRowField label={t.health} {...around("image-form-health", "health")}>
              <NativeSelect
                id="image-form-health"
                value={fields.health}
                aria-invalid={invalid("health")}
                aria-describedby={describedBy("image-form-health", "health")}
                onChange={(e) => set({ health: e.target.value as AppImageFormFields["health"] })}
              >
                <option value="none">{t.healthKind.none}</option>
                <option value="tcp">{t.healthKind.tcp}</option>
                <option value="http">{t.healthKind.http}</option>
              </NativeSelect>
            </FieldRowField>
          </FieldRow>
          {fields.health === "http" && (
            <FieldRow columns="1fr">
              <FieldRowField label={t.healthPath} htmlFor="image-form-health-path">
                <Input id="image-form-health-path" value={fields.healthPath} onChange={(e) => set({ healthPath: e.target.value })} />
              </FieldRowField>
            </FieldRow>
          )}
        </div>
      </Panel>

      <Panel
        title={t.section.settings}
        actions={
          fields.settings.length < APP_SINGLE_IMAGE_SETTINGS_MAX ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => set({ settings: [...fields.settings, { kind: "fixed", name: "", value: "", label: "", required: true }] })}
            >
              <Add aria-hidden />
              {t.setting.add}
            </Button>
          ) : undefined
        }
      >
        <div className={body}>
          <p className="text-caption text-muted">{t.settingsHint}</p>
          {problemsOf("settings").length > 0 && (
            <p id="image-form-settings-error" className="text-caption text-down">
              {errors("settings")}
            </p>
          )}
          {fields.settings.map((s, i) => {
            const id = `image-form-setting-${String(i)}`;
            const field = `settings.${String(i)}`;
            return (
              <div key={i} className="space-y-4 rounded-md border p-4">
                <FieldRow columns="1fr 1fr">
                  <FieldRowField label={t.setting.kind} htmlFor={`${id}-kind`}>
                    <NativeSelect
                      id={`${id}-kind`}
                      value={s.kind}
                      onChange={(e) => setSetting(i, { kind: e.target.value as AppImageFormSetting["kind"] })}
                    >
                      <option value="fixed">{t.setting.kinds.fixed}</option>
                      <option value="customer">{t.setting.kinds.customer}</option>
                      <option value="private">{t.setting.kinds.private}</option>
                    </NativeSelect>
                  </FieldRowField>
                  <FieldRowField
                    label={t.setting.name}
                    htmlFor={`${id}-name`}
                    help={s.kind === "private" ? t.setting.privateHint : undefined}
                    helpId={`${id}-name-hint`}
                  >
                    <Input
                      id={`${id}-name`}
                      value={s.name}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      aria-invalid={invalid(field)}
                      aria-describedby={invalid(field) ? `${id}-error` : s.kind === "private" ? `${id}-name-hint` : undefined}
                      onChange={(e) => setSetting(i, { name: e.target.value })}
                    />
                  </FieldRowField>
                </FieldRow>
                <FieldRow columns="1fr 1fr">
                  {s.kind !== "fixed" && (
                    <FieldRowField label={t.setting.label} htmlFor={`${id}-label`}>
                      <Input id={`${id}-label`} value={s.label} maxLength={80} onChange={(e) => setSetting(i, { label: e.target.value })} />
                    </FieldRowField>
                  )}
                  {s.kind !== "private" && (
                    <FieldRowField label={s.kind === "fixed" ? t.setting.value : t.setting.default} htmlFor={`${id}-value`}>
                      <Input id={`${id}-value`} value={s.value} autoComplete="off" onChange={(e) => setSetting(i, { value: e.target.value })} />
                    </FieldRowField>
                  )}
                  {s.kind === "private" && (
                    <FieldRowActions>
                      <div className="flex items-center gap-2">
                        <input id={`${id}-required`} type="checkbox" checked={s.required} onChange={(e) => setSetting(i, { required: e.target.checked })} />
                        <Label htmlFor={`${id}-required`}>{t.setting.required}</Label>
                      </div>
                    </FieldRowActions>
                  )}
                </FieldRow>
                {invalid(field) && (
                  <p id={`${id}-error`} className="text-caption text-down">
                    {errors(field)}
                  </p>
                )}
                <div className="flex justify-end">
                  <Button type="button" variant="outline" onClick={() => set({ settings: fields.settings.filter((_, j) => j !== i) })}>
                    <Remove aria-hidden />
                    {format(t.setting.remove, { n: i + 1 })}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Panel>

      <Panel title={t.section.resources}>
        <div className={body}>
          <FieldRow columns="1fr">
            <FieldRowField label={t.dataPath} {...around("image-form-data", "dataPath", t.dataPathHint)}>
              <Input
                id="image-form-data"
                value={fields.dataPath}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={invalid("dataPath")}
                aria-describedby={describedBy("image-form-data", "dataPath", t.dataPathHint)}
                onChange={(e) => set({ dataPath: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
          <FieldRow columns="1fr 1fr">
            <FieldRowField label={t.cpus} {...around("image-form-cpus", "cpuMilli")}>
              <Input
                id="image-form-cpus"
                value={fields.cpus}
                inputMode="decimal"
                aria-invalid={invalid("cpuMilli")}
                aria-describedby={describedBy("image-form-cpus", "cpuMilli")}
                onChange={(e) => set({ cpus: e.target.value })}
              />
            </FieldRowField>
            <FieldRowField label={t.memory} {...around("image-form-memory", "memoryMb")}>
              <Input
                id="image-form-memory"
                value={fields.memoryMb}
                inputMode="numeric"
                aria-invalid={invalid("memoryMb")}
                aria-describedby={describedBy("image-form-memory", "memoryMb")}
                onChange={(e) => set({ memoryMb: e.target.value })}
              />
            </FieldRowField>
          </FieldRow>
        </div>
      </Panel>

      {problems.length > 0 && (
        <Alert variant="down" role="alert">
          <AlertDescription>{t.fix}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit">{t.write}</Button>
        <p className="text-caption text-muted">{t.introNote}</p>
      </div>
    </form>
  );
}
