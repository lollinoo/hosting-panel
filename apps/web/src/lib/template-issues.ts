import {
  APP_STACK_COMPONENT_KEY_MAX,
  APP_STACK_PLAN_MAX_BYTES,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SPEC_VERSION,
  APP_TEMPLATE_SPEC_VERSION_2,
  PHP_SETTING_KEYS,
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
 * and never read back from the API's English `message`. Only a limit the contracts hold can appear in a sentence: the site
 * check's other limits live in its engine, so its sentences name none of them.
 *
 * A site sentence that tells the administrator what to write (the volume and its path, the PHP versions, the PHP settings)
 * takes it from the contracts too: the volume and the versions from the module the editor chose, the settings from the
 * contracts' list. With no module chosen, or one that has no such fact, it answers null and the editor shows the API's message,
 * which names the value, rather than a sentence that cannot.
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

/** Every `{name}` a site template sentence may hold: the parser's limits only (see above). */
export const SITE_ISSUE_NUMBERS: Readonly<Record<string, number>> = Object.freeze({ ...SYNTAX_NUMBERS });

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

/** Every `{name}` a site sentence may fill from a module's contracts, besides the parser's limits. */
export const SITE_ISSUE_FACT_NAMES = ["volume", "target", "versions", "phpKeys"] as const;

/** The facts a sentence can be filled with for `module`; a fact the module does not have is absent, never empty. */
function siteFacts(module: string | null | undefined): Readonly<Record<string, string>> {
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
  }
  return facts;
}

/**
 * The console's sentence for a code of the site template check, or null for a code it does not know, or for a sentence
 * whose value the chosen `module` cannot give (the caller then shows the API's message).
 */
export function siteIssueSentence(t: Messages["admin"]["templates"], code: string, module?: string | null): string | null {
  const template = templateOf(t.issues, code);
  if (template === null) return null;
  const facts = siteFacts(module);
  for (const [, name] of template.matchAll(/\{(\w+)\}/g)) {
    if ((SITE_ISSUE_FACT_NAMES as readonly string[]).includes(name!) && !Object.hasOwn(facts, name!)) return null;
  }
  return format(template, { ...SITE_ISSUE_NUMBERS, ...facts });
}
