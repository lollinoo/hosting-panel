import { z } from "zod";
import { validateServiceVolumeMount } from "../service-volume-mount.js";
import {
  APP_STACK_ENV_NAME_PATTERN,
  APP_STACK_HEALTH_PATH_PATTERN,
  APP_STACK_SECRET_DIR,
  APP_TEMPLATE_LIMITS,
  AppStackPortSchema,
} from "./limits.js";
import { appStackUrlCredentials } from "./url-credentials.js";

/** Pure, total rules; a result never echoes the text checked. */

export type AppStackTextProblem = "control_character" | "docker_socket" | "metadata_endpoint" | "url_credentials" | "process_mark";

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cs}]/u;
const METADATA_ENDPOINTS = [/169\.254\./, /fd00:ec2::/i, /metadata\.google\.internal/i];

/**
 * The environment variables that mark what a platform feature started in a component: a terminal session (ADR-0041)
 * and a run of a scheduled task. A clean-up finds those programs by "<mark>=" as text in /proc/<pid>/environ read
 * without its separators, with nothing that bounds it on the left, so no value of a component may hold that text. A
 * closed list: a feature that adds a mark adds it here, and every check below follows.
 */
export const APP_STACK_PROCESS_MARKS = ["HP_TERMINAL_SESSION", "HP_TASK_RUN"] as const;

/** "<mark>=" for any mark of the list, anywhere in the text; literals only, so linear on any input. */
export const APP_STACK_PROCESS_MARK_PATTERN = new RegExp(APP_STACK_PROCESS_MARKS.map((mark) => `${mark}=`).join("|"));

