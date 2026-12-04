// Web addresses of a stack (ACME only): add, remove, DNS/certificate state, routing options (0026, ADR-0037). Hostname
// uniqueness across sites, stacks and the panel host comes from the 0025 triggers.
// Lock order of every stack writer: organizations row FOR NO KEY UPDATE → app_templates row FOR SHARE → app_stacks row
// FOR UPDATE → resource_quotas row FOR UPDATE → tls_publish_state → hostname advisory lock (0025 triggers).

import { randomUUID } from "node:crypto";
import { MAX_APP_STACK_DOMAINS, type AppStackDomainPathRoute, type CertStatus, type DomainStatus } from "@hosting-panel/contracts";
import { and, asc, eq, getTableColumns, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { listPublishedHostnames } from "./domains-repository.js";
import { appStackDomains, appStacks, domains, hosts } from "./schema.js";
import { assertNoManualCapture } from "./tls-coverage.js";

export type AppStackDomainRow = typeof appStackDomains.$inferSelect;
export type AppStackDomainErrorCode =
  | "NOT_FOUND"
  | "DOMAIN_CONFLICT"
  /** A site address removed while its published route file still serves the name: it frees once a file without it is published. */
  | "DOMAIN_HELD"
  | "DOMAIN_LIMIT"
  | "VALIDATION_ERROR"
  /** The redirect target is this address or not an address of the stack. */
  | "REDIRECT_TARGET"
  /** The target redirects itself, or another address already redirects to this one. */
  | "REDIRECT_CHAIN"
  /** Protection asked while keeping a password that was never set. */
  | "PASSWORD_REQUIRED"
  /** The address is being removed: it can be neither changed nor removed again. */
  | "REMOVING"
  /** The application opens its first-time setup in the browser and no address that serves it is behind a password (#51). */
  | "PROTECTION_REQUIRED"
  /** The primary address would redirect, or an address that redirects would be chosen as the primary (ADR-0037 R14). */
  | "PRIMARY_REDIRECT";

export class AppStackDomainError extends Error {
  constructor(
    readonly code: AppStackDomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppStackDomainError";
  }
}

export interface NewAppStackDomain {
  readonly hostname: string;
  readonly componentKey: string;
  readonly internalPort: number;
  /** Left out: off, as before ADR-0037. */
  readonly compression?: boolean | undefined;
}

/** The verifier of the user name and password that guard a new address from its first route file (#51). */
export interface NewAppStackDomainProtection {
  readonly username: string;
  /** The apr1 verifier, as the routing update stores it; never the password. */
  readonly passwordHash: string;
}

/** Same text as a site domain add that collides: it never names the other owner. */
const CONFLICT =
  "This web address is already used by another site or by the panel. Remove it from the other site first, or ask your administrator.";
/** A held name: the sentence names no site and no customer, and tells when it frees. */
const HELD =
  "This web address is still being withdrawn from a site. It can be added again once that is done: in a few minutes, or after that site's next successful address change.";
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

/** What the choice of the primary address reads of a row. */
export type PrimaryDomainCandidate = Pick<AppStackDomainRow, "id" | "hostname" | "createdAt" | "isPrimary" | "redirectToDomainId" | "removalRequestedAt">;

/**
 * The primary address of an application (ADR-0037 R14), the one a template reads as HP_APP_HOST: the flagged address while
 * it is live and does not redirect, otherwise the oldest address that is (the host name decides between two created at the
 * same instant; `first` goes before the others of that instant). None when no address qualifies. The table cannot say so
 * itself (the previous release writes a redirect or a removal on a flagged address), so every reader asks this function and
 * every writer settles the flag with it (settlePrimaryDomain).
 */
export function appStackPrimaryDomain<T extends PrimaryDomainCandidate>(rows: readonly T[], first?: string): T | null {
  const live = rows.filter((row) => row.redirectToDomainId === null && row.removalRequestedAt === null);
  const flagged = live.find((row) => row.isPrimary);
  if (flagged) return flagged;
  const rank = (row: T) => (row.id === first ? 0 : 1);
  const [oldest] = [...live].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() || rank(a) - rank(b) || (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0),
  );
  return oldest ?? null;
}

/**
 * Makes the flags of a stack say who the primary is: the one `choose` names, or else the one appStackPrimaryDomain finds.
 * The caller holds the stack row FOR UPDATE. The flag of any other row goes first, as the unique index asks. Returns the
 * rows as stored afterwards, so a caller never answers with a flag that was just moved.
 */
