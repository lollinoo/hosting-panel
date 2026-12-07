import {
  APP_STACK_COMPONENT_KEY_MAX,
  APP_STACK_PLAN_MAX_BYTES,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SPEC_VERSION,
  APP_TEMPLATE_SPEC_VERSION_2,
  MAX_SERVICE_CPU_MILLI,
  MAX_SERVICE_MEMORY_BYTES,
  PHP_SETTING_KEYS,
  SITE_TEMPLATE_LIMITS,
  SITE_TEMPLATE_MODULES,
  TEMPLATE_SOURCE_MAX_BYTES,
  YAML_MAX_DEPTH,
  YAML_MAX_KEY_LENGTH,
  YAML_MAX_NODES,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";

/**
 * What the template check says about a template is English and fixed: its `message`. The editors show the console's own
 * sentence for the check's `code` instead, so an Italian administrator reads a problem in Italian; a code this console does
 * not know (a newer API, a failure the check does not list) keeps the API's message.
 *
 * A sentence that names a limit takes it from the contracts, filled in by `format`: the number is never typed again here,
 * and never read back from the API's English `message`. Only a limit the contracts hold can appear in a sentence: the
 * check's caps (the parameters, the labels, the environment), a module's runtime key and smallest limits, and the service
 * ceilings are all there, so a sentence names them; a limit that lives only in the check's engine is never named.
 *
 * A site sentence that tells the administrator what to write (the volume and its path, the PHP versions, the PHP settings)
 * takes it from the contracts too: the volume and the versions from the module the editor chose, the settings from the
 * contracts' list. With no module chosen, or one that has no such fact, it answers null and the editor shows the API's message,
 * which names the value, rather than a sentence that cannot.
 *
 * The one value the contracts cannot hold is the name of the variable the administrator wrote: the API sends it as its own
 * field (`variable`), the sentence takes it from there and never from the English `message`. Without it the sentence answers
 * null, like a sentence whose module fact is missing.
 */

/** The parser's limits, shared by both template languages. */
const SYNTAX_NUMBERS = {
  sourceKiB: TEMPLATE_SOURCE_MAX_BYTES / 1024,
  depth: YAML_MAX_DEPTH,
  nodes: YAML_MAX_NODES,
  keyLength: YAML_MAX_KEY_LENGTH,
} as const;

const L = APP_TEMPLATE_LIMITS;

/** Every `{name}` an application template sentence may hold. A name that no sentence uses is a mistake the tests catch. */
export const APP_ISSUE_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  ...SYNTAX_NUMBERS,
  specVersion: APP_TEMPLATE_SPEC_VERSION,
  specVersion2: APP_TEMPLATE_SPEC_VERSION_2,
  stackName: L.stackName,
  stackDescription: L.stackDescription,
  parameters: L.parameters,
  secretParameters: L.secretParameters,
  parameterLabel: L.parameterLabel,
  options: L.options,
  optionLength: L.optionLength,
  integerBound: L.integerBound,
  services: L.services,
  componentKeyLength: APP_STACK_COMPONENT_KEY_MAX,
  argvItems: L.argvItems,
  argvItemLength: L.argvItemLength,
  environment: L.environment,
  envValueLength: L.envValueLength,
  secretReferences: APP_STACK_SECRET_ENV_LIMITS.referencesPerValue,
  volumes: L.volumes,
  mountsPerService: L.mountsPerService,
  expose: L.expose,
  dependsOn: L.dependsOn,
  healthIntervalMin: L.healthIntervalMin,
  healthIntervalMax: L.healthIntervalMax,
  healthTimeoutMin: L.healthTimeoutMin,
  healthTimeoutMax: L.healthTimeoutMax,
  cpuMin: L.cpuMilliMin / 1000,
  cpuMax: L.cpuMilliMax / 1000,
  memoryMin: L.memoryBytesMin / 1024 ** 2,
  memoryMax: L.memoryBytesMax / 1024 ** 3,
  ingress: L.ingress,
  tasks: L.tasks,
  taskLabel: L.taskLabel,
  taskDescription: L.taskDescription,
  taskTimeoutMin: L.taskTimeoutMin,
  taskTimeoutMax: L.taskTimeoutMax,
  planKiB: APP_STACK_PLAN_MAX_BYTES / 1024,
});

