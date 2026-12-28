import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import { createInterface } from "node:readline";
import { redactSensitiveString } from "@hosting-panel/contracts";
import { isInvokedDirectly } from "@hosting-panel/contracts/invoked-directly";
import {
  appendAuditEvent,
  createDatabaseClient,
  encryptSecretAesGcm,
  ensurePresetRolesAndPermissions,
  ensureWordpressTemplate,
  eq,
  hosts,
  and,
  isNull,
  platformInstallations,
  userSessions,
  users,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { assertPasswordPolicy, generateTemporaryPassword, hashPassword } from "../auth/password.js";
import { buildOtpauthUri, generateTotpSecret } from "../auth/totp.js";
import { ControlPlaneError } from "../common/control-plane.error.js";

const normEmail = (email: string): string => email.trim().toLowerCase();

const audit = (db: DatabaseExecutor, action: string, targetType: string, targetId: string | null) =>
  appendAuditEvent(db, { actorId: null, actorType: "system", organizationId: null, action, targetType, targetId });

async function findUser(db: DatabaseExecutor, input: { email: string } | { userId: string }) {
  const match = "userId" in input ? eq(users.id, input.userId) : eq(users.email, normEmail(input.email));
  const [user] = await db.select().from(users).where(match).limit(1);
  if (!user) throw new ControlPlaneError("NOT_FOUND", "User not found.");
  return user;
}

function encryptTotp(secret: string, userId: string, key: Buffer) {
  const env = encryptSecretAesGcm({
    plaintext: secret,
    masterKey: key,
    organizationId: "platform",
    siteId: null,
    secretKey: `totp:${userId}`,
  });
  return {
    totpCiphertextBase64: env.ciphertextBase64,
    totpIvBase64: env.ivBase64,
    totpAuthTagBase64: env.authTagBase64,
    totpEnabledAt: new Date(),
    totpLastStep: null,
    totpFailedCount: 0,
  };
}

// None of these can be the server's public IPv6.
const NOT_A_PUBLIC_IPV6 = new BlockList();
NOT_A_PUBLIC_IPV6.addAddress("::", "ipv6");
NOT_A_PUBLIC_IPV6.addAddress("::1", "ipv6");
NOT_A_PUBLIC_IPV6.addSubnet("fe80::", 10, "ipv6");
NOT_A_PUBLIC_IPV6.addSubnet("::ffff:0:0", 96, "ipv6");

// The webhook check and the executor read these addresses back with Node and refuse what it does not parse.
function parseHostIpv4(value: string): string {
  if (isIP(value) !== 4) {
    throw new Error("Invalid --ipv4: give the server's public IPv4 as four numbers from 0 to 255, without leading zeros.");
  }
  return value;
}

function parseHostIpv6(value: string): string {
  // isIP accepts a zone (fe80::1%eth0), which no other host can reach.
  if (isIP(value) !== 6 || value.includes("%")) {
    throw new Error("Invalid --ipv6: give the server's public IPv6 without brackets, zone or prefix length, or none.");
  }
  if (NOT_A_PUBLIC_IPV6.check(value, "ipv6")) {
    throw new Error("Invalid --ipv6: a loopback, link-local, unspecified or IPv4-mapped address is not the server's public IPv6.");
  }
  // The WHATWG URL parser prints an IPv6 compressed and in lower case, so one address is stored one way.
  return new URL(`http://[${value}]/`).hostname.slice(1, -1);
}

/** The machine's own totals, as the host row records them. */
async function readHostCapacity(): Promise<{ totalCpuMilli: number; totalMemoryBytes: string; totalStorageBytes: string }> {
  const fs = await statfs("/");
  return {
    totalCpuMilli: os.cpus().length * 1000,
    totalMemoryBytes: String(os.totalmem()),
    totalStorageBytes: String(fs.blocks * fs.bsize),
  };
}

/**
 * `hostIpv4Kind`: "given" (typed by the administrator, the default) records the IPv4; "default" (what the installer
 * kept or detected) records it only when there is no host row yet.
 * `hostIpv6`: an address records it, null removes it, undefined leaves the recorded one as it is.
 * `recordedIpv4` is the IPv4 the host row holds afterwards.
 */
export async function setupInstallation(
  db: HostingPanelDatabase,
  input: {
    installationName: string;
    hostHostname: string;
    hostIpv4: string;
    hostIpv4Kind?: "given" | "default";
    hostIpv6?: string | null;
  },
): Promise<{ installationId: string; hostId: string; recordedIpv4: string }> {
  const inputIpv4 = parseHostIpv4(input.hostIpv4);
  const ipv6 = input.hostIpv6 === undefined || input.hostIpv6 === null ? input.hostIpv6 : parseHostIpv6(input.hostIpv6);
  await ensurePresetRolesAndPermissions(db);
  await ensureWordpressTemplate(db);
  const [inst, otherInstallation] = await db.select().from(platformInstallations).limit(2);
  if (otherInstallation) throw new Error("Cannot determine the panel installation: multiple installations found.");
  const [host, otherLocal] = inst
    ? await db.select().from(hosts).where(and(
        eq(hosts.platformInstallationId, inst.id),
        eq(hosts.transportMode, "local-uds"),
      )).limit(2)
    : [];
  if (otherLocal) throw new Error("Cannot determine the panel host: multiple local hosts found.");
  if (inst && host) {
    // Webhooks may not name the recorded IPv4: behind NAT a detected one is private, so it never replaces it.
    const ipv4 = input.hostIpv4Kind === "default" ? host.ipv4Address : inputIpv4;
    const ipv6Changed = ipv6 !== undefined && host.ipv6Address !== ipv6;
    // A rerun with a new --ipv4/--ipv6/--hostname (for example behind NAT) must reach the row sites read.
    if (
      host.ipv4Address !== ipv4 ||
      ipv6Changed ||
      host.hostname !== input.hostHostname ||
      host.name !== input.hostHostname
    ) {
      await db
        .update(hosts)
        .set({
          ipv4Address: ipv4,
          ...(ipv6 === undefined ? {} : { ipv6Address: ipv6 }),
          hostname: input.hostHostname,
          name: input.hostHostname,
        })
        .where(eq(hosts.id, host.id));
      await appendAuditEvent(db, {
        actorId: null,
        actorType: "system",
        organizationId: null,
        action: "host.address.change",
        targetType: "host",
        targetId: host.id,
        details: {
          from: host.ipv4Address,
          to: ipv4,
          ...(ipv6Changed ? { ipv6From: host.ipv6Address, ipv6To: ipv6 } : {}),
        },
      });
    }
    // A resized server: the row follows the machine, so new customers get its real size. A customer's own
    // maxima (resource_quotas) are never touched (ADR-0035 section 2.9).
    const capacity = await readHostCapacity();
    if (
      host.totalCpuMilli !== capacity.totalCpuMilli ||
      host.totalMemoryBytes !== capacity.totalMemoryBytes ||
      host.totalStorageBytes !== capacity.totalStorageBytes
    ) {
      await db.update(hosts).set(capacity).where(eq(hosts.id, host.id));
      await appendAuditEvent(db, {
        actorId: null,
        actorType: "system",
        organizationId: null,
        action: "host.capacity.change",
        targetType: "host",
        targetId: host.id,
        details: {
          from: {
            totalCpuMilli: host.totalCpuMilli,
            totalMemoryBytes: host.totalMemoryBytes,
            totalStorageBytes: host.totalStorageBytes,
          },
          to: capacity,
        },
      });
    }
    return { installationId: inst.id, hostId: host.id, recordedIpv4: ipv4 };
  }

  const capacity = await readHostCapacity();
  const installationId = inst?.id ?? `pin_${randomUUID()}`;
  const hostId = `hst_${randomUUID()}`;
  if (!inst) {
    await db.insert(platformInstallations).values({ id: installationId, name: input.installationName });
  }
  await db.insert(hosts).values({
    id: hostId,
    platformInstallationId: installationId,
    name: input.hostHostname,
    hostname: input.hostHostname,
    ipv4Address: inputIpv4,
    ipv6Address: ipv6 ?? null,
    hostingMode: "dedicated",
    ...capacity,
  });
  await audit(db, "accounts.setup", "platform_installation", installationId);
  return { installationId, hostId, recordedIpv4: inputIpv4 };
}

export async function createServerAdmin(
  db: HostingPanelDatabase,
  key: Buffer,
  input: { email: string; name: string; password: string },
): Promise<{ userId: string; totpSecretBase32: string; otpauthUri: string }> {
  // The account and its audit row stand or fall together.
  return db.transaction(async (tx) => {
    const created = await insertServerAdmin(tx, key, { ...input, mustChangePassword: false });
    await audit(tx, "accounts.admin.created", "user", created.userId);
    return created;
  });
}

const EMAIL_EXISTS = "A user with this email already exists.";

/** The unique index on users.email refused the insert: a request for the same address won the race (the driver's error is in `cause`). */
export function isEmailTaken(err: unknown): boolean {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === "23505" && e.constraint === "users_email_key") return true;
    current = e.cause;
  }
  return false;
}