async function settlePrimaryDomain(tx: DatabaseExecutor, stackId: string, opts: { choose?: string; first?: string } = {}): Promise<AppStackDomainRow[]> {
  const rows = await tx.select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));
  const wanted = opts.choose === undefined ? appStackPrimaryDomain(rows, opts.first) : (rows.find((row) => row.id === opts.choose) ?? null);
  if (rows.some((row) => row.isPrimary && row.id !== wanted?.id)) {
    await tx
      .update(appStackDomains)
      .set({ isPrimary: false })
      .where(and(eq(appStackDomains.stackId, stackId), eq(appStackDomains.isPrimary, true), wanted === null ? undefined : ne(appStackDomains.id, wanted.id)));
  }
  if (wanted !== null && !wanted.isPrimary) {
    await tx.update(appStackDomains).set({ isPrimary: true }).where(eq(appStackDomains.id, wanted.id));
  }
  return rows.map((row) => ({ ...row, isPrimary: row.id === wanted?.id }));
}

/** A refused insert (the transaction or its savepoint is already rolled back) as the repository error. */
function mapInsertError(err: unknown): unknown {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
    const names = (name: string) => e.constraint === name || (typeof e.message === "string" && e.message.includes(name));
    if (e.code === "23505" && (names("uq_app_stack_domains_hostname") || names("uq_panel_hostname_claim"))) {
      return new AppStackDomainError("DOMAIN_CONFLICT", CONFLICT);
    }
    if (e.code === "23503" && names("fk_app_stack_domains_component")) {
      return new AppStackDomainError("VALIDATION_ERROR", "This web address cannot point at that part of the application.");
    }
    current = e.cause;
  }
  return err;
}

async function lockLiveStack(tx: DatabaseExecutor, organizationId: string, stackId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: appStacks.id })
    .from(appStacks)
    .where(and(eq(appStacks.id, stackId), eq(appStacks.organizationId, organizationId), isNull(appStacks.deletedAt)))
    .for("update");
  return row !== undefined;
}

/**
 * Whether the application has a live address open to everyone: not being removed, not a redirect, and with no password.
 * The same reading as the rule that adds the first address (#51), and the one a backup records (#374). The caller holds
 * the stack row FOR UPDATE, so the answer cannot change under it.
 */
