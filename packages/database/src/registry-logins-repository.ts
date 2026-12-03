import { randomUUID } from "node:crypto";
import { asc, eq, isNull, and } from "drizzle-orm";
import { appStackImageRegistryHost, appStackRegistryLoginHostProblem, type ErrorCode } from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "./client.js";
import { appTemplates, appTemplateVersions, registryLogins } from "./schema.js";
import { decryptSecretAesGcm, encryptSecretAesGcm } from "./secrets-crypto.js";

// ---------------------------------------------------------------------------------------------------------------
// Registry logins (ADR-0036 §8.12): one login per registry host, chosen by the host of an image name alone. The token
// is encrypted with the secrets key; the only function that returns it is the lookup for one pull or one digest lookup
// (findRegistryLoginForHost / ForImage). Every other function returns a record without any token.
// ---------------------------------------------------------------------------------------------------------------

type MasterKey = string | Buffer | Uint8Array;

/** AAD of the token of one login: tied to the row id, so a token copied to another row does not decrypt. */
export const registryLoginTokenAad = (id: string) =>
  ({
    organizationId: "platform",
    siteId: null,
    secretKey: `HP_REGISTRY_LOGIN_TOKEN:${id}`,
  }) as const;

/** A repository failure the service maps to a public error: `code` is the public code, `reason` the stable detail. */
export class RegistryLoginRepositoryError extends Error {
  readonly code: ErrorCode;
  readonly reason: string;

  constructor(code: ErrorCode, reason: string) {
    super(reason);
    this.name = "RegistryLoginRepositoryError";
    this.code = code;
    this.reason = reason;
  }
}

/** A login as every view sees it: no token, no ciphertext. */
export interface RegistryLoginRecord {
  readonly id: string;
  readonly host: string;
  readonly username: string;
  readonly createdByUserId: string | null;
  readonly updatedByUserId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What one pull or one lookup of an image of `host` sends to the executor. */
export interface RegistryLoginCredentials {
  readonly host: string;
  readonly username: string;
  readonly token: string;
}

const newId = () => `rlg_${randomUUID().replace(/-/g, "")}`;

const recordColumns = {
  id: registryLogins.id,
  host: registryLogins.registryHost,
  username: registryLogins.username,
  createdByUserId: registryLogins.createdByUserId,
  updatedByUserId: registryLogins.updatedByUserId,
  createdAt: registryLogins.createdAt,
  updatedAt: registryLogins.updatedAt,
} as const;

function violatedConstraint(err: unknown): string | null {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
    if (e.code === "23505") {
      if (typeof e.constraint === "string") return e.constraint;
      const named = typeof e.message === "string" ? /constraint "([^"]+)"/.exec(e.message) : null;
      return named?.[1] ?? "";
    }
    current = e.cause;
  }
  return null;
}

/** Every login, by host. Never a token. */
export async function listRegistryLogins(db: DatabaseExecutor): Promise<RegistryLoginRecord[]> {
  return db.select(recordColumns).from(registryLogins).orderBy(asc(registryLogins.registryHost), asc(registryLogins.id));
}

export async function getRegistryLogin(db: DatabaseExecutor, id: string): Promise<RegistryLoginRecord | null> {
  const [row] = await db.select(recordColumns).from(registryLogins).where(eq(registryLogins.id, id));
  return row ?? null;
}

/** `host` must be exactly the normalized public host of a registry (appStackRegistryLoginHostProblem); a second login for
 *  a host is ALREADY_EXISTS (`registry_host_taken`). Runs on the caller's executor, so an audit row can share its transaction. */
export async function createRegistryLogin(
  tx: DatabaseExecutor,
  masterKey: MasterKey,
  input: { host: string; username: string; token: string; actorId: string | null },
): Promise<RegistryLoginRecord> {
  if (appStackRegistryLoginHostProblem(input.host) !== null) {
    throw new RegistryLoginRepositoryError("VALIDATION_ERROR", "registry_host_invalid");
  }
  const id = newId();
  const envelope = encryptSecretAesGcm({ plaintext: input.token, masterKey, ...registryLoginTokenAad(id) });
  try {
    const [row] = await tx
      .insert(registryLogins)
      .values({
        id,
        registryHost: input.host,
        username: input.username,
        tokenCiphertextBase64: envelope.ciphertextBase64,
        tokenIvBase64: envelope.ivBase64,
        tokenAuthTagBase64: envelope.authTagBase64,
        tokenKeyVersion: envelope.keyVersion,
        createdByUserId: input.actorId,
        updatedByUserId: input.actorId,
      })
      .returning(recordColumns);
    return row!;
  } catch (err) {
    if (violatedConstraint(err) === "uq_registry_logins_host") {
      throw new RegistryLoginRepositoryError("ALREADY_EXISTS", "registry_host_taken");
    }
    throw err;
  }
}

