import {
  AppStackFilesIpcRequestSchema,
  APP_STACK_FILES_RESULT_SCHEMAS,
  LEGACY_SITE_TYPE,
  SITE_FILE_CHUNK_BYTES,
  SITE_FILE_ERROR_REASONS,
  SITE_FILE_REASON_CODES,
  SITE_FILES_MAX_FILE_BYTES,
  type SiteFileErrorReason,
} from "@hosting-panel/contracts";
import type { AppStackFilesRequest, AppStackFilesResult } from "@hosting-panel/executor-contracts";
import type { z } from "zod";
import {
  APP_STACK_FILES_ROOT,
  AppStackFilesOwnerResultSchema,
  buildAppStackFilesProgramArgv,
  type AppStackFilesOwnerResult,
} from "./app-stack-files-program.js";
import { APP_STACK_LABELS, appStackVolumeName, isOwnAppStackResource } from "./app-stacks/names.js";
import { runDockerExec, type DockerExecResult, type DockerExecTarget } from "./docker-exec.js";
import { decodeSiteFilesHelperReply } from "./site-files-helper.js";
import { resolveExecutorSiteType } from "./site-types/index.js";
import { ExecutorCodedError, assertSafeIdentifier } from "./traefik-config.js";

/**
 * The helper of the files of an application's volume (ADR-0045). It is the site files helper's container with one
 * difference that matters: its only mount is one volume of one application, at /files. The program goes in the exec
 * argv and the request on stdin. It never carries `io.hostingpanel.stack_id`: it is not a component, and the guards that
 * look for components (start, restart, backups) must not find it. Its own label says which application it serves.
 */
export const APP_STACK_FILES_ROLE = "app_files";
export const APP_STACK_FILES_OF_LABEL = "io.hostingpanel.app_files_of";

const MANAGED_LABEL = "io.hostingpanel.managed";
const ROLE_LABEL = "io.hostingpanel.role";

const DEFAULT_IDLE_MS = 120_000;
const MAX_IDLE_SWEEP_INTERVAL_MS = 30_000;
const MAX_EXEC_OUTPUT_BYTES = 1_048_576;
const OWNER_TIMEOUT_MS = 15_000;
const SWEEP_TIMEOUT_MS = 30_000;
const DEFAULT_OP_TIMEOUT_MS = 45_000;
const DELETE_OP_TIMEOUT_MS = 90_000;
/** The owner of the top folder is read as nobody: no capability, and no right on a folder of someone else's. */
const OWNER_PROBE_USER = "65534:65534";

const PHP_FLAGS: readonly string[] = ["-d", "memory_limit=256M", "-d", "display_errors=stderr", "-d", "max_execution_time=0"];
// timeout(1) returns 124 on default signal timeout and 137 (128 + SIGKILL) with -s KILL.
const TIMEOUT_KILL_EXIT_CODES: ReadonlySet<number> = new Set([124, 137]);

const VALID_REASONS: ReadonlySet<string> = new Set(SITE_FILE_ERROR_REASONS);
function isReason(value: unknown): value is SiteFileErrorReason {
  return typeof value === "string" && VALID_REASONS.has(value);
}

export const appStackFilesHelperName = (stackId: string, volumeKey: string): string =>
  assertSafeIdentifier(`hp_appfiles_${stackIdOf(stackId)}_${volumeKeyOf(volumeKey)}`, "containerName");

// The volume name is derived with the same checks as the one the application's own create uses.
const stackIdOf = (stackId: string): string => {
  appStackVolumeName(stackId, "x");
  return stackId;
};
const volumeKeyOf = (volumeKey: string): string => {
  appStackVolumeName("a", volumeKey);
  return volumeKey;
};

const TMP_TMPFS = "rw,noexec,nosuid,nodev,size=16m";
/** Small: a folder of the image that nothing reads or writes (the program works in /files and /tmp only). */
const IMAGE_FOLDER_TMPFS = "rw,noexec,nosuid,nodev,size=4m";
const IMAGE_FOLDER_PATTERN = /^\/[A-Za-z0-9._/-]{1,254}$/;

/**
 * The folders an image declares as a VOLUME, from the `Config.Volumes` of its inspect (the one the adapter already makes
 * before it creates a helper). Nothing declared is none; a form this code does not know is an error, not a guess.
 */
