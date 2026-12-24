import { archiveSource, queueArchiveImport } from "../backups/archive-import.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { createHash, randomBytes } from "node:crypto";
import { Body, Controller, Get, Inject, Optional, Post, Req } from "@nestjs/common";
import {
  ArchiveSettingsSchema, CloudAppSchema, CloudApprovalSchema, CloudCallbackSchema, CloudConnectSchema, isBackupAvailable, type CloudConnect,
} from "@hosting-panel/contracts";
import {
  appendAuditEvent, backupTargets, eq, sql, type DatabaseClient, type EncryptedSecretEnvelope,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService, type AuthenticatedRequestContext } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { isBackupOwner } from "../backups/backup-owner.js";
import { cloudApp, dispatchCloud, readConnection, seal, unseal } from "../backups/cloud-connections.js";
import { authorize, cloudError, digest, pinDriveFolder, redeem, type Connection } from "../backups/cloud-oauth.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { MailRelayService } from "../mail/mail-relay.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig,
} from "../tokens.js";

interface Pending {
  input: CloudConnect;
  verifier: string;
  redirectUri: string;
  clientId: string;
  folder: string;
  sharedDriveId?: string;
}

function location({ remote, folder, grant }: Connection) {
  const account = [remote.provider, folder, grant?.identity, grant?.clientId];
  switch (remote.provider) {
    case "drive": return [...account, remote.rootFolderId, remote.sharedDriveId];
    case "onedrive": return [...account, remote.driveId, remote.driveType];
    case "dropbox": return account;
    case "webdav": return [...account, remote.url, remote.user];
    case "sftp": return [...account, remote.host, remote.port, remote.user, remote.hostKey];
  }
}

