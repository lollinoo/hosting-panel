import {
  appStackComponentSecretEnvironment,
  sumAppStackPlanResources,
  type AppStackPlanHashSource,
  type AppTemplateParameterEntry,
  type AppTemplateSpec,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import type {
  AppStackDomainRow,
  AppStackParameterRow,
  AppStackParameterValue,
  AppStackSecretMetadata,
  NewAppStackRevision,
} from "@hosting-panel/database";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import {
  compileAppStackPlan,
  validateAppTemplateSource,
  type AppStackCompileInput,
  type AppStackPlatformEnvironmentEntry,
  type AppTemplateValidationOptions,
} from "@hosting-panel/policy-engine";
import { canonicalRequestHash } from "../common/request-hash.js";
import { customerIssuesError } from "./app-stack-errors.js";

const byKey = (a: AppTemplateParameterEntry, b: AppTemplateParameterEntry): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const sorted = (entries: readonly AppTemplateParameterEntry[]): AppTemplateParameterEntry[] => [...entries].sort(byKey);

/** validateAppTemplateSource; not ok → throws customerIssuesError(errors) (one STACK_TEMPLATE_INVALID detail, H11). */
export function validatedSpec(source: string, options: AppTemplateValidationOptions): AppTemplateSpec {
  const result = validateAppTemplateSource(source, options);
  if (!result.ok) throw customerIssuesError(result.errors);
  return result.spec;
}

/** app_stack_parameters rows → entries sorted by key (value = public_value). */
export function entriesOf(rows: readonly AppStackParameterRow[]): AppTemplateParameterEntry[] {
  return sorted(rows.map((row) => ({ key: row.parameterKey, value: row.publicValue })));
}

/** Stored entries whose key is a customer, non-secret parameter of `spec` (upgrade without explicit parameters). */
export function carryOverParameters(spec: AppTemplateSpec, stored: readonly AppTemplateParameterEntry[]): AppTemplateParameterEntry[] {
  const keys = new Set(spec.parameters.filter((p) => p.type !== "secret" && p.customer).map((p) => p.key));
  return stored.filter((entry) => keys.has(entry.key));
}

/**
 * The private values the customer may replace before an update though the installed version does not have them: the
 * application keeps a value of the key (an upgrade taken back before create leaves it, issue #193), the version offered
 * as the update has the key as a secret the customer writes, and the installed version declares no parameter of that
 * key, so a key the platform generates there is never one. In the order of the offered version.
 */
export function keptCustomerSecrets(
  installed: AppTemplateSpec,
  offered: AppTemplateSpec,
  stored: ReadonlySet<string>,
): Extract<AppTemplateSpec["parameters"][number], { type: "secret" }>[] {
  const declared = new Set(installed.parameters.map((p) => p.key));
  return offered.parameters.flatMap((p) => (p.type === "secret" && p.customer && stored.has(p.key) && !declared.has(p.key) ? [p] : []));
}

/** Latest version per parameter key. */
export function secretVersionsOf(meta: readonly AppStackSecretMetadata[]): Map<string, number> {
  const versions = new Map<string, number>();
  for (const { parameterKey, version } of meta) versions.set(parameterKey, Math.max(version, versions.get(parameterKey) ?? 0));
  return versions;
}

/**
 * Whether `next` is `desired` but for its private values: the version of one the plan pins, or one the earlier plan did
 * not use yet because it was never set. The versions go out of both plans and the rest, hashed as a plan is, must be
 * equal: a public value, a setting of the source or an image the panel allows today that differs is a difference (#299).
 *
 * `platform` lists the environment values that hold the application's own address (ADR-0036 section 8.13): the address
 * is not the customer's to change in a deploy but follows the primary address, so those values leave both plans too and a
 * plan that differs only by them, or by a private value, is still one the installed version can take.
 */
export function onlyPrivateValuesDiffer(
  desired: ApprovedStackPlan,
  next: ApprovedStackPlan,
  platform: readonly AppStackPlatformEnvironmentEntry[] = [],
): boolean {
  const used = new Set(desired.components.flatMap((c) => [...c.secretFiles.map((f) => `${c.key}\0f${f.envName}`), ...appStackComponentSecretEnvironment(c).map((e) => `${c.key}\0e${e.name}`)]));
  const address = new Set(platform.map((p) => `${p.componentKey}\0${p.envName}`));
  const withoutVersions = (plan: ApprovedStackPlan): AppStackPlanHashSource => {
    const components = plan.components.map((c) => ({
      ...c,
      environment: c.environment.filter((e) => !address.has(`${c.key}\0${e.name}`)),
      secretFiles: c.secretFiles.filter((f) => used.has(`${c.key}\0f${f.envName}`)).map((f) => ({ ...f, version: 0 })),
      ...("secretEnvironment" in c
        ? {
            secretEnvironment: c.secretEnvironment
              .filter((e) => used.has(`${c.key}\0e${e.name}`) && !address.has(`${c.key}\0${e.name}`))
              .map((e) => ({ ...e, pieces: e.pieces.map((piece) => ("version" in piece ? { ...piece, version: 0 } : piece)) })),
          }
        : {}),
    }));
    return { schemaVersion: plan.schemaVersion, templateVersionId: plan.templateVersionId, components, volumes: plan.volumes, ingress: plan.ingress } as AppStackPlanHashSource;
  };
  return computeAppStackPlanHash(withoutVersions(desired)) === computeAppStackPlanHash(withoutVersions(next));
}

/** compileAppStackPlan; not ok → throws customerIssuesError(issues). Entries are sorted by key before compiling. */
export function compileRevision(
  input: AppStackCompileInput,
  options: AppTemplateValidationOptions,
): {
  readonly plan: ApprovedStackPlan;
  readonly revision: NewAppStackRevision;
  readonly entries: AppTemplateParameterEntry[];
  /** The environment values that hold the application's address; none for a template that does not read it. */
  readonly platformEnvironment: readonly AppStackPlatformEnvironmentEntry[];
} {
  const entries = sorted(input.parameters);
  const result = compileAppStackPlan({ ...input, parameters: entries }, options);
  if (!result.ok) throw customerIssuesError(result.issues);
  return { plan: result.plan, revision: revisionFromPlan(result.plan, entries), entries, platformEnvironment: result.platformEnvironment };
}

/** NewAppStackRevision of a plan: ids from the plan, keys/totals from sumAppStackPlanResources, parameters (R1). */
export function revisionFromPlan(plan: ApprovedStackPlan, entries: readonly AppTemplateParameterEntry[]): NewAppStackRevision {
  const sum = sumAppStackPlanResources(plan);
  return {
    revisionId: plan.revisionId,
    templateVersionId: plan.templateVersionId,
    plan,
    planHash: plan.planHash,
    componentKeys: plan.components.map((c) => c.key),
    volumeKeys: plan.volumes.map((v) => v.key),
    cpuMilli: sum.cpuMilli,
    memoryBytes: Number(sum.memoryBytes),
    parameters: parameterValuesOf(entries),
  };
}

export function parameterValuesOf(entries: readonly AppTemplateParameterEntry[]): AppStackParameterValue[] {
  return sorted(entries).map(({ key, value }) => ({ parameterKey: key, value }));
}

export function entriesOfValues(values: readonly AppStackParameterValue[]): AppTemplateParameterEntry[] {
  return sorted(values.map(({ parameterKey, value }) => ({ key: parameterKey, value })));
}

/** canonicalRequestHash-equal after sorting by key. */
export function sameEntries(a: readonly AppTemplateParameterEntry[], b: readonly AppTemplateParameterEntry[]): boolean {
  return canonicalRequestHash(sorted(a)) === canonicalRequestHash(sorted(b));
}

/** Domain rows whose (componentKey, internalPort) is not an ingress pair of the plan. */
export function domainTargetsMissing(
  domains: readonly AppStackDomainRow[],
  ingress: readonly { componentKey: string; port: number }[],
): AppStackDomainRow[] {
  return domains.filter((d) => !ingress.some((i) => i.componentKey === d.componentKey && i.port === d.internalPort));
}

/** Domain rows with a path rule (ADR-0037) whose (componentKey, port) is not an ingress pair of the plan. */
export function pathTargetsMissing(
  domains: readonly AppStackDomainRow[],
  ingress: readonly { componentKey: string; port: number }[],
): AppStackDomainRow[] {
  return domains.filter((d) => d.pathRoutes.some((p) => !ingress.some((i) => i.componentKey === p.componentKey && i.port === p.port)));
}
