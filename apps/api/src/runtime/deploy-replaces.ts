import { SiteTemplateParameterEntriesSchema, SUPPORTED_PHP_VERSIONS, type PhpVersion, type SiteTemplateParameterEntry } from "@hosting-panel/contracts";
import { assertOutboxPayloadSafe, eq, inArray, outboxEvents, serviceInstances, sites, stackRevisions, type HostingPanelDatabase } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";

/**
 * #319: what a redeploy a site's change queued replaces, written into its outbox payload with the revision the request
 * appended. A change of the PHP version (the image update is the same request with the version it already has) or a move
 * to a newer template version writes a new current revision and the site's own settings at once, before anything runs. When the
 * deploy then fails for sure, the transaction that settles the operation puts back exactly this, so the record names what
 * runs, the Updates page offers the update again and the same move is accepted again.
 *
 * It is put back only when the previous revision is known to still run: the executor removes the old container in the
 * middle of its deploy, so a failure after that point leaves no container or the new one, and the record then stays as
 * the request wrote it (`previousRevisionStillRuns`). A deploy whose payload carries nothing of this changes nothing.
 */
export type DeployReplaces = {
  /** The service's current revision before the request. */
  readonly revisionId: string;
  /** The revision the request appended: the one that must still be current for the take-back to apply. */
  readonly wroteRevisionId: string;
} & (
  | { readonly change: "runtime"; readonly phpVersion: PhpVersion | null }
  | {
      readonly change: "template";
      readonly templateVersionId: string | null;
      readonly templateParameters: SiteTemplateParameterEntry[] | null;
    }
);

/**
 * Adds what the request replaces to the payload of its outbox row, in the transaction that queued the operation. The
 * payload is checked as the enqueue checks it (no secret, no internal reference, no PEM block), because what a site had
 * (its template parameters) was written long before and the enqueue never saw it.
 */
export async function recordDeployReplaces(
  db: HostingPanelDatabase,
  outbox: { readonly id: string; readonly payload: unknown },
  replaces: DeployReplaces,
): Promise<void> {
  const payload = { ...(outbox.payload as Record<string, unknown>), replaces };
  assertOutboxPayloadSafe(payload);
  await db.update(outboxEvents).set({ payload }).where(eq(outboxEvents.id, outbox.id));
}

/** What the payload records, or null when it records nothing or something that cannot be read. */
export function readDeployReplaces(payload: Record<string, unknown>): DeployReplaces | null {
  const raw = payload["replaces"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const revisionId = r["revisionId"];
  const wroteRevisionId = r["wroteRevisionId"];
  if (typeof revisionId !== "string" || typeof wroteRevisionId !== "string" || revisionId === wroteRevisionId) return null;
  if (r["change"] === "runtime") {
    const php = r["phpVersion"];
    if (php !== null && !(SUPPORTED_PHP_VERSIONS as readonly unknown[]).includes(php)) return null;
    return { change: "runtime", revisionId, wroteRevisionId, phpVersion: php as PhpVersion | null };
  }
  if (r["change"] === "template") {
    const versionId = r["templateVersionId"];
    if (versionId !== null && typeof versionId !== "string") return null;
    const parameters = r["templateParameters"] === null ? { success: true as const, data: null } : SiteTemplateParameterEntriesSchema.safeParse(r["templateParameters"]);
    if (!parameters.success) return null;
    return { change: "template", revisionId, wroteRevisionId, templateVersionId: versionId, templateParameters: parameters.data };
  }
  return null;
}

/**
 * True when the container of the service is there and runs the revision the request replaced: its spec hash is the
 * previous revision's, and the request's revision has another hash (two revisions of one content cannot be told apart).
 * An answer that cannot be had is no.
 */
export async function previousRevisionStillRuns(
  db: HostingPanelDatabase,
  executor: DockerExecutorPort,
  serviceInstanceId: string,
  replaces: DeployReplaces,
): Promise<boolean> {
  const rows = await db
    .select({ id: stackRevisions.id, specHash: stackRevisions.specHash })
    .from(stackRevisions)
    .where(inArray(stackRevisions.id, [replaces.revisionId, replaces.wroteRevisionId]));
  const previous = rows.find((row) => row.id === replaces.revisionId);
  const wrote = rows.find((row) => row.id === replaces.wroteRevisionId);
  if (!previous || !wrote || previous.specHash === wrote.specHash) return false;
  try {
    const observed = await executor.getObservedState(serviceInstanceId);
    return observed !== null && observed.observedRevisionHash === previous.specHash;
  } catch {
    return false;
  }
}

/**
 * Puts the previous revision and the site's previous settings back, inside the transaction that settles the failed
 * operation. Nothing is changed when another revision was appended since the request (the current one is not the one it
 * wrote): that change is not this request's to take back.
 */
export async function takeBackDeploy(
  tx: HostingPanelDatabase,
  serviceInstanceId: string,
  replaces: DeployReplaces,
): Promise<boolean> {
  const [svc] = await tx
    .select({ siteId: serviceInstances.siteId, currentRevisionId: serviceInstances.currentRevisionId })
    .from(serviceInstances)
    .where(eq(serviceInstances.id, serviceInstanceId))
    .for("update");
  if (!svc || svc.currentRevisionId !== replaces.wroteRevisionId) return false;
  const now = new Date();
  await tx
    .update(serviceInstances)
    .set({ currentRevisionId: replaces.revisionId, updatedAt: now })
    .where(eq(serviceInstances.id, serviceInstanceId));
  await tx
    .update(sites)
    .set(
      replaces.change === "runtime"
        ? { phpVersion: replaces.phpVersion, updatedAt: now }
        : { templateVersionId: replaces.templateVersionId, templateParameters: replaces.templateParameters, updatedAt: now },
    )
    .where(eq(sites.id, svc.siteId));
  return true;
}
