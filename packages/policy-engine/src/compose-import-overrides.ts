/**
 * What the administrator decided about the parameters of a first draft, read before the file is converted (#49): the
 * label of a parameter and, for a secret the platform would generate, that the customer fills it in. Pure and
 * synchronous; a note never echoes what was given.
 */
import { APP_TEMPLATE_LIMITS as LIMITS, APP_TEMPLATE_PARAMETER_KEY_PATTERN } from "@hosting-panel/contracts";
import { isMapping, own } from "./compose-import-document.js";
import type { ImportReport } from "./compose-import-report.js";

export interface ParameterOverride {
  readonly label?: string;
  readonly filledBy?: "platform" | "customer";
}
export type ParameterOverrides = ReadonlyMap<string, ParameterOverride>;

const NOT_PLAIN_TEXT = /\p{Cc}|\p{Cs}/u;
const ALLOWED = new Set(["key", "label", "filledBy"]);

/** `given` is whatever the caller sent: nothing, or a list of overrides, each by the key the first draft gave the parameter. */
export function readParameterOverrides(report: ImportReport, given: unknown): ParameterOverrides {
  const overrides = new Map<string, ParameterOverride>();
  if (given === undefined || given === null) return overrides;
  if (!Array.isArray(given) || given.length > LIMITS.parameters) {
    report.refused("VALUE_INVALID", ["parameters"], `The parameters are a list of at most ${LIMITS.parameters} overrides.`);
    return overrides;
  }
  given.forEach((entry: unknown, index) => {
    const path = ["parameters", index];
    const key = isMapping(entry) ? own(entry, "key") : undefined;
    const label = isMapping(entry) ? own(entry, "label") : undefined;
    const filledBy = isMapping(entry) ? own(entry, "filledBy") : undefined;
    const valid =
      isMapping(entry) &&
      Object.keys(entry).every((name) => ALLOWED.has(name)) &&
      typeof key === "string" &&
      APP_TEMPLATE_PARAMETER_KEY_PATTERN.test(key) &&
      !key.startsWith("hp_") &&
      !overrides.has(key) &&
      (label === undefined || (typeof label === "string" && label.length >= 1 && label.length <= LIMITS.parameterLabel && !NOT_PLAIN_TEXT.test(label))) &&
      (filledBy === undefined || filledBy === "platform" || filledBy === "customer");
    if (!valid || typeof key !== "string") {
      report.refused(
        "VALUE_INVALID",
        path,
        `An override names the key of a parameter, once, and may give a label (1 to ${LIMITS.parameterLabel} characters of plain text) and who fills a secret in ('platform' or 'customer').`,
      );
      return;
    }
    overrides.set(key, {
      ...(typeof label === "string" ? { label } : {}),
      ...(filledBy === "platform" || filledBy === "customer" ? { filledBy } : {}),
    });
  });
  return overrides;
}
