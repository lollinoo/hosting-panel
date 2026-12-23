import {
  sumAppStackPlanResources,
  type AppStackAcceptedEnvelope,
  type AppStackAllowedAction,
  type AppStackBackupDto,
  type AppStackDeploymentDto,
  type AppStackDetailDto,
  type AppStackDomainDto,
  type AppStackOperationKind,
  type AppStackPlatformWork,
  type AppStackStatus,
  type AppStackSummaryDto,
  type AppTemplateSpec,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import { appStackPrimaryDomain } from "@hosting-panel/database";
import { appTemplateUsesPlatformValues } from "@hosting-panel/policy-engine";
import type {
  AppStackBackupCopyRow,
  AppStackBackupRow,
  AppStackComponentRow,
  AppStackDeploymentRow,
  AppStackDomainRow,
  AppStackParameterRow,
  AppStackRevisionRow,
  AppStackRow,
  AppStackSecretMetadata,
  AppStackVolumeRow,
  AppStackWriteResult,
} from "@hosting-panel/database";
import { keptCustomerSecrets } from "./app-stack-compile.js";
import { appStackDisplayStatus, appStackRoutePlan, appStackRoutesHash, appStackRoutesPending, shownComponentHealth } from "./app-stack-runtime-policy.js";

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function componentHealth(row: AppStackComponentRow | undefined, stackStatus: AppStackStatus, now: Date) {
  return {
    health: row ? shownComponentHealth(stackStatus, row.health, row.healthObservedAt, now) : ("unknown" as const),
    healthObservedAt: iso(row?.healthObservedAt ?? null),
  };
}

export function appStackSummaryDto(input: {
  stack: AppStackRow;
  templateName: string;
  templateVersionNumber: number;
  installed: { revisionNumber: number; templateVersionNumber: number } | null;
  /** The plan of the revision that runs; null when none was applied or it cannot be read: the stored status is shown. */
  appliedPlan: ApprovedStackPlan | null;
  components: readonly AppStackComponentRow[];
  domains: readonly AppStackDomainRow[];
  now: Date;
}): AppStackSummaryDto {
  const { stack, components, now } = input;
  const domains = [...input.domains].sort((a, b) => byText(a.hostname, b.hostname));
  return {
    id: stack.id,
    name: stack.name,
    // The status of the list and of the page is this one: computed at read from what runs (ADR-0035).
    status: appStackDisplayStatus({ stack, plan: input.appliedPlan, components, domainCount: domains.length, now }),
    templateId: stack.templateId,
    templateName: input.templateName,
    templateVersionNumber: input.templateVersionNumber,
    installed: input.installed,
    componentCount: components.length,
    unhealthyCount: components.filter((c) => ["unhealthy", "missing"].includes(componentHealth(c, stack.status, now).health)).length,
    // The address the page marks and a template reads (ADR-0037 R14), whatever the state of its DNS or its certificate.
    primaryHostname: appStackPrimaryDomain(domains)?.hostname ?? null,
    updatedAt: stack.updatedAt.toISOString(),
  };
}

export function appStackDetailDto(input: {
  stack: AppStackRow;
  templateName: string;
  templateVersionNumber: number;
  spec: AppTemplateSpec;
  desired: { revision: AppStackRevisionRow; plan: ApprovedStackPlan } | null;
  /** The plan of the revision that runs, whose routes are published; null when none was applied. */
  appliedPlan: ApprovedStackPlan | null;
  components: readonly AppStackComponentRow[];
  volumes: readonly AppStackVolumeRow[];
  domains: readonly AppStackDomainRow[];
  parameters: readonly AppStackParameterRow[];
  secrets: readonly AppStackSecretMetadata[];
  activeOperationId: string | null;
  /** appStackAllowedActions for the caller, with the lock read for this detail. */
  allowedActions: AppStackAllowedAction[];
  installed: { revisionNumber: number; templateVersionNumber: number } | null;
  platformWork: AppStackPlatformWork | null;
  upgrade: { templateVersionId: string; versionNumber: number } | null;
  /** The display spec of the version `upgrade` offers; the private values the application keeps for it are listed (issue #193). */
  upgradeSpec?: AppTemplateSpec | null;
  rollback: { revisionId: string; revisionNumber: number; templateVersionNumber: number } | null;
  /** Whether its template is a database (`isDatabaseCategory`): the page names its sections after it. */
  isDatabase: boolean;
  /** What the caller may change on this application: `app.update` and `app.control`, asked with the application as the resource. */
  can: { update: boolean; control: boolean };
  now: Date;
}): AppStackDetailDto {
  const { stack, spec, desired, now } = input;
  const rows = new Map(input.components.map((c) => [c.componentKey, c]));
  const plan = desired?.plan ?? null;
  const ingress = plan
    ? plan.ingress
    : spec.ingress
        .map(({ service, port }) => ({ componentKey: service, port }))
        .sort((a, b) => byText(a.componentKey, b.componentKey) || a.port - b.port);
  const components = plan
    ? plan.components.map((c) => ({ key: c.key, dependsOn: c.dependsOn, resources: c.resources }))
    : [...spec.services].sort((a, b) => byText(a.key, b.key)).map((s) => ({ key: s.key, dependsOn: s.dependsOn, resources: s.limits }));
  const totals = plan
    ? sumAppStackPlanResources(plan)
    : {
        cpuMilli: spec.services.reduce((sum, s) => sum + s.limits.cpuMilli, 0),
        memoryBytes: spec.services.reduce((sum, s) => sum + BigInt(s.limits.memoryBytes), BigInt(0)).toString(),
      };
  const publicParameters = new Map(spec.parameters.filter((p) => p.type !== "secret").map((p) => [p.key, p.label]));
  const offeredNumber = input.upgrade?.versionNumber;
  const latestSecrets = new Map<string, AppStackSecretMetadata>();
  for (const meta of input.secrets) {
    if ((latestSecrets.get(meta.parameterKey)?.version ?? 0) < meta.version) latestSecrets.set(meta.parameterKey, meta);
  }
  // The status follows what runs: the applied revision's plan, also while the desired one differs.
  const applied = desired !== null && desired.revision.id === stack.appliedRevisionId ? desired.plan : input.appliedPlan;
  // DNS status alone does not prove a route was published. Only name addresses from a plan that matches the
  // last successful publication, so an address added while its component was stopped never gets an HTTP notice.
  let httpAddresses: string[] = [];
  if (applied !== null && stack.appliedRoutesHash !== null) {
    const domains = input.domains.filter((row) => row.removalRequestedAt === null);
    const include = new Set(input.components
      .filter((row) => componentHealth(row, stack.status, now).health === "healthy")
      .map((row) => row.componentKey));
    const { entries } = appStackRoutePlan({ plan: applied, domains, include, now, acmeEnabled: true });
    if (appStackRoutesHash(entries) === stack.appliedRoutesHash) {
      const dnsReady = new Set(domains.filter((row) => row.dnsStatus === "ok").map((row) => row.hostname));
      httpAddresses = entries.flatMap((entry) => entry.hosts
        .filter((host) => host.redirectTo === null && !host.httpsRedirect && dnsReady.has(host.hostname))
        .map((host) => host.hostname));
    }
  }
  return {
    ...appStackSummaryDto({ ...input, appliedPlan: applied }),
    templateVersionId: stack.templateVersionId,
    createdAt: stack.createdAt.toISOString(),
    activeOperationId: input.activeOperationId,
    platformWork: input.platformWork,
    allowedActions: input.allowedActions,
    // Only an operation whose outcome is in doubt stores `unknown`; a stale reading leaves the stored status as it was.
    outcomeUnknown: stack.status === "unknown",
    // True only for a container that a reading found built by an earlier release of the panel (#172): one never read is
    // unknown, which is not older, and an application with no revision has no container.
    olderSettings: desired !== null && components.some((c) => rows.get(c.key)?.bodyCurrent === false),
    isDatabase: input.isDatabase,
    // From the spec the page shows: the stack's version, whose plan the change of an address would redeploy.
    readsAddress: appTemplateUsesPlatformValues(spec),
    can: input.can,
    revisionNumber: desired?.revision.revisionNumber ?? null,
    components: components.map((c) => ({
      key: c.key,
      ...componentHealth(rows.get(c.key), stack.status, now),
      dependsOn: c.dependsOn,
      ingress: ingress.some((i) => i.componentKey === c.key),
      cpuMilli: c.resources.cpuMilli,
      memoryBytes: c.resources.memoryBytes,
    })),
    parameters: input.parameters
      .flatMap((row) => {
        const label = publicParameters.get(row.parameterKey);
        return label === undefined ? [] : [{ key: row.parameterKey, label, value: row.publicValue }];
      })
      .sort((a, b) => byText(a.key, b.key)),
    // A secret the platform generated and the customer may not replace (ADR-0036) is not listed.
    secretParameters: [
      ...spec.parameters.flatMap((p) => {
        if (p.type !== "secret" || !p.customer) return [];
        const meta = latestSecrets.get(p.key);
        return [
          {
            key: p.key,
            label: p.label,
            required: p.required,
            isSet: meta !== undefined,
            version: meta?.version ?? null,
            setAt: iso(meta?.rotatedAt ?? null),
          },
        ];
      }),
      // A value kept for the offered update, which the installed version does not have: written like any other, used by the update.
      ...(offeredNumber !== undefined && input.upgradeSpec
        ? keptCustomerSecrets(spec, input.upgradeSpec, new Set(latestSecrets.keys())).flatMap((p) => {
            const meta = latestSecrets.get(p.key);
            return meta === undefined
              ? []
              : [
                  {
                    key: p.key,
                    label: p.label,
                    required: p.required,
                    isSet: true,
                    version: meta.version,
                    setAt: iso(meta.rotatedAt),
                    forUpgradeVersion: offeredNumber,
                  },
                ];
          })
        : []),
    ],
    // A volume that was never created is not listed: its row is `pending` and the revision that runs does not have it (an
    // upgrade that was taken back asked for it; the row stays for a later attempt, ADR-0035).
    volumes: input.volumes
      .filter((v) => v.status !== "pending" || (applied?.volumes.some((a) => a.key === v.volumeKey) ?? false))
      .map((v) => ({ key: v.volumeKey, status: v.status, retentionPolicy: v.retentionPolicy })),
    ingress,
    // A path must point at an entry point of the plan that runs too (the API refuses any other).
    pathTargets: ingress.filter((i) => input.appliedPlan?.ingress.some((a) => a.componentKey === i.componentKey && a.port === i.port) ?? true),
    httpAddresses,
    routesPending: appStackRoutesPending({
      domains: input.domains,
      appliedRoutesHash: stack.appliedRoutesHash,
      appliedAddressesHash: stack.appliedAddressesHash,
    }),
    cpuMilli: totals.cpuMilli,
    memoryBytes: totals.memoryBytes,
    haTier: stack.haTier,
    desiredReplicas: stack.desiredReplicas,
    fencingEpoch: Number(stack.fencingEpoch),
    nodePoolId: stack.nodePoolId,
    upgrade: input.upgrade,
    rollback: input.rollback,
  };
}

/**
 * `isPrimary` is the stored flag, unless the caller says who the primary is (appStackDomainDtos): the flag of an address that
 * redirects or is being removed, or the lack of one on rows the previous release wrote, never reaches the customer.
 */
export function appStackDomainDto(row: AppStackDomainRow, primaryId?: string | null): AppStackDomainDto {
  return {
    id: row.id,
    hostname: row.hostname,
    componentKey: row.componentKey,
    port: row.internalPort,
    status: row.status,
    certificateStatus: row.certStatus,
    certificateProblem: row.certProblem,
    certificateExpiresAt: iso(row.certExpiresAt),
    checkedAt: iso(row.dnsCheckedAt),
    redirectToDomainId: row.redirectToDomainId,
    compression: row.compression,
    // The user name only: the verifier of the password stays in the row.
    protection: row.accessUsername === null ? null : { username: row.accessUsername },
    pathRoutes: row.pathRoutes.map((path) => ({
      pathPrefix: path.pathPrefix,
      componentKey: path.componentKey,
      port: path.port,
      stripPrefix: path.stripPrefix,
    })),
    removing: row.removalRequestedAt !== null,
    isPrimary: primaryId === undefined ? row.isPrimary : primaryId === row.id,
  };
}

/** The addresses of a stack, the primary one marked as appStackPrimaryDomain finds it: what a template reads is what is shown. */
export function appStackDomainDtos(rows: readonly AppStackDomainRow[]): AppStackDomainDto[] {
  const primary = appStackPrimaryDomain(rows);
  return rows.map((row) => appStackDomainDto(row, primary?.id ?? null));
}

export function appStackDeploymentDto(
  row: AppStackDeploymentRow,
  kind: AppStackOperationKind,
  revisionNumber: number | null,
): AppStackDeploymentDto {
  return {
    id: row.id,
    operationId: row.operationId,
    kind,
    revisionNumber,
    status: row.status,
    problem: row.problem,
    startedAt: row.startedAt.toISOString(),
    endedAt: iso(row.endedAt),
  };
}

/**
 * What the customer sees of a backup: whether each copy is good, never where it is. `presentVolumeKeys` are the data
 * volumes the application holds now: a backup none of whose data belongs to it any more cannot be restored, and one that
 * lacks a volume the application has now (added by an upgrade after it, ADR-0038 K5) leaves that volume as it is.
 */
export function appStackBackupDto(
  row: AppStackBackupRow,
  copies: readonly AppStackBackupCopyRow[],
  presentVolumeKeys: ReadonlySet<string>,
): AppStackBackupDto {
  const good = (row.status === "succeeded" || row.status === "partial") && copies.some((copy) => copy.status === "succeeded" && !copy.archiveKeyVersion);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    problem: row.problem,
    sizeBytes: row.sizeBytes,
    volumeKeys: row.volumeKeys,
    copies: copies.map((copy) => ({ priority: copy.priority, status: copy.status, problem: copy.problem })),
    startedAt: row.startedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
    restore: row.restoreStatus === null ? null : { status: row.restoreStatus, problem: row.restoreProblem, at: iso(row.restoredAt) },
    restorable: good && row.volumeKeys.some((key) => presentVolumeKeys.has(key)),
    incompleteData: row.incompleteData,
    lacksCurrentData: [...presentVolumeKeys].some((key) => !row.volumeKeys.includes(key)),
  };
}