/** Every `{name}` a site template sentence may hold whatever the module: the parser's limits and the check's caps (see above). */
export const SITE_ISSUE_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  ...SYNTAX_NUMBERS,
  parameters: SITE_TEMPLATE_LIMITS.declaredParameters,
  labelLength: SITE_TEMPLATE_LIMITS.parameterLabel,
  environment: SITE_TEMPLATE_LIMITS.environment,
});

/** The sentence of `code` from `sentences`, as written; null for any name that is not one of its own keys. */
function templateOf(sentences: Readonly<Record<string, string>>, code: string): string | null {
  // Own keys only: `constructor`, `toString` or `__proto__` is no code, whatever an API sends.
  if (!Object.hasOwn(sentences, code)) return null;
  const sentence = sentences[code];
  return typeof sentence === "string" && sentence !== "" ? sentence : null;
}

/** The console's sentence for a code of the application template check, or null for a code it does not know. */
export function appIssueSentence(t: Messages["admin"]["appTemplates"], code: string): string | null {
  const sentence = templateOf(t.issues, code);
  return sentence === null ? null : format(sentence, APP_ISSUE_NUMBERS);
}

/**
 * Every `{name}` a site sentence may fill from a module's contracts, or from the API's `variable`, besides the numbers.
 * A sentence that names one of them answers null while that value is missing.
 */
export const SITE_ISSUE_FACT_NAMES = [
  "volume",
  "target",
  "versions",
  "phpKeys",
  "variantKey",
  "cpuMin",
  "cpuMax",
  "memoryMin",
  "memoryMax",
  "variable",
] as const;

/** "128M", "64G": a memory size the way the administrator writes it in a template, in the largest unit that holds it whole. */
function memorySize(bytes: bigint): string {
  if (bytes % 1024n ** 3n === 0n) return `${bytes / 1024n ** 3n}G`;
  if (bytes % 1024n ** 2n === 0n) return `${bytes / 1024n ** 2n}M`;
  return String(bytes);
}

/** The facts a sentence can be filled with for `module`; a fact the module does not have is absent, never empty. */
function siteFacts(module: string | null | undefined, numberLocale: string): Readonly<Record<string, string>> {
  // The PHP settings are the contracts' own list, whatever the module.
  const facts: Record<string, string> = { phpKeys: PHP_SETTING_KEYS.join(", ") };
  // Own keys only: `constructor` or `__proto__` is no module.
  if (typeof module === "string" && Object.hasOwn(SITE_TEMPLATE_MODULES, module)) {
    const chosen = SITE_TEMPLATE_MODULES[module as SiteTypeKey];
    if (chosen.requiredMount.name !== "" && chosen.requiredMount.target !== "") {
      facts.volume = chosen.requiredMount.name;
      facts.target = chosen.requiredMount.target;
    }
    if (chosen.phpVersions.length > 0) facts.versions = chosen.phpVersions.join(", ");
    if (chosen.variantParameterKey !== null && chosen.variantParameterKey !== "") facts.variantKey = chosen.variantParameterKey;
    // The range is the module's smallest limit and the ceiling every module shares, so it needs a module to be named whole.
    const cores = new Intl.NumberFormat(numberLocale, { maximumFractionDigits: 3 });
    facts.cpuMin = cores.format(chosen.minLimits.cpuMilli / 1000);
    facts.cpuMax = cores.format(MAX_SERVICE_CPU_MILLI / 1000);
    facts.memoryMin = memorySize(BigInt(chosen.minLimits.memoryBytes));
    facts.memoryMax = memorySize(MAX_SERVICE_MEMORY_BYTES);
  }
  return facts;
}

/**
 * The console's sentence for a code of the site template check, or null for a code it does not know, or for a sentence
 * whose value the chosen `module` or the issue's `variable` cannot give (the caller then shows the API's message).
 */
export function siteIssueSentence(
  t: Messages["admin"]["templates"],
  code: string,
  module?: string | null,
  variable?: string | null,
): string | null {
  const template = templateOf(t.issues, code);
  if (template === null) return null;
  const facts: Record<string, string> = { ...siteFacts(module, t.numberLocale) };
  // The variable is text the administrator wrote: put in as it is, and never read again for a placeholder (`format` is one pass).
  if (typeof variable === "string" && variable !== "") facts.variable = variable;
  for (const [, name] of template.matchAll(/\{(\w+)\}/g)) {
    if ((SITE_ISSUE_FACT_NAMES as readonly string[]).includes(name!) && !Object.hasOwn(facts, name!)) return null;
  }
  return format(template, { ...SITE_ISSUE_NUMBERS, ...facts });
}
