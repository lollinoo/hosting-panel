/**
 * The platform values of an application template (ADR-0036 §8.13): the application's own address, which the platform
 * fills in and the customer never types. A closed set, as the magic variables of a site template are. Only a v2
 * environment value can name one; a command, a task command, a v1 source and every other place refuse it as an
 * unknown variable. A parameter key is lower case, so one of these upper-case names can never be shadowed.
 */

/** The host of a domain: the longest a DNS name can be. */
export const APP_PLATFORM_HOST_MAX_LENGTH = 253;

/** `HP_APP_HOST` is the primary address's host; `HP_APP_URL` is `https://` and that host. */
export const APP_PLATFORM_VALUE_MAX_LENGTH = {
  HP_APP_HOST: APP_PLATFORM_HOST_MAX_LENGTH,
  HP_APP_URL: "https://".length + APP_PLATFORM_HOST_MAX_LENGTH,
} as const;

export type AppPlatformValueName = keyof typeof APP_PLATFORM_VALUE_MAX_LENGTH;

export const isAppPlatformValueName = (name: string): name is AppPlatformValueName =>
  Object.hasOwn(APP_PLATFORM_VALUE_MAX_LENGTH, name);

/** The input of the compiler: the stack's primary address, or none (both values are then the empty string). */
export interface AppStackPlatformInput {
  readonly applicationHost: string | null;
}

/** An environment value of a component that holds a platform value, listed by the compiler outside the plan. */
export interface AppStackPlatformEnvironmentEntry {
  readonly componentKey: string;
  readonly envName: string;
}

/** The text of a platform value; a host that is no host (empty, over 253 characters) is a platform bug and throws. */
export function appPlatformValueText(name: AppPlatformValueName, platform: AppStackPlatformInput): string {
  const host = platform.applicationHost;
  if (host === null) return "";
  if (host === "" || host.length > APP_PLATFORM_HOST_MAX_LENGTH) throw new Error("invalid application host");
  return name === "HP_APP_HOST" ? host : `https://${host}`;
}