/**
 * `announceReplay` is for the routes whose page keeps a key after a lost reply (the backup and the restore): a key the
 * API already knew answers the first request again, and the answer says so, as `idempotentReplay`. Every other route
 * answers a replay with the first answer's own fields (issue #460).
 */
export function appStackAcceptedEnvelope(
  organizationId: string,
  r: AppStackWriteResult,
  options: { readonly announceReplay?: boolean } = {},
): AppStackAcceptedEnvelope {
  const operationId = r.operation?.id ?? null;
  return {
    data: {
      stackId: r.stack.id,
      operationId,
      deploymentId: r.deployment?.id ?? null,
      status: r.stack.status,
      ...(options.announceReplay && r.idempotentReplay ? { idempotentReplay: true } : {}),
    },
    links: {
      stack: `/v1/organizations/${organizationId}/app-stacks/${r.stack.id}`,
      operation: operationId === null ? null : `/v1/organizations/${organizationId}/operations/${operationId}`,
    },
  };
}

/**
 * Audit details of a new address; `compression` is named only when the address is created with it on (ADR-0037), and the
 * user name only when it is created behind a password (#51), as the routing update audits it: never the password.
 */
export function assignedAddressDetails(row: AppStackDomainRow): Record<string, unknown> {
  return {
    domainId: row.id,
    hostname: row.hostname,
    componentKey: row.componentKey,
    internalPort: row.internalPort,
    ...(row.compression ? { compression: true } : {}),
    ...(row.accessUsername === null ? {} : { protectedAs: row.accessUsername, passwordSet: true }),
  };
}
