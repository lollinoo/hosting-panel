import { CloudBackupTargetSchema, type CloudApp, type CloudBackupTarget } from "@hosting-panel/contracts";
import {
  backupTargets, decryptSecretAesGcm, encryptSecretAesGcm, eq, resolveDispatchTarget as resolveStoredTarget, sql,
  type DatabaseExecutor, type EncryptedSecretEnvelope,
} from "@hosting-panel/database";
import { cloudError, renew, type Connection } from "./cloud-oauth.js";

export function seal(masterKey: Buffer, key: string, value: unknown, org?: string | null) {
  return encryptSecretAesGcm({
    masterKey, organizationId: org ?? "platform", secretKey: "HP_CLOUD:" + key, plaintext: JSON.stringify(value),
  });
}

export function unseal<T>(masterKey: Buffer, key: string, envelope: EncryptedSecretEnvelope, org?: string | null): T {
  return JSON.parse(decryptSecretAesGcm({
    ...envelope, masterKey, organizationId: org ?? "platform", secretKey: "HP_CLOUD:" + key,
  })) as T;
}

export async function cloudApp(db: DatabaseExecutor, masterKey: Buffer, provider: string): Promise<CloudApp> {
  const result = await db.execute(sql`SELECT credentials FROM backup_cloud_apps WHERE provider = ${provider}`);
  const credentials = result.rows[0]?.credentials as EncryptedSecretEnvelope | undefined;
  if (!credentials) throw cloudError();
  return unseal(masterKey, "app:" + provider, credentials);
}

export async function readConnection(
  db: DatabaseExecutor, masterKey: Buffer, id: string, org?: string | null, lock = false,
) {
  const query = db.select().from(backupTargets).where(eq(backupTargets.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row?.cloudCredentials || (org !== undefined && row.organizationId !== org)) throw cloudError();
  // Only the owner reconnect flow may open a disconnected target's identity.
  if (row.archivedAt && (org === null || (org === undefined && row.organizationId !== null))) throw cloudError();
  return {
    organizationId: row.organizationId,
    connection: unseal<Connection>(masterKey, "target:" + id, row.cloudCredentials, row.organizationId),
  };
}

// A private endpoint exception is a live administrator decision, never a stored client flag.
export async function dispatchCloud(db: DatabaseExecutor, targetId: string, input: Connection): Promise<CloudBackupTarget> {
  const { remote, folder } = input;
  if (remote.provider === "webdav" || remote.provider === "sftp") {
    const url = remote.provider === "webdav" ? new URL(remote.url) : remote;
    const host = (url instanceof URL ? url.hostname : url.host).toLowerCase();
    const port = Number(url.port || 443);
    const approved = await db.execute(sql`SELECT 1 FROM backup_cloud_approvals
      WHERE provider = ${remote.provider} AND host = ${host} AND port = ${port}`);
    return CloudBackupTargetSchema.parse({
      kind: "cloud", targetId, folder, remote: { ...remote, approvedPrivate: approved.rows.length === 1 },
    });
  }
  return CloudBackupTargetSchema.parse({ kind: "cloud", targetId, folder, remote });
}

const due = (c: Connection) => c.grant && c.grant.expiresAt < Date.now() + 300_000;

export async function resolveDispatchTarget(db: DatabaseExecutor, masterKey: Buffer, id: string, copyOrganizationId?: string) {
  const target = await resolveStoredTarget(db, masterKey, id);
  if (target) return target;
  try {
    const stored = await readConnection(db, masterKey, id);
    if (stored.organizationId) {
      if (copyOrganizationId && copyOrganizationId !== stored.organizationId) return null;
      if (!copyOrganizationId && (await db.execute(sql`SELECT 1 FROM backup_archive_recipients
          WHERE target_id=${id} LIMIT 1`)).rows.length) return null;
    }
    let { connection } = stored;
    if (due(connection)) {
      // Serialize token rotation across workers and recheck after waiting for another refresh.
      connection = await db.transaction(async (tx) => {
        const current = await readConnection(tx, masterKey, id, undefined, true);
        if (!due(current.connection)) return current.connection;
        const app = await cloudApp(tx, masterKey, current.connection.remote.provider);
        const next = await renew(app, current.connection);
        await tx.update(backupTargets).set({
          cloudCredentials: seal(masterKey, "target:" + id, next, current.organizationId),
        }).where(eq(backupTargets.id, id));
        return next;
      });
    }
    return await dispatchCloud(db, id, connection);
  } catch {
    return null;
  }
}
