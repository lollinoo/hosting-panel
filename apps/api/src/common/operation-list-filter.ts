import { OPERATION_KINDS, type OperationKind } from "@hosting-panel/contracts";
import { ControlPlaneError } from "./control-plane.error.js";

/** The ids a panel writes are a prefix and letters, digits, `_` or `-`; the bound keeps a value from being a document. */
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_OPERATION_FILTER_VALUES = 100;

export interface OperationListFilter {
  readonly resourceIds: readonly string[];
  readonly kinds: readonly OperationKind[];
}

/** `?name=a&name=b` arrives as an array, `?name=a` as a string; anything else is not a list of strings. */
function valuesOf(query: Record<string, unknown> | undefined, name: string): unknown[] {
  const raw = query?.[name];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function parseValues<T extends string>(
  query: Record<string, unknown> | undefined,
  name: string,
  accepts: (value: string) => value is T,
  rule: string,
): T[] {
  const values = valuesOf(query, name);
  if (values.length > MAX_OPERATION_FILTER_VALUES) {
    throw new ControlPlaneError("VALIDATION_ERROR", `Query parameter '${name}' takes at most ${MAX_OPERATION_FILTER_VALUES} values.`, {
      details: [{ field: name, message: `At most ${MAX_OPERATION_FILTER_VALUES} values.` }],
    });
  }
  for (const value of values) {
    if (typeof value !== "string" || !accepts(value)) {
      throw new ControlPlaneError("VALIDATION_ERROR", `Query parameter '${name}' must be ${rule}.`, {
        details: [{ field: name, message: `Must be ${rule}.` }],
      });
    }
  }
  return [...new Set(values as T[])];
}

const isResourceId = (value: string): value is string => RESOURCE_ID_PATTERN.test(value);
const isOperationKind = (value: string): value is OperationKind => (OPERATION_KINDS as readonly string[]).includes(value);

/**
 * The optional, repeatable `resourceId` and `kind` filters of the operations list (issue #337). Each takes at most 100
 * values; one that is not an id or a kind of operation is a 400, so a typo never reads as "nothing happened".
 */
export function parseOperationListFilter(query: Record<string, unknown> | undefined): OperationListFilter {
  return {
    resourceIds: parseValues(query, "resourceId", isResourceId, "an id of up to 128 letters, digits, '_' or '-'"),
    kinds: parseValues(query, "kind", isOperationKind, "a kind of operation"),
  };
}