function declaredImageFolders(volumes: unknown): string[] {
  if (volumes === undefined || volumes === null) return [];
  if (typeof volumes !== "object" || Array.isArray(volumes)) {
    throw new ExecutorCodedError("Application files helper image declares its folders in a form that cannot be read", "DOCKER_ENGINE_UNAVAILABLE");
  }
  return Object.keys(volumes);
}

/**
 * A small memory-only mount at each folder the helper's image declares as a VOLUME. The Engine gives a hidden, writable,
 * unmarked volume to every such folder that no mount sits at, and it would outlive the helper and break "one mount". The
 * WordPress image the helper is made from declares /var/www/html, and the helper has no mount there. The Engine counts a
 * tmpfs as a mount, so it adds none. /files has its bind and /tmp its own tmpfs; a folder inside /files is refused: a mount
 * there would make a folder in the customer's volume.
 */
function imageFolderMounts(folders: readonly string[]): Record<string, string> {
  const mounts: Record<string, string> = {};
  for (const declared of folders) {
    // An image's declared folders come cleaned (`/a/b`, no `.`, `..` or empty step): anything else is refused, not repaired.
    const folder = typeof declared === "string" ? declared.replace(/(?<=.)\/+$/, "") : "";
    if (!IMAGE_FOLDER_PATTERN.test(folder) || folder.split("/").slice(1).some((step) => step === "" || step === "." || step === "..")) {
      throw new ExecutorCodedError("Application files helper image declares a folder with an unusual name", "HOST_POLICY_DENIED");
    }
    if (folder === APP_STACK_FILES_ROOT || folder === "/tmp") continue;
    if (folder.startsWith(`${APP_STACK_FILES_ROOT}/`)) {
      throw new ExecutorCodedError("Application files helper image declares a folder inside the volume", "HOST_POLICY_DENIED");
    }
    mounts[folder] = IMAGE_FOLDER_TMPFS;
  }
  return mounts;
}

/** The one bind of the helper. `nocopy`: Docker never copies an image's folder (and its owner) into an empty volume. */
function filesBinds(stackId: string, volumeKey: string): string[] {
  return [`${appStackVolumeName(stackId, volumeKey)}:${APP_STACK_FILES_ROOT}:rw,nocopy`];
}

export function buildAppStackFilesHelperPayload(input: {
  image: string;
  stackId: string;
  volumeKey: string;
  /** The folders the image declares as a VOLUME (`declaredImageFolders`): each gets a tmpfs, so no hidden volume. */
  imageFolders?: readonly string[];
}): Record<string, unknown> {
  const rawInput = input as Record<string, unknown>;
  if (rawInput.extraBinds !== undefined || rawInput.binds !== undefined) {
    throw new ExecutorCodedError("Extra binds are forbidden on application files helper containers", "HOST_POLICY_DENIED");
  }
  if (typeof input.image !== "string" || input.image.trim().length === 0 || /[\s\0]/.test(input.image)) {
    throw new ExecutorCodedError("Invalid application files helper container image", "HOST_POLICY_DENIED");
  }
  const imageFolders = imageFolderMounts(input.imageFolders ?? []);
  const binds = filesBinds(input.stackId, input.volumeKey);
  if (binds.length !== 1 || binds.some((b) => b.includes("docker.sock"))) {
    throw new ExecutorCodedError("Application files helper binds failed allowlist check", "HOST_POLICY_DENIED");
  }
  return {
    Image: input.image,
    Entrypoint: ["sleep", "infinity"],
    Cmd: [],
    // No User: every exec names the owner of the volume's top folder. /tmp is the tmpfs, so no folder of the volume
    // (whose mode may keep the owner out) is needed to start a process.
    WorkingDir: "/tmp",
    Env: [],
    NetworkDisabled: true,
    StopSignal: "SIGKILL",
    Labels: {
      [MANAGED_LABEL]: "true",
      [ROLE_LABEL]: APP_STACK_FILES_ROLE,
      [APP_STACK_FILES_OF_LABEL]: input.stackId,
    },
    HostConfig: {
      NetworkMode: "none",
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: { "/tmp": TMP_TMPFS, ...imageFolders },
      PidsLimit: 64,
      Memory: 536_870_912,
      MemorySwap: 536_870_912,
      NanoCpus: 1_000_000_000,
      RestartPolicy: { Name: "no" },
      Binds: binds,
    },
  };
}

