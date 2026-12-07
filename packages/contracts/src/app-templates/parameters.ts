import { z } from "zod";
import { siteTemplateValueProblem, type SiteTemplateValueProblem } from "../site-templates/spec.js";
import { APP_TEMPLATE_ISSUE_REASON, sortAppTemplateIssues, type AppTemplateIssue, type AppTemplateIssueCode } from "./issues.js";
import { APP_TEMPLATE_LIMITS, AppTemplateParameterKeySchema } from "./limits.js";
import type { AppTemplateParameter, AppTemplateSpec } from "./spec.js";
import { appStackSecretLikeText, appStackStoredTextProblem, appStackTextProblem, type AppStackTextProblem } from "./text.js";

export const AppTemplateParameterValueSchema = z.union([z.string().max(APP_TEMPLATE_LIMITS.stringValue), z.number().int(), z.boolean()]);
export type AppTemplateParameterValue = z.infer<typeof AppTemplateParameterValueSchema>;
export const AppTemplateParameterEntrySchema = z.object({ key: AppTemplateParameterKeySchema, value: AppTemplateParameterValueSchema }).strict();
export type AppTemplateParameterEntry = z.infer<typeof AppTemplateParameterEntrySchema>;
/** Wire and stored list: an array, never a keyed object (bffJsonResponse redacts keys such as "password"). */
export const AppTemplateParameterEntriesSchema = z
  .array(AppTemplateParameterEntrySchema)
  .max(APP_TEMPLATE_LIMITS.parameters)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    entries.forEach(({ key }, index) => {
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "key"], message: "Duplicate parameter" });
      seen.add(key);
    });
  });
/** Every non-secret parameter as an own property; read it with Object.hasOwn. */
export type AppTemplateParameterMap = Readonly<Record<string, AppTemplateParameterValue>>;

export type AppTemplateValueProblem =
  | "PARAM_VALUE_INVALID_TYPE"
  | "PARAM_VALUE_NOT_IN_OPTIONS"
  | "PARAM_VALUE_OUT_OF_RANGE"
  | "PARAM_VALUE_TOO_LONG"
  | "PARAM_VALUE_INVALID_CHARACTERS"
  | "PARAM_VALUE_FORBIDDEN_CONTENT"
  | "PARAM_VALUE_SECRET_LIKE"
  | "PARAM_VALUE_SECRET";

const SITE_PROBLEM_CODES: Record<SiteTemplateValueProblem, AppTemplateValueProblem> = {
  invalid_type: "PARAM_VALUE_INVALID_TYPE",
  not_in_options: "PARAM_VALUE_NOT_IN_OPTIONS",
  out_of_range: "PARAM_VALUE_OUT_OF_RANGE",
  too_long: "PARAM_VALUE_TOO_LONG",
  invalid_characters: "PARAM_VALUE_INVALID_CHARACTERS",
};

export interface AppTemplateValueOptions {
  /**
   * Whether a string is held to the shape of a key or a token (SECRET_VALUE_PATTERNS). True, the default, for a value a
   * customer gives now. False for what is read and not given: a default (a template's text has its own check, with its own
   * code) and a value the application already stores, which must still deploy, upgrade and restart (issue #135, #456).
   */
  readonly secretShape?: boolean;
}

/**
 * The one value rule for a given value: the customer's value here, a default in the validator (which reads it with
 * `secretShape: false`). A secret has no inline value. A string that has the shape of a key or a token is refused before
 * any other problem of a string, so that a private key pasted over several lines is named a key and not "characters that
 * are not allowed".
 */
export function appTemplateValueProblem(
  parameter: AppTemplateParameter,
  value: unknown,
  options: AppTemplateValueOptions = {},
): AppTemplateValueProblem | null {
  return valueProblem(parameter, value, appStackTextProblem, options.secretShape !== false);
}

/**
 * The same rule with a string read as a stored one is (appStackStoredTextProblem, ADR-0036 §8.4): the default of a
 * parameter of a template version stored before the address rule grew. It shows such a version and decides nothing.
 */
export function appTemplateStoredValueProblem(parameter: AppTemplateParameter, value: unknown): AppTemplateValueProblem | null {
  return valueProblem(parameter, value, appStackStoredTextProblem, false);
}

