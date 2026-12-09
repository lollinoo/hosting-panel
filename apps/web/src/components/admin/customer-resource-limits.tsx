"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MAX_CPU_MILLI_CEILING, MAX_MEMORY_BYTES_CEILING, UpdateOrganizationResourceLimitsInputSchema } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { formatCpu, formatMemory } from "@/components/app-stacks/app-stack-view";
import type { SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { errorMessage, format, type Locale, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

const MIB = 1_048_576;

/** "Processor: 0.5 vCPU of 4 vCPU in use · memory: 256 MiB of 8 GiB in use". */
export function resourceUsageText(
  t: Messages["admin"]["sites"]["customers"],
  usedCpuMilli: number,
  maxCpuMilli: number,
  usedMemoryBytes: number,
  maxMemoryBytes: number,
  locale: Locale,
): string {
  return format(t.resourceUsage, {
    cpuUsed: formatCpu(usedCpuMilli, locale),
    cpuMax: formatCpu(maxCpuMilli, locale),
    memoryUsed: formatMemory(String(usedMemoryBytes), locale),
    memoryMax: formatMemory(String(maxMemoryBytes), locale),
  });
}

/** The processor in the box: the cores, as "4", "0.5" or "1.234". */
export const cpuFieldText = (cpuMilli: number): string => String(cpuMilli / 1000);

/** The memory in the box: whole megabytes (MiB), rounded; a machine's memory is seldom a whole number of them. */
export const memoryFieldText = (memoryBytes: number): string => String(Math.round(memoryBytes / MIB));

/**
 * The boxes as the request body wants them: cores with up to three decimals, memory in whole megabytes (MiB), and what the
 * contract would refuse is "invalid". A memory left as the box showed it is sent as the exact bytes it came from, so saving
 * the processor alone never moves the memory by the rounding of the box.
 */
export function parseResourceLimits(
  cpuText: string,
  memoryText: string,
  original: { readonly maxCpuMilli: number; readonly maxMemoryBytes: number },
): { maxCpuMilli: number; maxMemoryBytes: number } | "invalid" {
  const cpu = cpuText.trim();
  const memory = memoryText.trim();
  const maxCpuMilli = /^[0-9]{1,4}(\.[0-9]{1,3})?$/.test(cpu) ? Math.round(Number(cpu) * 1000) : Number.NaN;
  const maxMemoryBytes =
    memory === memoryFieldText(original.maxMemoryBytes)
      ? original.maxMemoryBytes
      : /^[0-9]{1,9}$/.test(memory)
        ? Number(memory) * MIB
        : Number.NaN;
  const parsed = UpdateOrganizationResourceLimitsInputSchema.safeParse({ maxCpuMilli, maxMemoryBytes });
  return parsed.success ? parsed.data : "invalid";
}

/** A customer with no quota row has nothing to show or to set, and the API would answer 404. */
export function hasResourceQuota(customer: SiteLimitCustomer): boolean {
  return customer.maxCpuMilli !== null && customer.maxMemoryBytes !== null && customer.usedCpuMilli !== null && customer.usedMemoryBytes !== null;
}

/** One customer's processor and memory against their maxima. */
export function CustomerResourceUsage({ customer }: { customer: SiteLimitCustomer }) {
  const t = useMessages().admin.sites.customers;
  const locale = useLocale();
  const { maxCpuMilli, maxMemoryBytes, usedCpuMilli, usedMemoryBytes } = customer;
  if (maxCpuMilli === null || maxMemoryBytes === null || usedCpuMilli === null || usedMemoryBytes === null) {
    return <span className="text-muted">{t.resourceNone}</span>;
  }
  return <span>{resourceUsageText(t, usedCpuMilli, maxCpuMilli, usedMemoryBytes, maxMemoryBytes, locale)}</span>;
}

/** The editor of one customer's processor and memory maxima, controlled by the caller: an item of the customer's row menu opens it. */
export function CustomerResourceLimitsDialog({
  customer,
  csrfToken,
  open,
  onClose,
  keys: parentKeys,
}: {
  customer: SiteLimitCustomer;
  csrfToken: string;
  open: boolean;
  onClose: () => void;
  /** The parent's kept keys: closing the dialog does not lose the key of a send that got no answer. */
  keys?: React.MutableRefObject<Record<string, string>>;
}) {
  const m = useMessages();
  const t = m.admin.sites.customers;
  const router = useRouter();
  const ownKeys = useRef<Record<string, string>>({});
  const keys = parentKeys ?? ownKeys;
  const [cpu, setCpu] = useState("");
  const [memory, setMemory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { maxCpuMilli, maxMemoryBytes, usedCpuMilli, usedMemoryBytes } = customer;
  const quota = maxCpuMilli !== null && maxMemoryBytes !== null && usedCpuMilli !== null && usedMemoryBytes !== null;

  // Each opening starts from the stored maxima.
  useEffect(() => {
    if (!open || maxCpuMilli === null || maxMemoryBytes === null) return;
    setCpu(cpuFieldText(maxCpuMilli));
    setMemory(memoryFieldText(maxMemoryBytes));
    setError(null);
  }, [open, maxCpuMilli, maxMemoryBytes]);

  if (!quota) return null;
  const original = { maxCpuMilli, maxMemoryBytes };
  const parsed = open ? parseResourceLimits(cpu, memory, original) : "invalid";
  const below = parsed !== "invalid" && (parsed.maxCpuMilli < usedCpuMilli || parsed.maxMemoryBytes < usedMemoryBytes);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const limits = parseResourceLimits(cpu, memory, original);
    if (limits === "invalid") {
      return setError(format(t.resourceInvalid, { cpu: MAX_CPU_MILLI_CEILING / 1000, memory: MAX_MEMORY_BYTES_CEILING / MIB }));
    }
    setBusy(true);
    setError(null);
    const orgId = customer.organizationId;
    const sent = await keyedSend(keys.current, csrfToken, `resource-limits:${orgId}`, "PATCH", `/api/admin/organizations/${orgId}/resource-limits`, limits);
    setBusy(false);
    if (!sent.ok) return setError(errorMessage(m, sent.code));
    onClose();
    router.refresh();
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={save} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{format(t.resourceEditTitle, { name: customer.name })}</DialogTitle>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="resource-limit-cpu">{t.resourceCpuLabel}</Label>
              <Input id="resource-limit-cpu" type="text" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="resource-limit-memory">{t.resourceMemoryLabel}</Label>
              <Input id="resource-limit-memory" type="text" inputMode="numeric" value={memory} onChange={(e) => setMemory(e.target.value)} />
              {below && (
                <p role="status" className="text-body text-warn">
                  {format(t.resourceBelowUsage, { name: customer.name })}
                </p>
              )}
            </div>
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
                {t.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t.saving : t.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