export async function appStackHasOpenAddress(db: DatabaseExecutor, stackId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: appStackDomains.id })
    .from(appStackDomains)
    .where(
      and(
        eq(appStackDomains.stackId, stackId),
        isNull(appStackDomains.removalRequestedAt),
        isNull(appStackDomains.redirectToDomainId),
        isNull(appStackDomains.accessPasswordHash),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Own transaction (a savepoint inside the create transaction). Skips hostnames already on this stack, then refuses
 * DOMAIN_LIMIT, DOMAIN_CONFLICT (a site, the panel host or another stack holds the name) and a manual-certificate
 * capture (`TlsCoverageError` passes through); the triggers close the race with a concurrent writer. Hostnames arrive
 * normalised; the caller has checked componentKey and internalPort against the plan's ingress.
 *
 * `protection` is stored in every new row, so the first route file that holds the address already asks for the password
 * (#51). `protectFirstAddress` is set for an application that opens its first-time setup in the browser: with no
 * `protection`, a new address is refused (PROTECTION_REQUIRED) while no address of the application serves it open to all,
 * that is a live one (not being removed), that does not redirect and that has no password. It reads the rows under the
 * stack lock and stores nothing: an address the customer opened to the public lets the next ones be added open, and
 * removing every address asks again.
 */
export async function addAppStackDomainsTransactional(
  db: HostingPanelDatabase,
  input: {
    readonly organizationId: string;
    readonly stackId: string;
    readonly entries: readonly NewAppStackDomain[];
    readonly protection?: NewAppStackDomainProtection | undefined;
    readonly protectFirstAddress?: boolean | undefined;
  },
): Promise<AppStackDomainRow[]> {
  try {
    return await db.transaction(async (tx) => {
      if (!(await lockLiveStack(tx, input.organizationId, input.stackId))) {
        throw new AppStackDomainError("NOT_FOUND", "The application was not found.");
      }
      const rows = await tx
        .select({
          hostname: appStackDomains.hostname,
          removalRequestedAt: appStackDomains.removalRequestedAt,
          redirectToDomainId: appStackDomains.redirectToDomainId,
          accessPasswordHash: appStackDomains.accessPasswordHash,
        })
        .from(appStackDomains)
        .where(eq(appStackDomains.stackId, input.stackId));
      // A name being removed is still held by the published route file: refused as if another owner held it.
      if (rows.some((row) => row.removalRequestedAt !== null && input.entries.some((entry) => entry.hostname === row.hostname))) {
        throw new AppStackDomainError("DOMAIN_CONFLICT", CONFLICT);
      }
      const existing = rows.filter((row) => row.removalRequestedAt === null);
      const requestOrder = input.entries;
      const fresh = input.entries
        .filter((entry) => !existing.some((row) => row.hostname === entry.hostname))
        .sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0));
      if (fresh.length === 0) return [];
      if (
        input.protectFirstAddress === true &&
        input.protection === undefined &&
        !existing.some((row) => row.redirectToDomainId === null && row.accessPasswordHash === null)
      ) {
        throw new AppStackDomainError(
          "PROTECTION_REQUIRED",
          "The first web address of this application must be added behind a password, until one of its addresses is open to everyone.",
        );
      }
      if (existing.length + fresh.length > MAX_APP_STACK_DOMAINS) {
        throw new AppStackDomainError("DOMAIN_LIMIT", `An application can have at most ${String(MAX_APP_STACK_DOMAINS)} web addresses.`);
      }
      const names = fresh.map((entry) => entry.hostname);
      const [site] = await tx.select({ id: domains.id }).from(domains).where(inArray(sql`lower(${domains.hostname})`, names)).limit(1);
      const [panel] = await tx.select({ id: hosts.id }).from(hosts).where(inArray(sql`lower(${hosts.hostname})`, names)).limit(1);
      const [stack] = await tx
        .select({ id: appStackDomains.id })
        .from(appStackDomains)
        .where(inArray(appStackDomains.hostname, names))
        .limit(1);
      if (site || panel || stack) throw new AppStackDomainError("DOMAIN_CONFLICT", CONFLICT);
      // A site address removed while its route file is published still has its name served there: held like an address,
      // with a refusal of its own (it frees by itself, whoever asks). Asked after the rows above, so a removal landing
      // in between is seen by one of the two.
      if ((await listPublishedHostnames(tx, names)).length > 0) {
        throw new AppStackDomainError("DOMAIN_HELD", HELD);
      }
      await assertNoManualCapture(tx, input.organizationId, names);
      const values = fresh.map((entry) => ({
        id: newId("sdom"),
        stackId: input.stackId,
        organizationId: input.organizationId,
        componentKey: entry.componentKey,
        internalPort: entry.internalPort,
        hostname: entry.hostname,
        compression: entry.compression === true,
        accessUsername: input.protection?.username ?? null,
        accessPasswordHash: input.protection?.passwordHash ?? null,
      }));
      const inserted = await tx.insert(appStackDomains).values(values).returning();
      // The first address that qualifies is the primary; of several added together, the first of the request.
      const requested = requestOrder.find((entry) => !existing.some((row) => row.hostname === entry.hostname));
      const first = inserted.find((row) => row.hostname === requested?.hostname)?.id;
      const settled = await settlePrimaryDomain(tx, input.stackId, first === undefined ? {} : { first });
      return inserted.map((row) => settled.find((s) => s.id === row.id) ?? row);
    });
  } catch (err) {
    throw mapInsertError(err);
  }
}

/**
 * Stack row FOR UPDATE; false when the stack or the row does not exist. With no route file published the row is deleted.
 * Otherwise that file may still hold the name: the row is marked as being removed and keeps claiming it (0025 triggers)
 * until a route file without it is published (deleteRemovedAppStackDomains). Redirects to it end at once, and the
 * addresses that redirected take on its protection (endRedirectsTo): none of them becomes an address open to all.
 */
export function removeAppStackDomainTransactional(
  db: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly stackId: string; readonly domainId: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [stack] = await tx
      .select({ appliedRoutesHash: appStacks.appliedRoutesHash })
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) return false;
    const address = and(
      eq(appStackDomains.id, input.domainId),
      eq(appStackDomains.stackId, input.stackId),
      eq(appStackDomains.organizationId, input.organizationId),
    );
    const [row] = await tx.select({ removalRequestedAt: appStackDomains.removalRequestedAt }).from(appStackDomains).where(address);
    if (!row) return false;
    if (row.removalRequestedAt !== null) throw new AppStackDomainError("REMOVING", "This web address is already being removed.");
    const now = new Date();
    // Before the row goes: the foreign key clears a redirect to a deleted row, with the protection left behind.
    await endRedirectsTo(tx, input.stackId, input.domainId, now);
    if (stack.appliedRoutesHash === null) await tx.delete(appStackDomains).where(address);
    else await tx.update(appStackDomains).set({ removalRequestedAt: now, updatedAt: now }).where(address);
    // An address being removed is never the primary: the next one that qualifies is (none, when none is left).
    await settlePrimaryDomain(tx, input.stackId);
    return true;
  });
}

