/**
 * Environment of an imported service: the map or list of the Compose file becomes value entries and secret entries.
 * A secret the file writes in the clear never reaches the draft: a generated secret parameter takes its place, for a
 * whole value under a name that looks like a secret's, for the password of an address, and for the same text met
 * again anywhere else. Pure, synchronous and never throws; a note names a variable, never its value.
 */
import {
  APP_STACK_ENV_NAME_PATTERN,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_TEMPLATE_LIMITS as LIMITS,
  appStackTextProblem,
  type TemplatePath,
} from "@hosting-panel/contracts";
import { APP_PLATFORM_VALUE_MAX_LENGTH, type AppPlatformValueName } from "./app-template-platform.js";
import { isMapping } from "./compose-import-document.js";
import { describeSecret, type DraftParameter, type ParameterRegistry, type VariableCensus } from "./compose-import-parameters.js";
import type { ImportReport } from "./compose-import-report.js";
import {
  checkByHand,
  endsInSecretWord,
  hidesUrlPassword,
  holdsUrlPassword,
  isPlainSetting,
  looksSecretName,
  unreadableAddress,
  urlCredentials,
  urlPasswordName,
  urlPasswordsIn,
} from "./compose-import-secrets.js";
import { classifyComposeVariable, scanComposeValue, type ComposeScan } from "./compose-import-variables.js";
import { envNameProblem, envValueProblem, isClosedSetting } from "./site-template-env.js";

/** One variable of the file with a name the platform accepts; `written` is its value as the file gives it. */
export interface ComposeEnvEntry {
  readonly name: string;
  readonly path: TemplatePath;
  readonly written: string;
  readonly scan: ComposeScan;
}

/** `plain` declares a closed-form setting (a switch or a whole number) under a name the template check reads as a secret's. */
export type DraftEnvEntry = { readonly name: string; readonly value: string; readonly plain?: true } | { readonly name: string; readonly secret: string };

export interface DraftEnvironment {
  readonly entries: readonly DraftEnvEntry[];
}

/** One request for a public address: a platform URL variable of an entry (ADR-0036 §8.12) and the service it asks to publish. */
export interface IngressRequest {
  /** The port the name of the variable asks for; null when it names none. */
  readonly port: number | null;
  /** Where the variable stands: the entry of the service that carries it. */
  readonly path: TemplatePath;
  /** The variable, as the file spells it. */
  readonly variable: string;
  /** The service that carries the variable. */
  readonly carrier: string;
  /** The service the request publishes: the one the variable names, else the one that carries it. */
  readonly service: string;
  /** False when the variable names no service of the file (the service that carries it is published then). */
  readonly named: boolean;
}

/** A stretch of a value: text as the container receives it, the parameter that stands there, or a platform value (ADR-0036 §8.12). */
type Part = { readonly literal: string } | { readonly parameter: DraftParameter } | { readonly platform: AppPlatformValueName };

/** The services of the file and the one whose environment is converted: a variable can name the address of any of them. */
export interface ComposeAddressScope {
  readonly service: string;
  readonly services: readonly string[];
}

/**
 * The service of the file that `SERVICE_FQDN_<NAME>[_<PORT>]` or `SERVICE_URL_<NAME>[_<PORT>]` names: the name is read in upper
 * case with '_' for '-', as the convention writes it. Null when the variable is no such variable or names no service of the file.
 */
function serviceNamedBy(variable: string, services: readonly string[]): string | null {
  const kind = classifyComposeVariable(variable);
  if (kind.kind !== "ingress") return null;
  return services.find((service) => service.toUpperCase().replaceAll("-", "_") === kind.name) ?? null;
}

/** True when the variable names another service of the file than the one that carries it. */
function namesOtherService(variable: string, scope: ComposeAddressScope): boolean {
  const named = serviceNamedBy(variable, scope.services);
  return named !== null && named !== scope.service;
}