function valueProblem(
  parameter: AppTemplateParameter,
  value: unknown,
  textProblemOf: (text: string) => AppStackTextProblem | null,
  secretShape: boolean,
): AppTemplateValueProblem | null {
  if (parameter.type === "secret") return "PARAM_VALUE_SECRET";
  if (secretShape && parameter.type === "string" && typeof value === "string" && appStackSecretLikeText(value)) return "PARAM_VALUE_SECRET_LIKE";
  const problem = siteTemplateValueProblem(parameter, value);
  if (problem !== null) return SITE_PROBLEM_CODES[problem];
  if (parameter.type === "integer" && Math.abs(value as number) > APP_TEMPLATE_LIMITS.integerBound) return "PARAM_VALUE_OUT_OF_RANGE";
  if (parameter.type === "string") {
    const textProblem = textProblemOf(value as string);
    if (textProblem === "control_character") return "PARAM_VALUE_INVALID_CHARACTERS";
    if (textProblem !== null) return "PARAM_VALUE_FORBIDDEN_CONTENT";
  }
  return null;
}

export type AppTemplateParameterResolution =
  | { readonly ok: true; readonly values: AppTemplateParameterMap }
  | { readonly ok: false; readonly issues: AppTemplateIssue[] };

/** Fixed texts: they never echo the value given. */
const MESSAGES = {
  PARAM_VALUE_UNKNOWN: "This template has no such parameter.",
  PARAM_VALUE_DUPLICATE: "The parameter is given more than once.",
  PARAM_VALUE_SECRET: "A secret parameter takes no inline value: set it on its own secret route.",
  PARAM_VALUE_NOT_CUSTOMER: "Only the template sets this parameter.",
  PARAM_VALUE_INVALID_TYPE: "The value has the wrong type for this parameter.",
  PARAM_VALUE_NOT_IN_OPTIONS: "The value is not one of the allowed options.",
  PARAM_VALUE_OUT_OF_RANGE: "The value is outside the allowed range.",
  PARAM_VALUE_TOO_LONG: "The value is too long.",
  PARAM_VALUE_INVALID_CHARACTERS: "The value contains characters that are not allowed.",
  PARAM_VALUE_FORBIDDEN_CONTENT: "The value contains content that is not allowed.",
  PARAM_VALUE_SECRET_LIKE: "The value looks like a key or a token: give it as a private value, not as a setting.",
} as const satisfies Partial<Record<AppTemplateIssueCode, string>>;

export interface AppTemplateResolveOptions {
  /**
   * The entries the application already stores. A value equal to the one stored under its key is not given now: it is read
   * as before the shape of a key or a token was refused (issue #456), so that a stack that holds such a value still
   * deploys, upgrades and restarts, and a person who changes one setting sends the others again. Any other value is given.
   */
  readonly held?: readonly AppTemplateParameterEntry[];
}

/**
 * Customer input only: a customer:false parameter always takes its default. Per entry, in the given order, the first
 * matching rule wins: unknown, duplicate, secret, not customer (even when equal to the default), value problem.
 * On success `values` = the defaults overridden by the given entries. Pure, never throws, does not mutate its inputs.
 */
export function resolveAppTemplateParameters(
  spec: AppTemplateSpec,
  entries: readonly AppTemplateParameterEntry[],
  options: AppTemplateResolveOptions = {},
): AppTemplateParameterResolution {
  const issues: AppTemplateIssue[] = [];
  const held = new Map((options.held ?? []).map(({ key, value }) => [key, value]));
  const declared = new Map(spec.parameters.map((parameter) => [parameter.key, parameter]));
  const given = new Map<string, AppTemplateParameterValue>();
  const seen = new Set<string>();

  for (const { key, value } of entries) {
    const parameter = declared.get(key);
    let code: keyof typeof MESSAGES | null;
    if (!parameter) code = "PARAM_VALUE_UNKNOWN";
    else if (seen.has(key)) code = "PARAM_VALUE_DUPLICATE";
    else if (parameter.type === "secret") code = "PARAM_VALUE_SECRET";
    else if (!parameter.customer) code = "PARAM_VALUE_NOT_CUSTOMER";
    else code = appTemplateValueProblem(parameter, value, { secretShape: !held.has(key) || held.get(key) !== value });
    seen.add(key);
    if (code === null) given.set(key, value);
    else issues.push({ path: `parameters.${key}`, code, reason: APP_TEMPLATE_ISSUE_REASON[code], message: MESSAGES[code] });
  }
  if (issues.length > 0) return { ok: false, issues: sortAppTemplateIssues(issues) };
  const values: [string, AppTemplateParameterValue][] = [];
  for (const parameter of spec.parameters) {
    if (parameter.type !== "secret") values.push([parameter.key, given.get(parameter.key) ?? parameter.default]);
  }
  return { ok: true, values: Object.fromEntries(values) };
}

/** Interpolation text of a resolved value: an integer in decimal, a boolean as "true" or "false". */
export function appTemplateValueText(value: AppTemplateParameterValue): string {
  return String(value);
}