/** The contract's request, with the limits the contract cannot say: a chunk's real size and a move into itself. */
export function parseAppStackFilesRequest(req: unknown): AppStackFilesRequest {
  const parsed = AppStackFilesIpcRequestSchema.safeParse(req);
  if (!parsed.success) {
    const firstMessage = parsed.error.issues[0]?.message;
    if (isReason(firstMessage)) throw new ExecutorCodedError(firstMessage, SITE_FILE_REASON_CODES[firstMessage]);
    throw new ExecutorCodedError(firstMessage ?? "Invalid application files request", "VALIDATION_ERROR");
  }
  const data = parsed.data;
  if (data.op === "write") {
    const decodedLength = Buffer.from(data.dataBase64, "base64").length;
    if (decodedLength > SITE_FILE_CHUNK_BYTES || data.offset + decodedLength > SITE_FILES_MAX_FILE_BYTES) {
      throw new ExecutorCodedError("too_large", SITE_FILE_REASON_CODES.too_large);
    }
  } else if (data.op === "move" && (data.from === data.to || data.to.startsWith(`${data.from}/`))) {
    throw new ExecutorCodedError("invalid_path", SITE_FILE_REASON_CODES.invalid_path);
  }
  return data;
}

interface HelperState {
  active: number;
  lastUsed: number;
  containerId: string | null;
  owner: AppStackFilesOwnerResult | null;
  sweepPending: boolean;
}

interface ContainerInspectJson {
  readonly Id?: unknown;
  readonly State?: { readonly Running?: unknown; readonly Dead?: unknown };
  readonly Config?: { readonly Labels?: Readonly<Record<string, string>> };
  readonly HostConfig?: { readonly Binds?: unknown };
}
interface VolumeInspectJson {
  readonly Labels?: Readonly<Record<string, string>> | null;
}
interface ContainerSummaryJson {
  readonly Id?: unknown;
}

function parseDockerPayload<T>(body: Buffer, what: string): T {
  try {
    return JSON.parse(body.toString("utf8")) as T;
  } catch {
    throw new ExecutorCodedError(`Docker Engine returned invalid JSON for ${what}`, "DOCKER_ENGINE_UNAVAILABLE");
  }
}

function logHelperFailure(exitCode: number | null, truncated: boolean): void {
  console.warn(
    JSON.stringify({
      component: "hp-docker-executor",
      event: "app_stack_files_helper_failed",
      exitCode,
      truncated,
      timestamp: new Date().toISOString(),
    }),
  );
}

/** A pull that failed, told by the image only: the cause of the failure can hold a path or a credential. */
function logPullFailure(image: string): void {
  console.warn(
    JSON.stringify({
      component: "hp-docker-executor",
      event: "app_stack_files_image_pull_failed",
      image,
      timestamp: new Date().toISOString(),
    }),
  );
}

type ExecFn = typeof runDockerExec;
const stateKey = (stackId: string, volumeKey: string): string => `${stackId}\u0000${volumeKey}`;

export class AppStackFilesHelpers {
  private readonly target: DockerExecTarget;
  private readonly exec: ExecFn;
  private readonly ensureImage: (image: string) => Promise<void>;
  private readonly pullMissingImages: boolean;
  private readonly idleMs: number;
  private readonly opTimeoutMs?: number;
  private readonly states = new Map<string, HelperState>();
  private readonly ensureInFlight = new Map<string, Promise<string>>();
  /** The pulls running in the background, one per image: an opening that finds the image missing starts none twice. */
  private readonly pulls = new Map<string, Promise<void>>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  public constructor(deps: {
    target: DockerExecTarget;
    /**
     * Gets an image the way a site create does: from the local store, else pulled (with the same time limit). It is
     * called in the background, for an image the Engine does not have: no request waits for it (#363).
     */
    ensureImage: (image: string) => Promise<void>;
    /** False when the executor pulls no image: a missing helper image is then refused, not waited for (default true). */
    pullMissingImages?: boolean;
    exec?: ExecFn;
    idleMs?: number;
    opTimeoutMs?: number;
  }) {
    this.target = deps.target;
    this.exec = deps.exec ?? runDockerExec;
    this.ensureImage = deps.ensureImage;
    this.pullMissingImages = deps.pullMissingImages ?? true;
    this.idleMs = Math.max(1, deps.idleMs ?? DEFAULT_IDLE_MS);
    this.opTimeoutMs = deps.opTimeoutMs;
  }