/**
 * The requests for a public address that the entries of one service make: one per entry for each service and port its
 * variables ask for, whether the variable is the name of the entry or stands inside its value. A request publishes the service
 * the variable names; a variable that names no service of the file publishes the one that carries it.
 */
export function ingressRequestsOf(entries: readonly ComposeEnvEntry[], scope: ComposeAddressScope): IngressRequest[] {
  const requests: IngressRequest[] = [];
  for (const { name, path, scan } of entries) {
    const variables = scan.ok ? scan.pieces.flatMap((piece) => ("variable" in piece ? [piece.variable] : [])) : [];
    const seen = new Set<string>();
    for (const variable of [name, ...variables]) {
      const kind = classifyComposeVariable(variable);
      if (kind.kind !== "ingress") continue;
      const named = serviceNamedBy(variable, scope.services);
      const service = named ?? scope.service;
      const key = `${service} ${kind.port ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      requests.push({ port: kind.port, path, variable, carrier: scope.service, service, named: named !== null });
    }
  }
  return requests;
}

/** The host for `SERVICE_FQDN_*`, the address with its scheme for `SERVICE_URL_*`. */
const platformValueOf = (variable: string): AppPlatformValueName => (variable.startsWith("SERVICE_FQDN_") ? "HP_APP_HOST" : "HP_APP_URL");

/** The value as the container would receive it; null when it names a variable or cannot be read. */
function literalOf(entry: ComposeEnvEntry): string | null {
  if (!entry.scan.ok || entry.scan.pieces.some((piece) => "variable" in piece)) return null;
  return entry.scan.pieces.map((piece) => ("literal" in piece ? piece.literal : "")).join("");
}

/** True when the value is plainly a setting and not a secret (see `isPlainSetting`); a variable alone is judged by its default. */
function isSetting(entry: ComposeEnvEntry): boolean {
  if (!entry.scan.ok) return false;
  const [only, ...others] = entry.scan.pieces;
  if (only === undefined || others.length > 0) return false;
  const text = "literal" in only ? only.literal : only.fallback;
  return text !== null && isPlainSetting(entry.name, text);
}

/** True when the whole value stands for a secret: the name says so and the value is not plainly something else. */
const isSecretEntry = (entry: ComposeEnvEntry): boolean => looksSecretName(entry.name) && !isSetting(entry);

/** The entries of `environment` the importer can carry over, the last one of each name; the others are dropped with a note. */
export function readComposeEnvironment(report: ImportReport, raw: unknown, path: TemplatePath): ComposeEnvEntry[] {
  // A null value, or a list item without '=', asks Compose for the value of the machine that runs it.
  const found: { readonly name: string; readonly value: unknown; readonly path: TemplatePath }[] = [];
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    raw.forEach((item: unknown, index) => {
      const at = [...path, index];
      if (typeof item !== "string") {
        report.dropped("ENV_VALUE_DROPPED", at, "An entry of an environment list is text of the form NAME=value: this one is not, and is dropped.");
        return;
      }
      const equals = item.indexOf("=");
      found.push(equals === -1 ? { name: item, value: null, path: at } : { name: item.slice(0, equals), value: item.slice(equals + 1), path: at });
    });
  } else if (isMapping(raw)) {
    // A key that is not a name may be a whole 'NAME=value' written in the wrong form: its place is shown, not its text.
    Object.keys(raw).forEach((name, index) => found.push({ name, value: raw[name], path: [...path, APP_STACK_ENV_NAME_PATTERN.test(name) ? name : index] }));
  } else {
    report.refused("VALUE_INVALID", path, "'environment' is a mapping or a list.");
    return [];
  }

  const kept = new Map<string, ComposeEnvEntry>();
  for (const { name, value, path: at } of found) {
    if (!APP_STACK_ENV_NAME_PATTERN.test(name)) {
      report.dropped("ENV_NAME_INVALID", at, "The name of this environment variable is not one the platform accepts (capital letters, digits and '_', at most 64 characters): it is dropped.");
      continue;
    }
    if (name !== "PORT" && envNameProblem(name) === "ENV_NAME_RESERVED") {
      report.dropped("ENV_NAME_RESERVED", at, `The environment variable ${name} is reserved by the platform: it is dropped.`);
      continue;
    }
    let written: string;
    if (value === null) {
      // The convention also writes a platform variable as a bare name: it then stands for its own value.
      if (classifyComposeVariable(name).kind === "ordinary") {
        report.dropped("ENV_PASSTHROUGH_DROPPED", at, `The environment variable ${name} takes its value from the machine that runs Compose: there is no such value here, and it is dropped.`);
        continue;
      }
      written = `\${${name}}`;
    } else if (typeof value === "string") written = value;
    else if (typeof value === "number" || typeof value === "boolean") written = String(value);
    else {
      report.dropped("ENV_VALUE_DROPPED", at, `The value of the environment variable ${name} is not text: it is dropped.`);
      continue;
    }
    const earlier = kept.get(name);
    if (earlier !== undefined) {
      report.dropped("ENV_DUPLICATE_DROPPED", earlier.path, `The environment variable ${name} is set again further down: only the last value counts.`);
      kept.delete(name);
    }
    kept.set(name, { name, path: at, written, scan: scanComposeValue(written) });
  }
  return [...kept.values()];
}

/**
 * Tells the census which ordinary variables the entries use, and which of them stand where a secret stands: alone
 * under a secret-looking name, or as the password of an address.
 */
export function recordEnvironmentVariables(census: VariableCensus, entries: readonly ComposeEnvEntry[]): void {
  for (const entry of entries) {
    if (!entry.scan.ok) continue;
    const { pieces } = entry.scan;
    const alone = pieces.length === 1 && isSecretEntry(entry);
    const passwords = new Set<number>();
    for (const { password } of urlPasswordsIn(pieces.map((piece) => ("literal" in piece ? piece.literal : null)))) {
      if (password === null) continue;
      for (let index = password.first; index <= password.last; index++) passwords.add(index);
    }
    pieces.forEach((piece, index) => {
      if ("variable" in piece) census.record(piece.variable, piece.fallback, alone || passwords.has(index));
    });
  }
}

/**
 * Finds the secrets the file writes in the clear before any service is converted, so that the same text met again
 * (under another name, in another service or inside an address) becomes the same parameter. The values under a
 * secret-looking name come first, because they name the parameter; then the passwords of addresses; then the defaults
 * of the variables that hold a secret.
 */
export function claimLiteralSecrets(registry: ParameterRegistry, census: VariableCensus, services: readonly (readonly ComposeEnvEntry[])[]): void {
  const entries = services.flat();
  const literals = entries.flatMap((entry) => {
    const literal = literalOf(entry);
    return literal === null || literal === "" ? [] : [{ entry, literal }];
  });
  for (const { entry, literal } of literals) {
    if (isSecretEntry(entry)) registry.forLiteralSecret(entry.name, literal);
  }
  // In every value, also one replaced whole: the same password written elsewhere is still the same secret. In a value that
  // names a variable, the password is text of its own when it lies inside one literal piece.
  for (const entry of entries) {
    if (!entry.scan.ok) {
      // The '$' form cannot be read: the text as written, where a password without '$' is what the container receives.
      for (const { password } of urlCredentials(entry.written)) {
        if (password === null) continue;
        const text = entry.written.slice(password.start, password.end);
        if (!text.includes("$")) registry.forLiteralSecret(urlPasswordName(entry.name), text);
      }
      continue;
    }
    const pieces = entry.scan.pieces.map((piece) => ("literal" in piece ? piece.literal : null));
    for (const { password } of urlPasswordsIn(pieces)) {
      const piece = password === null ? undefined : pieces[password.first];
      if (password !== null && password.first === password.last && typeof piece === "string") {
        registry.forLiteralSecret(urlPasswordName(entry.name), piece.slice(password.from, password.to));
      }
    }
  }
  for (const entry of entries) {
    for (const piece of entry.scan.ok ? entry.scan.pieces : []) {
      if ("variable" in piece && census.get(piece.variable).secret) registry.forVariable(piece.variable);
    }
  }
}

/** The environment of the draft. Every variable a kept entry uses becomes a parameter of the draft. */
export function convertComposeEnvironment(
  report: ImportReport,
  registry: ParameterRegistry,
  entries: readonly ComposeEnvEntry[],
  path: TemplatePath,
  scope: ComposeAddressScope,
): DraftEnvironment {
  const out: DraftEnvEntry[] = [];

  const replaced = (entry: ComposeEnvEntry, parameter: DraftParameter): void => {
    report.changed(
      "SECRET_GENERATED",
      entry.path,
      `The value of ${entry.name} is a secret, or stands under a name that looks like one: it is replaced by the ${describeSecret(parameter, true)}. The value of the file is not kept.`,
    );
    out.push({ name: entry.name, secret: parameter.key });
  };
  const replaceBySecret = (entry: ComposeEnvEntry): void => {
    const literal = literalOf(entry);
    const parameter = literal === null ? registry.forWrittenSecret(entry.name, entry.written) : registry.forLiteralSecret(entry.name, literal);
    registry.use(parameter.key, entry.path);
    replaced(entry, parameter);
  };

  for (const entry of entries) {
    const { name, scan } = entry;
    const variables = scan.ok ? scan.pieces.flatMap((piece) => ("variable" in piece ? [piece.variable] : [])) : [];
    if ([name, ...variables].some((variable) => classifyComposeVariable(variable).kind === "ingress")) {
      // Inside a value, the address of the service itself is a platform value. The declaration of the convention (the name of
      // the entry) and the address of another service are not: a stack has one primary address.
      const ownAddress = classifyComposeVariable(name).kind !== "ingress" && !variables.some((variable) => namesOtherService(variable, scope));
      if (!ownAddress) {
        report.dropped(
          "ENV_URL_VARIABLE_DROPPED",
          entry.path,
          `The environment variable ${name} is the declaration of the public address of the service, or holds the address of another service: a template reads the address of the application only as \${HP_APP_HOST} or \${HP_APP_URL} inside a value, so the variable is dropped.`,
        );
        continue;
      }
    }

    // The template check keeps a narrower list of secret-looking names than the importer, and refuses a plain value under one of them.
    const reserved = envNameProblem(name) === "ENV_NAME_SECRET_LIKE";
    if (!scan.ok) {
      if (looksSecretName(name) || envValueProblem(entry.written) === "ENV_VALUE_SECRET_LIKE" || holdsUrlPassword(entry.written)) replaceBySecret(entry);
      else report.dropped("ENV_VARIABLE_SYNTAX", entry.path, `The value of ${name} uses a '$' form the importer cannot read: the variable is dropped. Write a literal dollar as '$$'.`);
      continue;
    }
    if (scan.pieces.length === 0 && reserved) {
      report.dropped("SECRET_EMPTY_DROPPED", entry.path, `${name} is empty in the file: it is dropped, because the platform never passes an empty secret.`);
      continue;
    }
    if (reserved && isSetting(entry)) {
      // Only a literal in the closed form stays: a variable would make a parameter, and a path or a unit is not one the template check accepts as plain.
      const literal = literalOf(entry);
      // A switch is read as a number is: under a name that ends in a secret word it can be the secret itself.
      if (literal !== null && isClosedSetting(literal) && endsInSecretWord(name)) {
        report.dropped(
          "ENV_SETTING_DROPPED",
          entry.path,
          `The name of ${name} ends in a secret word and its value is a switch, which can be the secret itself: the variable is dropped. If it is a setting, declare it 'plain: true' by hand in the template.`,
        );
        continue;
      }
      if (literal !== null && isClosedSetting(literal)) {
        out.push({ name, value: literal, plain: true });
        report.changed(
          "ENV_SETTING_KEPT",
          entry.path,
          `The name of ${name} looks like a secret's and its value is plainly a setting (a switch or a whole number): it is kept as written and declared 'plain: true'. Check that it is no secret.`,
        );
        continue;
      }
      report.dropped(
        "ENV_SETTING_DROPPED",
        entry.path,
        `The name of ${name} looks like a secret's and its value is plainly a setting (a path, an amount with a unit or a decimal, or a word like enabled): a template carries a plain value under such a name only as a switch or a whole number, and a generated secret would mean something else, so the variable is dropped.`,
      );
      continue;
    }

    let parts: Part[] = [];
    for (const piece of scan.pieces) {
      if ("literal" in piece) {
        parts.push({ literal: piece.literal });
        continue;
      }
      // A default written in the variable is not kept: the platform always has the value.
      if (classifyComposeVariable(piece.variable).kind === "ingress") {
        parts.push({ platform: platformValueOf(piece.variable) });
        continue;
      }
      const parameter = registry.forVariable(piece.variable);
      if (parameter !== null) parts.push({ parameter });
    }
    // Under a name that looks like a secret, only a value that names a secret parameter may stay as written.
    if (scan.pieces.length > 0 && isSecretEntry(entry) && !parts.some((part) => "parameter" in part && part.parameter.secret)) {
      replaceBySecret(entry);
      continue;
    }
    // A default the parameter would carry as written: the same rule as for the text of the value, below.
    if (scan.pieces.some((piece) => "variable" in piece && piece.fallback !== null && hidesUrlPassword(piece.fallback))) {
      report.refused("SECRET_ADDRESS_REFUSED", entry.path, unreadableAddress(`the value of ${name}`, false));
      continue;
    }

    // A secret the file writes elsewhere, met again here. Cut first: an address that repeats such a password shares its
    // parameter, even where the address would read its password otherwise.
    const extracted = new Set<string>();
    parts = parts.flatMap((part): Part[] => {
      if (!("literal" in part)) return [part];
      return registry.cutAtSecrets(part.literal).map((cut) => {
        if (typeof cut === "string") return { literal: cut };
        extracted.add(cut.key);
        return { parameter: cut };
      });
    });

    // The password of an address: text of its own is replaced by a secret, a secret parameter already is one.
    let whole = false;
    let unclear = false;
    /** An address of the value is left as written: where its password ends is not safe to say. */
    let asWritten = false;
    for (const { password: span, unclear: twofold } of urlPasswordsIn(parts.map((part) => ("literal" in part ? part.literal : null))).reverse()) {
      if (span === null) {
        asWritten = true;
        continue;
      }
      unclear ||= twofold;
      const part = parts[span.first];
      if (part === undefined || span.first !== span.last || "platform" in part || ("parameter" in part && !part.parameter.secret)) {
        whole = true;
        break;
      }
      if ("parameter" in part) continue;
      const parameter = registry.forLiteralSecret(urlPasswordName(name), part.literal.slice(span.from, span.to));
      extracted.add(parameter.key);
      parts.splice(span.first, 1, { literal: part.literal.slice(0, span.from) }, { parameter }, { literal: part.literal.slice(span.to) });
    }
    if (whole) {
      // A password made of text and variables together: no part of it can stay.
      replaceBySecret(entry);
      continue;
    }

    // `value` is the text of the draft; `around` is what the validator reads between two secret references.
    let value = "";
    const around = [""];
    const keys: string[] = [];
    let secrets = 0;
    let worstCase = 0;
    for (const part of parts) {
      if ("literal" in part) {
        value += part.literal.split("$").join("$$");
        around[around.length - 1] += part.literal;
        worstCase += part.literal.length;
        continue;
      }
      if ("platform" in part) {
        value += `\${${part.platform}}`;
        around[around.length - 1] += `\${${part.platform}}`;
        worstCase += APP_PLATFORM_VALUE_MAX_LENGTH[part.platform];
        continue;
      }
      const { parameter } = part;
      keys.push(parameter.key);
      value += `\${${parameter.key}}`;
      if (parameter.secret) {
        secrets += 1;
        around.push("");
      } else {
        around[around.length - 1] += `\${${parameter.key}}`;
        worstCase += LIMITS.stringValue;
      }
    }
    if (secrets > APP_STACK_SECRET_ENV_LIMITS.referencesPerValue) {
      report.refused(
        "SECRET_REFERENCES_TOO_MANY",
        entry.path,
        `The value of ${name} names ${secrets} secrets: a value can name at most ${APP_STACK_SECRET_ENV_LIMITS.referencesPerValue}.`,
      );
      continue;
    }
    // Both spellings of a value without a secret: what the draft says ('$$') and what the container receives ('$').
    const checked = secrets > 0 ? around : [value, ...around];
    const problems = checked.map((text) => envValueProblem(text) ?? (appStackTextProblem(text) === "metadata_endpoint" ? "METADATA" : null));
    const secretLike = problems.includes("ENV_VALUE_SECRET_LIKE");
    if (secretLike && !asWritten) {
      replaceBySecret(entry);
      continue;
    }
    if (problems.some((problem) => problem !== null && problem !== "ENV_VALUE_SECRET_LIKE")) {
      report.dropped(
        "ENV_VALUE_DROPPED",
        entry.path,
        `The value of ${name} holds something a template cannot carry (a control character, the Docker socket or a cloud metadata address): the variable is dropped.`,
      );
      continue;
    }
    // An address left as written goes to the template check, which refuses the draft for the credentials it sees there.
    // One the check would let through (a user with an '@') refuses the entry here: no secret is made of a value not read.
    if (asWritten && !secretLike) {
      report.refused("SECRET_ADDRESS_REFUSED", entry.path, unreadableAddress(`the value of ${name}`, false));
      continue;
    }
    if (value.length > LIMITS.envValueLength || worstCase > LIMITS.envValueLength) {
      report.dropped("ENV_VALUE_DROPPED", entry.path, `The value of ${name} could exceed ${LIMITS.envValueLength} characters: the variable is dropped.`);
      continue;
    }
    for (const key of keys) registry.use(key, entry.path);
    const [only] = parts;
    if (parts.length === 1 && only !== undefined && "parameter" in only && only.parameter.secret) {
      // A value that is one secret and nothing else is the secret itself.
      if (extracted.has(only.parameter.key)) replaced(entry, only.parameter);
      else out.push({ name, secret: only.parameter.key });
      continue;
    }
    // The importer settles on one reading of such an address and does not guess silently.
    const check = unclear ? checkByHand("it holds another '@'") : "";
    for (const key of extracted) {
      report.changed(
        "SECRET_EXTRACTED",
        entry.path,
        `A part of the value of ${name} is a secret (the password of an address, or a secret the file also writes elsewhere): that part is replaced by the ${registry.describe(key, false)}, and the rest of the value is kept.${check}`,
      );
    }
    if (asWritten) report.info("SECRET_ADDRESS_UNCLEAR", entry.path, unreadableAddress(`the value of ${name}`, true));
    const platform = [...new Set(parts.flatMap((part) => ("platform" in part ? [part.platform] : [])))];
    if (platform.length > 0) {
      report.changed(
        "ENV_URL_VARIABLE_MAPPED",
        entry.path,
        `The environment variable ${name} names the public address of the service: the address stands in its place as the platform ${platform.length === 1 ? "value" : "values"} ${platform.join(" and ")}, the primary address of the application, and is empty while the application has none.`,
      );
    }
    out.push({ name, value });
  }

  if (out.length > LIMITS.environment) {
    report.refused("ENV_TOO_MANY", path, `A service has at most ${LIMITS.environment} environment variables; this one would have ${out.length}.`);
  }
  return { entries: out };
}