/**
 * The shapes of a key or a token: a private key block, an AWS access key, a GitHub, a Slack or a model provider key, the
 * value of an authorization header. A template's text and defaults are held to them (ENV_VALUE_SECRET_LIKE), and so is a
 * value a customer gives to a setting (PARAM_VALUE_SECRET_LIKE, issue #456): a setting is kept and shown in the clear,
 * a key belongs in a private value. Three shapes are bounded so that ordinary text passes: "sk-" and the GitHub
 * prefixes begin a word (they are not the end of "task-<slug>" or of "highs_and_lows_<words>"), Bearer is followed by a
 * run that can be a token, 16 or more characters with a digit or one of _ ~ + = in them (base64, hex, a JWT), and Basic
 * by a run of base64 alone (RFC 7617: no "-", "." or "_"), never a hyphenated phrase such as "Basic 24-hour-support".
 * A list of expressions with no nested quantifier, so linear on any input.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+(?=[A-Za-z0-9._~+/=-]*[0-9_~+=])[A-Za-z0-9._~+/=-]{16,}/,
  /Basic\s+(?=[A-Za-z0-9+/=]*[0-9+=])[A-Za-z0-9+/=]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]{20,}/,
];

/** Whether the text holds the shape of a key or a token. Never echoes the text. */
export function appStackSecretLikeText(text: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * First matching rule in the order of AppStackTextProblem, else null. The address rule is the scanner of
 * url-credentials.ts (ADR-0036 §8.4): scheme://user:password@host, the user may be empty or hold an "@".
 */
export function appStackTextProblem(text: string): AppStackTextProblem | null {
  return textProblem(text, appStackUrlCredentials(text) !== null);
}

/**
 * The same rule as something already stored is read (ADR-0036 §8.4): an address is refused only in the shape the rule
 * saw before the scanner, a password whose user holds no "@". An approved plan and a template version that were stored
 * under that rule must stay readable; the new shape is stopped earlier, where a plan is made from a template that is
 * checked with the whole rule, and where an application is installed from one. Its users are the schema of an approved
 * plan (plan.ts) and the stored reading of a default and of a task command (parameters.ts, below), and nothing that
 * decides: a source tree test lists them.
 */
export function appStackStoredTextProblem(text: string): AppStackTextProblem | null {
  return textProblem(text, appStackUrlCredentials(text) === "credentials");
}

function textProblem(text: string, credentials: boolean): AppStackTextProblem | null {
  if (CONTROL_CHARACTER.test(text)) return "control_character";
  if (/docker\.sock/i.test(text)) return "docker_socket";
  if (METADATA_ENDPOINTS.some((pattern) => pattern.test(text))) return "metadata_endpoint";
  if (credentials) return "url_credentials";
  if (APP_STACK_PROCESS_MARK_PATTERN.test(text)) return "process_mark";
  return null;
}

/** Basenames refused in argv (spec §7.3): no shell, directly or through env/busybox/toybox. */
export const APP_STACK_SHELL_INTERPRETERS = [
  "sh",
  "bash",
  "rbash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "mksh",
  "lksh",
  "pdksh",
  "oksh",
  "loksh",
  "yash",
  "posh",
  "hush",
  "csh",
  "tcsh",
  "fish",
  "busybox",
  "toybox",
  "env",
] as const;

/**
 * Shells that only the program rule of a source written now refuses (issue #457), so that what was stored before keeps
 * passing. The list above is the stored rule and does not change.
 */
export const APP_STACK_NEW_SOURCE_SHELL_INTERPRETERS = ["rc", "es", "elvish", "nu", "xonsh", "pwsh", "osh", "ysh"] as const;

/**
 * The name rule the program of a command (its first item) is read with. `stored`: the exact names of
 * APP_STACK_SHELL_INTERPRETERS, for a stored template version, an approved plan and what the executor re-checks. `new`: for
 * a source written now, those names and the ones above, each also followed by a version or a build suffix (a digit, ".", "-"
 * or "_", then anything: `bash5`, `bash-static`, `busybox.static`, `sh.exe`). It stops mistakes and the obvious forms and
 * judges the program only: every later item keeps the exact names, because a file, an option value or a language code
 * (`env.js`, `--lang es`) is not a program. The run profile is the boundary, and the interpreters of other languages
 * (python, perl, ruby, php) are not covered by it.
 */
export type AppStackArgvRule = "stored" | "new";

const NEW_SOURCE_SHELLS: readonly string[] = [...APP_STACK_SHELL_INTERPRETERS, ...APP_STACK_NEW_SOURCE_SHELL_INTERPRETERS];
const NAME_SUFFIX_START = /^[0-9._-]$/;

const basenameOf = (item: string): string => item.slice(item.lastIndexOf("/") + 1);

/** The name is a shell, or a shell followed by a separator and anything after it: "shasum" and "envoy" are not. */
const namesShellOrBuild = (name: string): boolean =>
  NEW_SOURCE_SHELLS.some((shell) => name === shell || (name.startsWith(shell) && NAME_SUFFIX_START.test(name.charAt(shell.length))));

/** Any argv item: its basename (text after the last "/"), trimmed, names a shell. */
export function appStackArgvItemProblem(item: string): "shell" | null {
  return (APP_STACK_SHELL_INTERPRETERS as readonly string[]).includes(basenameOf(item).trim()) ? "shell" : null;
}

/** The first item of a command: it names a program, and not a shell (`rule` `new`: also a versioned or suffixed one). */
export function appStackArgvExecutableProblem(argv0: string, rule: AppStackArgvRule = "stored"): "empty" | "shell" | null {
  if (basenameOf(argv0) === "") return "empty";
  return (rule === "new" ? namesShellOrBuild(basenameOf(argv0).trim()) : appStackArgvItemProblem(argv0) !== null) ? "shell" : null;
}

export type AppStackTaskArgvProblem = "empty" | "too_many" | "item" | "shell";

/**
 * The arguments of a task as they are run (ADR-0042): the rules of a component's command once nothing is left to fill
 * in. One rule for the spec schema, the API and the executor, which checks again what it is asked to run.
 */
export function appStackTaskArgvProblem(argv: readonly unknown[]): AppStackTaskArgvProblem | null {
  return taskArgvProblem(argv, appStackTextProblem);
}

/** The same rule with the text of each item read as a stored one is (appStackStoredTextProblem): to show a stored version. */
export function appStackStoredTaskArgvProblem(argv: readonly unknown[]): AppStackTaskArgvProblem | null {
  return taskArgvProblem(argv, appStackStoredTextProblem);
}

function taskArgvProblem(argv: readonly unknown[], textProblemOf: (text: string) => AppStackTextProblem | null): AppStackTaskArgvProblem | null {
  if (argv.length === 0) return "empty";
  if (argv.length > APP_TEMPLATE_LIMITS.argvItems) return "too_many";
  for (const [index, item] of argv.entries()) {
    if (typeof item !== "string" || item === "" || item.length > APP_TEMPLATE_LIMITS.argvItemLength) return "item";
    if (textProblemOf(item) !== null) return "item";
    const problem = index === 0 ? appStackArgvExecutableProblem(item) : appStackArgvItemProblem(item);
    if (problem !== null) return problem === "shell" ? "shell" : "item";
  }
  return null;
}

/** Platform-owned besides FORBIDDEN_CONTAINER_MOUNT_TARGETS: /run (secret files) and /tmp (the bounded tmpfs). */
export const APP_STACK_RESERVED_CONTAINER_PATHS = ["/run", "/tmp"] as const;

const hasDotSegment = (path: string): boolean => path.split("/").some((segment) => segment === "." || segment === "..");

export function appStackContainerPathProblem(path: string): "invalid" | "reserved" | null {
  if (
    !/^\/[A-Za-z0-9._/-]{1,254}$/.test(path) ||
    path.includes("//") ||
    path.endsWith("/") ||
    hasDotSegment(path) ||
    !validateServiceVolumeMount({ volumeSuffix: "v", containerPath: path }).valid
  ) {
    return "invalid";
  }
  return APP_STACK_RESERVED_CONTAINER_PATHS.some((reserved) => path === reserved || path.startsWith(`${reserved}/`)) ? "reserved" : null;
}

export const APP_STACK_RESERVED_ENV_PREFIXES = ["HP_", "LD_", "DOCKER_"] as const;
export const APP_STACK_RESERVED_ENV_NAMES = ["PATH"] as const;

const isReservedEnvName = (name: string): boolean =>
  APP_STACK_RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) || (APP_STACK_RESERVED_ENV_NAMES as readonly string[]).includes(name);