/**
 * The addresses that redirect to a removed one stop redirecting and serve the application: each takes on the user name
 * and the verifier of the removed address (none, when it had none), in the same statement. A redirect holds no
 * protection of its own (0026), so without the copy the address that was a redirect to a protected one would become one
 * open to all, and an application whose first-time setup runs in the browser (#51) would be reachable without the
 * password. The caller holds the stack row FOR UPDATE, so the protection read is the one of the commit it removes.
 */
async function endRedirectsTo(tx: DatabaseExecutor, stackId: string, removedId: string, now: Date): Promise<void> {
  const removed = alias(appStackDomains, "removed");
  await tx
    .update(appStackDomains)
    .set({
      redirectToDomainId: null,
      accessUsername: removed.accessUsername,
      accessPasswordHash: removed.accessPasswordHash,
      updatedAt: now,
    })
    .from(removed)
    .where(
      and(
        eq(removed.stackId, stackId),
        eq(removed.id, removedId),
        eq(appStackDomains.stackId, stackId),
        eq(appStackDomains.redirectToDomainId, removedId),
      ),
    );
}

/**
 * Deletes the addresses being removed of a stack, freeing their host names. Called in the transaction that records a
 * route file published without them, or that no route file is published.
 */
export async function deleteRemovedAppStackDomains(db: DatabaseExecutor, stackId: string): Promise<void> {
  await db.delete(appStackDomains).where(and(eq(appStackDomains.stackId, stackId), isNotNull(appStackDomains.removalRequestedAt)));
}

/** Every option of one address. A redirecting address takes no protection and no path rule (the contract refuses it). */
export interface AppStackDomainRouting {
  readonly redirectToDomainId: string | null;
  readonly compression: boolean;
  /** `passwordHash` left out keeps the verifier already stored. */
  readonly protection: { readonly username: string; readonly passwordHash?: string } | null;
  readonly pathRoutes: readonly AppStackDomainPathRoute[];
  /** Makes this address the primary one (ADR-0037 R14); left out, the primary stays as it is. Never `false`: another is chosen instead. */
  readonly primary?: true | undefined;
}

/**
 * Replaces the routing options of one address. The stack row is FOR UPDATE, so the redirect rules are checked against
 * every address of the stack as committed: the target is another address of the same stack, it does not redirect, and
 * no address redirects to the one that starts redirecting. The caller has checked the path targets against the plan.
 */
export function updateAppStackDomainRoutingTransactional(
  db: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly stackId: string; readonly domainId: string; readonly routing: AppStackDomainRouting },
): Promise<{ readonly before: AppStackDomainRow; readonly after: AppStackDomainRow }> {
  return db.transaction(async (tx) => {
    if (!(await lockLiveStack(tx, input.organizationId, input.stackId))) {
      throw new AppStackDomainError("NOT_FOUND", "The application was not found.");
    }
    const every = await listAppStackDomains(tx, { organizationId: input.organizationId, stackId: input.stackId, includeRemoving: true });
    const before = every.find((row) => row.id === input.domainId);
    if (!before) throw new AppStackDomainError("NOT_FOUND", "The web address was not found.");
    if (before.removalRequestedAt !== null) throw new AppStackDomainError("REMOVING", "This web address is being removed.");
    // An address being removed is no destination, and its own redirect leaves the published file with it.
    const rows = every.filter((row) => row.removalRequestedAt === null);
    const { redirectToDomainId, compression, protection, pathRoutes, primary } = input.routing;
    if (redirectToDomainId !== null) {
      const target = rows.find((row) => row.id === redirectToDomainId);
      if (!target || target.id === before.id) {
        throw new AppStackDomainError("REDIRECT_TARGET", "Choose another web address of this application.");
      }
      if (target.redirectToDomainId !== null || rows.some((row) => row.redirectToDomainId === before.id)) {
        throw new AppStackDomainError("REDIRECT_CHAIN", "A web address that redirects cannot be the destination of another one.");
      }
      // The address a template reads as its own cannot send its visitors elsewhere: another one is chosen first.
      if (primary === true || appStackPrimaryDomain(rows)?.id === before.id) {
        throw new AppStackDomainError("PRIMARY_REDIRECT", "The primary web address cannot redirect. Choose another primary address first.");
      }
    }
    const accessPasswordHash = protection === null ? null : (protection.passwordHash ?? before.accessPasswordHash);
    if (protection !== null && accessPasswordHash === null) {
      throw new AppStackDomainError("PASSWORD_REQUIRED", "Choose a password for this web address.");
    }
    const [after] = await tx
      .update(appStackDomains)
      .set({
        redirectToDomainId,
        compression,
        accessUsername: protection?.username ?? null,
        accessPasswordHash,
        pathRoutes: pathRoutes.map((rule) => ({
          pathPrefix: rule.pathPrefix,
          componentKey: rule.componentKey,
          port: rule.port,
          stripPrefix: rule.stripPrefix,
        })),
        updatedAt: new Date(),
      })
      .where(and(eq(appStackDomains.id, before.id), eq(appStackDomains.stackId, input.stackId)))
      .returning();
    if (!after) throw new AppStackDomainError("NOT_FOUND", "The web address was not found.");
    // Settled in every update: a redirect that ends here, or a flag the previous release left behind, is mended at once.
    const settled = await settlePrimaryDomain(tx, input.stackId, primary === true ? { choose: before.id } : {});
    return { before, after: { ...after, isPrimary: settled.find((row) => row.id === after.id)?.isPrimary ?? after.isPrimary } };
  });
}

