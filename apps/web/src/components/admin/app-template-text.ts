import { APP_STACK_REASONS } from "@hosting-panel/contracts";
import { errorMessage, type Messages } from "@/i18n";

/** APP_STACK_REASONS and the admin string reasons have their own sentence; then the feature gate, then the generic errors. */
export function appTemplateRefusalText(m: Messages, code: string, reason?: string): string {
  const t = m.admin.appTemplates;
  if (reason !== undefined && Object.hasOwn(t.reasons, reason)) return (t.reasons as Record<string, string>)[reason]!;
  if (code === "NOT_SUPPORTED") return t.notAvailable;
  return errorMessage(m, code);
}

/**
 * Whether a refused change of a template says that a stored version no longer passes the checks: the API checks the
 * default version again when a template is offered and when another default is chosen, and answers with the first line
 * that fails (a stack reason). The refusal of an unknown default version names `defaultVersionId` and is not this.
 */
export function isStoredVersionRefusal(sent: { code: string; reason?: string; field?: string }): boolean {
  return (
    sent.code === "VALIDATION_ERROR" &&
    sent.field !== "defaultVersionId" &&
    sent.reason !== undefined &&
    (APP_STACK_REASONS as readonly string[]).includes(sent.reason)
  );
}
