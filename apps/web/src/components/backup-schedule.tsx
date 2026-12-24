"use client";

import { useState } from "react";
import { BackupScheduleInputSchema, type BackupCalendar } from "@hosting-panel/contracts";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { useLocale, useMessages } from "@/i18n/provider";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";

type Schedule = {
  retryable: boolean;
  calendar: BackupCalendar | null;
  retentionDays: number | null;
  defaultHour: number;
  defaultDays: number;
  free: number | null;
  total: number | null;
};

export function BackupSchedule({ targetId, orgId, csrfToken }: { targetId: string; orgId?: string | undefined; csrfToken: string }) {
  const locale = useLocale();
  const messages = useMessages();
  const it = locale === "it";
  const [data, setData] = useState<Schedule>();
  const [frequency, setFrequency] = useState("inherit");
  const [state, setState] = useState("idle");
  const url = `/api/${orgId ? "bff/orgs/" + orgId : "admin"}/backup-targets/${targetId}/schedule`;

  async function request(form?: FormData, retry = false) {
    setState("busy");
    try {
      const input = form && BackupScheduleInputSchema.parse({
        calendar: frequency === "inherit" ? null : {
          frequency, time: form.get("time"), timeZone: form.get("zone"),
          ...(frequency === "daily" ? {} : { day: Number(form.get("day")) }),
        },
        retentionDays: form.get("days") ? Number(form.get("days")) : null,
      });
      const response = await fetch(url, input || retry ? {
        method: retry ? "POST" : "PUT", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(input ?? {}),
      } : { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) {
        const code = refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason);
        return setState(code === CSRF_STALE_CODE ? "stale" : "error");
      }
      const result = body.data as Schedule;
      setFrequency(result.calendar?.frequency ?? "inherit");
      setData(result);
      setState(retry ? "queued" : input ? "saved" : "idle");
    } catch {
      setState("error");
    }
  }

  return <details onToggle={(event) => {
    if (event.currentTarget.open && !data && state !== "busy") void request();
  }}>
    <summary className="cursor-pointer text-label">{it ? "Calendario e conservazione" : "Schedule and retention"}</summary>
    {data && <form className="grid gap-3 py-3" onSubmit={(event) => {
      event.preventDefault();
      void request(new FormData(event.currentTarget));
    }} onChange={() => setState("idle")}>
      {data.total !== null && data.total > 0 && data.free !== null &&
        <p>{it ? "Spazio utilizzato" : "Used space"} {Math.floor(100 * (1 - data.free / data.total))}%</p>}
      <fieldset disabled={state === "busy"} className="grid gap-3">
        <label>{it ? "Frequenza" : "Frequency"}
          <NativeSelect value={frequency} onChange={(e) => setFrequency(e.target.value)}>
            <option value="inherit">{it ? "Predefinita" : "Default"} ({data.defaultHour}:00 UTC)</option>
            <option value="daily">{it ? "Giornaliera" : "Daily"}</option>
            <option value="weekly">{it ? "Settimanale" : "Weekly"}</option>
            <option value="monthly">{it ? "Mensile" : "Monthly"}</option>
          </NativeSelect>
        </label>
        {frequency !== "inherit" && <>
          <label>{it ? "Ora" : "Time"}<Input type="time" required name="time" defaultValue={data.calendar?.time ?? "02:00"} /></label>
          <label>{it ? "Fuso orario" : "Time zone"}<Input name="zone" required defaultValue={data.calendar?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} /></label>
        </>}
        {(frequency === "weekly" || frequency === "monthly") && <label>{it ? "Giorno" : "Day"}
          <NativeSelect key={frequency} name="day" defaultValue={data.calendar?.frequency === frequency ? data.calendar.day : 1}>
            {Array.from({ length: frequency === "weekly" ? 7 : 31 }, (_, i) =>
              <option key={i} value={i + 1}>{frequency === "weekly"
                ? new Date(2024, 0, i + 1).toLocaleDateString(locale, { weekday: "long" }) : i + 1}</option>)}
          </NativeSelect>
        </label>}
        <label>{it ? "Giorni di conservazione" : "Retention days"}
          <Input name="days" type="number" min={1} max={365} defaultValue={data.retentionDays ?? ""}
            placeholder={String(data.defaultDays)} />
        </label>
        <Button type="submit">{it ? "Salva calendario" : "Save schedule"}</Button>
      </fieldset>
    </form>}
    {data?.retryable && <Button variant="outline" type="button" disabled={state === "busy"} onClick={() => void request(undefined, true)}>
      {it ? "Riprova ora le copie in attesa" : "Retry waiting copies now"}
    </Button>}
    {state === "queued" && <p role="status">{it ? "Nuovo tentativo in coda" : "Retry queued"}</p>}
    {state === "busy" && <p role="status">{it ? "Attendi…" : "Please wait…"}</p>}
    {state === "saved" && <p role="status">{it ? "Calendario salvato" : "Schedule saved"}</p>}
    {state === "stale" && <p role="alert">{messages.errors.csrfStale}</p>}
    {state === "error" && <p role="alert">{it ? "Operazione non riuscita. Riprova." : "Request failed. Try again."}</p>}
  </details>;
}
