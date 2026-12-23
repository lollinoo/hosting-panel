"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { useMessages } from "@/i18n/provider";
import { auditHref, isoToLocalInput, type AuditFilters as Filters } from "@/lib/admin-address";

const Apply = ACTION_ICON.filter;
const Clear = ACTION_ICON.clear;

// datetime-local → ISO in the browser's own zone; a value the browser cannot read goes as is, the API refuses it.
const toIso = (v: string) => {
  const d = new Date(v);
  return v && !Number.isNaN(d.getTime()) ? d.toISOString() : v;
};

/** One field of the row: its label above, then its control. The row aligns them on the bottom, so the controls share a line. */
function Field({ id, label, className, children }: { id: string; label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className ?? ""}`}>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

/**
 * Audit filters; Apply and Clear start again from the first page. Every field has its label above, so all the controls sit on
 * one line, 34 px each; the row wraps on a narrow screen and the labels stay above their fields.
 */
export function AuditFilters({ initial }: { initial: Filters }) {
  const t = useMessages().admin.audit;
  const router = useRouter();
  const [org, setOrg] = React.useState(initial.organizationId ?? "");
  const [action, setAction] = React.useState(initial.action ?? "");
  const [impersonation, setImpersonation] = React.useState(initial.impersonation === "true" ? "true" : "");
  // The browser's zone is only known on the client: the server renders the fields empty.
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  React.useEffect(() => {
    setFrom(isoToLocalInput(initial.from));
    setTo(isoToLocalInput(initial.to));
  }, [initial.from, initial.to]);

  const clear = () => {
    setOrg("");
    setAction("");
    setImpersonation("");
    setFrom("");
    setTo("");
    router.push("/admin/audit");
  };

  const apply = (e: React.FormEvent) => {
    e.preventDefault();
    router.push(auditHref({ organizationId: org.trim(), action: action.trim(), from: toIso(from), to: toIso(to), impersonation }, []));
  };

  return (
    <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
      <Field id="audit-org" label={t.orgLabel} className="w-full min-w-48 sm:w-auto sm:flex-1">
        <Input id="audit-org" placeholder={t.filterOrg} value={org} onChange={(e) => setOrg(e.target.value)} />
      </Field>
      <Field id="audit-action" label={t.actionLabel} className="w-full min-w-48 sm:w-auto sm:flex-1">
        <Input id="audit-action" placeholder={t.filterAction} value={action} onChange={(e) => setAction(e.target.value)} />
      </Field>
      <Field id="audit-impersonation" label={t.activityLabel} className="w-full sm:w-auto">
        <NativeSelect id="audit-impersonation" value={impersonation} onChange={(e) => setImpersonation(e.target.value)}>
          <option value="">{t.allActivity}</option>
          <option value="true">{t.impersonation}</option>
        </NativeSelect>
      </Field>
      <Field id="audit-from" label={t.from} className="w-full sm:w-auto">
        <Input id="audit-from" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
      </Field>
      <Field id="audit-to" label={t.to} className="w-full sm:w-auto">
        <Input id="audit-to" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
      </Field>
      <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
        <Button type="button" variant="outline" onClick={clear}>
          <Clear aria-hidden />
          {t.clear}
        </Button>
        <Button type="submit">
          <Apply aria-hidden />
          {t.apply}
        </Button>
      </div>
    </form>
  );
}