/** Plan-level rule for a {name, value} entry; the validator adds the stricter site rules on top. */
export function appStackEnvValueNameProblem(name: string): "invalid" | "reserved" | null {
  if (!APP_STACK_ENV_NAME_PATTERN.test(name)) return "invalid";
  return name.endsWith("_FILE") || isReservedEnvName(name) ? "reserved" : null;
}

/** A secret-file env name ends in "_FILE" after a non-empty base; neither the name nor the base is reserved. */
export function appStackSecretEnvNameProblem(name: string): "invalid" | null {
  if (!APP_STACK_ENV_NAME_PATTERN.test(name) || !name.endsWith("_FILE")) return "invalid";
  const base = name.slice(0, -"_FILE".length);
  return base === "" || isReservedEnvName(name) || isReservedEnvName(base) ? "invalid" : null;
}

/** Environment secret (v2): the name of a variable that carries a secret value. Same rule as a value name; it may
 *  look like a secret, which is its purpose. A name ending in "_FILE" is a secret file, not an environment secret. */
export function appStackSecretEnvironmentNameProblem(name: string): "invalid" | "reserved" | null {
  return appStackEnvValueNameProblem(name);
}

export function appStackHealthPathProblem(path: string): "invalid" | null {
  return !APP_STACK_HEALTH_PATH_PATTERN.test(path) || path.includes("//") || hasDotSegment(path) ? "invalid" : null;
}

export function appStackSecretFilePath(parameterKey: string): string {
  return `${APP_STACK_SECRET_DIR}/${parameterKey}`;
}

/** The timing every kind of health check carries: the interval between two probes and the time one may take. */
export const AppStackHealthTiming = {
  intervalSeconds: z.number().int().min(APP_TEMPLATE_LIMITS.healthIntervalMin).max(APP_TEMPLATE_LIMITS.healthIntervalMax),
  timeoutSeconds: z.number().int().min(APP_TEMPLATE_LIMITS.healthTimeoutMin).max(APP_TEMPLATE_LIMITS.healthTimeoutMax),
};

/** One probe never takes longer than the time between two of them. */
export const appStackHealthTimingOrdered = (check: { readonly intervalSeconds: number; readonly timeoutSeconds: number }): boolean =>
  check.timeoutSeconds <= check.intervalSeconds;

/** The probe always targets the component's own address on the stack network: no host, URL or scheme here. */
export const AppStackTcpHealthcheckSchema = z.object({ kind: z.literal("tcp"), port: AppStackPortSchema, ...AppStackHealthTiming }).strict();
export const AppStackHttpHealthcheckSchema = z
  .object({
    kind: z.literal("http"),
    port: AppStackPortSchema,
    path: z.string().refine((path) => appStackHealthPathProblem(path) === null),
    ...AppStackHealthTiming,
  })
  .strict();
/**
 * A check by a command (ADR-0036 section 2.12) as the plan holds it: the kind and the timing, and nothing else. No port, no
 * path and no argv: the command stays in the template version, and the API reads it from there when it asks for the
 * status (the plan, and the hash of its component, move only with the kind and the timing).
 */
export const AppStackExecHealthcheckSchema = z.object({ kind: z.literal("exec"), ...AppStackHealthTiming }).strict();

/** The health check of a component of the first format (ADR-0035), unchanged: a check by a command is refused there. */
export const AppStackHealthcheckSchema = z
  .discriminatedUnion("kind", [AppStackTcpHealthcheckSchema, AppStackHttpHealthcheckSchema])
  .refine(appStackHealthTimingOrdered, { path: ["timeoutSeconds"] });
export type AppStackHealthcheck = z.infer<typeof AppStackHealthcheckSchema>;

/** The health check of a component of the second format: the first format's two kinds and the check by a command. */
export const AppStackHealthcheckV2Schema = z
  .discriminatedUnion("kind", [AppStackTcpHealthcheckSchema, AppStackHttpHealthcheckSchema, AppStackExecHealthcheckSchema])
  .refine(appStackHealthTimingOrdered, { path: ["timeoutSeconds"] });
export type AppStackHealthcheckV2 = z.infer<typeof AppStackHealthcheckV2Schema>;

/** The port a TCP or HTTP check probes; null for a check by a command, which probes no port. */
export function appStackHealthcheckPort(health: AppStackHealthcheckV2): number | null {
  return health.kind === "exec" ? null : health.port;
}
