"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { formatAdminErrorText, type ResolvedAdminApiError } from "@/lib/admin-api-error";

export interface AdminApiErrorAlertProps {
  readonly error: ResolvedAdminApiError | null;
  readonly className?: string;
}

/** Renders a structured admin API error alert with its localized explanation and discrete error code. */
export function AdminApiErrorAlert({ error, className }: AdminApiErrorAlertProps) {
  if (!error) return null;
  return (
    <Alert variant="down" role="alert" className={className}>
      <AlertDescription className="space-y-1">
        <p>{formatAdminErrorText(error)}</p>
        {error.code ? <p className="font-mono text-caption">{error.code}</p> : null}
      </AlertDescription>
    </Alert>
  );
}

/** Builds a client-side validation error matching the `ResolvedAdminApiError` shape. */
export function makeClientAdminError(
  message: string,
  fieldOrErrors?: string | Readonly<Record<string, string>>,
): ResolvedAdminApiError {
  if (typeof fieldOrErrors === "string" && fieldOrErrors.trim().length > 0) {
    const field = fieldOrErrors.trim();
    return {
      message,
      detail: null,
      code: null,
      reason: null,
      field,
      fieldErrors: { [field]: message },
    };
  }
  const fieldErrors = fieldOrErrors && typeof fieldOrErrors === "object" ? fieldOrErrors : {};
  const firstField = Object.keys(fieldErrors)[0] ?? null;
  return {
    message,
    detail: null,
    code: null,
    reason: null,
    field: firstField,
    fieldErrors,
  };
}