/** Replaces the username and the token of a login; its id and host never change. null when there is no such login. */
export async function replaceRegistryLogin(
  tx: DatabaseExecutor,
  masterKey: MasterKey,
  id: string,
  input: { username: string; token: string; actorId: string | null },
): Promise<RegistryLoginRecord | null> {
  const envelope = encryptSecretAesGcm({ plaintext: input.token, masterKey, ...registryLoginTokenAad(id) });
  const [row] = await tx
    .update(registryLogins)
    .set({
      username: input.username,
      tokenCiphertextBase64: envelope.ciphertextBase64,
      tokenIvBase64: envelope.ivBase64,
      tokenAuthTagBase64: envelope.authTagBase64,
      tokenKeyVersion: envelope.keyVersion,
      updatedByUserId: input.actorId,
      updatedAt: new Date(),
    })
    .where(eq(registryLogins.id, id))
    .returning(recordColumns);
  return row ?? null;
}

/** Deletes a login and answers what it was; null when there is no such login. */
export async function deleteRegistryLogin(tx: DatabaseExecutor, id: string): Promise<RegistryLoginRecord | null> {
  const [row] = await tx.delete(registryLogins).where(eq(registryLogins.id, id)).returning(recordColumns);
  return row ?? null;
}

/**
 * The login of a registry host with its decrypted token, for the one request that pulls or looks up an image of that
 * host. The only reader of the token: its caller puts it in the signed request to the executor and nowhere else.
 */
export async function findRegistryLoginForHost(
  db: DatabaseExecutor,
  masterKey: MasterKey,
  host: string,
): Promise<RegistryLoginCredentials | null> {
  const [row] = await db.select().from(registryLogins).where(eq(registryLogins.registryHost, host));
  if (!row) return null;
  const token = decryptSecretAesGcm({
    ...registryLoginTokenAad(row.id),
    ciphertextBase64: row.tokenCiphertextBase64,
    ivBase64: row.tokenIvBase64,
    authTagBase64: row.tokenAuthTagBase64,
    masterKey,
  });
  return { host: row.registryHost, username: row.username, token };
}

/** The login for an image name, by the host the name points at (`docker.io` for a Hub name); null when there is none. */
export function findRegistryLoginForImage(db: DatabaseExecutor, masterKey: MasterKey, image: string): Promise<RegistryLoginCredentials | null> {
  return findRegistryLoginForHost(db, masterKey, appStackImageRegistryHost(image));
}

/**
 * Per registry host, the number of published template versions (the default version of an enabled, not archived
 * template) that name an image of it; a version counts once for a host whatever the number of its images. Hosts no
 * published version names are absent.
 */
export async function publishedTemplateVersionsByRegistryHost(db: DatabaseExecutor): Promise<Map<string, number>> {
  const rows = await db
    .select({ compiledSchema: appTemplateVersions.compiledSchema })
    .from(appTemplates)
    .innerJoin(
      appTemplateVersions,
      and(eq(appTemplateVersions.id, appTemplates.defaultVersionId), eq(appTemplateVersions.templateId, appTemplates.id)),
    )
    .where(and(eq(appTemplates.enabled, true), isNull(appTemplates.archivedAt)));
  const counts = new Map<string, number>();
  for (const { compiledSchema } of rows) {
    const services = (compiledSchema as { services?: unknown }).services;
    if (!Array.isArray(services)) continue;
    const hosts = new Set<string>();
    for (const service of services) {
      const name = (service as { image?: { name?: unknown } } | null)?.image?.name;
      if (typeof name === "string" && name.length > 0) hosts.add(appStackImageRegistryHost(name));
    }
    for (const host of hosts) counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  return counts;
}
