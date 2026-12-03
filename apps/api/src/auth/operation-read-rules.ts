import { filterAuthorizedResources } from "@hosting-panel/authz";
import { OPERATION_RESOURCE_TYPES, type OperationResourceType, type PermissionKey } from "@hosting-panel/contracts";
import {
  and,
  appStacks,
  eq,
  inArray,
  not,
  operations,
  serviceInstances,
  sites,
  sql,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import type { AuthenticatedRequestContext, AuthzContextService } from "./authz-context.service.js";

/**
 * Who reads an operation (issue #198). The route asks operation.read first; on top of that the operation is about one
 * resource, and the caller reads it when they may read that resource:
 * - `operation`: nothing more, operation.read alone (host, allocation, quota, domain);
 * - `site`: site.read on that site;
 * - `service`: site.read on the site the service belongs to (a service has no permission of its own to read);
 * - `app`: app.read on that application (ADR-0035).
 * A resource that has no row any more (a deleted site: its history stays with the customer) cannot be asked of the
 * engine, so only a caller who holds the permission for the whole organisation reads its operations.
 * One entry per type of `OPERATION_RESOURCE_TYPES`: a type added there does not compile until it is named here.
 */
type ReadRule = "operation" | "site" | "service" | "app";
export const OPERATION_READ_RULES = {
  host: "operation",
  allocation: "operation",
  site: "site",
  service: "service",
  domain: "operation",
  quota: "operation",
  stack: "app",
} as const satisfies Record<OperationResourceType, ReadRule>;

/** The one kind queued in the customer's organisation that the customer never reads (issue #61). */
const PLATFORM_QUEUED_KIND = "stack.download";

type Predicate = ReturnType<typeof sql>;
const ALWAYS: Predicate = sql`true`;
const NEVER: Predicate = sql`false`;

/** The engine's answer for one kind of resource of the organisation: for the whole organisation, and for each one. */
interface Answers {
  readonly wide: boolean;
  readonly allowed: readonly string[];
  readonly refused: readonly string[];
}

/** The list of applications asks it too (issue #215), so it and the operations leave out the same applications. */
export function ask(
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  organizationId: string,
  permission: PermissionKey,
  rows: readonly { readonly id: string }[],
): Answers {
  const resources = rows.map((row) => ({ id: row.id, organizationId }));
  const allowed = new Set(filterAuthorizedResources(auth.principal, organizationId, permission, resources).map((r) => r.id));
  return {
    wide: authz.allowsOrgPermission(auth, organizationId, permission),
    allowed: [...allowed],
    refused: resources.filter((r) => !allowed.has(r.id)).map((r) => r.id),
  };
}

const anyOf = <T extends string>(ids: readonly T[], inList: (ids: T[]) => Predicate): Predicate => (ids.length === 0 ? NEVER : inList([...ids]));
const typesWith = (rule: ReadRule) => OPERATION_RESOURCE_TYPES.filter((type) => OPERATION_READ_RULES[type] === rule);
const ofTypes = (types: readonly OperationResourceType[]) => anyOf(types, (list) => inArray(operations.resourceType, list));

/**
 * The rows of `operations` of the organisation that the caller reads, as one condition: it is the list's rows, its
 * total, the cursor's row and the detail, so the four cannot disagree. The route's own permission (operation.read) is
 * checked by the route; this adds the rule of each type. It asks the engine about every site and application of the
 * organisation (two id-only reads, whatever the page size), not about each operation.
 * A caller who holds the permission for the whole organisation reads every operation of that kind but those of a
 * resource the engine refused (a denial on one site or application); one who does not reads those of the resources the
 * engine allowed (a grant on one site or application).
 */
export async function readableOperations(
  db: DatabaseExecutor,
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  organizationId: string,
): Promise<Predicate> {
  const [siteRows, appRows] = await Promise.all([
    db.select({ id: sites.id }).from(sites).where(eq(sites.organizationId, organizationId)),
    // Deleted applications are asked too: the engine's answer is about the id, which a grant or a denial outlives.
    db.select({ id: appStacks.id }).from(appStacks).where(eq(appStacks.organizationId, organizationId)),
  ]);
  const onSites = ask(authz, auth, organizationId, "site.read", siteRows);
  const onApps = ask(authz, auth, organizationId, "app.read", appRows);

  const servicesOf = (siteIds: string[]) =>
    inArray(
      operations.resourceId,
      db
        .select({ id: serviceInstances.id })
        .from(serviceInstances)
        .where(and(eq(serviceInstances.organizationId, organizationId), inArray(serviceInstances.siteId, siteIds))),
    );
  const among = (answers: Answers, members: (ids: string[]) => Predicate): Predicate =>
    answers.wide
      ? answers.refused.length === 0
        ? ALWAYS
        : not(members([...answers.refused]))
      : anyOf(answers.allowed, members);
  const decided: Record<Exclude<ReadRule, "operation">, Predicate> = {
    site: among(onSites, (ids) => inArray(operations.resourceId, ids)),
    service: among(onSites, servicesOf),
    app: among(onApps, (ids) => inArray(operations.resourceId, ids)),
  };

  const readable: Predicate[] = [
    ofTypes(typesWith("operation")),
    ...(Object.keys(decided) as (keyof typeof decided)[]).map((rule) => sql`(${ofTypes(typesWith(rule))} and ${decided[rule]})`),
    // A type no longer written (an old row) is of no rule: it is read by the caller who reads every site and application.
    sql`(${not(ofTypes(OPERATION_RESOURCE_TYPES))} and ${onSites.wide && onApps.wide ? ALWAYS : NEVER})`,
  ];
  // The server administrator's download of a backup is queued in the customer's organisation, to hold the application's
  // lock there, but it is work of the platform: its requester is the administrator, so the customer reads no such row,
  // however they ask (the list, its total and cursor, the detail), and the detail answers as for an operation that is
  // not theirs (issue #61).
  return sql`(${operations.organizationId} = ${organizationId} and ${operations.kind} <> ${PLATFORM_QUEUED_KIND} and (${sql.join(readable, sql` or `)}))`;
}