  public async run<R extends AppStackFilesRequest>(req: R): Promise<AppStackFilesResult<R["op"]>> {
    const parsed = parseAppStackFilesRequest(req) as R;
    const { stackId, organizationId, volumeKey } = parsed;
    const key = stateKey(stackId, volumeKey);
    const state = this.getOrCreateState(key);
    state.active += 1;
    state.lastUsed = Date.now();

    // The program is told neither the application, nor the customer, nor the volume: it works in /files.
    const { stackId: _s, organizationId: _o, volumeKey: _v, ...programPayload } = parsed;
    const stdin = Buffer.from(`${JSON.stringify(programPayload)}\n`, "utf8");
    const timeoutMs = this.opTimeoutMs ?? (parsed.op === "delete" ? DELETE_OP_TIMEOUT_MS : DEFAULT_OP_TIMEOUT_MS);

    try {
      const attempt = async (ref: string): Promise<DockerExecResult> =>
        this.execProgram(ref, await this.ownerOf(key, ref), stdin, timeoutMs);
      let containerRef = await this.ensure(key, stackId, organizationId, volumeKey);
      let execResult: DockerExecResult;
      try {
        execResult = await attempt(containerRef);
      } catch (err) {
        if (!(err instanceof ExecutorCodedError) || err.code !== "NOT_FOUND") throw err;
        // The helper went away between the check and the exec: make it again, once.
        this.clearStateContainer(key, containerRef);
        containerRef = await this.ensure(key, stackId, organizationId, volumeKey);
        execResult = await attempt(containerRef);
      }
      return this.readAnswer(parsed.op, execResult, state, key, containerRef) as AppStackFilesResult<R["op"]>;
    } finally {
      state.active -= 1;
      state.lastUsed = Date.now();
      if (state.active === 0 && state.containerId === null) this.states.delete(key);
      this.syncIdleTimer();
    }
  }

  /** Removes the helpers of one application, whatever their state. The caller has made sure no operation is running. */
  public async removeForStack(stackId: string): Promise<void> {
    await this.removeByLabels([`${ROLE_LABEL}=${APP_STACK_FILES_ROLE}`, `${APP_STACK_FILES_OF_LABEL}=${stackId}`]);
    for (const [key, state] of this.states.entries()) {
      if (!key.startsWith(`${stackId}\u0000`)) continue;
      state.containerId = null;
      state.owner = null;
      if (state.active === 0) this.states.delete(key);
    }
    this.syncIdleTimer();
  }

  /** At the executor's start: no helper of a former process outlives it. */
  public async removeAll(): Promise<void> {
    await this.removeByLabels([`${ROLE_LABEL}=${APP_STACK_FILES_ROLE}`]);
    for (const [key, state] of this.states.entries()) {
      state.containerId = null;
      state.owner = null;
      if (state.active === 0) this.states.delete(key);
    }
    this.syncIdleTimer();
  }

  public stop(): void {
    this.stopped = true;
    this.stopIdleTimer();
  }

  private async removeByLabels(labels: string[]): Promise<void> {
    const filters = JSON.stringify({ label: labels });
    const res = await this.dockerRequest("GET", `/containers/json?all=true&filters=${encodeURIComponent(filters)}`);
    if (res.statusCode !== 200) {
      throw new ExecutorCodedError(
        `Failed to list application files helpers (HTTP ${String(res.statusCode)})`,
        "DOCKER_ENGINE_UNAVAILABLE",
      );
    }
    const containers = parseDockerPayload<ContainerSummaryJson[]>(res.body, "helper list");
    for (const container of containers) {
      if (typeof container.Id === "string" && container.Id.length > 0) await this.forceRemoveContainer(container.Id);
    }
  }