/** The addresses of a stack; those being removed only with `includeRemoving` (they are never published again). */
export function listAppStackDomains(
  db: DatabaseExecutor,
  input: { organizationId: string; stackId: string; includeRemoving?: boolean },
): Promise<AppStackDomainRow[]> {
  return db
    .select()
    .from(appStackDomains)
    .where(
      and(
        eq(appStackDomains.stackId, input.stackId),
        eq(appStackDomains.organizationId, input.organizationId),
        input.includeRemoving === true ? undefined : isNull(appStackDomains.removalRequestedAt),
      ),
    )
    .orderBy(asc(appStackDomains.hostname));
}

/** The primary address of a stack as a reader sees it (appStackPrimaryDomain), or null when no address qualifies. */
export async function getAppStackPrimaryDomain(
  db: DatabaseExecutor,
  input: { organizationId: string; stackId: string },
): Promise<AppStackDomainRow | null> {
  return appStackPrimaryDomain(await listAppStackDomains(db, { ...input, includeRemoving: true }));
}

/** For the stack DNS/ACME reconciler: due rows of non-deleted stacks, earliest check first. */
export function listAppStackDomainsDue(db: DatabaseExecutor, input: { now: Date; limit: number }): Promise<AppStackDomainRow[]> {
  return db
    .select(getTableColumns(appStackDomains))
    .from(appStackDomains)
    .innerJoin(appStacks, eq(appStacks.id, appStackDomains.stackId))
    .where(and(isNull(appStacks.deletedAt), lte(appStackDomains.dnsNextCheckAt, input.now)))
    .orderBy(asc(appStackDomains.dnsNextCheckAt))
    .limit(input.limit);
}

/** Compare-and-set of the DNS/cert state (`expect.certStatus` guards a concurrent transition); false when it missed. */
export async function updateAppStackDomainState(
  db: DatabaseExecutor,
  input: {
    readonly domainId: string;
    readonly expect?: { readonly certStatus?: CertStatus };
    readonly set: Partial<
      Pick<
        AppStackDomainRow,
        | "status"
        | "dnsStatus"
        | "dnsObserved"
        | "dnsCheckedAt"
        | "dnsNextCheckAt"
        | "dnsAttempts"
        | "certStatus"
        | "certProblem"
        | "certRequestedAt"
        | "certRetryAt"
        | "certAttempts"
        | "certExpiresAt"
        | "certTrusted"
      >
    >;
  },
): Promise<boolean> {
  const expected = input.expect?.certStatus;
  const updated = await db
    .update(appStackDomains)
    .set({ ...input.set, updatedAt: new Date() })
    .where(and(eq(appStackDomains.id, input.domainId), expected === undefined ? undefined : eq(appStackDomains.certStatus, expected)))
    .returning({ id: appStackDomains.id });
  return updated.length > 0;
}

/** Every stack hostname with its owner, for the manual-TLS coverage checks that must learn stack hosts. */
export function listAppStackHostnames(db: DatabaseExecutor): Promise<
  readonly {
    readonly hostname: string;
    readonly organizationId: string;
    readonly status: DomainStatus;
    readonly certStatus: CertStatus;
  }[]
> {
  return db
    .select({
      hostname: appStackDomains.hostname,
      organizationId: appStackDomains.organizationId,
      status: appStackDomains.status,
      certStatus: appStackDomains.certStatus,
    })
    .from(appStackDomains)
    .orderBy(asc(appStackDomains.hostname));
}