/**
 * Inserts a server admin with TOTP enrolled. The caller passes its transaction and writes the audit row in it, so
 * the account and its row stand or fall together; `exists` is the sentence of the refusal for a used address.
 */
export async function insertServerAdmin(
  db: DatabaseExecutor,
  key: Buffer,
  input: { email: string; name: string; password: string; mustChangePassword: boolean },
  exists: string = EMAIL_EXISTS,
): Promise<{ userId: string; totpSecretBase32: string; otpauthUri: string }> {
  assertPasswordPolicy(input.password);
  const email = normEmail(input.email);
  const [dup] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (dup) throw new ControlPlaneError("VALIDATION_ERROR", exists);

  const userId = `usr_${randomUUID()}`;
  const secret = generateTotpSecret();
  try {
    await db.insert(users).values({
      id: userId,
      email,
      name: input.name,
      passwordHash: await hashPassword(input.password),
      platformRole: "infrastructure_admin",
      mustChangePassword: input.mustChangePassword,
      ...encryptTotp(secret, userId, key),
    });
  } catch (err) {
    // Both requests read before either inserted: the second gets the same refusal as a used address, not a 500.
    if (isEmailTaken(err)) throw new ControlPlaneError("VALIDATION_ERROR", exists);
    throw err;
  }
  return { userId, totpSecretBase32: secret, otpauthUri: buildOtpauthUri(secret, email, "Hosting Panel") };
}

