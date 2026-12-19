import {
  PhpSettingsSchema,
  SECRET_KEY_PATTERN,
  isPrivateWireguardIpv4,
  type ServiceVolumeMountSpec,
  type SiteHostRoute,
} from "@hosting-panel/contracts";
import {
  allocateHostUpstreamPort,
  and,
  asc,
  desc,
  domains,
  eq,
  hostAllocations,
  hosts,
  listEncryptedSecretsMetadata,
  rebindDockerResourceTransactional,
  recordObservedStateReconciliationTransactional,
  resolveDecryptedSecretRefs,
  serviceInstances,
  serviceTemplates,
  sites,
  stackRevisions,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  createApprovedServiceSpec,
  type ApprovedServiceSpec,
  type DockerExecutionResult,
  type DockerExecutorPort,
  type PortBinding,
} from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { buildSiteHostRoutes } from "../sites/domain-policy.js";
import type { ControlPlaneRuntimeConfig } from "../tokens.js";

const STRUCTURED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "image",
  "internalPort",
  "exposeHttp",
  "pidsLimit",
  "volumeMounts",
  "portBindings",
  "siteMail",
  "phpIni",
]);

export function sanitizeContainerIdentifier(serviceInstanceId: string): string {
  const cleaned = serviceInstanceId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `hp_svc_${cleaned}`.slice(0, 120);
}

function extractRestartCount(obs: unknown): number {
  if (
    obs !== null &&
    typeof obs === "object" &&
    "restartCount" in obs &&
    typeof (obs as { restartCount?: unknown }).restartCount === "number"
  ) {
    return (obs as { restartCount: number }).restartCount;
  }
  return 0;
}

/** Decrypts a revision's secretRefs; undefined when none resolves. Deploy and restart (#7) use it. */
export async function resolveRevisionSecrets(
  db: HostingPanelDatabase,
  config: Pick<ControlPlaneRuntimeConfig, "secretsMasterKey">,
  input: { organizationId: string; siteId: string; secretRefs: Record<string, string> },
): Promise<Readonly<Record<string, string>> | undefined> {
  const { organizationId, siteId, secretRefs: rawSecretRefs } = input;
  let resolvedSecrets: Readonly<Record<string, string>> | undefined;

  if (Object.keys(rawSecretRefs).length > 0) {
    const metadataRows = await listEncryptedSecretsMetadata(db, {
      organizationId,
      siteId,
      includeOrganizationScope: true,
    });
    const knownRefs = new Set<string>();
    for (const row of metadataRows) {
      knownRefs.add(row.id);
      knownRefs.add(row.secretKey);
    }

    const refsToResolve: Record<string, string> = {};
    for (const [envVarName, refValue] of Object.entries(rawSecretRefs)) {
      if (refValue.startsWith("vault://")) {
        if (knownRefs.has(refValue)) {
          refsToResolve[envVarName] = refValue;
        } else if (knownRefs.has(envVarName)) {
          // Map Phase 1 demo vault:// placeholder to the encrypted secret matching envVarName
          refsToResolve[envVarName] = envVarName;
        }
        // Otherwise skip legacy Phase 1 demo placeholder with no backing encrypted_secrets row
        continue;
      }
      refsToResolve[envVarName] = refValue;
    }

    if (Object.keys(refsToResolve).length > 0) {
      resolvedSecrets = await resolveDecryptedSecretRefs(db, {
        organizationId,
        siteId,
        secretRefs: refsToResolve,
        masterKey: config.secretsMasterKey,
      });
    }
  }
  return resolvedSecrets;
}

