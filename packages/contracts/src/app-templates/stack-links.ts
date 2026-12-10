import { z } from "zod";
import { APP_STACK_COMPONENT_KEY_MAX, AppStackKeySchema, AppStackPortSchema } from "./limits.js";
import { AppEntityIdSchema, AppForeignIdSchema } from "./stack-ids.js";

// Standalone databases and private links (ADR-0039). A database is an application from a template of this category;
// a link lets one application of the same customer reach it, and nothing else.

/** An application from a template of this category is a database: other applications of its customer can be linked to it. */
export const APP_DATABASE_TEMPLATE_CATEGORY = "database";
/** Databases one application can be linked to. */
export const MAX_APP_STACK_LINKS_PER_APPLICATION = 4;
/** Applications one database can be linked to. */
export const MAX_APP_STACK_LINKS_PER_DATABASE = 8;

/** pending: recorded, not yet applied on the server (a side is not installed yet, or the last attempt did not go through).
 *  removing: the customer disconnected it; the row stays until the server confirms the database is detached. */
export const APP_STACK_LINK_STATES = ["pending", "active", "removing"] as const;
export const AppStackLinkStateSchema = z.enum(APP_STACK_LINK_STATES);
export type AppStackLinkState = z.infer<typeof AppStackLinkStateSchema>;

const LINK_ALIAS_PATTERN = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The name a linked application reaches a database at: the database's id with "-" for "_". An id has no "-", so two
 *  ids never give the same name; the name is a DNS label, and it is longer than any component key, so it can never
 *  take the place of a component of the application it is attached to. null: this id cannot be linked. */
export function appStackLinkAlias(stackId: string): string | null {
  const alias = stackId.replaceAll("_", "-");
  return alias.length > APP_STACK_COMPONENT_KEY_MAX && LINK_ALIAS_PATTERN.test(alias) ? alias : null;
}

/** What a link points at: the only component, on the only port it listens on. null: not something to link to. */
export function appStackLinkTarget(
  components: readonly { readonly key: string; readonly expose: readonly number[] }[],
): { readonly componentKey: string; readonly port: number } | null {
  const [only, ...others] = components;
  if (only === undefined || others.length > 0 || only.expose.length !== 1) return null;
  return { componentKey: only.key, port: only.expose[0]! };
}

// ---- executor call ----

const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;

/** The whole desired state of one database: the applications whose private network its component is attached to.
 *  [] detaches it from every application. The executor derives every Docker name itself. */
export const AppStackLinksIpcRequestSchema = z
  .object({
    /** The database. */
    stackId: AppEntityIdSchema,
    organizationId: AppForeignIdSchema,
    componentKey: AppStackKeySchema.max(APP_STACK_COMPONENT_KEY_MAX),
    consumerStackIds: z.array(AppEntityIdSchema).max(MAX_APP_STACK_LINKS_PER_DATABASE).refine(unique, "Duplicate application"),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (appStackLinkAlias(req.stackId) === null) ctx.addIssue({ code: "custom", path: ["stackId"], message: "This application cannot be linked" });
    if (req.consumerStackIds.includes(req.stackId)) {
      ctx.addIssue({ code: "custom", path: ["consumerStackIds"], message: "An application cannot be linked to itself" });
    }
  });
export type AppStackLinksIpcRequest = z.infer<typeof AppStackLinksIpcRequestSchema>;

/** pending: the application has no private network yet, or a change of it is running; nothing was done for it. */
export const APP_STACK_LINK_OUTCOMES = ["connected", "already_connected", "pending"] as const;
/** Detached networks reported back, at most. */
export const APP_STACK_LINKS_DISCONNECTED_MAX = 64;
export const AppStackLinksIpcResultSchema = z
  .object({
    /** false: the database has no component on the server yet; nothing was changed and every link is pending. */
    container: z.boolean(),
    links: z
      .array(z.object({ consumerStackId: AppEntityIdSchema, outcome: z.enum(APP_STACK_LINK_OUTCOMES) }).strict())
      .max(MAX_APP_STACK_LINKS_PER_DATABASE),
    /** Applications the component was attached to and is no longer; ids only, never a Docker id. */
    disconnected: z.array(AppEntityIdSchema).max(APP_STACK_LINKS_DISCONNECTED_MAX),
  })
  .strict();