const unlockFields = { lockedUntil: null, failedLoginCount: 0, totpFailedCount: 0 } as const;

/** Same effect as OidcService.revokeAllSessionsForUser (the CLI has no Nest app). */
async function revokeOpenSessions(db: DatabaseExecutor, userId: string): Promise<void> {
  await db
    .update(userSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
}

/**
 * One unit of work: on the database it opens a transaction, on the caller's transaction it is a savepoint of it, so a
 * caller that writes its own audit row in the same transaction has the change and both rows stand or fall together.
 */
function atomically<T>(db: DatabaseExecutor, work: (tx: DatabaseExecutor) => Promise<T>): Promise<T> {
  return (db as HostingPanelDatabase).transaction((tx) => work(tx));
}

/** The new hash, the end of every open session and the `accounts.*` row stand or fall together (the scrypt runs before any write). */
export async function resetUserPassword(
  db: DatabaseExecutor,
  input: { email: string } | { userId: string },
): Promise<{ temporaryPassword: string }> {
  const user = await findUser(db, input);
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  await atomically(db, async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash, mustChangePassword: true, ...unlockFields })
      .where(eq(users.id, user.id));
    await revokeOpenSessions(tx, user.id);
    await audit(tx, "accounts.password.reset", "user", user.id);
  });
  return { temporaryPassword };
}

/** A reset is for a lost or distrusted factor, so the sessions opened with it end with the change, and its `accounts.*` row is written in the same transaction. */
export async function resetUserTotp(
  db: DatabaseExecutor,
  key: Buffer,
  input: { email: string } | { userId: string },
): Promise<{ totpSecretBase32: string; otpauthUri: string } | null> {
  const user = await findUser(db, input);
  if (user.platformRole === "infrastructure_admin") {
    const secret = generateTotpSecret();
    await atomically(db, async (tx) => {
      await tx.update(users).set(encryptTotp(secret, user.id, key)).where(eq(users.id, user.id));
      await revokeOpenSessions(tx, user.id);
      await audit(tx, "accounts.totp.reset", "user", user.id);
    });
    return { totpSecretBase32: secret, otpauthUri: buildOtpauthUri(secret, user.email, "Hosting Panel") };
  }
  await atomically(db, async (tx) => {
    await tx
      .update(users)
      .set({
        totpCiphertextBase64: null,
        totpIvBase64: null,
        totpAuthTagBase64: null,
        totpEnabledAt: null,
        totpLastStep: null,
        totpFailedCount: 0,
      })
      .where(eq(users.id, user.id));
    await revokeOpenSessions(tx, user.id);
    await audit(tx, "accounts.totp.cleared", "user", user.id);
  });
  return null;
}

