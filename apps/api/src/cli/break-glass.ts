import { readFile, rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { redactSensitiveString } from "@hosting-panel/contracts";
import { isInvokedDirectly } from "@hosting-panel/contracts/invoked-directly";
import {
  appendAuditEvent,
  createDatabaseClient,
  eq,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { OidcService, type IssuedJwtResult } from "../auth/oidc.service.js";
import { panelDumpFile } from "../backups/panel-backup-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { unlockOperationBreakGlass } from "../runtime/operation-unlock-settle.js";

export const MAX_BREAK_GLASS_TOKEN_TTL_SECONDS = 300;
export const DEFAULT_BREAKGLASS_KEY_FILE = "/etc/hosting-panel/breakglass-jwt.key";

export function parseBreakglassSigningKey(
  raw: string | Buffer | Uint8Array,
): Uint8Array {
  let bytes: Buffer;
  if (Buffer.isBuffer(raw)) {
    bytes = Buffer.from(raw);
  } else if (raw instanceof Uint8Array) {
    bytes = Buffer.from(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[0-9a-fA-F]{64,}$/.test(trimmed) && trimmed.length % 2 === 0) {
      bytes = Buffer.from(trimmed, "hex");
    } else {
      bytes = Buffer.from(trimmed, "utf8");
    }
  } else {
    throw new Error("Break-glass signing key must be a non-empty string or byte buffer.");
  }

  if (bytes.byteLength < 32) {
    throw new Error(
      "Break-glass JWT signing key must be at least 32 bytes (HP_BREAKGLASS_KEY or HP_BREAKGLASS_KEY_FILE).",
    );
  }

  return new Uint8Array(bytes);
}

export async function resolveRequiredBreakglassSigningKey(): Promise<Uint8Array> {
  const inlineKey = process.env["HP_BREAKGLASS_KEY"]?.trim();
  if (inlineKey && inlineKey.length > 0) {
    return parseBreakglassSigningKey(inlineKey);
  }

  const keyFile =
    process.env["HP_BREAKGLASS_KEY_FILE"]?.trim() || DEFAULT_BREAKGLASS_KEY_FILE;
  const content = await readFile(keyFile, "utf8");
  return parseBreakglassSigningKey(content);
}

export interface RunBreakGlassUnlockInput {
  readonly dbClient: DatabaseClient;
  readonly operationId: string;
  readonly reason: string;
  readonly actorId?: string | null;
  /** Where the panel copy leaves its dump (HP_PANEL_DUMP_DIR); absent or relative removes nothing. */
  readonly panelDumpDir?: string | null;
  /** Where a failure to remove the dump is told; it never carries the path. */
  readonly warn?: (message: string) => void;
}

export interface IssueBreakGlassEmergencyTokenInput {
  readonly dbClient: DatabaseClient;
  readonly oidcService: OidcService;
  readonly reason: string;
  readonly ttlSeconds?: number;
  readonly userId?: string;
  readonly email?: string;
}

export interface BreakGlassEmergencyTokenResult {
  readonly token: IssuedJwtResult;
  readonly auditEventId: string;
  readonly userId: string;
  readonly ttlSeconds: number;
}

/**
 * Unlocks an operation: it is closed and its resource is settled with the closing of its kind, in one transaction
 * (issue #201). A panel copy leaves a dump file behind, which no transaction can undo: it is removed after the unlock
 * committed, as the worker removes it after its own closing. That removal is best effort (a failure is told without
 * the path, and the sweep at the next start of the API removes the file anyway).
 */
export async function runBreakGlassUnlock(input: RunBreakGlassUnlockInput) {
  const result = await unlockOperationBreakGlass(input.dbClient.db, {
    operationId: input.operationId,
    reason: input.reason,
    actorId: input.actorId ?? null,
  });
  if (result.operation.kind === "panel.backups.create") {
    const dir = input.panelDumpDir === undefined ? process.env["HP_PANEL_DUMP_DIR"]?.trim() : input.panelDumpDir?.trim();
    if (dir && isAbsolute(dir)) {
      try {
        await rm(panelDumpFile(dir, result.operation.id), { force: true });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        const warn = input.warn ?? ((message: string) => void process.stderr.write(`${message}\n`));
        warn(
          `The unlock was written, but the dump file of the panel copy could not be removed${typeof code === "string" ? ` (${code})` : ""}. The next start of the API removes it.`,
        );
      }
    }
  }
  return result;
}

/** What the unlock prints: the closed operation, the sentence its page shows, and the audit row. */
export function describeBreakGlassUnlock(result: Awaited<ReturnType<typeof runBreakGlassUnlock>>) {
  return {
    operationId: result.operation.id,
    status: result.operation.status,
    errorCode: result.operation.errorCode,
    errorMessage: result.operation.errorMessage,
    auditEventId: result.auditEvent.id,
  };
}

export async function issueBreakGlassEmergencyToken(
  input: IssueBreakGlassEmergencyTokenInput,
): Promise<BreakGlassEmergencyTokenResult> {
  const trimmedReason = input.reason?.trim() ?? "";
  if (trimmedReason.length === 0) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      "Break-glass emergency token issuance requires a mandatory non-empty reason.",
    );
  }

  const requestedTtl = input.ttlSeconds ?? MAX_BREAK_GLASS_TOKEN_TTL_SECONDS;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      "Break-glass emergency token ttlSeconds must be a positive number.",
    );
  }

  const clampedTtlSeconds = Math.max(
    1,
    Math.min(MAX_BREAK_GLASS_TOKEN_TTL_SECONDS, Math.floor(requestedTtl)),
  );

  const targetUserId = input.userId?.trim();
  const targetEmail = input.email?.trim().toLowerCase();
  if (!targetUserId && !targetEmail) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      "Break-glass emergency token issuance requires an explicit --user-id or --email.",
    );
  }
  const [user] = await input.dbClient.db
    .select()
    .from(users)
    .where(targetUserId ? eq(users.id, targetUserId) : eq(users.email, targetEmail!))
    .limit(1);

  if (!user) {
    throw new ControlPlaneError(
      "NOT_FOUND",
      `Break-glass principal '${targetUserId ?? targetEmail}' not found.`,
    );
  }

  const sanitizedReason = redactSensitiveString(trimmedReason);

  if (user.userStatus !== "active") {
    await appendAuditEvent(input.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: null,
      action: "breakglass.token.denied",
      targetType: "user",
      targetId: user.id,
      details: {
        userId: user.id,
        email: user.email,
        userStatus: user.userStatus,
        reason: sanitizedReason,
      },
    });
    throw new ControlPlaneError(
      "PERMISSION_DENIED",
      `Break-glass principal '${user.id}' is not active.`,
    );
  }

  if (user.platformRole !== "infrastructure_admin") {
    await appendAuditEvent(input.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: null,
      action: "breakglass.token.denied",
      targetType: "user",
      targetId: user.id,
      details: {
        userId: user.id,
        email: user.email,
        reason: sanitizedReason,
      },
    });
    throw new ControlPlaneError(
      "PERMISSION_DENIED",
      `Break-glass emergency tokens may only be issued for active infrastructure_admin principals ('${user.id}' denied).`,
    );
  }

  const token = await input.oidcService.issueBreakGlassToken({
    subject: user.id,
    email: user.email,
    displayName: user.name,
    expiresInSeconds: clampedTtlSeconds,
  });

  const auditEvent = await appendAuditEvent(input.dbClient.db, {
    actorId: null,
    actorType: "system",
    organizationId: null,
    action: "breakglass.token.issued",
    targetType: "jwt",
    targetId: token.jti,
    details: {
      userId: user.id,
      email: user.email,
      ttlSeconds: clampedTtlSeconds,
      expiresAt: token.expiresAt,
      reason: sanitizedReason,
    },
  });

  return {
    token,
    auditEventId: auditEvent!.id,
    userId: user.id,
    ttlSeconds: clampedTtlSeconds,
  };
}

function parseCliFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

async function runCli(argv: readonly string[]): Promise<void> {
  const command = argv[0];
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL environment variable is required for break-glass CLI.");
  }

  const dbClient = createDatabaseClient({
    mode: "postgres",
    connectionString: databaseUrl.trim(),
  });

  try {
    if (command === "unlock") {
      const operationId = parseCliFlag(argv, "--operation-id") ?? "";
      const reason = parseCliFlag(argv, "--reason") ?? "";
      const result = await runBreakGlassUnlock({
        dbClient,
        operationId,
        reason,
      });
      process.stdout.write(`${JSON.stringify(describeBreakGlassUnlock(result))}\n`);
      return;
    }

    if (command === "emergency-token") {
      const reason = parseCliFlag(argv, "--reason") ?? "";
      const rawTtl = parseCliFlag(argv, "--ttl");
      const userId = parseCliFlag(argv, "--user-id");
      const email = parseCliFlag(argv, "--email");
      const ttlSeconds = rawTtl !== undefined ? Number.parseInt(rawTtl, 10) : undefined;

      const breakglassSigningKey = await resolveRequiredBreakglassSigningKey();
      const oidcService = new OidcService({
        oidcIssuer: process.env["OIDC_ISSUER"] ?? "https://auth.hcp.local",
        oidcAudience: process.env["OIDC_AUDIENCE"] ?? "hosting-panel-api",
        enableDevOidc: false,
        runtimeBackend: "disabled",
        secretsMasterKey: Buffer.alloc(32, 0),
        breakglassSigningKey,
        jwtSigningKeyPem: null,
        autoProcessOutbox: false,
      }, dbClient);
      await oidcService.onModuleInit();

      const issued = await issueBreakGlassEmergencyToken({
        dbClient,
        oidcService,
        reason,
        ttlSeconds,
        userId,
        email,
      });

      process.stdout.write(
        `${JSON.stringify({
          accessToken: issued.token.accessToken,
          jti: issued.token.jti,
          expiresIn: issued.ttlSeconds,
          expiresAt: issued.token.expiresAt,
          auditEventId: issued.auditEventId,
        })}\n`,
      );
      return;
    }

    throw new Error(
      "Usage: break-glass <unlock --operation-id <id> --reason <text> | emergency-token --reason <text> (--user-id <id> | --email <email>) [--ttl 300]>",
    );
  } finally {
    await dbClient.close();
  }
}

if (isInvokedDirectly(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${redactSensitiveString(msg)}\n`);
    process.exitCode = 1;
  });
}