export type AppStackLinksIpcResult = z.infer<typeof AppStackLinksIpcResultSchema>;

// ---- customer DTOs ----

const IsoDateTimeSchema = z.string().datetime({ offset: true });

/** A database name or a user name the link page shows: printable ASCII, one line. */
const LINK_NAME_PATTERN = /^[\x20-\x7e]{1,128}$/;

/** The plain environment names that carry the database name and the user name, by image family. A closed list: no
 *  other name is read, and none of them is a password or the file of one (#68, ADR-0039). */
const LINK_NAME_VARIABLES = [
  { database: "MARIADB_DATABASE", user: "MARIADB_USER" },
  { database: "POSTGRES_DB", user: "POSTGRES_USER" },
] as const;

/**
 * The database name and the user name the customer types into a linked application, read from the PLAIN environment of
 * the database's component (an entry with a value; an entry that names a secret has none and is never looked at). A
 * name that is not there, or that is empty or not one printable line, is null: so a database of another kind, such as
 * Valkey, gives null for both. The password is never part of this: the customer set it at the install.
 */
export function appStackLinkNames(environment: readonly { readonly name: string; readonly value?: unknown }[]): {
  database: string | null;
  user: string | null;
} {
  const plain = new Map<string, string>();
  for (const entry of environment) {
    if (typeof entry.value === "string" && LINK_NAME_PATTERN.test(entry.value)) plain.set(entry.name, entry.value);
  }
  for (const family of LINK_NAME_VARIABLES) {
    const database = plain.get(family.database) ?? null;
    const user = plain.get(family.user) ?? null;
    if (database !== null || user !== null) return { database, user };
  }
  return { database: null, user: null };
}

/**
 * Where a linked application reaches the database, and the two names to type with it. Not reserved: it works only from
 * a linked application. `database` and `user` are null when the database has none to give (Valkey). No password is here
 * and none can be: the key set is closed.
 */
export const AppStackLinkConnectionDtoSchema = z
  .object({
    host: z.string(),
    port: AppStackPortSchema,
    database: z.string().regex(LINK_NAME_PATTERN).nullable(),
    user: z.string().regex(LINK_NAME_PATTERN).nullable(),
  })
  .strict();
export type AppStackLinkConnectionDto = z.infer<typeof AppStackLinkConnectionDtoSchema>;

export const AppStackLinkDtoSchema = z.object({
  id: AppEntityIdSchema,
  state: AppStackLinkStateSchema,
  createdAt: IsoDateTimeSchema,
  databaseStackId: AppEntityIdSchema,
  databaseName: z.string(),
  /** The name of the database's template ("Database MariaDB"). */
  databaseKind: z.string(),
  applicationStackId: AppEntityIdSchema,
  applicationName: z.string(),
  /** null: the database is no longer something to link to (its version has more than one component or port). */
  connection: AppStackLinkConnectionDtoSchema.nullable(),
});
export type AppStackLinkDto = z.infer<typeof AppStackLinkDtoSchema>;

export const APP_STACK_LINK_ROLES = ["database", "application"] as const;
export const AppStackLinksDtoSchema = z.object({
  stackId: AppEntityIdSchema,
  /** database: applications are linked to it. application: it is linked to databases. */
  role: z.enum(APP_STACK_LINK_ROLES),
  /** A database's own connection details; null for an application, and for a database nothing can be linked to. */
  connection: AppStackLinkConnectionDtoSchema.nullable(),
  /** role database: the applications that use it. role application: the databases it uses. */
  links: z.array(AppStackLinkDtoSchema),
  /** role application: the customer's databases it can still be connected to. Always [] for a database. */
  candidates: z.array(z.object({ stackId: AppEntityIdSchema, name: z.string(), kind: z.string() })),
  /** The cap that applies to this role. */
  limit: z.number().int().positive(),
  /** Whether this application accepts new external database links (false for databases and templates declaring externalDatabases: false). */
  acceptsLinks: z.boolean(),
});
export type AppStackLinksDto = z.infer<typeof AppStackLinksDtoSchema>;

export const CreateAppStackLinkInputSchema = z.object({ databaseStackId: AppEntityIdSchema }).strict();
export type CreateAppStackLinkInput = z.infer<typeof CreateAppStackLinkInputSchema>;