export async function unlockUser(db: DatabaseExecutor, input: { email: string }): Promise<void> {
  const user = await findUser(db, input);
  await atomically(db, async (tx) => {
    await tx.update(users).set(unlockFields).where(eq(users.id, user.id));
    await audit(tx, "accounts.unlock", "user", user.id);
  });
}

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 || i + 1 >= args.length ? undefined : args[i + 1];
}

function required(args: readonly string[], name: string): string {
  const v = flag(args, name);
  if (!v) throw new Error(`Missing required ${name}.`);
  return v;
}

async function promptHidden(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  // Mute echo while the password is typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  process.stderr.write(question);
  return new Promise((resolve) =>
    rl.question("", (answer) => {
      rl.close();
      process.stderr.write("\n");
      resolve(answer);
    }),
  );
}

function databaseClientFromEnv(): DatabaseClient {
  const databaseUrl = process.env["DATABASE_URL"]?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL environment variable is required for accounts CLI.");
  return createDatabaseClient({ mode: "postgres", connectionString: databaseUrl });
}

/** Closes `dbClient` when done. */
export async function runCli(argv: readonly string[], dbClient = databaseClientFromEnv()): Promise<void> {
  const command = argv[0];
  const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
  try {
    // Idempotent: `accounts setup` is the first thing run on a new server, before the API ever migrated.
    await dbClient.migrate();
    const db = dbClient.db;
    // Account helpers are also imported while the API registers its services.
    const key = async () => (await import("../create-app.js")).resolveSecretsMasterKey("linux-systemd");
    if (command === "setup") {
      // --ipv4 is typed by the administrator; --ipv4-default is what the installer kept or detected.
      const ipv4Default = argv.includes("--ipv4-default");
      if (ipv4Default && argv.includes("--ipv4")) throw new Error("Give --ipv4 or --ipv4-default, not both.");
      const ipv6 = argv.includes("--ipv6") ? required(argv, "--ipv6") : undefined;
      const { recordedIpv4, ...ids } = await setupInstallation(db, {
        installationName: required(argv, "--name"),
        hostHostname: required(argv, "--hostname"),
        hostIpv4: required(argv, ipv4Default ? "--ipv4-default" : "--ipv4"),
        hostIpv4Kind: ipv4Default ? "default" : "given",
        hostIpv6: ipv6 === "none" ? null : ipv6,
      });
      out(ids);
      // A line of its own: install.sh compares it with the IPv4 it uses, and warns when they differ.
      out({ recordedIpv4 });
    } else if (command === "create-admin") {
      const password = process.env["HP_NEW_PASSWORD"] ?? (await promptHidden("Password: "));
      out(
        await createServerAdmin(db, await key(), {
          email: required(argv, "--email"),
          name: required(argv, "--name"),
          password,
        }),
      );
    } else if (command === "reset-password") {
      out(await resetUserPassword(db, { email: required(argv, "--email") }));
    } else if (command === "reset-totp") {
      out(await resetUserTotp(db, await key(), { email: required(argv, "--email") }));
    } else if (command === "unlock") {
      await unlockUser(db, { email: required(argv, "--email") });
      out({ ok: true });
    } else {
      throw new Error(
        "Usage: accounts <setup --name N --hostname H --ipv4 IP|--ipv4-default IP [--ipv6 IP|none] | create-admin --email E --name N | reset-password --email E | reset-totp --email E | unlock --email E>",
      );
    }
  } finally {
    await dbClient.close();
  }
}

if (isInvokedDirectly(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${redactSensitiveString(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
