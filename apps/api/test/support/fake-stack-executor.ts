import { createHash } from "node:crypto";
import {
  APP_STACK_EXECUTOR_REASON_CODES,
  APP_STACK_REFUSED_BEFORE_CHANGE,
  type AppStackComponentActionIpcResult,
  type AppStackComponentIpcRequest,
  type AppStackComponentObservation,
  type AppStackComponentsRemoveIpcRequest,
  type AppStackComponentsRemoveIpcResult,
  type AppStackCreateIpcRequest,
  type AppStackCreateIpcResult,
  type AppStackImageResolveIpcRequest,
  type AppStackImageResolveIpcResult,
  type AppStackLinksIpcRequest,
  type AppStackLinksIpcResult,
  type AppStackLogsIpcRequest,
  type AppStackPlanIpcRequest,
  type AppStackPrepareIpcResult,
  type AppStackPullIpcRequest,
  type AppStackPullIpcResult,
  type AppStackRefIpcRequest,
  type AppStackRemoveIpcRequest,
  type AppStackRemoveIpcResult,
  type AppStackRouteWire,
  type AppStackRoutesIpcRequest,
  type AppStackRoutesIpcResult,
  type AppStackStatusIpcResult,
  type AppStackStopIpcRequest,
  type AppStackStopIpcResult,
  type AppStackWritableSizesIpcResult,
  type ErrorCode,
} from "@hosting-panel/contracts";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort, ServiceLogLine, StackExecutorPort } from "@hosting-panel/executor-contracts";
import { computeAppStackComponentHash } from "@hosting-panel/hosting-domain";

// Scripted in-memory StackExecutorPort for unit tests; every DockerExecutorPort method is the simulator's.
// Components started without a fault are healthy at once; holdUnhealthy/setHealth script their probes.

export type FakeStackMethod = keyof StackExecutorPort;
export interface FakeStackCall {
  readonly method: FakeStackMethod;
  readonly componentKey?: string;
  readonly request: unknown;
}
interface FakeComponent {
  state: AppStackComponentObservation["state"];
  readonly componentHash: string;
  readonly revisionId: string;
  readonly healthcheck: boolean;
  /** False for a container built by an earlier release of the builder (#172): the next create replaces it. */
  bodyCurrent: boolean;
}
export interface FakeStackModel {
  readonly components: Map<string, FakeComponent>;
  networks: { internal: boolean; edge: boolean };
  readonly volumes: Set<string>;
  routes: AppStackRouteWire[];
}

const failure = (code: ErrorCode, reason: string | undefined, ambiguousOutcome: boolean, beforeChange = false): Error =>
  Object.assign(new Error("simulated executor failure"), {
    code,
    ambiguousOutcome,
    // The reason first, then the executor's mark that nothing was changed, as the executor sends them.
    details: [...(reason === undefined ? [] : [{ field: "stack", reason }]), ...(beforeChange ? [APP_STACK_REFUSED_BEFORE_CHANGE] : [])],
  });
const definite = (reason?: string, beforeChange = false, code?: ErrorCode): Error =>
  failure(
    code ?? (APP_STACK_EXECUTOR_REASON_CODES as Readonly<Record<string, ErrorCode>>)[reason ?? ""] ?? "DOCKER_ENGINE_UNAVAILABLE",
    reason,
    false,
    beforeChange,
  );
const hostnamesOf = (routes: readonly AppStackRouteWire[]): string[] => routes.flatMap((r) => r.hosts.map((h) => h.hostname)).sort();

export class FakeStackExecutor implements StackExecutorPort {
  public readonly isRuntimeAvailable = true;
  public readonly simulator = new InMemoryDockerSimulatorAdapter();
  /** Every stack call in order, with its request as received. */
  public readonly calls: FakeStackCall[] = [];
  public readonly stacks = new Map<string, FakeStackModel>();
  /** Volume keys removeAppStack keeps (reported in retainedVolumes) even with removeVolumes. */
  public readonly volumesInUse = new Set<string>();
  /** Scripted answers of resolveAppStackImage (reference -> "sha256:<hex>"). */
  public readonly imageDigests = new Map<string, string>();
  readonly #faults: { method: FakeStackMethod; mode: "definite" | "ambiguous"; reason?: string; beforeChange: boolean; code?: ErrorCode }[] = [];
  readonly #health = new Map<string, "healthy" | "unhealthy">();
  readonly #unhealthyReads = new Map<string, number>();
  readonly #notRunReads = new Map<string, number>();
  readonly #writable = new Map<string, number>();

  private constructor() {}

