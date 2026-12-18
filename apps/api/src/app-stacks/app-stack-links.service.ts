import { Inject, Injectable } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_AUDIT_TARGET_TYPES,
  APP_DATABASE_TEMPLATE_CATEGORY,
  ApprovedStackPlanSchema,
  MAX_APP_STACK_LINKS_PER_APPLICATION,
  MAX_APP_STACK_LINKS_PER_DATABASE,
  appStackLinkAlias,
  appStackLinkNames,
  appStackLinkTarget,
  appTemplateStoredSpecAcceptsExternalDatabases,
  type AppStackLinkConnectionDto,
  type AppStackLinkDto,
  type AppStackLinksDto,
  type CreateAppStackLinkInput,
  type PermissionKey,
} from "@hosting-panel/contracts";
import {
  APP_STACK_NO_NEW_LINK_STATUSES,
  and,
  appStacks,
  appTemplates,
  asc,
  createAppStackLinkTransactional,
  eq,
  getAppStack,
  getAppStackRevision,
  getAppTemplateVersion,
  inArray,
  isNull,
  listAppStackHostsByStackIds,
  listAppStackLinks,
  markAppStackLinkRemoving,
  not,
  sql,
  type AppStackHostInfo,
  type AppStackRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { validatedSpec } from "./app-stack-compile.js";
import { mapAppStackError } from "./app-stack-errors.js";
import { AppStackLinksApplier, isDatabaseCategory } from "./app-stack-links-applier.js";
import { APP_STACK_ANSWER_WAIT_MS } from "./app-stack-runtime-policy.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

const damaged = (message: string) => new ControlPlaneError("INTERNAL_ERROR", message);
const refusal = (field: string, reason: string, message: string) => appRefusal("VALIDATION_ERROR", message, { field, message, reason });

/**
 * True when two stacks live on distinct physical Docker daemons (different host IDs where at least one is a remote
 * outbound worker). Local-only stacks share the single local Docker daemon.
 */
function areOnDifferentPhysicalHosts(
  a: AppStackHostInfo | undefined,
  b: AppStackHostInfo | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.hostId === b.hostId) return false;
  return a.transportMode === "remote-outbound" || b.transportMode === "remote-outbound";
}

/** Databases offered to an application at most. */
const CANDIDATES_MAX = 50;
/** Databases of a customer one query of the search reads, by name; also the most linkability checks one search makes. */
export const LINK_CANDIDATES_LIMIT = 500;
/** Databases of a customer the search reads in all, page after page; the ones after that are not offered. */
export const LINK_CANDIDATES_SEARCH_MAX = 5_000;

/** What the caller may do with one application: the policy engine's answer for that application, grants and denials included. */
export type MayOnApplication = (permission: PermissionKey, stackId: string) => boolean;

/** What the link service reads of a component: where it listens, and its plain environment. */
interface LinkComponent {
  readonly key: string;
  readonly expose: readonly number[];
  readonly environment: readonly { readonly name: string; readonly value: string }[];
}

interface Described {
  readonly stack: AppStackRow;
  /** The name of its template. */
  readonly kind: string;
  readonly category: string;
}

/**
 * Private links between a database and an application of the same customer (ADR-0039): synchronous writes, no
 * operation. A link is a row; the applier brings the server to the rows, and a link it could not apply stays pending.
 * The page names what to copy: the host and the port, and the database and the user the template sets in the plain
 * environment of the plan (#68). The password is the one the customer set at the install: nothing here reads it, and
 * the customer types the three values into the application.
 */