  private readAnswer(
    op: AppStackFilesRequest["op"],
    execResult: DockerExecResult,
    state: HelperState,
    key: string,
    containerRef: string,
  ): unknown {
    if (execResult.exitCode !== null && TIMEOUT_KILL_EXIT_CODES.has(execResult.exitCode)) {
      throw new ExecutorCodedError("Application files operation timed out", "OPERATION_INTERRUPTED");
    }
    if (execResult.exitCode === null) {
      if (execResult.exitUnknown && !execResult.truncated) {
        const decoded = decodeSiteFilesHelperReply(APP_STACK_FILES_RESULT_SCHEMAS[op] as z.ZodTypeAny, execResult.stdout);
        if (decoded.kind === "result") return decoded.result;
        if (decoded.kind === "refusal") throw decoded.error;
      }
      if (state.active === 1) void this.forceRemoveTracked(key, containerRef).catch(() => undefined);
      throw new ExecutorCodedError("Application files operation timed out", "OPERATION_INTERRUPTED");
    }
    if (execResult.exitCode !== 0 || execResult.truncated) {
      logHelperFailure(execResult.exitCode, execResult.truncated);
      throw new ExecutorCodedError("Application files helper failed", "INTERNAL_ERROR");
    }
    const decoded = decodeSiteFilesHelperReply(APP_STACK_FILES_RESULT_SCHEMAS[op] as z.ZodTypeAny, execResult.stdout);
    if (decoded.kind === "result") return decoded.result;
    if (decoded.kind === "refusal") throw decoded.error;
    logHelperFailure(execResult.exitCode, execResult.truncated);
    throw new ExecutorCodedError(decoded.message, "INTERNAL_ERROR");
  }

  /** The uid:gid of the volume's top folder, asked once of each helper by an `owner` op run as nobody. */
  private async ownerOf(key: string, containerRef: string): Promise<AppStackFilesOwnerResult> {
    const state = this.getOrCreateState(key);
    if (state.owner !== null && state.containerId === containerRef) return state.owner;
    const stdin = Buffer.from('{"op":"owner"}\n', "utf8");
    const result = await this.execProgram(containerRef, OWNER_PROBE_USER, stdin, OWNER_TIMEOUT_MS);
    if (result.exitCode !== 0 || result.truncated) {
      logHelperFailure(result.exitCode, result.truncated);
      throw new ExecutorCodedError("Application files helper failed", "INTERNAL_ERROR");
    }
    const decoded = decodeSiteFilesHelperReply(AppStackFilesOwnerResultSchema, result.stdout);
    // A refusal is no reason to say "not found" of a file: the program could not read its own root.
    if (decoded.kind !== "result") throw new ExecutorCodedError("Application files helper returned no owner", "INTERNAL_ERROR");
    const owner = decoded.result as AppStackFilesOwnerResult;
    state.owner = owner;
    if (state.sweepPending) {
      // As for a site: once, when the helper is new, remove the upload parts an interrupted upload left behind.
      state.sweepPending = false;
      void this.execProgram(containerRef, owner, Buffer.from('{"op":"sweep"}\n', "utf8"), SWEEP_TIMEOUT_MS).catch(() => undefined);
    }
    return owner;
  }

  private getOrCreateState(key: string): HelperState {
    let state = this.states.get(key);
    if (!state) {
      state = { active: 0, lastUsed: Date.now(), containerId: null, owner: null, sweepPending: false };
      this.states.set(key, state);
    }
    return state;
  }

  private clearStateContainer(key: string, expectedId: string): void {
    const state = this.states.get(key);
    if (state && state.containerId === expectedId) {
      state.containerId = null;
      state.owner = null;
    }
  }

  private syncIdleTimer(): void {
    if (this.stopped || this.states.size === 0) {
      this.stopIdleTimer();
      return;
    }
    if (this.idleTimer !== null) return;
    const intervalMs = Math.max(1, Math.min(MAX_IDLE_SWEEP_INTERVAL_MS, this.idleMs));
    this.idleTimer = setInterval(() => {
      void this.sweepIdleHelpers();
    }, intervalMs);
    this.idleTimer.unref();
  }

  private stopIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private isIdleCandidate(key: string, state: HelperState | undefined, now: number, expectedId?: string): state is HelperState & { containerId: string } {
    if (!state || state.containerId === null) return false;
    if (expectedId !== undefined && state.containerId !== expectedId) return false;
    return state.active === 0 && !this.ensureInFlight.has(key) && now - state.lastUsed >= this.idleMs;
  }