/** Builds the deploy spec of a service from its current revision, its site's routes and its secrets. */
export async function buildApprovedServiceSpec(
  db: HostingPanelDatabase,
  config: Pick<ControlPlaneRuntimeConfig, "secretsMasterKey">,
  input: {
    organizationId: string;
    serviceInstanceId: string;
    readonly targetHostId?: string;
    readonly allocateUpstreamPort?: boolean;
  },
): Promise<ApprovedServiceSpec> {
  const { organizationId } = input;
  const [svc] = await db
    .select()
    .from(serviceInstances)
    .where(
      and(
        eq(serviceInstances.id, input.serviceInstanceId),
        eq(serviceInstances.organizationId, organizationId),
      ),
    )
    .limit(1);

  if (!svc) {
    throw new ControlPlaneError(
      "NOT_FOUND",
      `Service instance '${input.serviceInstanceId}' not found`,
    );
  }

  const [site] = await db
    .select()
    .from(sites)
    .where(and(eq(sites.id, svc.siteId), eq(sites.organizationId, organizationId)))
    .limit(1);

  if (!site) {
    throw new ControlPlaneError("NOT_FOUND", `Site '${svc.siteId}' not found`);
  }

  const [tpl] = await db
    .select()
    .from(serviceTemplates)
    .where(eq(serviceTemplates.id, svc.serviceTemplateId))
    .limit(1);

  if (!tpl) {
    throw new ControlPlaneError(
      "NOT_FOUND",
      `Service template '${svc.serviceTemplateId}' not found`,
    );
  }

  const [rev] = svc.currentRevisionId
    ? await db
        .select()
        .from(stackRevisions)
        .where(eq(stackRevisions.id, svc.currentRevisionId))
        .limit(1)
    : await db
        .select()
        .from(stackRevisions)
        .where(eq(stackRevisions.serviceInstanceId, svc.id))
        .orderBy(desc(stackRevisions.revisionNumber))
        .limit(1);

  if (!rev) {
    throw new ControlPlaneError(
      "NOT_FOUND",
      `Stack revision for service '${svc.id}' not found`,
    );
  }

  const activeDomains = await db
    .select()
    .from(domains)
    .where(
      and(
        eq(domains.siteId, site.id),
        eq(domains.organizationId, organizationId),
        eq(domains.status, "active"),
      ),
    )
    .orderBy(asc(domains.hostname));

  const domainHostnames = activeDomains.map((d) => d.hostname);

  const resolvedSecrets = await resolveRevisionSecrets(db, config, {
    organizationId,
    siteId: site.id,
    secretRefs: (rev.secretRefs ?? {}) as Record<string, string>,
  });

  const cfg = (rev.declarativeConfig ?? {}) as Record<string, unknown>;
  const secretEnvNames = new Set(Object.keys(resolvedSecrets ?? {}));
  const secretFileNames = new Set(
    Array.from(secretEnvNames, (envName) => `${envName}_FILE`),
  );

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (
      STRUCTURED_CONFIG_KEYS.has(key) ||
      secretEnvNames.has(key) ||
      secretFileNames.has(key) ||
      !SECRET_KEY_PATTERN.test(key)
    ) {
      continue;
    }
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      env[key] = String(value);
    }
  }

  const image =
    typeof cfg["image"] === "string" && cfg["image"].trim().length > 0
      ? cfg["image"].trim()
      : tpl.defaultImage;

  const rawPort = cfg["internalPort"] ?? cfg["PORT"] ?? cfg["port"] ?? tpl.defaultPort ?? 80;
  const parsedPort =
    typeof rawPort === "number"
      ? rawPort
      : typeof rawPort === "string" && /^\d+$/.test(rawPort.trim())
        ? Number.parseInt(rawPort.trim(), 10)
        : tpl.defaultPort || 80;

  const isInternalBackingCategory =
    tpl.category === "database" || tpl.category === "cache";
  const exposeHttp =
    typeof cfg["exposeHttp"] === "boolean"
      ? cfg["exposeHttp"]
      : !isInternalBackingCategory &&
        Boolean(domainHostnames.length > 0 || (tpl.defaultPort ?? 0) > 0);

  // A restart or redeploy republishes the last applied plan; only site.domains moves to a new one.
  const activeNames = new Set(domainHostnames);
  const hostRoutes: SiteHostRoute[] = !exposeHttp
    ? []
    : site.appliedRoutes
      ? site.appliedRoutes
          .filter((h) => activeNames.has(h.hostname))
          .map((h0) => {
            // A name that lost its certificate request must not keep a resolver (it would be re-ordered on every reload).
            const row = activeDomains.find((d) => d.hostname === h0.hostname);
            const h = row && row.certStatus !== "active" && row.certStatus !== "requested" ? { ...h0, tls: false, httpsRedirect: false } : h0;
            // The executor refuses a redirect to a name it does not route; serve it instead.
            const target = h.redirectTo?.replace(/^https?:\/\//, "");
            return target === undefined || activeNames.has(target) ? h : { ...h, redirectTo: null };
          })
      : buildSiteHostRoutes(activeDomains, new Date());

  const pidsLimit =
    typeof cfg["pidsLimit"] === "number" ? cfg["pidsLimit"] : undefined;

  const volumeMounts = Array.isArray(cfg["volumeMounts"])
    ? (cfg["volumeMounts"] as ServiceVolumeMountSpec[])
    : undefined;

  const portBindings = Array.isArray(cfg["portBindings"])
    ? (cfg["portBindings"] as PortBinding[])
    : undefined;

  // Absent or `{}` means no PHP settings; anything else must parse, since a deploy must not silently drop limits the admin set.
  const rawPhpIni = cfg["phpIni"];
  const hasPhpIni =
    rawPhpIni !== undefined &&
    !(typeof rawPhpIni === "object" && rawPhpIni !== null && !Array.isArray(rawPhpIni) && Object.keys(rawPhpIni).length === 0);
  const parsedPhpIni = hasPhpIni ? PhpSettingsSchema.safeParse(rawPhpIni) : undefined;
  if (parsedPhpIni && !parsedPhpIni.success) {
    throw new ControlPlaneError("VALIDATION_ERROR", "The saved PHP settings are not valid.");
  }
  const phpIni = parsedPhpIni?.data;

  const resourceLimits = (rev.resourceLimits as
    | { cpuMilli: number; memoryBytes: string }
    | null
    | undefined) ?? {
    cpuMilli: tpl.minCpuMilli,
    memoryBytes: String(tpl.minMemoryBytes),
  };

  const [host] = input.targetHostId
    ? await db
        .select({
          id: hosts.id,
          transportMode: hosts.transportMode,
          wireguardIp: hosts.wireguardIp,
        })
        .from(hosts)
        .where(eq(hosts.id, input.targetHostId))
        .limit(1)
    : await db
        .select({
          id: hosts.id,
          transportMode: hosts.transportMode,
          wireguardIp: hosts.wireguardIp,
        })
        .from(hostAllocations)
        .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
        .where(eq(hostAllocations.id, site.hostAllocationId))
        .limit(1);

  const skipLocalIngress = host?.transportMode === "remote-outbound";
  const upstreamBind =
    exposeHttp &&
    input.allocateUpstreamPort !== false &&
    host?.wireguardIp &&
    isPrivateWireguardIpv4(host.wireguardIp)
      ? {
          wireguardIp: host.wireguardIp,
          publishedPort: (
            await allocateHostUpstreamPort(db, {
              hostId: host.id,
              workloadKind: "site",
              workloadId: site.id,
              componentKey: "main",
              internalPort: parsedPort,
            })
          ).publishedPort,
        }
      : undefined;

  return createApprovedServiceSpec({
    serviceInstanceId: svc.id,
    siteId: site.id,
    organizationId,
    image,
    containerName: sanitizeContainerIdentifier(svc.id),
    env,
    ...(portBindings ? { portBindings } : {}),
    resourceLimits,
    revisionNumber: rev.revisionNumber,
    specHash: rev.specHash,
    domains: hostRoutes.map((h) => h.hostname),
    hostRoutes,
    exposeHttp,
    siteMail: cfg["siteMail"] === true,
    internalPort: parsedPort,
    ...(pidsLimit !== undefined ? { pidsLimit } : {}),
    ...(volumeMounts !== undefined ? { volumeMounts } : {}),
    ...(phpIni ? { phpIni } : {}),
    ...(resolvedSecrets && Object.keys(resolvedSecrets).length > 0
      ? { resolvedSecrets }
      : {}),
    ...(upstreamBind ? { upstreamBind } : {}),
    ...(skipLocalIngress ? { skipLocalIngress: true } : {}),
  });
}

/** Reads back a just-deployed service and records its docker ref and observed state. */
export async function recordDeployedState(
  db: HostingPanelDatabase,
  executor: DockerExecutorPort,
  spec: ApprovedServiceSpec,
  execResult: DockerExecutionResult,
): Promise<string> {
  const obs = await executor.getObservedState(spec.serviceInstanceId);
  const observedStatus = obs?.observedStatus ?? execResult.containerStatus ?? "running";
  const dockerRef =
    execResult.internalDockerRef ??
    (obs as { internalDockerRef?: string } | null)?.internalDockerRef;

  if (dockerRef) {
    await rebindDockerResourceTransactional(db, spec.serviceInstanceId, dockerRef, observedStatus);
  }

  await recordObservedStateReconciliationTransactional(db, {
    serviceInstanceId: spec.serviceInstanceId,
    observedStatus,
    observedRevisionHash: obs?.observedRevisionHash ?? spec.specHash ?? null,
    outOfBandModified: Boolean(obs?.outOfBandModified),
    rawState: {
      restartCount: extractRestartCount(obs),
      ingressConfigured: Boolean(execResult.ingressConfigured),
    },
    observedAt: obs?.observedAt ? new Date(obs.observedAt) : new Date(),
  });
  return observedStatus;
}
