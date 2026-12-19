import { setTimeout as sleep } from "node:timers/promises";
import {
  APP_STACK_DIGEST_PATTERN,
  APP_STACK_HASH_PATTERN,
  APP_STACK_ID_PATTERN,
  APP_STACK_KEY_PATTERN,
  APP_STACK_LINKS_DISCONNECTED_MAX,
  APP_STACK_LOG_TAIL_MAX,
  APP_STACK_NETWORK_ROLES,
  appStackImageLookupProblem,
  appStackImageRegistryHost,
  appStackImageRegistryProblem,
  appStackLinkAlias,
  type AppImageAllowlistEntry,
  type AppStackComponentActionIpcResult,
  type AppStackComponentIpcRequest,
  type AppStackComponentObservation,
  type AppStackComponentsRemoveIpcRequest,
  type AppStackComponentsRemoveIpcResult,
  type AppStackCreateIpcRequest,
  type AppStackCreateIpcResult,
  type AppStackExecutorReason,
  type AppStackImageResolveIpcRequest,
  type AppStackImageResolveIpcResult,
  type AppStackLinksIpcRequest,
  type AppStackLinksIpcResult,
  type AppStackLogsIpcRequest,
  type AppStackNetworkRole,
  type AppStackPlanIpcRequest,
  type AppStackPrepareIpcResult,
  type AppStackPullIpcRequest,
  type AppStackPullIpcResult,
  type AppStackRefIpcRequest,
  type AppStackRegistryAuth,
  type AppStackRemoveIpcRequest,
  type AppStackHealthCommand,
  type AppStackRemoveIpcResult,
  type AppStackRoutesIpcRequest,
  type AppStackRoutesIpcResult,
  type AppStackStatusIpcResult,
  type AppStackStatusIpcRequest,
  type AppStackStopIpcRequest,
  type AppStackStopIpcResult,
  type AppStackWritableSizesIpcResult,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import { computeAppStackComponentHash } from "@hosting-panel/hosting-domain";
import type { AppStackFilesPort, AppStackFilesRequest, AppStackFilesResult, ServiceLogLine, StackExecutorPort } from "@hosting-panel/executor-contracts";
import { APP_STACK_REST_STATES, appStackBackupJobAwake } from "../app-stack-backup-jobs.js";
import type { AppStackFileOps } from "../app-stack-file-ops.js";
import { LOG_READ_MAX_BYTES } from "../docker-logs.js";
import type { HostRouteReader } from "../host-routes.js";
import { APP_INTERNAL_NETWORK_PREFIX, SMALL_NETWORK_PREFIX, createNetworkInRange } from "../network-subnets.js";
import { ExecutorCodedError, type AppStackRouteEntry } from "../traefik-config.js";
import {
  appStackBodyIsCurrent,
  appStackContainerIsCurrent,
  appStackPortBindingsMatch,
  assertAppStackPayloadHardening,
  buildAppStackContainerCreatePayload,
  decodeAppStackHealthLabel,
  validateAppStackUpstreamBindings,
  type AppStackContainerCreatePayload,
} from "./container-payload.js";
import { AppStackExecutorError, markRefusedBeforeChange } from "./errors.js";
import type { AppStackHealthExecCheck } from "./health-exec.js";
import { probeAppStackHealth, type AppStackHealthProbe } from "./health-probe.js";
import {
  APP_STACK_COMPONENT_ROLE,
  APP_STACK_LABELS,
  appStackContainerName,
  appStackEdgeNetworkName,
  appStackInternalNetworkName,
  appStackNetworkLabels,
  appStackVolumeLabels,
  appStackVolumeName,
  isOwnAppStackResource,
} from "./names.js";
import {
  appStackImageDigestMatches,
  appStackUncoveredImageFolder,
  assertAppStackCreateSecretContents,
  assertAppStackSecretContents,
  assertExecutableAppStackPlan,
} from "./plan-check.js";
import { assertAppStackRoutesInPlan } from "./routes-check.js";
import {
  appStackContainerMaskValues,
  maskAppStackLogLines,
  purgeAppStackComponentSecrets,
  purgeAppStackSecrets,
  readAppStackComponentSecretFiles,
  writeAppStackComponentSecrets,
} from "./secrets.js";

export type AppStackDockerRequest = (
  method: "GET" | "POST" | "DELETE",
  endpointPath: string,
  body?: unknown,
  options?: {
    readonly timeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly maxBodyBytes?: number;
    /** The value of the `X-Registry-Auth` header (see {@link registryAuthOption}); no other header can be added. */
    readonly registryAuth?: string;
  },
) => Promise<{ readonly statusCode: number; readonly body: Buffer }>;

export interface AppStackRouteStore {
  write(stackId: string, routes: readonly AppStackRouteEntry[]): Promise<{ readonly changed: boolean; readonly hostnames: string[] }>;
  remove(stackId: string): Promise<boolean>;
  read(stackId: string): Promise<AppStackRouteEntry[]>;
}

export interface AppStackEngineDeps {
  readonly request: AppStackDockerRequest;
  readonly secretsRootDir: string;
  readonly pullMissingImages: boolean;
  readonly allowlist?: readonly AppImageAllowlistEntry[];
  readonly routes: AppStackRouteStore;
  readonly proxy: { readonly containerName: string; ensure(): Promise<void> };
  /** Not called: the stack path reads the raw stream to mask each line before it is cut (S5-M1). */
  readonly readLogs: (containerRef: string, tail: number) => Promise<ServiceLogLine[]>;
  readonly probe?: AppStackHealthProbe;
  /**
   * The check of a component whose label says it checks by a command (#45). Without it such a component is unhealthy:
   * the status never falls back to a port check, and never reports a health it did not check.
   */
  readonly healthExec?: AppStackHealthExecCheck;
  readonly now?: () => Date;
  /**
   * The job lanes of the backup runner (ADR-0038 K4). Start, restart, create and remove (of the application or of some
   * of its components) hold the application's lane while they run, and are refused while a copy, restore or removal
   * job of that application holds it.
   */
  readonly backupLanes?: { holdAppStackLane(stackId: string): (() => void) | null };
  /** A task of the application runs in this executor (ADR-0042): its containers are not created, started or removed. */
  readonly taskRunning?: (stackId: string) => boolean;
  /**
   * The files of the application's volumes (ADR-0045). `ops` counts the operations in progress; start, restart, create
   * and remove refuse while it is above 0, and remove the application's idle helpers before they act.
   */
  readonly appFiles?: {
    readonly ops: Pick<AppStackFileOps, "begin" | "active">;
    run(req: AppStackFilesRequest): Promise<unknown>;
    removeIdleHelpers(stackId: string): Promise<void>;
  };
  /** TEST SEAM: the host's routes that the network subnets avoid (default: /proc/net/route). Never set in production. */
  readonly hostRoutes?: HostRouteReader;
}

/**
 * The header of the Engine's registry login (ADR-0036 §8.12): `{username, password, serveraddress}` as padded base64url
 * JSON. The Engine decodes it with Go's `base64.URLEncoding`, which wants the `=`: without it the login is dropped and
 * the request goes anonymous.
 * It goes on the two requests that reach a registry (the pull and the digest lookup) and on nothing else, and only with a
 * login. The caller has checked that the login is the one of the image's host ({@link loginOfTheImageHost}).
 */
function registryAuthOption(auth: AppStackRegistryAuth | undefined): { readonly registryAuth?: string } {
  if (auth === undefined) return {};
  const value = JSON.stringify({ username: auth.username, password: auth.token, serveraddress: auth.host });
  return { registryAuth: Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_") };
}

/** The login of a request is the one of the host the image's name points at, whatever the caller sent (ADR-0036 §8.12). */
function loginOfTheImageHost(image: string, auth: AppStackRegistryAuth | undefined): boolean {
  return auth === undefined || auth.host === appStackImageRegistryHost(image);
}

export const APP_STACK_PULL_ENGINE_TIMEOUT_MS = 240_000;
export const APP_STACK_RESOLVE_ENGINE_TIMEOUT_MS = 30_000;

const REMOVAL_POLL_MS = 100;
const REMOVAL_WAIT_MS = 5_000;
const STOPPED_STATES = new Set(["created", "exited", "dead"]);
const LOG_LINE_MAX_CHARS = 2_000;
const LOG_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\S+) ?/;

type Labels = Readonly<Record<string, string>>;
type EngineResponse = Awaited<ReturnType<AppStackDockerRequest>>;
interface ContainerInspect {
  readonly Id: string;
  readonly Name?: string;
  /** Env is read only to mask the logs; no inspect result leaves the executor. */
  readonly Config?: { readonly Labels?: Labels | null; readonly Env?: readonly string[] | null };
  /** Binds is read for secret log masking; PortBindings detects upstream binding drift on create. */
  readonly HostConfig?: {
    readonly Binds?: readonly string[] | null;
    readonly PortBindings?: unknown;
  } | null;
  readonly State?: {
    readonly Status?: string;
    readonly Running?: boolean;
    readonly Restarting?: boolean;
    readonly ExitCode?: number;
    readonly OOMKilled?: boolean;
    readonly StartedAt?: string;
  };
  readonly RestartCount?: number;
  readonly NetworkSettings?: { readonly Networks?: Readonly<Record<string, EndpointView | null>> | null };
}
interface EndpointView {
  readonly IPAddress?: string;
  readonly NetworkID?: string;
  readonly Aliases?: readonly string[] | null;
  readonly DNSNames?: readonly string[] | null;
}
interface NetworkView {
  readonly Id?: string;
  readonly Name?: string;
  readonly Driver?: string;
  readonly Internal?: boolean;
  readonly Labels?: Labels | null;
  readonly Options?: Labels | null;
}
interface VolumeView {
  readonly Name?: string;
  readonly Driver?: string;
  readonly Labels?: Labels | null;
  readonly Options?: Labels | null;
}
interface RegistryLookup {
  readonly Descriptor?: { readonly digest?: unknown } | null;
}
interface OwnContainer {
  readonly id: string;
  readonly key: string;
  readonly labels: Labels;
  readonly state: string;
  readonly hasPublishedPort: boolean;
}
interface Ids {
  readonly stackId: string;
  readonly organizationId: string;
}

const enc = encodeURIComponent;

function refuse(reason: AppStackExecutorReason, message: string): never {
  throw new AppStackExecutorError(reason, message);
}

const conflict = () =>
  new AppStackExecutorError("STACK_NAMESPACE_CONFLICT", "An object on this server uses the name or label of this application stack");

const engineError = (verb: string, statusCode: number) =>
  new ExecutorCodedError(`Failed to ${verb} (HTTP ${String(statusCode)})`, "DOCKER_ENGINE_UNAVAILABLE");

const malformed = () => new ExecutorCodedError("The container engine answered with malformed data", "DOCKER_ENGINE_UNAVAILABLE");

function json<T>(res: EngineResponse): T {
  try {
    return JSON.parse(res.body.toString("utf8")) as T;
  } catch {
    throw malformed();
  }
}

interface LogEntry {
  readonly at: string | null;
  readonly stream: ServiceLogLine["stream"];
  readonly parts: Buffer[];
}

/** The byte length of the "<timestamp> " a line part starts with, and the timestamp; [0, null] without one. */
function logStamp(part: Buffer): [number, string | null] {
  const [prefix = "", stamp = ""] = LOG_TIMESTAMP.exec(part.toString("latin1", 0, 64)) ?? [];
  return stamp !== "" && !Number.isNaN(Date.parse(stamp)) ? [prefix.length, stamp] : [0, null];
}

/** demuxDockerLogStream (docker-logs.ts), but the frames Docker split a line into are joined as bytes (each part without
 *  its own timestamp) and the whole line is cleaned and masked before its 2 000-character cut; when the read limit cut
 *  the stream, the lines still waiting for their end are dropped, so no piece of a value comes back (S5-M1). */
function maskedLogLines(body: Buffer, values: readonly string[]): ServiceLogLine[] {
  const entries: LogEntry[] = [];
  const open = new Map<ServiceLogLine["stream"], LogEntry>();
  for (let offset = 0; offset + 8 <= body.length; ) {
    const stream = body[offset] === 2 ? "stderr" : "stdout";
    const end = Math.min(body.length, offset + 8 + body.readUInt32BE(offset + 4));
    const payload = body.subarray(offset + 8, end);
    offset = end;
    for (let start = 0; start < payload.length; ) {
      const newline = payload.indexOf(10, start);
      const stop = newline === -1 ? payload.length : newline;
      const part = payload.subarray(start, stop);
      const [skip, at] = logStamp(part);
      let entry = open.get(stream);
      if (entry === undefined) entries.push((entry = { at, stream, parts: [] }));
      entry.parts.push(part.subarray(skip));
      if (newline === -1) open.set(stream, entry);
      else open.delete(stream);
      start = stop + 1;
    }
  }
  const cut = new Set(body.length >= LOG_READ_MAX_BYTES ? open.values() : []);
  const lines = entries.flatMap((entry): ServiceLogLine[] => {
    const text = Buffer.concat(entry.parts).toString("utf8").replace(/\r$/, "");
    return cut.has(entry) || (text === "" && entry.at === null) ? [] : [{ at: entry.at, stream: entry.stream, text }];
  });
  return maskAppStackLogLines(lines, values).map((line) => ({ ...line, text: line.text.slice(0, LOG_LINE_MAX_CHARS) }));
}

const networkName = (stackId: string, role: AppStackNetworkRole) =>
  role === "app_internal" ? appStackInternalNetworkName(stackId) : appStackEdgeNetworkName(stackId);

const rolesOf = (plan: ApprovedStackPlan): AppStackNetworkRole[] =>
  plan.ingress.length > 0 ? ["app_internal", "app_edge"] : ["app_internal"];

const labelFilter = (stackId: string) => enc(JSON.stringify({ label: [`${APP_STACK_LABELS.stackId}=${stackId}`] }));

const INTERNAL_NETWORK_PREFIX = appStackInternalNetworkName("x").slice(0, -1);

/** The application a private network name belongs to; null when the name is not a private network of an application. */
function internalNetworkStackId(name: string): string | null {
  if (!name.startsWith(INTERNAL_NETWORK_PREFIX)) return null;
  const stackId = name.slice(INTERNAL_NETWORK_PREFIX.length);
  return APP_STACK_ID_PATTERN.test(stackId) ? stackId : null;
}

const done = (res: EngineResponse) => res.statusCode === 200 || res.statusCode === 204;
const says = (res: EngineResponse, text: string) => res.body.toString("utf8").toLowerCase().includes(text);

/** The component key of an own container (Docker names carry a leading "/"), else null. */
export function ownComponentKey(
  labels: Readonly<Record<string, string>> | null | undefined,
  name: string | undefined,
  ids: { readonly stackId: string; readonly organizationId: string },
): string | null {
  const key = labels?.[APP_STACK_LABELS.component];
  return isOwnAppStackResource(labels ?? undefined, ids.stackId, ids.organizationId) &&
    labels?.[APP_STACK_LABELS.role] === APP_STACK_COMPONENT_ROLE &&
    key !== undefined &&
    APP_STACK_KEY_PATTERN.test(key) &&
    name === `/${appStackContainerName(ids.stackId, key)}`
    ? key
    : null;
}

function isOwnNetwork(view: NetworkView, ids: Ids, role: AppStackNetworkRole): boolean {
  return (
    isOwnAppStackResource(view.Labels ?? undefined, ids.stackId, ids.organizationId) &&
    view.Labels?.[APP_STACK_LABELS.networkRole] === role &&
    view.Name === networkName(ids.stackId, role) &&
    view.Internal === (role === "app_internal") &&
    view.Driver === "bridge" &&
    !Object.hasOwn(view.Options ?? {}, "com.docker.network.bridge.name")
  );
}

function ownVolumeKey(view: VolumeView, ids: Ids): string | null {
  const key = view.Labels?.[APP_STACK_LABELS.volumeKey];
  return isOwnAppStackResource(view.Labels ?? undefined, ids.stackId, ids.organizationId) &&
    key !== undefined &&
    APP_STACK_KEY_PATTERN.test(key) &&
    view.Name === appStackVolumeName(ids.stackId, key) &&
    view.Driver === "local" &&
    Object.keys(view.Options ?? {}).length === 0
    ? key
    : null;
}

const byKey = (a: { readonly key: string }, b: { readonly key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** app_start_index descending (non-numeric = 0), ties by key descending. An upgrade keeps the label of a component it
 *  does not replace, so after one the labels alone can put a component before what uses it: `order`, the keys of the
 *  applied plan's components in plan order, replaces them. By descending position in it; a container whose key it does
 *  not list (one the applied plan does not name) goes first, those among themselves by the label as above. */
function reverseStartOrder(containers: readonly OwnContainer[], order?: readonly string[]): OwnContainer[] {
  const index = (c: OwnContainer) => {
    const raw = c.labels[APP_STACK_LABELS.startIndex] ?? "";
    return /^[0-9]{1,3}$/.test(raw) ? Number(raw) : 0;
  };
  const byLabel = (a: OwnContainer, b: OwnContainer) => index(b) - index(a) || byKey(b, a);
  if (order === undefined) return [...containers].sort(byLabel);
  const position = new Map(order.map((key, at) => [key, at]));
  return [...containers].sort((a, b) => {
    const [pa, pb] = [position.get(a.key), position.get(b.key)];
    if (pa === undefined || pb === undefined) return pa === pb ? byLabel(a, b) : pa === undefined ? -1 : 1;
    return pb - pa;
  });
}

export class AppStackEngine implements StackExecutorPort, AppStackFilesPort {
  private readonly deps: AppStackEngineDeps;
  private readonly busy = new Set<string>();
  /** Databases whose links are being applied. No other call looks at it: a link never makes a change wait or fail. */
  private readonly linking = new Set<string>();

  public constructor(deps: AppStackEngineDeps) {
    this.deps = deps;
  }

  public pullAppStackImage(req: AppStackPullIpcRequest): Promise<AppStackPullIpcResult> {
    return this.locked(req.plan.stackId, async () => {
      const plan = this.check(req.plan);
      const { image } = req;
      if (!plan.components.some((c) => c.image === image)) refuse("STACK_PLAN_INVALID", "The image is not part of the plan");
      // A login for another registry never leaves this process: refused before the first Engine request, in the words of a
      // pull that failed, so nobody who sees the answer learns that a login exists.
      if (!loginOfTheImageHost(image, req.registryAuth)) refuse("STACK_IMAGE_PULL_FAILED", "Could not download the software of the application");
      const inspectPath = `/images/${enc(image)}/json`;
      let found = await this.get<{ RepoDigests?: unknown[]; Config?: { Volumes?: unknown } | null }>(inspectPath, "inspect an application image");
      const pulled = found === null;
      if (found === null) {
        if (!this.deps.pullMissingImages) refuse("STACK_IMAGE_MISSING", "The image is not available on this server");
        // Never ask the Engine to reach this server or a private network (ADR-0036); an image already here still runs.
        // A permanent refusal, worded like the plan check's for an image it does not accept: trying again cannot help.
        const registry = appStackImageRegistryProblem(image);
        if (registry !== null) {
          const owner = plan.components.find((c) => c.image === image)?.key ?? "";
          refuse("STACK_IMAGE_NOT_ALLOWED", `The image of component ${owner} is not allowed (${registry})`);
        }
        const res = await this.deps.request("POST", `/images/create?fromImage=${enc(image)}`, undefined, {
          timeoutMs: APP_STACK_PULL_ENGINE_TIMEOUT_MS,
          // A pull that keeps sending progress would never end by the idle limit alone.
          totalTimeoutMs: APP_STACK_PULL_ENGINE_TIMEOUT_MS,
          ...registryAuthOption(req.registryAuth),
        });
        // The Engine answers 200 even when the pull fails; the error is a JSON line in the stream.
        const failed =
          res.statusCode !== 200 ||
          res.body
            .toString("utf8")
            .split("\n")
            .some((line) => line.startsWith("{") && /"error"\s*:/.test(line));
        found = failed ? null : await this.get<{ RepoDigests?: unknown[] }>(inspectPath, "inspect an application image").catch(() => null);
        if (found === null) refuse("STACK_IMAGE_PULL_FAILED", "Could not download the software of the application");
      }
      if (!appStackImageDigestMatches(image, found.RepoDigests)) {
        refuse("STACK_IMAGE_DIGEST_MISMATCH", "The downloaded software does not match its pinned fingerprint");
      }
      // #98: the Engine gives a hidden writable volume to a folder the image declares that no mount sits at. This step
      // runs before anything of the application is created or removed, so the application keeps what it has.
      const declared = found.Config?.Volumes ?? null;
      if (typeof declared !== "object" || Array.isArray(declared)) throw malformed();
      const open = appStackUncoveredImageFolder(plan, image, declared === null ? [] : Object.keys(declared));
      if (open !== null) {
        const named = /^\/[A-Za-z0-9._/-]{1,254}$/.test(open.folder) ? `the folder ${open.folder}` : "a folder with an unusual name";
        refuse(
          "STACK_IMAGE_VOLUME_UNCOVERED",
          `The image of component ${open.componentKey} declares ${named} and no volume of the component is mounted at exactly that folder`,
        );
      }
      return { image, pulled };
    });
  }

  /**
   * Tag to digest through the Engine's registry lookup: no stack, no change on the server. The only credentials are the
   * login of the image's own host, when the caller has one (ADR-0036 §8.12).
   */
  public async resolveAppStackImage(req: AppStackImageResolveIpcRequest): Promise<AppStackImageResolveIpcResult> {
    const { image } = req;
    if (appStackImageLookupProblem(image) !== null) refuse("STACK_PLAN_INVALID", "The image reference is not valid");
    if (!loginOfTheImageHost(image, req.registryAuth)) refuse("STACK_IMAGE_PULL_FAILED", "Could not find the software of the application in its registry");
    const res = await this.deps.request("GET", `/distribution/${enc(image)}/json`, undefined, {
      timeoutMs: APP_STACK_RESOLVE_ENGINE_TIMEOUT_MS,
      ...registryAuthOption(req.registryAuth),
    });
    let digest: unknown;
    try {
      digest = res.statusCode === 200 ? (JSON.parse(res.body.toString("utf8")) as RegistryLookup | null)?.Descriptor?.digest : undefined;
    } catch {
      digest = undefined;
    }
    if (typeof digest !== "string" || !APP_STACK_DIGEST_PATTERN.test(digest)) {
      refuse("STACK_IMAGE_PULL_FAILED", "Could not find the software of the application in its registry");
    }
    return { image, digest };
  }

  public prepareAppStack(req: AppStackPlanIpcRequest): Promise<AppStackPrepareIpcResult> {
    return this.locked(req.plan.stackId, async () => {
      const plan = this.check(req.plan);
      const networks: { role: AppStackNetworkRole; created: boolean }[] = [];
      for (const role of rolesOf(plan)) networks.push({ role, created: await this.ensureNetwork(plan, role) });
      const volumes: { volumeKey: string; created: boolean }[] = [];
      for (const { key } of plan.volumes) volumes.push({ volumeKey: key, created: await this.ensureVolume(plan, key) });
      return { networks, volumes };
    });
  }

  public async createAppStackComponents(req: AppStackCreateIpcRequest): Promise<AppStackCreateIpcResult> {
    // Up to the first removal everything this call does is a read or a check: a refusal raised until then says so (#111).
    let changing = false;
    try {
      return await this.createComponents(req, () => {
        changing = true;
      });
    } catch (err) {
      if (!changing) markRefusedBeforeChange(err);
      throw err;
    }
  }

  private createComponents(req: AppStackCreateIpcRequest, beforeFirstChange: () => void): Promise<AppStackCreateIpcResult> {
    const checked = () => {
      const plan = this.check(req.plan);
      // A recreation names a component of the plan; any other key is refused before the first request.
      if (req.recreate !== undefined && !plan.components.some((c) => c.key === req.recreate)) {
        refuse("STACK_PLAN_INVALID", "The component to recreate is not in the plan");
      }
      // Environment secrets (version 2) live only in this call and in the create bodies built from it.
      return {
        plan,
        secretContents: assertAppStackCreateSecretContents(plan, req.secretContents),
        upstreamBindings: validateAppStackUpstreamBindings(plan, req.upstreamBindings),
      };
    };
    return this.lockedOutsideBackups(req.plan.stackId, checked, async ({ plan, secretContents, upstreamBindings }) => {
      // The Engine refuses a CPU limit above its processor count only at create, after a replaced container is gone.
      const { NCPU } = await this.list<{ NCPU?: unknown }>("/info", "read the server information");
      if (typeof NCPU !== "number") throw malformed();
      if (plan.components.some((c) => c.resources.cpuMilli > NCPU * 1000)) {
        refuse("STACK_PLAN_INVALID", "The application needs more processors than this server has");
      }
      for (const role of rolesOf(plan)) {
        const view = await this.get<NetworkView>(`/networks/${enc(networkName(plan.stackId, role))}`, "inspect a stack network");
        if (view === null || !isOwnNetwork(view, plan, role)) refuse("STACK_COMPONENT_NOT_READY", "The stack network is not prepared");
      }
      for (const { key } of plan.volumes) {
        const view = await this.get<VolumeView>(`/volumes/${enc(appStackVolumeName(plan.stackId, key))}`, "inspect a stack volume");
        if (view === null || ownVolumeKey(view, plan) !== key) refuse("STACK_COMPONENT_NOT_READY", "A stack volume is not prepared");
      }
      // A recreation touches one component, so only its image is needed (and it is never pulled).
      const touched = plan.components.filter((c) => req.recreate === undefined || c.key === req.recreate);
      for (const image of new Set(touched.map((c) => c.image))) {
        const found = await this.get<{ RepoDigests?: unknown[] }>(`/images/${enc(image)}/json`, "inspect an application image");
        if (found === null) refuse("STACK_IMAGE_MISSING", "The image is not available on this server");
        if (!appStackImageDigestMatches(image, found.RepoDigests)) {
          refuse("STACK_IMAGE_DIGEST_MISMATCH", "The downloaded software does not match its pinned fingerprint");
        }
      }
      const listed = await this.listContainers(plan);
      // Every body and every derived name is checked before the first removal or create.
      const ctx = {
        secretsRootDir: this.deps.secretsRootDir,
        plan,
        secretContents,
        ...(this.deps.allowlist === undefined ? {} : { allowlist: this.deps.allowlist }),
      };
      const bodies = new Map<string, AppStackContainerCreatePayload>();
      for (const { key } of touched) {
        const existing = listed.find((c) => c.key === key);
        const componentBindings = upstreamBindings.get(key);
        // An equal hash with an older body version (or none), or drifted upstream PortBindings, is replaced in place (#96).
        // The component of a recreation is replaced even when it is current: that is the point of it (#352).
        if (req.recreate === undefined && existing !== undefined && appStackContainerIsCurrent(existing.labels, plan, key)) {
          const needsPortBindingCheck =
            componentBindings !== undefined ||
            Object.hasOwn(existing.labels, APP_STACK_LABELS.upstreamPorts) ||
            existing.hasPublishedPort;
          if (!needsPortBindingCheck) {
            continue;
          }
          // List summaries omit HostConfig.PortBindings, so inspect only when WireGuard upstream bindings apply or exist.
          const inspect = await this.get<ContainerInspect>(`/containers/${enc(existing.id)}/json`, "inspect an application container");
          if (inspect !== null && appStackPortBindingsMatch(inspect.HostConfig?.PortBindings, componentBindings)) {
            continue;
          }
        }
        const name = appStackContainerName(plan.stackId, key);
        if (existing === undefined && (await this.get(`/containers/${enc(name)}/json`, "inspect an application container")) !== null) {
          throw conflict();
        }
        const componentCtx = componentBindings === undefined ? ctx : { ...ctx, upstreamBindings: componentBindings };
        const body = buildAppStackContainerCreatePayload(plan, key, componentCtx);
        assertAppStackPayloadHardening(body, componentCtx);
        bodies.set(key, body);
      }
      const keys = new Set(plan.components.map((c) => c.key));
      const removedComponents: string[] = [];
      beforeFirstChange();
      // A recreation removes nothing but its own component: a container the plan no longer names stays for a deploy.
      for (const stale of req.recreate === undefined ? listed.filter((c) => !keys.has(c.key)).sort(byKey) : []) {
        await this.removeContainer(stale.id);
        await purgeAppStackComponentSecrets(this.deps.secretsRootDir, plan.stackId, stale.key);
        removedComponents.push(stale.key);
      }
      const components: AppStackCreateIpcResult["components"] = [];
      for (const { key } of plan.components) {
        const body = bodies.get(key);
        if (body === undefined) {
          components.push({ componentKey: key, outcome: "unchanged" });
          continue;
        }
        const existing = listed.find((c) => c.key === key);
        if (existing !== undefined) await this.removeContainer(existing.id);
        await this.createContainer(key, appStackContainerName(plan.stackId, key), body);
        components.push({ componentKey: key, outcome: existing === undefined ? "created" : "replaced" });
      }
      return { components, removedComponents };
    });
  }

  public startAppStackComponent(req: AppStackComponentIpcRequest): Promise<AppStackComponentActionIpcResult> {
    return this.runComponent(req, "start");
  }

  public restartAppStackComponent(req: AppStackComponentIpcRequest): Promise<AppStackComponentActionIpcResult> {
    return this.runComponent(req, "restart");
  }

  public stopAppStack(req: AppStackStopIpcRequest): Promise<AppStackStopIpcResult> {
    return this.lockedWithoutTask(req.stackId, async () => {
      const components: AppStackStopIpcResult["components"] = [];
      for (const c of reverseStartOrder(await this.listContainers(req), req.order)) {
        if (STOPPED_STATES.has(c.state)) {
          components.push({ componentKey: c.key, outcome: "already_stopped" });
          continue;
        }
        const res = await this.deps.request("POST", `/containers/${enc(c.id)}/stop?t=10`);
        if (res.statusCode === 404) continue;
        if (res.statusCode !== 204 && res.statusCode !== 304) throw engineError("stop an application container", res.statusCode);
        components.push({ componentKey: c.key, outcome: "stopped" });
      }
      return { components };
    });
  }

  public publishAppStackRoutes(req: AppStackRoutesIpcRequest): Promise<AppStackRoutesIpcResult> {
    return this.locked(req.plan.stackId, async () => {
      const plan = this.check(req.plan);
      const receiving = assertAppStackRoutesInPlan(plan, req.routes);
      if (req.routes.length > 0) {
        const edge = appStackEdgeNetworkName(plan.stackId);
        const view = await this.get<NetworkView>(`/networks/${enc(edge)}`, "inspect a stack network");
        if (view === null || !isOwnNetwork(view, plan, "app_edge")) refuse("STACK_COMPONENT_NOT_READY", "The stack network is not prepared");
        for (const key of receiving) {
          const target = await this.get<ContainerInspect>(
            `/containers/${enc(appStackContainerName(plan.stackId, key))}/json`,
            "inspect an application container",
          );
          if (
            target === null ||
            ownComponentKey(target.Config?.Labels, target.Name, plan) !== key ||
            target.Config?.Labels?.[APP_STACK_LABELS.componentHash] !== computeAppStackComponentHash(plan, key) ||
            target.State?.Running !== true ||
            target.NetworkSettings?.Networks?.[edge] === undefined
          ) {
            refuse("STACK_COMPONENT_NOT_READY", `Component ${key} is not ready to receive traffic`);
          }
        }
        await this.deps.proxy.ensure();
        const res = await this.deps.request("POST", `/networks/${enc(edge)}/connect`, { Container: this.deps.proxy.containerName });
        const attached =
          res.statusCode === 200 ||
          res.statusCode === 204 ||
          ((res.statusCode === 403 || res.statusCode === 409) && res.body.toString("utf8").toLowerCase().includes("already exists"));
        if (!attached) throw engineError("attach the proxy to a stack network", res.statusCode);
      }
      const written = await this.deps.routes.write(plan.stackId, req.routes);
      return { routeCount: req.routes.length, hostnames: written.hostnames, changed: written.changed };
    });
  }

  public unpublishAppStackRoutes(req: AppStackRefIpcRequest): Promise<AppStackRoutesIpcResult> {
    return this.locked(req.stackId, async () => {
      await this.listAll(req);
      return { routeCount: 0, hostnames: [], changed: await this.deps.routes.remove(req.stackId) };
    });
  }

  public removeAppStack(req: AppStackRemoveIpcRequest): Promise<AppStackRemoveIpcResult> {
    return this.lockedOutsideBackups(req.stackId, () => undefined, async () => {
      const listed = await this.listAll(req);
      await this.deps.routes.remove(req.stackId);
      const removedComponents: string[] = [];
      for (const c of reverseStartOrder(listed.containers, req.order)) {
        await this.removeContainer(c.id);
        removedComponents.push(c.key);
      }
      await purgeAppStackSecrets(this.deps.secretsRootDir, req.stackId);
      const removedNetworks: AppStackNetworkRole[] = [];
      for (const role of ["app_edge", "app_internal"] as const) {
        if (!listed.networks.includes(role)) continue;
        const name = networkName(req.stackId, role);
        if (role === "app_edge") {
          await this.deps
            .request("POST", `/networks/${enc(name)}/disconnect`, { Container: this.deps.proxy.containerName, Force: true })
            .catch(() => undefined);
        } else {
          await this.detachLinkedComponents(req, name);
        }
        let res = await this.deps.request("DELETE", `/networks/${enc(name)}`);
        if (role === "app_internal" && (res.statusCode === 403 || res.statusCode === 409)) {
          // A database linked between the list and the removal: once more, then the refusal stands.
          await this.detachLinkedComponents(req, name);
          res = await this.deps.request("DELETE", `/networks/${enc(name)}`);
        }
        if (res.statusCode === 403 || res.statusCode === 409) {
          refuse("STACK_NAMESPACE_CONFLICT", "A stack network is still used by another container");
        }
        if (res.statusCode !== 204 && res.statusCode !== 404) throw engineError("remove a stack network", res.statusCode);
        removedNetworks.push(role);
      }
      const volumeKeys = [...listed.volumes].sort();
      if (!req.removeVolumes) return { removedComponents, removedNetworks, removedVolumes: [], retainedVolumes: volumeKeys };
      const removedVolumes: string[] = [];
      for (const key of volumeKeys) {
        const res = await this.deps.request("DELETE", `/volumes/${enc(appStackVolumeName(req.stackId, key))}`);
        if (res.statusCode === 409) refuse("STACK_VOLUME_IN_USE", "A stack volume is still in use");
        if (res.statusCode !== 204 && res.statusCode !== 404) throw engineError("remove a stack volume", res.statusCode);
        removedVolumes.push(key);
      }
      return { removedComponents, removedNetworks, removedVolumes, retainedVolumes: [] };
    });
  }

  public removeAppStackComponents(req: AppStackComponentsRemoveIpcRequest): Promise<AppStackComponentsRemoveIpcResult> {
    return this.lockedOutsideBackups(req.plan.stackId, () => this.check(req.plan), async (plan) => {
      const listed = await this.listContainers(plan);
      const removedComponents: string[] = [];
      for (const key of [...req.componentKeys].sort()) {
        const found = listed.find((c) => c.key === key);
        if (found === undefined) continue;
        await this.removeContainer(found.id);
        await purgeAppStackComponentSecrets(this.deps.secretsRootDir, plan.stackId, key);
        removedComponents.push(key);
      }
      return { removedComponents };
    });
  }

  /**
   * Makes the private networks of other applications the only component of a database is attached to equal to
   * `consumerStackIds` (ADR-0039). Every name is derived here; the container and each network are checked from the
   * labels the engine holds before anything changes. Never starts, stops, restarts or recreates a container. It gives
   * way to a change of the database that is running (STACK_BUSY) and holds nothing a change waits for.
   */
  public async syncAppStackLinks(req: AppStackLinksIpcRequest): Promise<AppStackLinksIpcResult> {
    if (this.busy.has(req.stackId) || this.linking.has(req.stackId)) {
      refuse("STACK_BUSY", "Another change of this application stack is running");
    }
    this.linking.add(req.stackId);
    try {
      return await this.applyLinks(req);
    } finally {
      this.linking.delete(req.stackId);
    }
  }

  public async getAppStackStatus(req: AppStackStatusIpcRequest): Promise<AppStackStatusIpcResult> {
    // Sampled before the reads too: a change that ends while they run leaves a listing taken in the middle of it.
    const heldBefore = this.busy.has(req.stackId) || this.linking.has(req.stackId);
    const listed = await this.listAll(req);
    // The commands come with the request and are used only for a component whose own label says it checks by one.
    const commands = new Map((req.healthCommands ?? []).map((entry) => [entry.componentKey, entry] as const));
    const observed = await Promise.all(listed.containers.map((c) => this.observe(req.stackId, c, commands.get(c.key))));
    const routes = await this.deps.routes.read(req.stackId);
    return {
      stackId: req.stackId,
      observedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      components: observed
        .filter((o): o is AppStackComponentObservation => o !== null)
        .sort((a, b) => byKey({ key: a.componentKey }, { key: b.componentKey })),
      networks: { internal: listed.networks.includes("app_internal"), edge: listed.networks.includes("app_edge") },
      volumes: [...listed.volumes].sort(),
      routes: {
        published: routes.length > 0,
        hostnames: [...new Set(routes.flatMap((route) => route.hosts.map((host) => host.hostname)))].sort(),
      },
      // What is read may be half done: the recovery of an operation waits instead of judging it. Taking no lock.
      changing: heldBefore || this.busy.has(req.stackId) || this.linking.has(req.stackId),
    };
  }

  /**
   * The size of the writable layer of each own container (issue #47): one list with sizes, nothing started, stopped
   * or recreated, no lock. A container that carries the application's label and is not own is left out, not a
   * refusal: this is a measure, not a mutation. Docker leaves SizeRw out for an empty layer and sends -1 when it
   * could not compute it, so only a whole number of 0 or more is a size; the rest is unknown (null). No container id.
   */
  public async getAppStackWritableSizes(req: AppStackRefIpcRequest): Promise<AppStackWritableSizesIpcResult> {
    const summaries = await this.list<{ Names?: string[]; Labels?: Labels | null; SizeRw?: unknown }[]>(
      `/containers/json?all=true&size=true&filters=${labelFilter(req.stackId)}`,
      "list application containers",
    );
    const components: { componentKey: string; writableBytes: number | null }[] = [];
    for (const summary of summaries) {
      const componentKey = ownComponentKey(summary.Labels, summary.Names?.[0], req);
      if (componentKey === null) continue;
      const size = summary.SizeRw;
      components.push({
        componentKey,
        writableBytes: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null,
      });
    }
    return { components: components.sort((a, b) => byKey({ key: a.componentKey }, { key: b.componentKey })) };
  }

  public async getAppStackComponentLogs(req: AppStackLogsIpcRequest): Promise<readonly ServiceLogLine[]> {
    const target = await this.inspectAppStackComponentContainer(req);
    // Established before any line is read, from this container alone: its binds name the secret files it was given,
    // and its environment secrets come from it, which outlives the tmpfs.
    const values = await appStackContainerMaskValues(this.deps.secretsRootDir, req, {
      labels: target.Config?.Labels,
      env: target.Config?.Env,
      hostConfig: target.HostConfig,
    });
    const tail = Math.min(APP_STACK_LOG_TAIL_MAX, Math.max(1, Math.trunc(req.tail) || 1));
    const res = await this.deps.request(
      "GET",
      `/containers/${enc(target.Id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${String(tail)}`,
      undefined,
      { maxBodyBytes: LOG_READ_MAX_BYTES },
    );
    if (res.statusCode === 404) throw new ExecutorCodedError("Component not found", "NOT_FOUND");
    if (res.statusCode !== 200) throw engineError("read service logs", res.statusCode);
    return maskedLogLines(res.body, values);
  }

  /**
   * The container of one component, found by the name derived here and refused unless its labels say it is that
   * component of that application of that customer (logs, and the terminal of ADR-0041). The id stays in the executor.
   */
  public async findAppStackComponentContainer(req: Ids & { readonly componentKey: string }): Promise<{ readonly id: string }> {
    const target = await this.inspectAppStackComponentContainer(req);
    return { id: target.Id };
  }

  private async inspectAppStackComponentContainer(req: Ids & { readonly componentKey: string }): Promise<ContainerInspect> {
    const target = await this.get<ContainerInspect>(
      `/containers/${enc(appStackContainerName(req.stackId, req.componentKey))}/json`,
      "inspect an application container",
    );
    if (target === null) throw new ExecutorCodedError("Component not found", "NOT_FOUND");
    if (ownComponentKey(target.Config?.Labels, target.Name, req) !== req.componentKey) throw conflict();
    return target;
  }

  /**
   * A call of this executor is changing the application, or one of its volumes' files is open (the task runner asks
   * before it starts a task).
   */
  public isChanging(stackId: string): boolean {
    return this.busy.has(stackId) || (this.deps.appFiles?.ops.active(stackId) ?? 0) > 0;
  }

  /**
   * One operation on the files of an application's volume (ADR-0045), for a server administrator. Authoritative on
   * its own, whatever the API believes: it is refused while the application is being changed, a task or a backup job
   * of it runs, or any container labelled with it is not at rest. Its count is taken before the first await, so a
   * start that arrives later sees it and a start that came earlier is seen by `busy`; the count is held until the
   * helper has answered. The lane is only looked at (taken and given back at once): file operations run side by side
   * and a backup is refused for as long as one of them runs.
   */
  public async appStackFiles<R extends AppStackFilesRequest>(req: R): Promise<AppStackFilesResult<R["op"]>> {
    const files = this.deps.appFiles;
    if (files === undefined) throw new ExecutorCodedError("Application files are not available on this executor", "NOT_SUPPORTED");
    const { stackId } = req;
    if (typeof stackId !== "string" || !APP_STACK_ID_PATTERN.test(stackId) || typeof req.organizationId !== "string") {
      throw new ExecutorCodedError("Invalid application files request", "VALIDATION_ERROR");
    }
    if (this.busy.has(stackId)) refuse("STACK_BUSY", "Another change of this application stack is running");
    if (this.deps.taskRunning?.(stackId) === true) refuse("STACK_BUSY", "A task of this application stack is running");
    if (this.deps.backupLanes !== undefined) {
      const free = this.deps.backupLanes.holdAppStackLane(stackId);
      if (free === null) refuse("STACK_BUSY", "A backup or a restore of this application is running");
      free();
    }
    const end = files.ops.begin(stackId);
    try {
      const own = await this.listContainers(req);
      if (own.some((c) => !APP_STACK_REST_STATES.has(c.state))) refuse("STACK_BUSY", "A component of this application is not stopped");
      if (await appStackBackupJobAwake(this.deps.request, stackId)) refuse("STACK_BUSY", "A backup job of this application is still running");
      return (await files.run(req)) as AppStackFilesResult<R["op"]>;
    } finally {
      end();
    }
  }

  /** The changes of the containers of an application: never while a task of it runs (the executor does not trust the API). */
  private async lockedWithoutTask<T>(stackId: string, fn: () => Promise<T>): Promise<T> {
    if (this.deps.taskRunning?.(stackId) === true) refuse("STACK_BUSY", "A task of this application stack is running");
    return this.locked(stackId, fn);
  }

  private async locked<T>(stackId: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(stackId)) refuse("STACK_BUSY", "Another change of this application stack is running");
    this.busy.add(stackId);
    try {
      return await fn();
    } finally {
      this.busy.delete(stackId);
    }
  }

  private async applyLinks(req: AppStackLinksIpcRequest): Promise<AppStackLinksIpcResult> {
    const alias = appStackLinkAlias(req.stackId);
    if (alias === null || !APP_STACK_KEY_PATTERN.test(req.componentKey)) refuse("STACK_PLAN_INVALID", "This application cannot be linked");
    const desired = [...new Set(req.consumerStackIds)];
    if (desired.includes(req.stackId) || desired.some((id) => !APP_STACK_ID_PATTERN.test(id))) {
      refuse("STACK_PLAN_INVALID", "The list of linked applications is invalid");
    }
    const waiting = (): AppStackLinksIpcResult => ({
      container: false,
      links: desired.map((consumerStackId) => ({ consumerStackId, outcome: "pending" })),
      disconnected: [],
    });
    const own = await this.listContainers(req);
    if (own.length === 0) return waiting();
    const [only] = own;
    if (only === undefined || own.length > 1 || only.key !== req.componentKey) {
      refuse("STACK_PLAN_INVALID", "Only an application with one component can be linked");
    }
    const inspected = await this.get<ContainerInspect>(`/containers/${enc(only.id)}/json`, "inspect an application container");
    if (inspected === null) return waiting();
    if (ownComponentKey(inspected.Config?.Labels, inspected.Name, req) !== req.componentKey) throw conflict();

    // Every attached network is named before anything changes: besides its own two, only private networks of applications.
    const ownNetworks = new Set<string>(APP_STACK_NETWORK_ROLES.map((role) => networkName(req.stackId, role)));
    const attached = new Map<string, EndpointView>();
    for (const [name, endpoint] of Object.entries(inspected.NetworkSettings?.Networks ?? {})) {
      if (ownNetworks.has(name)) continue;
      const consumer = internalNetworkStackId(name);
      if (consumer === null || consumer === req.stackId) throw conflict();
      attached.set(consumer, endpoint ?? {});
    }
    // Every network to attach is the private network of an application of the same customer, by its labels.
    const networks = new Map<string, NetworkView | null>();
    for (const consumer of desired) {
      const view = await this.get<NetworkView>(`/networks/${enc(appStackInternalNetworkName(consumer))}`, "inspect a stack network");
      if (view !== null && !isOwnNetwork(view, { stackId: consumer, organizationId: req.organizationId }, "app_internal")) throw conflict();
      networks.set(consumer, view);
    }

    const detach = async (consumer: string) => {
      const res = await this.deps.request("POST", `/networks/${enc(appStackInternalNetworkName(consumer))}/disconnect`, {
        Container: only.id,
        Force: true,
      });
      if (!done(res) && !says(res, "is not connected")) throw engineError("detach a database from an application", res.statusCode);
    };
    const disconnected: string[] = [];
    for (const consumer of [...attached.keys()].sort()) {
      if (desired.includes(consumer)) continue;
      await detach(consumer);
      disconnected.push(consumer);
    }

    const links: AppStackLinksIpcResult["links"] = [];
    for (const consumer of desired) {
      const view = networks.get(consumer) ?? null;
      const endpoint = attached.get(consumer);
      if (endpoint !== undefined) {
        // Attached to a network that is gone or was made again under the same name: the database could not start.
        // The engine records the id of the network only once the container runs on it; with none recorded the
        // attachment follows the name.
        const stale = view === null || (Boolean(endpoint.NetworkID) && Boolean(view.Id) && endpoint.NetworkID !== view.Id);
        const names = [endpoint.Aliases, endpoint.DNSNames].filter((list): list is readonly string[] => Array.isArray(list));
        const named = names.length === 0 || names.some((list) => list.includes(alias));
        if (!stale && named) {
          links.push({ consumerStackId: consumer, outcome: "already_connected" });
          continue;
        }
        await detach(consumer);
      }
      // No private network yet, or a change of the application is running (it may be removing this very network):
      // nothing is attached now. Asked right before the request, with nothing awaited in between.
      if (view === null || this.busy.has(consumer)) {
        links.push({ consumerStackId: consumer, outcome: "pending" });
        continue;
      }
      const res = await this.deps.request("POST", `/networks/${enc(appStackInternalNetworkName(consumer))}/connect`, {
        Container: only.id,
        EndpointConfig: { Aliases: [alias] },
      });
      if (done(res)) links.push({ consumerStackId: consumer, outcome: "connected" });
      else if ((res.statusCode === 403 || res.statusCode === 409) && says(res, "already exists")) {
        links.push({ consumerStackId: consumer, outcome: "already_connected" });
      } else if (res.statusCode === 404) links.push({ consumerStackId: consumer, outcome: "pending" });
      else throw engineError("attach a database to an application", res.statusCode);
    }
    return { container: true, links, disconnected: disconnected.slice(0, APP_STACK_LINKS_DISCONNECTED_MAX) };
  }

  /**
   * Before an application's private network is removed: the components of other applications of the same customer
   * that are attached to it (databases linked to it, ADR-0039) are detached, running or stopped. A stopped one would
   * not stop the removal, and could not start afterwards. Anything else is left where it is, and the removal refuses.
   */
  private async detachLinkedComponents(ids: Ids, name: string): Promise<void> {
    const attached = await this.list<{ Id: string; Names?: string[]; Labels?: Labels | null }[]>(
      `/containers/json?all=true&filters=${enc(JSON.stringify({ network: [name] }))}`,
      "list the containers on a stack network",
    );
    for (const c of attached) {
      const other = c.Labels?.[APP_STACK_LABELS.stackId];
      if (other === undefined || other === ids.stackId || !APP_STACK_ID_PATTERN.test(other)) continue;
      if (ownComponentKey(c.Labels, c.Names?.[0], { stackId: other, organizationId: ids.organizationId }) === null) continue;
      const res = await this.deps.request("POST", `/networks/${enc(name)}/disconnect`, { Container: c.Id, Force: true });
      if (!done(res) && !says(res, "is not connected")) throw engineError("detach a database from an application", res.statusCode);
    }
  }

  /**
   * lockedWithoutTask(), outside every backup job of the application: none of its data is being copied or written back
   * meanwhile (ADR-0038 K4), and no task of it runs (ADR-0042). `check` runs first, so a refused plan reaches no Engine
   * request. Then the application's backup lane is held for the whole change, and the change is refused while a job
   * container of its backups is awake: one whose job ended without its kill or its removal, which the lane no longer shows.
   */
  private lockedOutsideBackups<C, T>(stackId: string, check: () => C, fn: (checked: C) => Promise<T>): Promise<T> {
    return this.lockedWithoutTask(stackId, async () => {
      const checked = check();
      // The count of file operations is read before the first await: one that began earlier is seen, one that comes
      // later sees `busy` (ADR-0045).
      if ((this.deps.appFiles?.ops.active(stackId) ?? 0) > 0) refuse("STACK_BUSY", "A file operation of this application is running");
      const release = this.deps.backupLanes === undefined ? () => undefined : this.deps.backupLanes.holdAppStackLane(stackId);
      if (release === null) refuse("STACK_BUSY", "A backup or a restore of this application is running");
      try {
        // An idle helper keeps a volume in use and its folder open: it goes before the application changes.
        await this.deps.appFiles?.removeIdleHelpers(stackId);
        if (await appStackBackupJobAwake(this.deps.request, stackId)) {
          refuse("STACK_BUSY", "A backup job of this application is still running");
        }
        return await fn(checked);
      } finally {
        release();
      }
    });
  }

  private check(plan: unknown): ApprovedStackPlan {
    return assertExecutableAppStackPlan(plan, this.deps.allowlist === undefined ? {} : { allowlist: this.deps.allowlist });
  }

  /** 200 -> body, 404 -> null, anything else -> engine error. */
  private async get<T>(endpointPath: string, verb: string): Promise<T | null> {
    const res = await this.deps.request("GET", endpointPath);
    if (res.statusCode === 404) return null;
    if (res.statusCode !== 200) throw engineError(verb, res.statusCode);
    return json<T>(res);
  }

  private async list<T>(endpointPath: string, verb: string): Promise<T> {
    const res = await this.deps.request("GET", endpointPath);
    if (res.statusCode !== 200) throw engineError(verb, res.statusCode);
    return json<T>(res);
  }

  /** Own containers by label; any labelled container that is not own refuses the call. */
  private async listContainers(ids: Ids): Promise<OwnContainer[]> {
    const summaries = await this.list<
      { Id: string; Names?: string[]; Labels?: Labels | null; State?: string; Ports?: { PublicPort?: number }[] | null }[]
    >(
      `/containers/json?all=true&filters=${labelFilter(ids.stackId)}`,
      "list application containers",
    );
    return summaries.map((s) => {
      const key = ownComponentKey(s.Labels, s.Names?.[0], ids);
      if (key === null) throw conflict();
      const hasPublishedPort = Array.isArray(s.Ports) && s.Ports.some((p) => typeof p.PublicPort === "number");
      return { id: s.Id, key, labels: s.Labels ?? {}, state: s.State ?? "", hasPublishedPort };
    });
  }

  private async listAll(ids: Ids) {
    const containers = await this.listContainers(ids);
    const networks = (await this.list<NetworkView[]>(`/networks?filters=${labelFilter(ids.stackId)}`, "list stack networks")).map(
      (view) => {
        const role = APP_STACK_NETWORK_ROLES.find((r) => r === view.Labels?.[APP_STACK_LABELS.networkRole]);
        if (role === undefined || !isOwnNetwork(view, ids, role)) throw conflict();
        return role;
      },
    );
    const volumes = (
      (await this.list<{ Volumes?: VolumeView[] | null }>(`/volumes?filters=${labelFilter(ids.stackId)}`, "list stack volumes"))
        .Volumes ?? []
    ).map((view) => {
      const key = ownVolumeKey(view, ids);
      if (key === null) throw conflict();
      return key;
    });
    return { containers, networks, volumes };
  }

  private async ensureNetwork(plan: ApprovedStackPlan, role: AppStackNetworkRole): Promise<boolean> {
    const name = networkName(plan.stackId, role);
    const present = async () => {
      const view = await this.get<NetworkView>(`/networks/${enc(name)}`, "inspect a stack network");
      if (view !== null && !isOwnNetwork(view, plan, role)) throw conflict();
      return view !== null;
    };
    if (await present()) return false;
    // The subnet comes from the platform range (ADR-0044); a network that exists keeps the one it has.
    const res = await createNetworkInRange(
      this.deps.request,
      {
        Name: name,
        Driver: "bridge",
        Internal: role === "app_internal",
        CheckDuplicate: true,
        Labels: appStackNetworkLabels(plan, role),
      },
      role === "app_internal" ? APP_INTERNAL_NETWORK_PREFIX : SMALL_NETWORK_PREFIX,
      this.deps.hostRoutes,
    );
    if (res.statusCode === 201) return true;
    if (res.statusCode === 409 && (await present())) return false;
    throw engineError("create a stack network", res.statusCode);
  }

  private async ensureVolume(plan: ApprovedStackPlan, key: string): Promise<boolean> {
    const name = appStackVolumeName(plan.stackId, key);
    const view = await this.get<VolumeView>(`/volumes/${enc(name)}`, "inspect a stack volume");
    if (view !== null) {
      if (ownVolumeKey(view, plan) !== key) throw conflict();
      return false;
    }
    const res = await this.deps.request("POST", "/volumes/create", { Name: name, Driver: "local", Labels: appStackVolumeLabels(plan, key) });
    if (res.statusCode === 200 || res.statusCode === 201) return true;
    throw engineError("create a stack volume", res.statusCode);
  }

  private async createContainer(key: string, name: string, body: AppStackContainerCreatePayload): Promise<void> {
    const res = await this.deps.request("POST", `/containers/create?name=${enc(name)}`, body);
    if (res.statusCode === 201) return;
    if (res.statusCode === 409) throw conflict();
    if (res.statusCode === 404) refuse("STACK_COMPONENT_NOT_READY", `Component ${key} needs an image or network that is missing`);
    throw engineError("create an application container", res.statusCode);
  }

  /** Stop (any status), then force-remove; v=true drops only anonymous volumes, named volumes stay. */
  private async removeContainer(id: string): Promise<void> {
    await this.deps.request("POST", `/containers/${enc(id)}/stop?t=10`).catch(() => undefined);
    const res = await this.deps.request("DELETE", `/containers/${enc(id)}?force=true&v=true`);
    if (res.statusCode === 409) {
      // With force=true Docker answers 409 only while another removal of this container runs; wait for it.
      for (let waited = 0; waited <= REMOVAL_WAIT_MS; waited += REMOVAL_POLL_MS) {
        if ((await this.get(`/containers/${enc(id)}/json`, "inspect an application container")) === null) return;
        await sleep(REMOVAL_POLL_MS);
      }
    }
    if (res.statusCode !== 204 && res.statusCode !== 404) throw engineError("remove an application container", res.statusCode);
  }

  private runComponent(req: AppStackComponentIpcRequest, action: "start" | "restart"): Promise<AppStackComponentActionIpcResult> {
    const checked = () => {
      const plan = this.check(req.plan);
      const component =
        plan.components.find((c) => c.key === req.componentKey) ?? refuse("STACK_PLAN_INVALID", "The component is not part of the plan");
      return { plan, component, contents: assertAppStackSecretContents(plan, component.key, req.secretFileContents) };
    };
    return this.lockedOutsideBackups(req.plan.stackId, checked, async ({ plan, component, contents }) => {
      const { key } = component;
      for (const dependency of component.dependsOn) {
        const found = await this.get<ContainerInspect>(
          `/containers/${enc(appStackContainerName(plan.stackId, dependency))}/json`,
          "inspect an application container",
        );
        if (found === null || ownComponentKey(found.Config?.Labels, found.Name, plan) !== dependency || found.State?.Running !== true) {
          refuse("STACK_COMPONENT_NOT_READY", `Component ${dependency} is not running`);
        }
      }
      const target = await this.get<ContainerInspect>(
        `/containers/${enc(appStackContainerName(plan.stackId, key))}/json`,
        "inspect an application container",
      );
      if (target === null) refuse("STACK_COMPONENT_NOT_READY", `Component ${key} is not created`);
      if (ownComponentKey(target.Config?.Labels, target.Name, plan) !== key) throw conflict();
      if (target.Config?.Labels?.[APP_STACK_LABELS.componentHash] !== computeAppStackComponentHash(plan, key)) {
        refuse("STACK_COMPONENT_NOT_READY", `Component ${key} was created from another plan`);
      }
      // Docker keeps Running true while a container loops under its restart policy, and a start on one does nothing.
      // One that loops, or whose secret files went with the tmpfs at a reboot, is repaired as a restart is. Only the
      // files go with the tmpfs: an environment secret is in the container's own environment, so it does not count.
      let call = action;
      if (action === "start" && target.State?.Running === true) {
        const files = [...new Set(component.secretFiles.map((file) => file.parameterKey))];
        const broken =
          files.length > 0 &&
          (target.State.Restarting === true || (await readAppStackComponentSecretFiles(this.deps.secretsRootDir, plan.stackId, key, files)) === null);
        if (!broken) return { componentKey: key, outcome: "already_running" };
        call = "restart";
      }
      try {
        // Environment secrets are written beside the file ones (never mounted) so that the log reader masks them too.
        if (Object.keys(contents).length > 0) await writeAppStackComponentSecrets(this.deps.secretsRootDir, plan.stackId, key, contents);
        else await purgeAppStackComponentSecrets(this.deps.secretsRootDir, plan.stackId, key);
      } catch {
        throw new ExecutorCodedError(`Could not prepare the secret files of component ${key}`, "DOCKER_ENGINE_UNAVAILABLE");
      }
      const res = await this.deps.request(
        "POST",
        call === "start" ? `/containers/${enc(target.Id)}/start` : `/containers/${enc(target.Id)}/restart?t=10`,
      );
      if (res.statusCode === 404) {
        // The engine answers 404 both for the container and for a network its stored attachment names: read it again.
        const again = await this.get<ContainerInspect>(
          `/containers/${enc(appStackContainerName(plan.stackId, key))}/json`,
          "inspect an application container",
        );
        refuse("STACK_COMPONENT_NOT_READY", again === null ? `Component ${key} is not created` : `Component ${key} is attached to a network that is missing`);
      }
      if (res.statusCode === 204 || (call === "start" && res.statusCode === 304)) {
        return { componentKey: key, outcome: call === "start" ? "started" : "restarted" };
      }
      throw engineError(`${call} an application container`, res.statusCode);
    });
  }

  private async observe(
    stackId: string,
    c: OwnContainer,
    healthCommand: AppStackHealthCommand | undefined,
  ): Promise<AppStackComponentObservation | null> {
    const inspect = await this.get<ContainerInspect>(`/containers/${enc(c.id)}/json`, "inspect an application container");
    if (inspect === null) return null;
    const s = inspect.State ?? {};
    const labels = inspect.Config?.Labels ?? {};
    const state =
      s.Restarting === true ? "restarting" : s.Running === true ? "running" : s.Status === "created" ? "created" : s.Status === "dead" ? "dead" : "exited";
    const startedAt = typeof s.StartedAt === "string" && !s.StartedAt.startsWith("0001-") ? s.StartedAt : null;
    let health: AppStackComponentObservation["health"] = state === "restarting" ? "unhealthy" : "stopped";
    let probe: AppStackComponentObservation["probe"] = "not_run";
    if (state === "running") {
      const decoded = decodeAppStackHealthLabel(labels[APP_STACK_LABELS.health]);
      const outcome =
        decoded === null
          ? "failed"
          : decoded.kind === "none"
            ? "none"
            : decoded.kind === "exec"
              ? // The label decides, never the request: a command for a component whose label says tcp or http is not run,
                // and a label that says exec with no command in the request is a check that failed (nothing is run).
                healthCommand === undefined
                ? "failed"
                : ((await this.deps.healthExec?.({
                    containerId: c.id,
                    startedAt,
                    timeoutSeconds: decoded.timeoutSeconds,
                    command: healthCommand.command,
                    intervalSeconds: healthCommand.intervalSeconds,
                  })) ?? "failed")
              : await (this.deps.probe ?? probeAppStackHealth)({
                  address: inspect.NetworkSettings?.Networks?.[appStackInternalNetworkName(stackId)]?.IPAddress ?? "",
                  componentKey: c.key,
                  health: decoded,
                });
      // A check that has not run yet (`not_run`: the first run of a command check is still going) is not healthy and is no
      // failure: the contract has no word between the two, so `health` is `unhealthy` for a reader that ignores the probe,
      // and the probe says what the API needs to know (a running component that has not run its check, #365).
      health = outcome === "failed" || outcome === "not_run" ? "unhealthy" : "healthy";
      probe = outcome;
    }
    const hash = labels[APP_STACK_LABELS.componentHash];
    const revisionId = labels[APP_STACK_LABELS.revisionId];
    return {
      componentKey: c.key,
      state,
      health,
      probe,
      componentHash: hash !== undefined && APP_STACK_HASH_PATTERN.test(hash) ? hash : null,
      revisionId: revisionId !== undefined && APP_STACK_ID_PATTERN.test(revisionId) ? revisionId : null,
      startedAt,
      restartCount: inspect.RestartCount ?? 0,
      exitCode: s.Running === true ? null : (s.ExitCode ?? null),
      oomKilled: s.OOMKilled === true,
      bodyCurrent: appStackBodyIsCurrent(labels),
    };
  }
}
