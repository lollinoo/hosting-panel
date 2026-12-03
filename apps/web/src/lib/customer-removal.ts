import { CUSTOMER_REMOVAL_BLOCKERS } from "@hosting-panel/contracts";
import { errorMessage, type Messages } from "@/i18n";

/** The customer's name as the person types it: the API compares it as the server trims it. */
export function customerNameMatches(typed: string, name: string): boolean {
  return typed.trim() === name;
}

/**
 * What a refused removal says. The API refuses a customer that still holds something that runs with a 409 and one reason
 * per thing it holds, in the order to remove them (sites, applications, certificates, then an operation still open):
 * the first one is what to remove first, and it gets its own words. Any other refusal keeps the text of its code.
 */
export function removeCustomerErrorMessage(m: Messages, code: string, reason?: string): string {
  const t = m.admin.customerRemoval;
  if (code === "RESOURCE_LOCKED" && (CUSTOMER_REMOVAL_BLOCKERS as readonly string[]).includes(reason ?? "")) {
    return t.blocked[reason as (typeof CUSTOMER_REMOVAL_BLOCKERS)[number]];
  }
  if (code === "NOT_FOUND") return t.gone;
  return errorMessage(m, code);
}