  private async sweepIdleHelpers(): Promise<void> {
    const now = Date.now();
    const candidates: Array<{ key: string; containerRef: string }> = [];
    for (const [key, state] of this.states.entries()) {
      if (this.isIdleCandidate(key, state, now)) candidates.push({ key, containerRef: state.containerId });
    }
    for (const candidate of candidates) {
      if (!this.isIdleCandidate(candidate.key, this.states.get(candidate.key), Date.now(), candidate.containerRef)) continue;
      await this.forceRemoveTracked(candidate.key, candidate.containerRef).catch(() => undefined);
    }
    this.syncIdleTimer();
  }

  /**
   * Starts the pull of an image that is not on the server, unless one of that image runs. Nothing waits for it: an
   * opening that comes during the pull finds the image missing again and starts nothing, and the first one after it
   * finds the image. A pull that fails is logged by the image and forgotten, so the next opening tries again.
   */
  private pullInBackground(image: string): void {
    if (this.stopped || this.pulls.has(image)) return;
    const pull: Promise<void> = (async () => this.ensureImage(image))()
      .catch(() => logPullFailure(image))
      .finally(() => {
        if (this.pulls.get(image) === pull) this.pulls.delete(image);
      });
    this.pulls.set(image, pull);
  }

  private async forceRemoveTracked(key: string, containerRef: string): Promise<void> {
    const state = this.states.get(key);
    if (state && state.containerId === containerRef) {
      state.containerId = null;
      state.owner = null;
      if (state.active === 0) this.states.delete(key);
    }
    await this.forceRemoveContainer(containerRef);
  }

  private ensure(key: string, stackId: string, organizationId: string, volumeKey: string): Promise<string> {
    const existing = this.ensureInFlight.get(key);
    if (existing) return existing;
    const pending = this.ensureOnce(key, stackId, organizationId, volumeKey).finally(() => {
      if (this.ensureInFlight.get(key) === pending) this.ensureInFlight.delete(key);
    });
    this.ensureInFlight.set(key, pending);
    return pending;
  }