@Injectable()
export class AppStackLinksService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) private readonly validation: AppTemplateValidationOptions,
    @Inject(AppStackLinksApplier) private readonly applier: AppStackLinksApplier,
  ) {}

  /**
   * A database lists the applications that use it; any other application lists the databases it uses. A link names both of
   * its applications to whoever may read either; the databases offered are the ones the caller may connect (ADR-0039 D10).
   */
  public async list(stack: AppStackRow, may: MayOnApplication): Promise<AppStackLinksDto> {
    const db = this.dbClient.db;
    const all = await listAppStackLinks(db, { organizationId: stack.organizationId, stackId: stack.id });
    const described = await this.#describe(db, stack.organizationId, [stack.id, ...all.flatMap((row) => [row.consumerStackId, row.providerStackId])]);
    const self = described.get(stack.id);
    if (self === undefined) throw appNotFound();
    const isDatabase = isDatabaseCategory(self.category);
    const acceptsLinks = isDatabase ? false : await this.#acceptsLinks(db, stack);
    const rows = all.filter((row) => (isDatabase ? row.providerStackId : row.consumerStackId) === stack.id);

    const connections = new Map<string, AppStackLinkConnectionDto | null>();
    const connectionOf = async (database: AppStackRow) => {
      if (!connections.has(database.id)) connections.set(database.id, await this.#connection(db, database));
      return connections.get(database.id) ?? null;
    };
    const links: AppStackLinkDto[] = [];
    for (const row of rows) {
      const database = described.get(row.providerStackId);
      const application = described.get(row.consumerStackId);
      // A side that is deleted: the applier takes the row away on its next pass.
      if (database === undefined || application === undefined) continue;
      links.push({
        id: row.id,
        state: row.state,
        createdAt: row.createdAt.toISOString(),
        databaseStackId: database.stack.id,
        databaseName: database.stack.name,
        databaseKind: database.kind,
        applicationStackId: application.stack.id,
        applicationName: application.stack.name,
        connection: await connectionOf(database.stack),
      });
    }
    return {
      stackId: stack.id,
      role: isDatabase ? "database" : "application",
      connection: isDatabase ? await connectionOf(stack) : null,
      links,
      candidates: acceptsLinks ? await this.#candidates(db, stack, new Set(rows.map((row) => row.providerStackId)), may) : [],
      limit: isDatabase ? MAX_APP_STACK_LINKS_PER_DATABASE : MAX_APP_STACK_LINKS_PER_APPLICATION,
      acceptsLinks,
    };
  }

  /** `stack` is the application. A database of another customer does not exist for this one (404). */
  public async create(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    input: CreateAppStackLinkInput,
    may: MayOnApplication,
  ): Promise<AppStackLinksDto> {
    const db = this.dbClient.db;
    const database = await getAppStack(db, { organizationId: stack.organizationId, stackId: input.databaseStackId });
    if (database === null) throw appNotFound();
    const described = await this.#describe(db, stack.organizationId, [stack.id, database.id]);
    if (isDatabaseCategory(described.get(stack.id)?.category)) {
      throw refusal("stackId", "database_as_application", "A database cannot be connected to another database.");
    }
    if (!(await this.#acceptsLinks(db, stack))) {
      throw refusal("stackId", "application_no_external_databases", "This application does not accept external databases.");
    }
    if (!isDatabaseCategory(described.get(database.id)?.category)) {
      throw refusal("databaseStackId", "not_a_database", "This application is not a database.");
    }
    const hostsByStackId = await listAppStackHostsByStackIds(db, [stack.id, database.id]);
    if (areOnDifferentPhysicalHosts(hostsByStackId.get(stack.id), hostsByStackId.get(database.id))) {
      const message = "Database links require both applications to run on the same server.";
      throw new ControlPlaneError("VALIDATION_ERROR", message, {
        details: [{ field: "databaseStackId", message, reason: "cross_host_link_not_supported" }],
      });
    }
    if ((await this.#connection(db, database)) === null) {
      throw refusal("databaseStackId", "database_not_linkable", "This database cannot be connected to an application.");
    }
    await guardedApp(mapAppStackError, () =>
      db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        const link = await createAppStackLinkTransactional(t, {
          organizationId: stack.organizationId,
          consumerStackId: stack.id,
          providerStackId: database.id,
          createdBy: ctx.userId,
        });
        await ctx.audit(t, {
          action: APP_AUDIT_ACTIONS.linkCreate,
          targetType: APP_AUDIT_TARGET_TYPES.link,
          targetId: link.id,
          details: { applicationStackId: stack.id, databaseStackId: database.id },
        });
      }),
    );
    await this.#applied(database.id);
    return this.list(stack, may);
  }

  /**
   * The other application of a link `stack` is a side of, and whether the link is already being removed. `other` is null
   * when there is no such link or when that application is deleted: remove answers those as it always did.
   */
  public async otherSide(stack: AppStackRow, linkId: string): Promise<{ other: string | null; removing: boolean }> {
    const db = this.dbClient.db;
    const rows = await listAppStackLinks(db, { organizationId: stack.organizationId, stackId: stack.id });
    const link = rows.find((row) => row.id === linkId);
    if (link === undefined) return { other: null, removing: false };
    const other = link.consumerStackId === stack.id ? link.providerStackId : link.consumerStackId;
    const live = (await getAppStack(db, { organizationId: stack.organizationId, stackId: other })) !== null;
    return { other: live ? other : null, removing: link.state === "removing" };
  }

  /**
   * `stack` is either side. The row stays, as `removing`, until the server confirms the database is detached. `askOther`
   * is the caller's permission on the other application: it is called, before anything is marked, for a link that is not
   * being removed already (marking one again changes nothing) and refuses by throwing. A link read as `removing` is marked
   * only while it still is: a connect may take it back in between, and then the other application is asked, as for any link.
   */
  public async remove(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    linkId: string,
    may: MayOnApplication,
    askOther: (otherStackId: string) => Promise<void>,
  ): Promise<AppStackLinksDto> {
    const read = await this.otherSide(stack, linkId);
    if (read.other !== null && !read.removing) await askOther(read.other);
    let row = await this.#markRemoving(ctx, stack, linkId, read.removing);
    if (row === null) {
      const again = await this.otherSide(stack, linkId);
      if (again.other !== null) await askOther(again.other);
      row = await this.#markRemoving(ctx, stack, linkId, false);
    }
    await this.#applied(row!.providerStackId);
    return this.list(stack, may);
  }

  /** null only for `onlyWhileRemoving` and a link that is not `removing`; any other link that is not there is a 404. */
  #markRemoving(ctx: AppStackRequestContext, stack: AppStackRow, linkId: string, onlyWhileRemoving: boolean) {
    return guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        const marked = await markAppStackLinkRemoving(t, { organizationId: stack.organizationId, stackId: stack.id, linkId, onlyWhileRemoving });
        if (marked === null) {
          if (onlyWhileRemoving) return null;
          throw appNotFound();
        }
        await ctx.audit(t, {
          action: APP_AUDIT_ACTIONS.linkRemove,
          targetType: APP_AUDIT_TARGET_TYPES.link,
          targetId: marked.id,
          details: { applicationStackId: marked.consumerStackId, databaseStackId: marked.providerStackId },
        });
        return marked;
      }),
    );
  }

  /**
   * Starts the pass of the database and waits for it at most APP_STACK_ANSWER_WAIT_MS. The pass goes on after that and settles
   * the rows by itself; it never rejects, and whatever it does, nothing here is left waiting: the timer is cleared as soon
   * as the pass ends and never keeps the process alive.
   */
  #applied(providerStackId: string): Promise<void> {
    const pass = this.applier.apply(providerStackId);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, APP_STACK_ANSWER_WAIT_MS);
      timer.unref();
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      pass.then(done, done);
    });
  }

  /** Live applications of the customer among `ids`, each with the name and the category of its template. */
  async #describe(db: DatabaseExecutor, organizationId: string, ids: readonly string[]): Promise<Map<string, Described>> {
    const rows = await db
      .select({ stack: appStacks, kind: appTemplates.name, category: appTemplates.category })
      .from(appStacks)
      .innerJoin(appTemplates, eq(appTemplates.id, appStacks.templateId))
      .where(and(eq(appStacks.organizationId, organizationId), isNull(appStacks.deletedAt), inArray(appStacks.id, [...new Set(ids)])));
    return new Map(rows.map((row) => [row.stack.id, row]));
  }

  /**
   * The customer's databases the application is not connected to yet, by name, that the caller may read and update: a
   * connect asks both of the database. The cap counts the ones offered, so a denied database never takes a place. A caller
   * who may not update the application itself is offered the ones they may read. The ones already linked and the ones
   * a connect refuses (being installed, changed or deleted, or a deletion that stopped half way) are left out by the
   * query. The caller's permissions are the policy engine's answer for each database, in memory (the controller's
   * `#may`: no query per row), so they stay out of the query and are asked of each row read.
   * The rows come a page of LINK_CANDIDATES_LIMIT at a time, after the last (name, id) of the page before, until the list
   * is full, a page is short, LINK_CANDIDATES_SEARCH_MAX rows were read, or LINK_CANDIDATES_LIMIT databases were checked
   * for an address: a denied database costs no check, one that cannot take a link does. When a bound stops the search,
   * the answer is what was found so far, a short list or none, as when there is no other database.
   */
  async #candidates(
    db: DatabaseExecutor,
    stack: AppStackRow,
    linked: ReadonlySet<string>,
    may: MayOnApplication,
  ): Promise<AppStackLinksDto["candidates"]> {
    // Without `app.update` on the application (every caller of a suspended customer) a connect is refused whatever the
    // database, with its own reason: the update filter would only hide the databases.
    const mayConnect = may("app.update", stack.id);
    const stackHost = (await listAppStackHostsByStackIds(db, [stack.id])).get(stack.id);
    const candidates: AppStackLinksDto["candidates"] = [];
    let scanned = 0;
    let checked = 0;
    let after: AppStackRow | undefined;
    while (candidates.length < CANDIDATES_MAX && scanned < LINK_CANDIDATES_SEARCH_MAX && checked < LINK_CANDIDATES_LIMIT) {
      const size = Math.min(LINK_CANDIDATES_LIMIT, LINK_CANDIDATES_SEARCH_MAX - scanned);
      const rows = await db
        .select({ stack: appStacks, kind: appTemplates.name })
        .from(appStacks)
        .innerJoin(appTemplates, eq(appTemplates.id, appStacks.templateId))
        .where(
          and(
            eq(appStacks.organizationId, stack.organizationId),
            isNull(appStacks.deletedAt),
            eq(appTemplates.category, APP_DATABASE_TEMPLATE_CATEGORY),
            not(inArray(appStacks.status, [...APP_STACK_NO_NEW_LINK_STATUSES])),
            not(inArray(appStacks.id, [...linked])),
            after === undefined ? undefined : sql`(${appStacks.name}, ${appStacks.id}) > (${after.name}, ${after.id})`,
          ),
        )
        .orderBy(asc(appStacks.name), asc(appStacks.id))
        .limit(size);
      const candidateHosts =
        rows.length > 0 && stackHost !== undefined
          ? await listAppStackHostsByStackIds(db, rows.map((row) => row.stack.id))
          : new Map<string, AppStackHostInfo>();
      for (const row of rows) {
        if (candidates.length >= CANDIDATES_MAX) break;
        if (areOnDifferentPhysicalHosts(stackHost, candidateHosts.get(row.stack.id))) continue;
        if (!may("app.read", row.stack.id) || (mayConnect && !may("app.update", row.stack.id))) continue;
        if (checked >= LINK_CANDIDATES_LIMIT) break;
        checked += 1;
        if ((await this.#connection(db, row.stack)) === null) continue;
        candidates.push({ stackId: row.stack.id, name: row.stack.name, kind: row.kind });
      }
      scanned += rows.length;
      if (rows.length < size) break;
      after = rows[rows.length - 1]!.stack;
    }
    return candidates;
  }

  /** Whether the application's template version accepts external catalog database links (ADR-0039). */
  async #acceptsLinks(db: DatabaseExecutor, stack: AppStackRow): Promise<boolean> {
    const version = await getAppTemplateVersion(db, { templateId: stack.templateId, versionId: stack.templateVersionId });
    if (version === null) return true;
    return appTemplateStoredSpecAcceptsExternalDatabases(version.compiledSchema);
  }

  /** Where a linked application reaches this database; null when it is not something to link to. */
  async #connection(db: DatabaseExecutor, database: AppStackRow): Promise<AppStackLinkConnectionDto | null> {
    const host = appStackLinkAlias(database.id);
    if (host === null) return null;
    try {
      const components = await this.#components(db, database);
      const target = appStackLinkTarget(components);
      if (target === null) return null;
      // What the page names to copy: the database and the user the template sets in the plain environment of the component
      // that takes the connection. Nothing else is read for it (#68, ADR-0039): the password is the one set at the install.
      const environment = components.find((c) => c.key === target.componentKey)?.environment ?? [];
      return { host, port: target.port, ...appStackLinkNames(environment) };
    } catch {
      return null;
    }
  }

  /**
   * The desired version's components; for an application never installed, the services of its template version. Each has
   * its plain environment: the entries with a value of their own, never a private one (those are a file or a reference).
   */
  async #components(db: DatabaseExecutor, stack: AppStackRow): Promise<readonly LinkComponent[]> {
    if (stack.desiredRevisionId !== null) {
      const revision = await getAppStackRevision(db, {
        organizationId: stack.organizationId,
        stackId: stack.id,
        revisionId: stack.desiredRevisionId,
      });
      const plan = ApprovedStackPlanSchema.safeParse(revision?.plan);
      if (!plan.success) throw damaged("The stored revision is damaged.");
      return plan.data.components;
    }
    const version = await getAppTemplateVersion(db, { templateId: stack.templateId, versionId: stack.templateVersionId });
    if (version === null) throw damaged("The stored application is damaged.");
    return validatedSpec(version.source, this.validation).services.map((service) => ({
      key: service.key,
      expose: service.expose,
      // A value that is built from a parameter or escapes a dollar sign is not a name to copy.
      environment: service.environment.flatMap((entry) => ("value" in entry && !entry.value.includes("$") ? [{ name: entry.name, value: entry.value }] : [])),
    }));
  }
}