@Controller("v1/cloud-backups")
export class CloudBackupsController {
  constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(DATABASE_CLIENT_TOKEN) private readonly client: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(MailRelayService) private readonly mail: MailRelayService,
    @Optional() @Inject(NodeRouterService) private readonly router?: NodeRouterService,
  ) {}

  private async redirect() {
    const base = await this.mail.panelUrl();
    return base?.startsWith("https://") ? new URL("/api/cloud-backups/callback", base).href : null;
  }

  @Get("apps")
  async apps(@Req() req: FastifyRequest) {
    await this.authz.authenticateRequest(req);
    const result = await this.client.db.execute(sql`SELECT provider FROM backup_cloud_apps ORDER BY provider`);
    return { data: { providers: result.rows.map((r) => r.provider), redirectUri: await this.redirect() } };
  }

  @Post("apps")
  async register(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, null, "backup_targets");
    const app = CloudAppSchema.parse(raw);
    const payload = seal(this.config.secretsMasterKey, "app:" + app.provider, app);
    await this.client.db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO backup_cloud_apps VALUES (${app.provider}, ${JSON.stringify(payload)}::jsonb)
        ON CONFLICT (provider) DO NOTHING`);
      await tx.execute(sql`SELECT 1 FROM backup_cloud_apps WHERE provider=${app.provider} FOR UPDATE`);
      const previous = await cloudApp(tx, this.config.secretsMasterKey, app.provider);
      if (previous.clientId !== app.clientId) {
        const used = await tx.execute(sql`SELECT 1 FROM backup_targets
          WHERE kind='cloud' AND config_json->>'provider'=${app.provider} LIMIT 1`);
        if (used.rows.length) throw cloudError();
      }
      await tx.execute(sql`UPDATE backup_cloud_apps SET credentials=${JSON.stringify(payload)}::jsonb WHERE provider=${app.provider}`);
      await appendAuditEvent(tx, { actorId: auth.user.id, action: "backup.cloud.register",
        targetType: "backup_cloud_app", targetId: app.provider });
    });
    return { data: { saved: true } };
  }

  @Post("approvals")
  async approve(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, null, "backup_targets");
    const { provider, host, port, approved } = CloudApprovalSchema.parse(raw);
    await this.client.db.transaction(async (tx) => {
      await tx.execute(approved
        ? sql`INSERT INTO backup_cloud_approvals VALUES (${provider}, ${host.toLowerCase()}, ${port}) ON CONFLICT DO NOTHING`
        : sql`DELETE FROM backup_cloud_approvals WHERE provider=${provider} AND host=${host.toLowerCase()} AND port=${port}`);
      await appendAuditEvent(tx, { actorId: auth.user.id, action: "backup.cloud.approval",
        targetType: "backup_cloud_endpoint", targetId: provider, details: { approved, port } });
    });
    return { data: { saved: true } };
  }

  private async check(req: FastifyRequest, auth: AuthenticatedRequestContext, organizationId?: string) {
    if (!organizationId) {
      await this.authz.requirePlatformPermission(auth, req, "platform.users.manage", "backup_targets", null);
    } else {
      await this.authz.requireOrgPermission(auth, req, {
        organizationId, permission: "organization.members.manage", targetType: "backup_targets", refuseSupportVisit: true,
      });
      if (!isBackupOwner(auth, organizationId)) throw new ControlPlaneError("PERMISSION_DENIED", "Owner required.");
    }
    if (!isBackupAvailable(this.config.runtimeBackend)) throw new ControlPlaneError("NOT_SUPPORTED", "Backups unavailable.");
  }

  @Get("archives")
  async templates(@Req() req: FastifyRequest) {
    await requireServerAdmin(this.authz, req, null, "app_template");
    const result = await this.client.db.execute(sql`SELECT t.id, t.name, a.template_id IS NOT NULL AS enabled
      FROM app_templates t LEFT JOIN backup_archive_templates a ON a.template_id=t.id
      WHERE t.archived_at IS NULL ORDER BY t.name`);
    return { data: result.rows };
  }

  @Post("archives")
  async archives(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    const input = ArchiveSettingsSchema.parse(raw);
    const db = this.client.db;
    if (input.action === "template") {
      const { templateId, enabled } = input;
      await this.authz.requirePlatformPermission(auth, req, "platform.users.manage", "app_template", templateId);
      if (auth.impersonation) throw cloudError();
      await db.transaction(async (tx) => {
        await tx.execute(enabled
          ? sql`INSERT INTO backup_archive_templates VALUES (${templateId}) ON CONFLICT DO NOTHING`
          : sql`DELETE FROM backup_archive_templates WHERE template_id=${templateId}`);
        await appendAuditEvent(tx, { actorId: auth.user.id, action: "backup.archive.template",
          targetType: "app_template", targetId: templateId, details: { enabled } });
      });
      return { data: { enabled } };
    }
    const { organizationId, targetId } = input;
    await this.check(req, auth, organizationId);
    const session = digest(auth.claims.jti);
    const key = this.config.secretsMasterKey;
    if (input.action === "upload" || input.action === "import") {
      const { resourceId } = input;
      const stack = input.filename.endsWith(".tar");
      await this.authz.requireOrgPermission(auth, req, {
        organizationId, permission: stack ? "app.control" : "site.backups.manage",
        targetType: stack ? "app_stack" : "site", targetId: resourceId,
        resource: { id: resourceId, organizationId }, refuseSupportVisit: true,
      });
      if (!isBackupAvailable(this.config.runtimeBackend)) throw cloudError();
      await readConnection(db, key, targetId, organizationId);
      if (input.action === "import") {
        return db.transaction((tx) => queueArchiveImport(tx, input, { auth, req }));
      }
      const { digest: expected, uploadId } = await archiveSource(db, input, { auth, req });
      const node = stack ? await this.router?.getExecutorForAppStack(resourceId)
        : await this.router?.getExecutorForSite(resourceId);
      const { dataBase64, offset, last } = input;
      const result = await (node?.executor ?? this.executor).backups({
        action: "archiveUpload", uploadId, digest: expected, dataBase64, offset, last,
      });
      if (result.verified && last) {
        await db.execute(sql`DELETE FROM backup_archive_uploads WHERE expires_at<=now()`);
        await db.execute(sql`INSERT INTO backup_archive_uploads VALUES (${uploadId}, now()+interval '30 minutes')
          ON CONFLICT (upload_id) DO UPDATE SET expires_at=excluded.expires_at`);
      }
      return { data: result };
    }
    if (input.action === "challenge") {
      await readConnection(db, key, targetId, organizationId);
      const { challenge, digest: answer } = await this.executor.backups({ action: "ageChallenge", recipient: input.recipient });
      await db.execute(sql`INSERT INTO backup_archive_challenges VALUES
        (${targetId}, ${auth.user.id}, ${session}, ${input.recipient}, ${answer}, now()+interval '10 minutes')
        ON CONFLICT (target_id) DO UPDATE SET actor_id=excluded.actor_id, session_hash=excluded.session_hash,
          recipient=excluded.recipient, answer_digest=excluded.answer_digest, expires_at=excluded.expires_at`);
      return { data: { challenge } };
    }
    return db.transaction(async (tx) => {
      await readConnection(tx, key, targetId, organizationId, true);
      const answer = createHash("sha256").update(input.answer).digest("hex");
      const result = await tx.execute(sql`DELETE FROM backup_archive_challenges
        WHERE target_id=${targetId} AND actor_id=${auth.user.id} AND session_hash=${session}
          AND answer_digest=${answer} AND expires_at > now() RETURNING recipient`);
      const recipient = result.rows[0]?.recipient;
      if (typeof recipient !== "string") throw cloudError();
      // Existing managed snapshots must remain restorable. Rotation only affects future jobs.
      const saved = await tx.execute(sql`INSERT INTO backup_archive_recipients
        SELECT ${targetId}, coalesce(max(version),0)+1, ${recipient}
        FROM backup_archive_recipients WHERE target_id=${targetId}
        HAVING max(version) IS NOT NULL OR (
          NOT EXISTS (SELECT 1 FROM site_backup_copies WHERE target_id=${targetId})
          AND NOT EXISTS (SELECT 1 FROM app_stack_backup_copies WHERE target_id=${targetId}))
        RETURNING version`);
      const version = saved.rows[0]?.version;
      if (typeof version !== "number") throw cloudError();
      await appendAuditEvent(tx, { actorId: auth.user.id, organizationId, action: "backup.archive.verify",
        targetType: "backup_target", targetId, details: { version } });
      return { data: { version } };
    });
  }

  @Post("connect")
  async connect(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    const input = CloudConnectSchema.parse(raw);
    const { organizationId, targetId, provider } = input;
    await this.check(req, auth, organizationId);
    const key = this.config.secretsMasterKey;
    const previous = targetId ? (await readConnection(this.client.db, key, targetId, organizationId ?? null)).connection : null;
    const folder = input.folder ?? previous?.folder ?? "";
    if (previous && (previous.remote.provider !== provider || previous.folder !== folder)) throw cloudError();
    if (input.provider === "sftp" || input.provider === "webdav") {
      const { user, password } = input;
      const remote = input.provider === "webdav"
        ? { provider: input.provider, user, password, url: input.url }
        : { provider: input.provider, user, password, host: input.host, port: input.port, hostKey: input.hostKey };
      return this.save(auth.user.id, input, { remote, folder });
    }
    const redirectUri = await this.redirect();
    if (!redirectUri) throw cloudError();
    const app = await cloudApp(this.client.db, key, provider);
    const { authorizationUrl, state, verifier } = authorize(app, redirectUri);
    const sharedDriveId = input.provider === "drive" ? input.sharedDriveId ??
      (previous?.remote.provider === "drive" ? previous.remote.sharedDriveId : undefined) : undefined;
    const pending: Pending = { input, verifier, redirectUri, clientId: app.clientId, folder, sharedDriveId };
    const envelope = seal(key, "state:" + digest(state), pending);
    await this.client.db.execute(sql`DELETE FROM backup_cloud_authorizations WHERE expires_at <= now()`);
    await this.client.db.execute(sql`INSERT INTO backup_cloud_authorizations VALUES
      (${digest(state)}, ${auth.user.id}, ${digest(auth.claims.jti)}, ${JSON.stringify(envelope)}::jsonb, now()+interval '10 minutes')`);
    return { data: { authorizationUrl } };
  }

  @Post("callback")
  async callback(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await this.authz.authenticateRequest(req);
    const { code, state } = CloudCallbackSchema.parse(raw);
    const result = await this.client.db.execute(sql`DELETE FROM backup_cloud_authorizations
      WHERE state_hash=${digest(state)} AND actor_id=${auth.user.id} AND session_hash=${digest(auth.claims.jti)}
      AND expires_at > now() RETURNING payload`);
    const payload = result.rows[0]?.payload as EncryptedSecretEnvelope | undefined;
    if (!payload) throw cloudError();
    const key = this.config.secretsMasterKey;
    const pending = unseal<Pending>(key, "state:" + digest(state), payload);
    const { input, verifier, redirectUri, folder, sharedDriveId } = pending;
    await this.check(req, auth, input.organizationId);
    const app = await cloudApp(this.client.db, key, input.provider);
    if (app.clientId !== pending.clientId || redirectUri !== await this.redirect()) throw cloudError();
    return this.save(auth.user.id, input, await redeem(app, code, verifier, redirectUri, folder, sharedDriveId));
  }

  private async save(actorId: string, input: CloudConnect, connection: Connection) {
    const id = input.targetId ?? "bkt_" + randomBytes(16).toString("hex");
    const organizationId = input.organizationId ?? null;
    const key = this.config.secretsMasterKey;
    if (input.targetId) {
      const old = await readConnection(this.client.db, key, id, organizationId);
      if (connection.remote.provider === "drive" && old.connection.remote.provider === "drive") {
        connection.remote.rootFolderId = old.connection.remote.rootFolderId;
      }
      if (JSON.stringify(location(old.connection)) !== JSON.stringify(location(connection))) throw cloudError();
    }
    if (input.targetId && connection.remote.provider === "drive") await pinDriveFolder(connection.remote, id, true);
    const target = await dispatchCloud(this.client.db, id, connection);
    const probe = await this.executor.backups({ action: "test", target }).catch(() => null);
    if (probe?.outcome !== "ok") throw cloudError();
    if (!input.targetId && connection.remote.provider === "drive") await pinDriveFolder(connection.remote, id, false);
    const values = {
      cloudCredentials: seal(key, "target:" + id, connection, organizationId), updatedByUserId: actorId,
      lastTestAvailableBytes: probe.availableBytes ?? null, lastTestTotalBytes: probe.totalBytes ?? null,
      lastTestAt: new Date(), lastTestOutcome: "ok" as const, lastTestProblem: null, updatedAt: new Date(),
    };
    await this.client.db.transaction(async (tx) => {
      if (connection.grant) {
        await tx.execute(sql`SELECT 1 FROM backup_cloud_apps WHERE provider=${input.provider} FOR SHARE`);
        if ((await cloudApp(tx, key, input.provider)).clientId !== connection.grant.clientId) throw cloudError();
      }
      if (input.targetId) {
        const existing = await readConnection(tx, key, id, organizationId, true);
        if (JSON.stringify(location(existing.connection)) !== JSON.stringify(location(connection))) throw cloudError();
        await tx.update(backupTargets).set(organizationId ? { ...values, archivedAt: null, enabled: true } : values).where(eq(backupTargets.id, id));
      } else {
        await tx.insert(backupTargets).values({ ...values, id, kind: "cloud", organizationId, name: input.name,
          configJson: { provider: input.provider }, createdByUserId: actorId });
      }
      await appendAuditEvent(tx, { actorId, organizationId, action: input.targetId ? "backup.cloud.reconnect" : "backup.cloud.connect",
        targetType: "backup_target", targetId: id, details: { provider: input.provider } });
    });
    return { data: { targetId: id, organizationId } };
  }
}