  private async ensureOnce(key: string, stackId: string, organizationId: string, volumeKey: string): Promise<string> {
    const helperName = appStackFilesHelperName(stackId, volumeKey);
    const volumeName = appStackVolumeName(stackId, volumeKey);

    // The volume must exist and be this application's, this customer's and this key's: never let a bind create one.
    const volRes = await this.dockerRequest("GET", `/volumes/${encodeURIComponent(volumeName)}`);
    if (volRes.statusCode === 404) throw new ExecutorCodedError("not_found", SITE_FILE_REASON_CODES.not_found);
    if (volRes.statusCode !== 200) {
      throw new ExecutorCodedError(`Failed to inspect application volume (HTTP ${String(volRes.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
    }
    const vol = parseDockerPayload<VolumeInspectJson>(volRes.body, "volume inspect");
    const labels = vol.Labels ?? undefined;
    if (!isOwnAppStackResource(labels, stackId, organizationId) || labels?.[APP_STACK_LABELS.volumeKey] !== volumeKey) {
      throw new ExecutorCodedError("not_found", SITE_FILE_REASON_CODES.not_found);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const inspectRes = await this.dockerRequest("GET", `/containers/${encodeURIComponent(helperName)}/json`);
      if (inspectRes.statusCode === 200) {
        const inspect = parseDockerPayload<ContainerInspectJson>(inspectRes.body, "helper inspect");
        const id = typeof inspect.Id === "string" ? inspect.Id : "";
        const own = inspect.Config?.Labels;
        const reusable =
          id.length > 0 &&
          inspect.State?.Running === true &&
          inspect.State?.Dead !== true &&
          own?.[ROLE_LABEL] === APP_STACK_FILES_ROLE &&
          own[APP_STACK_FILES_OF_LABEL] === stackId &&
          // Docker answers the binds in the order they were sent, and a helper has exactly the one.
          JSON.stringify(inspect.HostConfig?.Binds) === JSON.stringify(filesBinds(stackId, volumeKey));
        if (reusable) {
          const state = this.getOrCreateState(key);
          if (state.containerId !== id) state.owner = null;
          state.containerId = id;
          return id;
        }
        await this.forceRemoveContainer(id.length > 0 ? id : helperName);
        this.clearState(key);
      } else if (inspectRes.statusCode !== 404) {
        throw new ExecutorCodedError(`Failed to inspect application files helper (HTTP ${String(inspectRes.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
      }

      // The image of a site's files helper. One inspect says whether it is on the server and what folders it declares.
      const image = resolveExecutorSiteType(LEGACY_SITE_TYPE).files.helperImage(undefined);
      const imgRes = await this.dockerRequest("GET", `/images/${encodeURIComponent(image)}/json`);
      if (imgRes.statusCode === 404 && this.pullMissingImages) {
        // Not on the server: the first opening must not wait for a pull of minutes (the caller gives up at 60 s and the
        // operation would end ambiguous). The pull goes on in the background, and this opening is told to come back.
        this.pullInBackground(image);
        throw new ExecutorCodedError("not_ready", SITE_FILE_REASON_CODES.not_ready);
      }
      if (imgRes.statusCode !== 200) {
        throw new ExecutorCodedError("Application files helper image is unavailable", "DOCKER_ENGINE_UNAVAILABLE");
      }

      const inspected = parseDockerPayload<{ readonly Config?: { readonly Volumes?: unknown } | null } | null>(imgRes.body, "helper image inspect");
      const imageFolders = declaredImageFolders(inspected?.Config?.Volumes);
      const payload = buildAppStackFilesHelperPayload({ image, stackId, volumeKey, imageFolders });
      const createRes = await this.dockerRequest("POST", `/containers/create?name=${encodeURIComponent(helperName)}`, payload);
      if (createRes.statusCode === 409 && attempt === 0) continue;
      if (createRes.statusCode !== 201) {
        throw new ExecutorCodedError(`Failed to create application files helper (HTTP ${String(createRes.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
      }
      const created = parseDockerPayload<{ readonly Id?: unknown }>(createRes.body, "helper create");
      if (typeof created.Id !== "string" || created.Id.length === 0) {
        throw new ExecutorCodedError("Docker Engine returned missing helper container id", "DOCKER_ENGINE_UNAVAILABLE");
      }
      const containerId = created.Id;
      const startRes = await this.dockerRequest("POST", `/containers/${encodeURIComponent(containerId)}/start`);
      if (startRes.statusCode !== 204 && startRes.statusCode !== 304) {
        await this.forceRemoveContainer(containerId).catch(() => undefined);
        throw new ExecutorCodedError(`Failed to start application files helper (HTTP ${String(startRes.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
      }
      const state = this.getOrCreateState(key);
      state.containerId = containerId;
      state.owner = null;
      state.sweepPending = true;
      return containerId;
    }
    throw new ExecutorCodedError("Failed to create application files helper after name conflict", "DOCKER_ENGINE_UNAVAILABLE");
  }

  private clearState(key: string): void {
    const state = this.states.get(key);
    if (state) {
      state.containerId = null;
      state.owner = null;
    }
  }

  private execProgram(containerRef: string, user: string | AppStackFilesOwnerResult, stdin: Buffer, timeoutMs: number): Promise<DockerExecResult> {
    const timeoutSeconds = Math.max(1, Math.floor(timeoutMs / 1000) - 2);
    const asUser = typeof user === "string" ? user : `${String(user.uid)}:${String(user.gid)}`;
    return this.exec(
      this.target,
      {
        container: containerRef,
        cmd: ["timeout", "-s", "KILL", String(timeoutSeconds), ...buildAppStackFilesProgramArgv(PHP_FLAGS)],
        user: asUser,
        workingDir: "/tmp",
        env: [],
      },
      { stdin, timeoutMs, maxOutputBytes: MAX_EXEC_OUTPUT_BYTES },
    );
  }

  private async dockerRequest(method: string, endpointPath: string, jsonBody?: unknown): Promise<{ readonly statusCode: number; readonly body: Buffer }> {
    try {
      return await this.target.request(method, endpointPath, jsonBody);
    } catch (err) {
      if (err instanceof ExecutorCodedError) throw err;
      throw new ExecutorCodedError("Docker Engine request failed", "DOCKER_ENGINE_UNAVAILABLE");
    }
  }

  private async forceRemoveContainer(containerRef: string): Promise<void> {
    const res = await this.dockerRequest("DELETE", `/containers/${encodeURIComponent(containerRef)}?force=true&v=true`);
    if (res.statusCode !== 204 && res.statusCode !== 404) {
      throw new ExecutorCodedError(`Failed to remove application files helper (HTTP ${String(res.statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");
    }
  }
}
