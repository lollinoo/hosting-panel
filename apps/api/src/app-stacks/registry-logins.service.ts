import { Inject, Injectable } from "@nestjs/common";
import {
  REGISTRY_LOGIN_ID_PATTERN,
  appStackImageLookupProblem,
  appStackImageRegistryHost,
  type RegistryLoginCreateInput,
  type RegistryLoginDto,
  type RegistryLoginRemovedDto,
  type RegistryLoginReplaceInput,
  type RegistryLoginTestInput,
  type RegistryLoginTestResultDto,
  type RegistryLoginsDto,
} from "@hosting-panel/contracts";
import {
  RegistryLoginRepositoryError,
  createRegistryLogin,
  deleteRegistryLogin,
  findRegistryLoginForImage,
  getRegistryLogin,
  listRegistryLogins,
  publishedTemplateVersionsByRegistryHost,
  replaceRegistryLogin,
  findRegistryLoginForHost,
  type DatabaseClient,
  type DatabaseExecutor,
  type RegistryLoginCredentials,
  type RegistryLoginRecord,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { isRegistryRefusal, registryLookupFailed, requireLookupExecutor } from "./registry-lookup.js";

/** Audit rows hold the id and the host (and whether a test found the image): never the username or the token. */
export interface RegistryLoginAuditEvent {
  readonly action: string;
  readonly targetType: "registry_login";
  readonly targetId: string;
  readonly details: Record<string, unknown>;
}

export interface RegistryLoginActor {
  readonly userId: string;
  readonly audit: (tx: DatabaseExecutor, event: RegistryLoginAuditEvent) => Promise<void>;
}

const TARGET_TYPE = "registry_login" as const;
const IMAGE_PROBLEM_TEXT = {
  invalid: "The image must be a registry image name, with a tag if it needs one, and without a digest.",
  registry_not_public: "The registry of the image is not a public registry name.",
  host_mismatch: "The image is not on the registry of this login.",
} as const;

const TEST_LOOKUP_FAILED = "The server could not look up the image right now. Try again in a few minutes.";

const iso = (date: Date): string => date.toISOString();

function toDto(record: RegistryLoginRecord, counts: ReadonlyMap<string, number>): RegistryLoginDto {
  return {
    id: record.id,
    host: record.host,
    username: record.username,
    tokenSet: true,
    publishedTemplateVersions: counts.get(record.host) ?? 0,
    updatedAt: iso(record.updatedAt),
  };
}

/** Repository errors become public errors; the text is fixed and repeats nothing the administrator sent. */
function mapRegistryLoginError(err: unknown): unknown {
  if (!(err instanceof RegistryLoginRepositoryError)) return err;
  if (err.code === "ALREADY_EXISTS") {
    const message = "A login for this registry already exists. Replace it instead.";
    return appRefusal("ALREADY_EXISTS", message, { field: "host", message, reason: err.reason });
  }
  const message = "The host is not the name of a public registry.";
  return appRefusal("VALIDATION_ERROR", message, { field: "host", message, reason: err.reason });
}

/**
 * Registry logins (ADR-0036 §8.12). The administrator keeps one login per registry host; a deploy or a Compose import looks
 * the login up by the host of an image name alone. The token is write-only: it goes in encrypted, and the only way out is
 * `loginForImage`, whose answer goes into the signed request to the executor and nowhere else. Every write is audited in its
 * own transaction with the id and the host, never the username or the token.
 */
@Injectable()
export class RegistryLoginsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
  ) {}

  public async list(): Promise<RegistryLoginsDto> {
    const db = this.dbClient.db;
    const [records, counts] = await Promise.all([listRegistryLogins(db), publishedTemplateVersionsByRegistryHost(db)]);
    return { logins: records.map((record) => toDto(record, counts)) };
  }

  public async add(input: RegistryLoginCreateInput, actor: RegistryLoginActor): Promise<RegistryLoginDto> {
    const record = await guardedApp(mapRegistryLoginError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const created = await createRegistryLogin(tx, this.config.secretsMasterKey, { ...input, actorId: actor.userId });
        await actor.audit(tx, { action: "admin.registry_login.create", targetType: TARGET_TYPE, targetId: created.id, details: { host: created.host } });
        return created;
      }),
    );
    return toDto(record, await publishedTemplateVersionsByRegistryHost(this.dbClient.db));
  }

  public async replace(id: string, input: RegistryLoginReplaceInput, actor: RegistryLoginActor): Promise<RegistryLoginDto> {
    if (!REGISTRY_LOGIN_ID_PATTERN.test(id)) throw appNotFound();
    const record = await guardedApp(mapRegistryLoginError, () =>
      this.dbClient.db.transaction(async (tx) => {
        const replaced = await replaceRegistryLogin(tx, this.config.secretsMasterKey, id, { ...input, actorId: actor.userId });
        if (replaced === null) return null;
        await actor.audit(tx, { action: "admin.registry_login.update", targetType: TARGET_TYPE, targetId: replaced.id, details: { host: replaced.host } });
        return replaced;
      }),
    );
    if (record === null) throw appNotFound();
    return toDto(record, await publishedTemplateVersionsByRegistryHost(this.dbClient.db));
  }

  /**
   * Removes the login, even when published templates still name its host: their next deploys fail with the closed pull
   * error. The answer carries how many published template versions that was, for the administrator's confirmation.
   */
  public async remove(id: string, actor: RegistryLoginActor): Promise<RegistryLoginRemovedDto> {
    if (!REGISTRY_LOGIN_ID_PATTERN.test(id)) throw appNotFound();
    const removed = await this.dbClient.db.transaction(async (tx) => {
      const gone = await deleteRegistryLogin(tx, id);
      if (gone === null) return null;
      await actor.audit(tx, { action: "admin.registry_login.remove", targetType: TARGET_TYPE, targetId: gone.id, details: { host: gone.host } });
      return gone;
    });
    if (removed === null) throw appNotFound();
    const counts = await publishedTemplateVersionsByRegistryHost(this.dbClient.db);
    return { id: removed.id, host: removed.host, publishedTemplateVersions: counts.get(removed.host) ?? 0 };
  }

  /**
   * A digest lookup of one image the administrator names, under this login: nothing is pulled. The image passes the rules of
   * a template image, and its host must be the login's. The registry saying no (a refused login and an unknown image look
   * alike) is `ok: false`; an executor that cannot answer is the closed error.
   */
  public async test(id: string, input: RegistryLoginTestInput, actor: RegistryLoginActor): Promise<RegistryLoginTestResultDto> {
    if (!REGISTRY_LOGIN_ID_PATTERN.test(id)) throw appNotFound();
    const record = await getRegistryLogin(this.dbClient.db, id);
    if (record === null) throw appNotFound();
    const problem = appStackImageLookupProblem(input.image) ?? (appStackImageRegistryHost(input.image) === record.host ? null : "host_mismatch");
    if (problem !== null) {
      const message = IMAGE_PROBLEM_TEXT[problem];
      throw appRefusal("VALIDATION_ERROR", message, { field: "image", message, reason: problem });
    }
    const executor = requireLookupExecutor(this.executor, this.config);
    let digest: string | null = null;
    try {
      // The token is read for this one request. A login that cannot be read is a failure to ask, like an executor that is down.
      const login = await findRegistryLoginForHost(this.dbClient.db, this.config.secretsMasterKey, record.host);
      if (login === null) throw appNotFound();
      digest = (await executor.resolveAppStackImage({ image: input.image, registryAuth: login })).digest;
    } catch (err) {
      if (err instanceof ControlPlaneError) throw err;
      if (!isRegistryRefusal(err)) throw registryLookupFailed(TEST_LOOKUP_FAILED);
    }
    await this.dbClient.db.transaction((tx) =>
      actor.audit(tx, { action: "admin.registry_login.test", targetType: TARGET_TYPE, targetId: record.id, details: { host: record.host, ok: digest !== null } }),
    );
    return { ok: digest !== null, digest };
  }

  /**
   * The login for the registry host of an image name, with its token, for the one deploy pull or Compose lookup of that
   * image; null when the installation holds none. Throws when the token cannot be read: the caller fails closed.
   */
  public loginForImage(image: string): Promise<RegistryLoginCredentials | null> {
    return findRegistryLoginForImage(this.dbClient.db, this.config.secretsMasterKey, image);
  }
}