  /** A FakeStackExecutor that is also a full DockerExecutorPort (the simulator's methods, bound). */
  public static create(): FakeStackExecutor & DockerExecutorPort {
    const fake = new FakeStackExecutor();
    const sim = fake.simulator as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(InMemoryDockerSimulatorAdapter.prototype)) {
      const method = sim[name];
      if (name !== "constructor" && typeof method === "function" && !(name in fake)) {
        Object.assign(fake, { [name]: (method as (...args: unknown[]) => unknown).bind(sim) });
      }
    }
    return fake as FakeStackExecutor & DockerExecutorPort;
  }

  /**
   * The next call of `method` throws: "definite" before any effect, "ambiguous" (OPERATION_AMBIGUOUS) after it.
   * `beforeChange` makes a definite refusal carry the executor's mark that it changed nothing (a create refused early).
   * `code` is the code of a refusal that carries no reason (the executor's own safety checks), else the reason's own.
   */
  public failNext(
    method: FakeStackMethod,
    mode: "definite" | "ambiguous",
    reason?: string,
    options: { readonly beforeChange?: boolean; readonly code?: ErrorCode } = {},
  ): void {
    this.#faults.push({
      method,
      mode,
      beforeChange: options.beforeChange === true,
      ...(reason === undefined ? {} : { reason }),
      ...(options.code === undefined ? {} : { code: options.code }),
    });
  }

  /** A running component with a health check probes this way from now on. */
  public setHealth(componentKey: string, health: "healthy" | "unhealthy"): void {
    this.#health.set(componentKey, health);
  }

  /** The writable layer of the container of a component, as the Engine reports it (issue #47); a layer never set is not reported. */
  public setWritableBytes(componentKey: string, bytes: number): void {
    this.#writable.set(componentKey, bytes);
  }

  /** A running component with a health check probes unhealthy for the next `reads` status reads (default: always). */
  public holdUnhealthy(componentKey: string, reads = Number.POSITIVE_INFINITY): void {
    this.#unhealthyReads.set(componentKey, reads);
  }

  /**
   * A running component with a health check reads as its command check that has not finished its first run (unhealthy,
   * probe `not_run`, issue #365) for the next `reads` status reads (default: always).
   */
  public holdNotRun(componentKey: string, reads = Number.POSITIVE_INFINITY): void {
    this.#notRunReads.set(componentKey, reads);
  }

  #notRun(componentKey: string): boolean {
    const reads = this.#notRunReads.get(componentKey) ?? 0;
    if (reads <= 0) return false;
    this.#notRunReads.set(componentKey, reads - 1);
    return true;
  }

  /** The container of a component looks built by an earlier release of the builder, as one made before an update of the panel (#172). */
  public olderSettings(stackId: string, componentKey: string): void {
    const component = this.stack(stackId).components.get(componentKey);
    if (component === undefined) throw new Error(`no component ${componentKey}`);
    component.bodyCurrent = false;
  }

  public stack(stackId: string): FakeStackModel {
    let model = this.stacks.get(stackId);
    if (!model) {
      model = { components: new Map(), networks: { internal: false, edge: false }, volumes: new Set(), routes: [] };
      this.stacks.set(stackId, model);
    }
    return model;
  }

  async #call<T>(method: FakeStackMethod, request: unknown, effect: () => T, componentKey?: string): Promise<T> {
    this.calls.push({ method, request, ...(componentKey === undefined ? {} : { componentKey }) });
    const index = this.#faults.findIndex((f) => f.method === method);
    const fault = index < 0 ? undefined : this.#faults.splice(index, 1)[0];
    if (fault?.mode === "definite") throw definite(fault.reason, fault.beforeChange, fault.code);
    const result = effect();
    if (fault) throw failure("OPERATION_AMBIGUOUS", undefined, true);
    return result;
  }

  public pullAppStackImage(req: AppStackPullIpcRequest): Promise<AppStackPullIpcResult> {
    return this.#call("pullAppStackImage", req, () => ({ image: req.image, pulled: true }));
  }

  public prepareAppStack(req: AppStackPlanIpcRequest): Promise<AppStackPrepareIpcResult> {
    return this.#call("prepareAppStack", req, () => {
      const s = this.stack(req.plan.stackId);
      const edge = req.plan.ingress.length > 0;
      const networks: AppStackPrepareIpcResult["networks"] = [
        { role: "app_internal", created: !s.networks.internal },
        ...(edge ? [{ role: "app_edge" as const, created: !s.networks.edge }] : []),
      ];
      s.networks = { internal: true, edge: s.networks.edge || edge };
      const volumes = req.plan.volumes.map((v) => ({ volumeKey: v.key, created: !s.volumes.has(v.key) }));
      for (const v of req.plan.volumes) s.volumes.add(v.key);
      return { networks, volumes };
    });
  }

  /** A registry that knows every reference: `imageDigests` scripts an answer, otherwise the SHA-256 of the reference. */
  public resolveAppStackImage(req: AppStackImageResolveIpcRequest): Promise<AppStackImageResolveIpcResult> {
    return this.#call("resolveAppStackImage", req, () => ({
      image: req.image,
      digest: this.imageDigests.get(req.image) ?? `sha256:${createHash("sha256").update(req.image).digest("hex")}`,
    }));
  }

  public createAppStackComponents(req: AppStackCreateIpcRequest): Promise<AppStackCreateIpcResult> {
    return this.#call("createAppStackComponents", req, () => {
      const { plan, recreate } = req;
      const s = this.stack(plan.stackId);
      const components = plan.components.map((c) => {
        const componentHash = computeAppStackComponentHash(plan, c.key);
        const existing = s.components.get(c.key);
        // A recreation replaces the one named component, current or not, and leaves every other one as it is (#352).
        if (recreate !== undefined && c.key !== recreate) return { componentKey: c.key, outcome: "unchanged" as const };
        // An equal hash with an older body version is replaced like a changed one, as the executor does (#96).
        if (recreate === undefined && existing?.componentHash === componentHash && existing.bodyCurrent) return { componentKey: c.key, outcome: "unchanged" as const };
        s.components.set(c.key, { state: "created", componentHash, revisionId: plan.revisionId, healthcheck: c.healthcheck !== null, bodyCurrent: true });
        // The writable layer goes with the container it was written in.
        if (recreate !== undefined) this.#writable.delete(c.key);
        return { componentKey: c.key, outcome: existing ? ("replaced" as const) : ("created" as const) };
      });
      const removedComponents =
        recreate === undefined ? [...s.components.keys()].filter((k) => !plan.components.some((c) => c.key === k)).sort() : [];
      for (const key of removedComponents) s.components.delete(key);
      return { components, removedComponents };
    });
  }

  #start(req: AppStackComponentIpcRequest, restart: boolean): AppStackComponentActionIpcResult {
    const s = this.stack(req.plan.stackId);
    const component = s.components.get(req.componentKey);
    if (!component) throw failure("NOT_FOUND", undefined, false);
    const planned = req.plan.components.find((c) => c.key === req.componentKey);
    if ((planned?.dependsOn ?? []).some((d) => s.components.get(d)?.state !== "running")) throw definite("STACK_COMPONENT_NOT_READY");
    if (!restart && component.state === "running") return { componentKey: req.componentKey, outcome: "already_running" };
    // The executor restarts a component that loops and has secret files (#349) rather than starting it: Docker reads it
    // as running. One without secret files it leaves as it is.
    const repaired = !restart && component.state === "restarting";
    if (repaired && (planned?.secretFiles.length ?? 0) === 0) return { componentKey: req.componentKey, outcome: "already_running" };
    component.state = "running";
    return { componentKey: req.componentKey, outcome: restart || repaired ? "restarted" : "started" };
  }

  public startAppStackComponent(req: AppStackComponentIpcRequest): Promise<AppStackComponentActionIpcResult> {
    return this.#call("startAppStackComponent", req, () => this.#start(req, false), req.componentKey);
  }

  public restartAppStackComponent(req: AppStackComponentIpcRequest): Promise<AppStackComponentActionIpcResult> {
    return this.#call("restartAppStackComponent", req, () => this.#start(req, true), req.componentKey);
  }

  public stopAppStack(req: AppStackStopIpcRequest): Promise<AppStackStopIpcResult> {
    return this.#call("stopAppStack", req, () => ({
      components: [...this.stack(req.stackId).components.entries()].reverse().map(([componentKey, c]) => {
        const running = c.state === "running" || c.state === "restarting";
        if (running) c.state = "exited";
        return { componentKey, outcome: running ? ("stopped" as const) : ("already_stopped" as const) };
      }),
    }));
  }

  #routes(stackId: string, routes: AppStackRouteWire[]): AppStackRoutesIpcResult {
    const s = this.stack(stackId);
    const changed = JSON.stringify(s.routes) !== JSON.stringify(routes);
    s.routes = routes;
    return { routeCount: routes.length, hostnames: hostnamesOf(routes), changed };
  }

  public publishAppStackRoutes(req: AppStackRoutesIpcRequest): Promise<AppStackRoutesIpcResult> {
    return this.#call("publishAppStackRoutes", req, () => this.#routes(req.plan.stackId, req.routes));
  }

  public unpublishAppStackRoutes(req: AppStackRefIpcRequest): Promise<AppStackRoutesIpcResult> {
    return this.#call("unpublishAppStackRoutes", req, () => this.#routes(req.stackId, []));
  }

  public removeAppStack(req: AppStackRemoveIpcRequest): Promise<AppStackRemoveIpcResult> {
    return this.#call("removeAppStack", req, () => {
      const s = this.stack(req.stackId);
      const removedComponents = [...s.components.keys()].sort();
      const removedNetworks: AppStackRemoveIpcResult["removedNetworks"] = [
        ...(s.networks.internal ? (["app_internal"] as const) : []),
        ...(s.networks.edge ? (["app_edge"] as const) : []),
      ];
      const volumes = [...s.volumes].sort();
      const removedVolumes = req.removeVolumes ? volumes.filter((v) => !this.volumesInUse.has(v)) : [];
      s.components.clear();
      s.networks = { internal: false, edge: false };
      s.routes = [];
      for (const v of removedVolumes) s.volumes.delete(v);
      return { removedComponents, removedNetworks, removedVolumes, retainedVolumes: volumes.filter((v) => !removedVolumes.includes(v)) };
    });
  }

  /** Applications each database is attached to (ADR-0039). */
  public readonly links = new Map<string, Set<string>>();

  public syncAppStackLinks(req: AppStackLinksIpcRequest): Promise<AppStackLinksIpcResult> {
    return this.#call(
      "syncAppStackLinks",
      req,
      () => {
        const attached = this.links.get(req.stackId) ?? new Set<string>();
        this.links.set(req.stackId, attached);
        if (!this.stack(req.stackId).components.has(req.componentKey)) {
          return { container: false, links: req.consumerStackIds.map((consumerStackId) => ({ consumerStackId, outcome: "pending" as const })), disconnected: [] };
        }
        const disconnected = [...attached].filter((id) => !req.consumerStackIds.includes(id)).sort();
        for (const id of disconnected) attached.delete(id);
        const links = req.consumerStackIds.map((consumerStackId) => {
          if (attached.has(consumerStackId)) return { consumerStackId, outcome: "already_connected" as const };
          if (!this.stack(consumerStackId).networks.internal) return { consumerStackId, outcome: "pending" as const };
          attached.add(consumerStackId);
          return { consumerStackId, outcome: "connected" as const };
        });
        return { container: true, links, disconnected };
      },
      req.componentKey,
    );
  }

  public removeAppStackComponents(req: AppStackComponentsRemoveIpcRequest): Promise<AppStackComponentsRemoveIpcResult> {
    return this.#call("removeAppStackComponents", req, () => {
      const s = this.stack(req.plan.stackId);
      return { removedComponents: req.componentKeys.filter((k) => s.components.delete(k)).sort() };
    });
  }

  #unhealthy(componentKey: string): boolean {
    const scripted = this.#health.get(componentKey);
    if (scripted !== undefined) return scripted === "unhealthy";
    const reads = this.#unhealthyReads.get(componentKey) ?? 0;
    if (reads <= 0) return false;
    this.#unhealthyReads.set(componentKey, reads - 1);
    return true;
  }

  public getAppStackStatus(req: AppStackRefIpcRequest): Promise<AppStackStatusIpcResult> {
    return this.#call("getAppStackStatus", req, () => {
      const s = this.stack(req.stackId);
      const components = [...s.components.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([componentKey, c]): AppStackComponentObservation => {
          const running = c.state === "running";
          const notRun = running && c.healthcheck && this.#notRun(componentKey);
          const health = !running ? "stopped" : notRun || (c.healthcheck && this.#unhealthy(componentKey)) ? "unhealthy" : "healthy";
          return {
            componentKey,
            state: c.state,
            health,
            probe: !running || notRun ? "not_run" : !c.healthcheck ? "none" : health === "healthy" ? "passed" : "failed",
            componentHash: c.componentHash,
            revisionId: c.revisionId,
            startedAt: running ? new Date(0).toISOString() : null,
            restartCount: 0,
            exitCode: c.state === "exited" ? 0 : null,
            oomKilled: false,
            bodyCurrent: c.bodyCurrent,
          };
        });
      return {
        stackId: req.stackId,
        observedAt: new Date().toISOString(),
        components,
        networks: { ...s.networks },
        volumes: [...s.volumes].sort(),
        routes: { published: s.routes.length > 0, hostnames: hostnamesOf(s.routes) },
      };
    });
  }

  public getAppStackWritableSizes(req: AppStackRefIpcRequest): Promise<AppStackWritableSizesIpcResult> {
    return this.#call("getAppStackWritableSizes", req, () => ({
      components: [...this.stack(req.stackId).components.keys()]
        .sort()
        .map((componentKey) => ({ componentKey, writableBytes: this.#writable.get(componentKey) ?? null })),
    }));
  }

  public getAppStackComponentLogs(req: AppStackLogsIpcRequest): Promise<readonly ServiceLogLine[]> {
    return this.#call("getAppStackComponentLogs", req, () => [], req.componentKey);
  }
}
