import {
  APP_STACK_REFUSED_BEFORE_CHANGE,
  APP_STACK_STEP_KEYS,
  AppStackRouteWireSchema,
  ERROR_CODES,
  type AppStackComponentHealth,
  type AppStackComponentObservation,
  type AppStackPlanComponentV1,
  type AppStackStatus,
  type AppStackStatusIpcResult,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import type { AppStackDomainRow } from "@hosting-panel/database";
import { ExecutorIpcClientError, appStackContainerName, assertAppStackPayloadHardening } from "@hosting-panel/docker-executor";
import { computeAppStackComponentHash } from "@hosting-panel/hosting-domain";
import { describe, expect, it } from "vitest";
import {
  APP_STACK_FAILURE,
  APP_STACK_NO_ADDRESS_TEXT,
  APP_STACK_ROUTES_KEY_PREFIX,
  APP_STACK_RUNTIME_PROBLEMS,
  APP_STACK_STEP_DONE_TEXT,
  APP_STACK_STEP_FAILED_TEXT,
  APP_STACK_STEP_RUNNING_TEXT,
  APP_STACK_STEP_SKIPPED_TEXT,
  APP_STACK_START_INCOMPLETE_TEXT,
  APP_STACK_UNCERTAIN_TEXT,
  appStackAggregate,
  appStackCreateRefusedBeforeChange,
  appStackDisplayStatus,
  appStackEssentialKeys,
  appStackFailureOf,
  appStackHealthRows,
  appStackProblemOf,
  appStackRecordedHealth,
  appStackRecoveryAwaitsCheck,
  appStackRecoveryVerdict,
  appStackReplacedComponents,
  appStackRestartSet,
  appStackRoutePlan,
  appStackRoutePlanKeeping,
  appStackRoutesHash,
  appStackRoutesHealthOnly,
  appStackRoutesRefresh,
  appStackSettleTarget,
} from "../src/app-stacks/app-stack-runtime-policy.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";

const NOW = new Date("2026-11-22T12:00:00.000Z");
const IMAGE = `registry.test/acme/web@sha256:${"c".repeat(64)}`;

function component(key: string, dependsOn: string[] = [], patch: Partial<AppStackPlanComponentV1> = {}): AppStackPlanComponentV1 {
  return {
    key,
    image: IMAGE,
    runAsUser: null,
    argv: null,
    environment: [],
    secretFiles: [],
    resources: { cpuMilli: 250, memoryBytes: "134217728" },
    expose: [8080, 9000],
    dependsOn,
    volumes: [],
    healthcheck: { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
    ...patch,
  };
}

function plan(components: AppStackPlanComponentV1[], ingress: ApprovedStackPlan["ingress"] = []): ApprovedStackPlan {
  return {
    schemaVersion: 1,
    stackId: "stk_0123456789abcdef",
    organizationId: "org_acme",
    hostAllocationId: "alloc_0123456789abcdef",
    templateVersionId: "atv_0123456789abcdef",
    revisionId: "astr_0123456789abcdef",
    planHash: "0".repeat(64),
    components,
    volumes: [],
    ingress,
  };
}

function seen(
  componentKey: string,
  state: AppStackComponentObservation["state"] = "running",
  health: AppStackComponentObservation["health"] = "healthy",
  componentHash: string | null = null,
): AppStackComponentObservation {
  return {
    componentKey,
    state,
    health,
    probe: "passed",
    componentHash,
    revisionId: null,
    startedAt: null,
    restartCount: 0,
    exitCode: null,
    oomKilled: false,
  };
}

/** A running component whose command check has not finished its first run: not healthy, and the probe not run (#365). */
function notRun(componentKey: string): AppStackComponentObservation {
  return { ...seen(componentKey, "running", "unhealthy"), probe: "not_run" };
}

function observed(components: AppStackComponentObservation[], patch: Partial<AppStackStatusIpcResult> = {}): AppStackStatusIpcResult {
  return {
    stackId: "stk_0123456789abcdef",
    observedAt: NOW.toISOString(),
    components,
    networks: { internal: true, edge: true },
    volumes: [],
    routes: { published: true, hostnames: [] },
    ...patch,
  };
}

function domain(hostname: string, componentKey: string, internalPort: number, patch: Partial<AppStackDomainRow> = {}): AppStackDomainRow {
  return {
    id: `asd_${hostname}`,
    stackId: "stk_0123456789abcdef",
    organizationId: "org_acme",
    componentKey,
    internalPort,
    hostname,
    status: "pending",
    dnsStatus: "ok",
    dnsObserved: { a: [], aaaa: [] },
    dnsCheckedAt: null,
    dnsNextCheckAt: NOW,
    dnsAttempts: 0,
    certStatus: "none",
    certProblem: null,
    certChallenge: "http-01",
    certRequestedAt: null,
    certRetryAt: null,
    certAttempts: 0,
    certExpiresAt: null,
    certTrusted: true,
    redirectToDomainId: null,
    compression: false,
    accessUsername: null,
    accessPasswordHash: null,
    pathRoutes: [],
    createdAt: NOW,
    updatedAt: NOW,
    removalRequestedAt: null,
    isPrimary: false,
    ...patch,
  };
}

const BANNED = /container|image|volume|service|network|template/i;

/** What the executor throws when a container body lost a hardening property: the code and no reason. */
function hardeningRefusal(): unknown {
  try {
    assertAppStackPayloadHardening(
      {
        Labels: { "io.hostingpanel.stack_id": "stk_0123456789abcdef", "io.hostingpanel.app_component": "web" },
        HostConfig: {},
        Surplus: true,
      } as never,
      { secretsRootDir: "/run/hosting-panel/secrets" },
    );
  } catch (err) {
    return err;
  }
  throw new Error("the hardening check did not refuse the body");
}

/** What the executor throws for a name it will not use: the code and no reason. */
function nameRefusal(): unknown {
  try {
    appStackContainerName("not a stack id", "web");
  } catch (err) {
    return err;
  }
  throw new Error("the name check did not refuse the name");
}

describe("fixed texts, problems and codes", () => {
  it("tells a customer a refusal for a busy application is for later, in words, not an outage (#324)", () => {
    const { code, text } = APP_STACK_FAILURE.STACK_BUSY;
    expect(code).toBe("RESOURCE_LOCKED");
    expect(text).toMatch(/wait/i);
    expect(text).toMatch(/try again/i);
    expect(text).not.toMatch(/unavailable|administrator/i);
  });

  it("tells a customer whose delete was refused that the application may already be stopped, and that asking again finishes it (#324)", () => {
    // A delete refused at the stop leaves the routes withdrawn, one refused at the removal leaves the application stopped:
    // the sentence for the stops and the restarts, "nothing changed", would not be true for it.
    const { text } = APP_STACK_FAILURE.STACK_BUSY;
    expect(text).toMatch(/delete/i);
    expect(text).toMatch(/already be stopped or unreachable/i);
    expect(text).toMatch(/asking for the delete again finishes it/i);
    expect(text).not.toMatch(BANNED);
  });

  it("never names the machinery in a customer text", () => {
    expect(Object.keys(APP_STACK_STEP_DONE_TEXT)).toEqual([...APP_STACK_STEP_KEYS]);
    const texts = [
      ...Object.values(APP_STACK_STEP_DONE_TEXT),
      APP_STACK_STEP_RUNNING_TEXT,
      APP_STACK_STEP_FAILED_TEXT,
      APP_STACK_STEP_SKIPPED_TEXT,
      APP_STACK_NO_ADDRESS_TEXT,
      APP_STACK_START_INCOMPLETE_TEXT,
      APP_STACK_UNCERTAIN_TEXT,
      ...Object.values(APP_STACK_FAILURE).map((f) => f.text),
    ];
    for (const text of texts) expect(BANNED.test(text), text).toBe(false);
  });

  it("tells a customer that a refusal of the server's own safety checks is the administrator's to look into, and that nothing was done (#335)", () => {
    const { code, text } = APP_STACK_FAILURE.STACK_SAFETY_REFUSED;
    // The same code as the refusal it replaces, so the HTTP status does not change.
    expect(code).toBe("HOST_POLICY_DENIED");
    expect(text).toMatch(/this server refused/i);
    expect(text).toMatch(/this action was not done/i);
    expect(text).toMatch(/contact the server administrator/i);
    expect(text).not.toMatch(/not allowed|does not allow|try again|retry/i);
    expect(text).not.toMatch(BANNED);
    expect(text).not.toBe(APP_STACK_FAILURE.STACK_IMAGE_NOT_ALLOWED.text);
  });

  it("tells a customer a full range of addresses is the administrator's to fix, that nothing was done, and never to try again (#99)", () => {
    const { code, text } = APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL;
    expect(code).toBe("HOST_POLICY_DENIED");
    expect(text).toMatch(/no room left/i);
    expect(text).toMatch(/this action was not done/i);
    expect(text).toMatch(/contact the server administrator/i);
    expect(text).not.toMatch(/try again|retry|not allowed|does not allow/i);
    expect(text).not.toMatch(BANNED);
    // It is not the sentence of a safety refusal, and not the one of an engine that did not answer.
    expect(text).not.toBe(APP_STACK_FAILURE.STACK_SAFETY_REFUSED.text);
    expect(text).not.toBe(APP_STACK_FAILURE.DOCKER_ENGINE_UNAVAILABLE.text);
  });

  describe("a delete that was refused after it began (#325)", () => {
    const ADMIN_REFUSALS = ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_PLAN_HASH_MISMATCH", "STACK_SAFETY_REFUSED"] as const;

    it.each(ADMIN_REFUSALS)("tells a delete refused at its stop or its removal with %s that it may be stopped and that asking again finishes it", (problem) => {
      for (const step of ["stop", "remove"] as const) {
        const { code, text } = appStackFailureOf(problem, "stack.delete", step);
        expect(code).toBe(APP_STACK_FAILURE[problem].code);
        expect(text).toMatch(/already be stopped or unreachable/i);
        expect(text).toMatch(/asking for the delete again finishes it/i);
        expect(text).toMatch(/contact the server administrator/i);
        expect(text).not.toMatch(/this action was not done/i);
        expect(text).not.toMatch(/not allowed|does not allow/i);
        expect(text).not.toMatch(BANNED);
        expect(text).not.toBe(APP_STACK_FAILURE[problem].text);
      }
    });

    it.each(ADMIN_REFUSALS)("keeps %s as it is for a delete refused before it did anything, and for every other action", (problem) => {
      const base = APP_STACK_FAILURE[problem];
      for (const step of ["validate", "unpublish", "settle", null, undefined] as const) {
        expect(appStackFailureOf(problem, "stack.delete", step)).toEqual(base);
      }
      for (const kind of ["stack.deploy", "stack.upgrade", "stack.rollback", "stack.start", "stack.restart", "stack.stop"]) {
        for (const step of ["stop", "remove", "create"] as const) expect(appStackFailureOf(problem, kind, step)).toEqual(base);
      }
      expect(base.text).toMatch(/this action was not done/i);
    });

    it("changes no other problem: a busy application already says it for itself, and an engine that failed says nothing of what was done", () => {
      for (const problem of APP_STACK_RUNTIME_PROBLEMS) {
        if ((ADMIN_REFUSALS as readonly string[]).includes(problem)) continue;
        for (const step of ["stop", "remove"] as const) expect(appStackFailureOf(problem, "stack.delete", step)).toEqual(APP_STACK_FAILURE[problem]);
      }
    });
  });

  it("maps every problem to a well-formed code and an existing error code", () => {
    expect(Object.keys(APP_STACK_FAILURE)).toEqual([...APP_STACK_RUNTIME_PROBLEMS]);
    for (const problem of APP_STACK_RUNTIME_PROBLEMS) {
      expect(problem).toMatch(/^[A-Z][A-Z0-9_]{0,63}$/);
      expect(ERROR_CODES).toContain(APP_STACK_FAILURE[problem].code);
    }
  });

  it("tells a customer the folder is the administrator's to cover, with no retry and no folder name (#98)", () => {
    const { code, text } = APP_STACK_FAILURE.STACK_IMAGE_VOLUME_UNCOVERED;
    expect(code).toBe("HOST_POLICY_DENIED");
    expect(text).toMatch(/administrator/i);
    expect(text).not.toMatch(/try again|retry/i);
    expect(text).not.toContain("/");
  });

  it("tells a missing image is the administrator's to put back: nothing is pulled by a recreation, so no retry (#352)", () => {
    const { code, text } = APP_STACK_FAILURE.STACK_IMAGE_MISSING;
    expect(code).toBe("HOST_POLICY_DENIED");
    expect(text).toMatch(/administrator/i);
    expect(text).not.toMatch(/try again|retry/i);
    expect(text).toMatch(/this action was not done/i);
  });

  it.each([
    ["an executor reason", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "image", message: "x", reason: "STACK_IMAGE_NOT_ALLOWED" }]), "STACK_IMAGE_NOT_ALLOWED"],
    // The executor's image refusal has the not-found code: the reason keeps it from reading as an outage to retry (#352).
    ["an image the server no longer holds", new ExecutorIpcClientError("refused", "NOT_FOUND", 404, false, [{ field: "image", message: "x", reason: "STACK_IMAGE_MISSING" }]), "STACK_IMAGE_MISSING"],
    ["a control-plane reason", new ControlPlaneError("VALIDATION_ERROR", "x", { details: [{ field: "s", message: "x", reason: "STACK_SECRET_MISSING" }] }), "STACK_SECRET_MISSING"],
    ["an image folder no volume covers wins over the code that would read as not allowed", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "image", message: "The image of component web declares the folder /data and no volume of the component is mounted at exactly that folder", reason: "STACK_IMAGE_VOLUME_UNCOVERED" }]), "STACK_IMAGE_VOLUME_UNCOVERED"],
    // A full range of network addresses is its own problem, not a safety refusal or an outage (#99).
    ["a full range of network addresses, as it arrives over the wire", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "network", message: "x", reason: "STACK_NETWORK_RANGE_FULL" }]), "STACK_NETWORK_RANGE_FULL"],
    ["a reason that wins over the code", new ExecutorIpcClientError("busy", "RESOURCE_LOCKED", 409, false, [{ field: "v", message: "x", reason: "STACK_VOLUME_IN_USE" }]), "STACK_VOLUME_IN_USE"],
    ["a task that runs is a problem of its own, not an outage", new ExecutorIpcClientError("busy", "RESOURCE_LOCKED", 409, false, [{ field: "stack", message: "x", reason: "STACK_BUSY" }]), "STACK_BUSY"],
    // The simulator of the executor has no wire: its refusal carries the reason on the error itself (#324).
    ["a refusal that carries its reason and no details", Object.assign(new Error("busy"), { code: "RESOURCE_LOCKED", reason: "STACK_BUSY" }), "STACK_BUSY"],
    ["a reason of the error that is not a problem falls back to the code", Object.assign(new Error("x"), { code: "HOST_POLICY_DENIED", reason: "TLS_VERSION_MISSING" }), "STACK_SAFETY_REFUSED"],
    ["an unknown reason falls back to the code", new ExecutorIpcClientError("x", "HOST_POLICY_DENIED", 403, false, [{ field: "t", message: "x", reason: "TLS_VERSION_MISSING" }]), "STACK_SAFETY_REFUSED"],
    // The executor's own safety checks refuse with the code and no reason (#335): they are not about the software's list.
    ["a refusal of the executor's hardening check, as the executor throws it", hardeningRefusal(), "STACK_SAFETY_REFUSED"],
    ["a refusal of the executor's name check, as the executor throws it", nameRefusal(), "STACK_SAFETY_REFUSED"],
    ["a refusal with no reason, as it arrives over the wire", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, []), "STACK_SAFETY_REFUSED"],
    ["VALIDATION_ERROR", new ControlPlaneError("VALIDATION_ERROR", "x"), "STACK_TEMPLATE_INVALID"],
    ["NOT_SUPPORTED", new ControlPlaneError("NOT_SUPPORTED", "x"), "STACK_UNSUPPORTED_FEATURE"],
    ["a message with a secret", new ExecutorIpcClientError("password=hunter2", "DOCKER_ENGINE_UNAVAILABLE", 502, true), "DOCKER_ENGINE_UNAVAILABLE"],
    ["a plain error", new Error("STACK_SECRET_MISSING password=hunter2"), "DOCKER_ENGINE_UNAVAILABLE"],
    ["not an error", null, "DOCKER_ENGINE_UNAVAILABLE"],
    // The executor's mark that nothing was changed (#111) is a detail like another: it never moves the problem.
    [
      "a reason followed by the mark",
      new ExecutorIpcClientError("refused", "RESOURCE_LOCKED", 409, false, [{ field: "stack", message: "x", reason: "STACK_VOLUME_IN_USE" }, APP_STACK_REFUSED_BEFORE_CHANGE]),
      "STACK_VOLUME_IN_USE",
    ],
    ["the mark alone on a policy refusal", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [APP_STACK_REFUSED_BEFORE_CHANGE]), "STACK_SAFETY_REFUSED"],
    ["the mark alone on an engine failure", new ExecutorIpcClientError("x", "DOCKER_ENGINE_UNAVAILABLE", 502, false, [APP_STACK_REFUSED_BEFORE_CHANGE]), "DOCKER_ENGINE_UNAVAILABLE"],
  ])("appStackProblemOf: %s", (_name, err, problem) => {
    const result = appStackProblemOf(err);
    expect(result).toBe(problem);
    expect(result).not.toContain("hunter2");
  });

  it.each([
    ["the mark alone", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [APP_STACK_REFUSED_BEFORE_CHANGE]), true],
    [
      "the mark after a reason",
      new ExecutorIpcClientError("refused", "NOT_FOUND", 404, false, [{ message: "x", reason: "STACK_IMAGE_MISSING" }, APP_STACK_REFUSED_BEFORE_CHANGE]),
      true,
    ],
    ["a copy of the mark, as it travels", new ExecutorIpcClientError("refused", "RESOURCE_LOCKED", 409, false, [{ field: "stage", message: "before_change" }]), true],
    ["a refusal that says nothing about it", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "image", message: "x", reason: "STACK_IMAGE_NOT_ALLOWED" }]), false],
    ["no detail at all", new ExecutorIpcClientError("refused", "DOCKER_ENGINE_UNAVAILABLE", 502, false, []), false],
    ["another stage", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "stage", message: "after_change" }]), false],
    ["the same words under another field", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "note", message: "before_change" }]), false],
    ["the words in a reason or a message", new ExecutorIpcClientError("before_change", "HOST_POLICY_DENIED", 403, false, [{ field: "stage", message: "x", reason: "before_change" }]), false],
    // The simulated engine has no wire: its refusal carries the mark on the error itself, as it carries its reason (#324).
    ["the mark on the error itself", Object.assign(new Error("refused"), { code: "HOST_POLICY_DENIED", beforeChange: true }), true],
    ["the mark on the error itself and no details", Object.assign(new Error("refused"), { details: [], beforeChange: true }), true],
    ["the mark on the error itself is false", Object.assign(new Error("refused"), { beforeChange: false }), false],
    ["the mark on the error itself as the word true", Object.assign(new Error("refused"), { beforeChange: "true" }), false],
    ["the mark on the error itself as a number", Object.assign(new Error("refused"), { beforeChange: 1 }), false],
    ["the mark on the error itself as an object", Object.assign(new Error("refused"), { beforeChange: {} }), false],
    ["details that are not a list", Object.assign(new Error("x"), { details: APP_STACK_REFUSED_BEFORE_CHANGE }), false],
    ["a plain error", new Error("before_change"), false],
    ["not an error", null, false],
    ["nothing", undefined, false],
  ])("appStackCreateRefusedBeforeChange: %s", (_name, err, marked) => {
    expect(appStackCreateRefusedBeforeChange(err)).toBe(marked);
  });
});

describe("components", () => {
  it("appStackEssentialKeys: ingress targets, or every component without ingress", () => {
    const web = component("web");
    const cache = component("cache");
    expect([...appStackEssentialKeys(plan([cache, web], [{ componentKey: "web", port: 8080 }]))]).toEqual(["web"]);
    expect([...appStackEssentialKeys(plan([cache, web]))]).toEqual(["cache", "web"]);
  });

  it("appStackEssentialKeys: what an ingress target depends on, through any number of components, is essential too (#356)", () => {
    const database = component("database");
    const queue = component("queue");
    const search = component("search", ["database"]);
    const wordpress = component("wordpress", ["database", "queue"]);
    const proxy = component("proxy", ["wordpress"]);
    const cache = component("cache");
    const keys = (ingress: string) =>
      [...appStackEssentialKeys(plan([cache, database, queue, search, wordpress, proxy], [{ componentKey: ingress, port: 8080 }]))].sort();
    // The database is behind WordPress: with it stopped every visitor gets an error although port 80 still answers.
    expect(keys("wordpress")).toEqual(["database", "queue", "wordpress"]);
    expect(keys("proxy")).toEqual(["database", "proxy", "queue", "wordpress"]);
    // #300: a component no ingress target depends on stays non-essential, whatever depends on the same things it does.
    expect(keys("wordpress")).not.toContain("cache");
    expect(keys("wordpress")).not.toContain("search");
    expect(keys("database")).toEqual(["database"]);
  });

  it("appStackEssentialKeys: a plan with two ingress targets keeps both and what each depends on", () => {
    const database = component("database");
    const wordpress = component("wordpress", ["database"]);
    const admin = component("admin", ["database"]);
    const cache = component("cache");
    const essential = appStackEssentialKeys(
      plan([cache, database, wordpress, admin], [{ componentKey: "wordpress", port: 8080 }, { componentKey: "admin", port: 9000 }]),
    );
    expect([...essential].sort()).toEqual(["admin", "database", "wordpress"]);
  });

  it.each([
    [undefined, "waiting", "missing"],
    [seen("web", "running", "healthy"), "final", "healthy"],
    [seen("web", "running", "unhealthy"), "waiting", "starting"],
    [seen("web", "running", "unhealthy"), "final", "unhealthy"],
    [seen("web", "running", "unhealthy"), "observer", "unhealthy"],
    [seen("web", "restarting", "unhealthy"), "waiting", "starting"],
    [seen("web", "restarting", "unhealthy"), "observer", "unhealthy"],
    [seen("web", "created", "stopped"), "waiting", "stopped"],
    [seen("web", "exited", "stopped"), "final", "stopped"],
    [seen("web", "dead", "stopped"), "observer", "stopped"],
    // #365: a command check that has not finished its first run is not a failed one. A wait reads it as starting, as for
    // any component that is not ready; a read between operations records that nothing is known, which starts no trouble.
    [notRun("web"), "waiting", "starting"],
    [notRun("web"), "final", "unknown"],
    [notRun("web"), "observer", "unknown"],
    // A restarting container has not run a check either, and it is trouble.
    [{ ...seen("web", "restarting", "unhealthy"), probe: "not_run" }, "observer", "unhealthy"],
    // A check that ran and failed is still a failed one.
    [{ ...notRun("web"), probe: "failed" }, "observer", "unhealthy"],
  ] as const)("appStackRecordedHealth(%o, %s) = %s", (observation, phase, health) => {
    expect(appStackRecordedHealth(observation, phase)).toBe(health);
  });

  it.each([
    // #367: a check that has not run, in a container that keeps restarting, is trouble at a read between operations...
    [notRun("web"), "observer", true, "unhealthy"],
    [notRun("web"), "final", true, "unhealthy"],
    // ...but never in a wait, which reads any component that is not ready as starting, nor when it is not looping.
    [notRun("web"), "waiting", true, "starting"],
    [notRun("web"), "observer", false, "unknown"],
    // Looping changes nothing for a component that is not waiting for its first check.
    [seen("web", "running", "healthy"), "observer", true, "healthy"],
    [seen("web", "exited", "stopped"), "observer", true, "stopped"],
  ] as const)("appStackRecordedHealth(%o, %s, looping %s) = %s", (observation, phase, looping, health) => {
    expect(appStackRecordedHealth(observation, phase, looping)).toBe(health);
  });

  it("appStackHealthRows: only the components named as looping record a check that has not run as unhealthy (#367)", () => {
    const p = plan([component("db"), component("web", ["db"])]);
    const both = observed([notRun("db"), notRun("web")]);
    expect(appStackHealthRows(p, both, "observer", new Set(["web"]))).toEqual([
      { componentKey: "db", health: "unknown" },
      { componentKey: "web", health: "unhealthy" },
    ]);
    expect(appStackHealthRows(p, both, "observer")).toEqual([
      { componentKey: "db", health: "unknown" },
      { componentKey: "web", health: "unknown" },
    ]);
  });

  it("appStackHealthRows: one row per plan component in plan order, absent ones missing", () => {
    const p = plan([component("db"), component("web", ["db"])]);
    expect(appStackHealthRows(p, observed([seen("web", "running", "unhealthy")]), "waiting")).toEqual([
      { componentKey: "db", health: "missing", bodyCurrent: null },
      { componentKey: "web", health: "starting" },
    ]);
  });

  it("appStackHealthRows: the settings of a container are what the reading said, nothing when it said nothing, cleared when the container is gone (#172)", () => {
    const p = plan([component("db"), component("web", ["db"]), component("cache")]);
    const rows = appStackHealthRows(
      p,
      observed([{ ...seen("db"), bodyCurrent: false }, { ...seen("web"), bodyCurrent: true }]),
      "final",
    );
    // An older executor does not say: the key is absent, so the stored value is left alone.
    expect(rows.map((r) => ({ ...r, hasKey: "bodyCurrent" in r }))).toEqual([
      { componentKey: "db", health: "healthy", bodyCurrent: false, hasKey: true },
      { componentKey: "web", health: "healthy", bodyCurrent: true, hasKey: true },
      { componentKey: "cache", health: "missing", bodyCurrent: null, hasKey: true },
    ]);
    const silent = appStackHealthRows(p, observed([seen("db")]), "final");
    expect("bodyCurrent" in silent[0]!).toBe(false);
  });

  it("appStackAggregate: essential, accessory, routes", () => {
    const p = plan([component("cache"), component("database"), component("web", ["database"])], [{ componentKey: "web", port: 8080 }]);
    const health = (web: AppStackComponentHealth, cache: AppStackComponentHealth, database: AppStackComponentHealth = "healthy") =>
      new Map([["web", web], ["cache", cache], ["database", database]]);
    expect(appStackAggregate({ plan: p, health: health("unhealthy", "healthy"), domainCount: 1, routesPublished: true })).toBe("failed");
    expect(appStackAggregate({ plan: p, health: health("healthy", "unhealthy"), domainCount: 1, routesPublished: true })).toBe("degraded");
    expect(appStackAggregate({ plan: p, health: health("healthy", "healthy"), domainCount: 1, routesPublished: false })).toBe("degraded");
    expect(appStackAggregate({ plan: p, health: health("healthy", "healthy"), domainCount: 0, routesPublished: false })).toBe("running");
    // #356: the web component still answers, but the database behind it is stopped: the application does not work.
    expect(appStackAggregate({ plan: p, health: health("healthy", "healthy", "stopped"), domainCount: 1, routesPublished: true })).toBe("failed");
  });
});

describe("replaced and restarted components", () => {
  const chain = plan([component("db"), component("api", ["db"]), component("web", ["api"])]);

  it("a changed dependency is replaced and its dependents are restarted", () => {
    const next = plan([component("db", [], { argv: ["serve"] }), component("api", ["db"]), component("web", ["api"])]);
    const replaced = appStackReplacedComponents(chain, next);
    expect(replaced).toEqual(["db"]);
    expect(appStackRestartSet(next, replaced)).toEqual(["api", "web"]);
  });

  it("a first deploy replaces everything and restarts nothing", () => {
    const replaced = appStackReplacedComponents(null, chain);
    expect(replaced).toEqual(["db", "api", "web"]);
    expect(appStackRestartSet(chain, replaced)).toEqual([]);
  });

  it("identical plans change nothing; a new component is replaced", () => {
    expect(appStackReplacedComponents(chain, plan([...(chain.components as AppStackPlanComponentV1[])]))).toEqual([]);
    expect(appStackRestartSet(chain, [])).toEqual([]);
    const grown = plan([...(chain.components as AppStackPlanComponentV1[]), component("worker", ["db"])]);
    expect(appStackReplacedComponents(chain, grown)).toEqual(["worker"]);
  });
});

describe("routes", () => {
  const p = plan([component("admin"), component("web")], [
    { componentKey: "admin", port: 9000 },
    { componentKey: "web", port: 8080 },
  ]);
  const all = new Set(["admin", "web"]);
  const future = new Date(NOW.getTime() + 86_400_000);

  it("groups rows by ingress target, sorted, and counts orphans", () => {
    const { entries, orphaned } = appStackRoutePlan({
      plan: p,
      domains: [
        domain("www.example.com", "web", 8080),
        domain("admin.example.com", "admin", 9000),
        domain("app.example.com", "web", 8080),
        domain("stray.example.com", "web", 9000),
      ],
      include: all,
      now: NOW,
      acmeEnabled: true,
    });
    expect(orphaned).toBe(1);
    expect(entries.map((e) => [e.componentKey, e.internalPort, e.hosts.map((h) => h.hostname)])).toEqual([
      ["admin", 9000, ["admin.example.com"]],
      ["web", 8080, ["www.example.com", "app.example.com"]],
    ]);
    for (const host of entries.flatMap((e) => e.hosts)) {
      expect(host.redirectTo).toBeNull();
      expect(host).not.toHaveProperty("source");
    }
  });

  it("include drops a target; an empty plan has no entries", () => {
    const { entries } = appStackRoutePlan({
      plan: p,
      domains: [domain("admin.example.com", "admin", 9000), domain("www.example.com", "web", 8080)],
      include: new Set(["web"]),
      now: NOW,
      acmeEnabled: true,
    });
    expect(entries.map((e) => e.componentKey)).toEqual(["web"]);
    expect(appStackRoutePlan({ plan: p, domains: [], include: all, now: NOW, acmeEnabled: true }).entries).toEqual([]);
  });

  it.each([
    [{ certStatus: "active", certExpiresAt: future }, true, { tls: true, httpsRedirect: true }],
    [{ certStatus: "none" }, true, { tls: false, httpsRedirect: false }],
    [{ certStatus: "active", certExpiresAt: future }, false, { tls: false, httpsRedirect: false }],
    [{ certStatus: "requested", certChallenge: "dns-01" }, true, { tls: true, httpsRedirect: false, challenge: "dns-01" }],
  ] as const)("host flags for %o (acme %s)", (patch, acmeEnabled, flags) => {
    const { entries } = appStackRoutePlan({
      plan: p,
      domains: [domain("www.example.com", "web", 8080, patch)],
      include: all,
      now: NOW,
      acmeEnabled,
    });
    expect(entries[0]?.hosts).toEqual([{ hostname: "www.example.com", redirectTo: null, ...flags }]);
  });

  it("appStackRoutesHash: independent of row order, sensitive to tls, constant for []", () => {
    const rows = [
      domain("www.example.com", "web", 8080, { certStatus: "active", certExpiresAt: future }),
      domain("admin.example.com", "admin", 9000),
      domain("app.example.com", "web", 8080),
    ];
    const hash = (domains: AppStackDomainRow[]) =>
      appStackRoutesHash(appStackRoutePlan({ plan: p, domains, include: all, now: NOW, acmeEnabled: true }).entries);
    expect(hash(rows)).toMatch(/^[0-9a-f]{64}$/);
    expect(hash([...rows].reverse())).toBe(hash(rows));
    expect(hash([domain("www.example.com", "web", 8080), ...rows.slice(1)])).not.toBe(hash(rows));
    expect(appStackRoutesHash([])).toBe(appStackRoutesHash([]));
    expect(appStackRoutesHash([])).not.toBe(hash(rows));
  });

  it("appStackRoutesHealthOnly: true only when the published routes are today's addresses of some targets", () => {
    const www = domain("www.example.com", "web", 8080);
    const admin = domain("admin.example.com", "admin", 9000);
    const app = domain("app.example.com", "web", 8080);
    const routed = (domains: AppStackDomainRow[], include: ReadonlySet<string> = all) =>
      appStackRoutesHash(appStackRoutePlan({ plan: p, domains, include, now: NOW, acmeEnabled: true }).entries);
    const healthOnly = (domains: AppStackDomainRow[], appliedRoutesHash: string | null) =>
      appStackRoutesHealthOnly({ plan: p, domains, now: NOW, acmeEnabled: true, appliedRoutesHash });

    // A target left out or back.
    expect(healthOnly([www, admin, app], routed([www, admin, app]))).toBe(true);
    expect(healthOnly([www, admin, app], routed([www, admin, app], new Set(["admin"])))).toBe(true);
    expect(healthOnly([www, admin], null)).toBe(true);
    // An address added, removed, moved, or its certificate state changed.
    expect(healthOnly([www, admin, app], routed([www]))).toBe(false);
    expect(healthOnly([www], routed([www, app]))).toBe(false);
    expect(healthOnly([], routed([admin]))).toBe(false);
    expect(healthOnly([www, admin], routed([domain("www.example.com", "admin", 9000)]))).toBe(false);
    expect(healthOnly([domain("www.example.com", "web", 8080, { certStatus: "requested" })], routed([www]))).toBe(false);
  });
});

describe("appStackRoutePlanKeeping (issue #377)", () => {
  const p = plan([component("admin"), component("web")], [
    { componentKey: "admin", port: 9000 },
    { componentKey: "web", port: 8080 },
  ]);
  const www = domain("www.example.com", "web", 8080);
  const admin = domain("admin.example.com", "admin", 9000);
  const routed = (domains: AppStackDomainRow[], include: readonly string[]) =>
    appStackRoutesHash(appStackRoutePlan({ plan: p, domains, include: new Set(include), now: NOW, acmeEnabled: true }).entries);
  const keeping = (domains: AppStackDomainRow[], include: readonly string[], undecided: readonly string[], appliedRoutesHash: string | null) => {
    const { entries } = appStackRoutePlanKeeping({
      plan: p,
      domains,
      include: new Set(include),
      undecided: new Set(undecided),
      appliedRoutesHash,
      now: NOW,
      acmeEnabled: true,
    });
    return entries.map((e) => e.componentKey);
  };

  it("keeps the published routes of the targets whose check has not finished its first run, whichever of them were published", () => {
    const both = [www, admin];
    expect(keeping(both, [], ["web", "admin"], routed(both, ["web", "admin"]))).toEqual(["admin", "web"]);
    expect(keeping(both, [], ["web", "admin"], routed(both, ["web"]))).toEqual(["web"]);
    expect(keeping(both, ["admin"], ["web"], routed(both, ["web", "admin"]))).toEqual(["admin", "web"]);
    expect(keeping(both, ["admin"], ["web"], routed(both, ["admin"]))).toEqual(["admin"]);
  });

  it("never publishes a target that was not published, and withdraws a target that is not undecided", () => {
    const both = [www, admin];
    expect(keeping(both, [], ["web"], null)).toEqual([]);
    expect(keeping(both, [], ["web"], routed(both, ["admin"]))).toEqual([]);
    expect(keeping(both, [], [], routed(both, ["web"]))).toEqual([]);
    expect(keeping(both, ["admin"], [], routed(both, ["web", "admin"]))).toEqual(["admin"]);
  });

  it("does not hide a change of the addresses or of their options: the routes are those of the healthy targets then", () => {
    const published = routed([www], ["web"]);
    expect(keeping([www, domain("app.example.com", "web", 8080)], [], ["web"], published)).toEqual([]);
    expect(keeping([], [], ["web"], published)).toEqual([]);
    expect(keeping([{ ...www, compression: true }], [], ["web"], published)).toEqual([]);
    expect(keeping([www], [], ["web"], published)).toEqual(["web"]);
  });
});

describe("routes with options (ADR-0037)", () => {
  const p = plan([component("admin"), component("web")], [
    { componentKey: "admin", port: 9000 },
    { componentKey: "web", port: 8080 },
  ]);
  const all = new Set(["admin", "web"]);
  const future = new Date(NOW.getTime() + 86_400_000);
  const VERIFIER = "$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/";
  const OTHER_VERIFIER = "$apr1$abcdefgh$GQF3hbcxO2ySp4igPQ/3a.";
  const ADMIN_PATH = { pathPrefix: "/admin", componentKey: "admin", port: 9000, stripPrefix: true };
  const routes = (domains: AppStackDomainRow[], include: ReadonlySet<string> = all) =>
    appStackRoutePlan({ plan: p, domains, include, now: NOW, acmeEnabled: true });
  const hash = (domains: AppStackDomainRow[], include: ReadonlySet<string> = all) => {
    const { entries } = routes(domains, include);
    return entries.length > 0 ? appStackRoutesHash(entries) : null;
  };
  const www = (patch: Partial<AppStackDomainRow> = {}) => domain("www.example.com", "web", 8080, patch);
  const old = (patch: Partial<AppStackDomainRow> = {}) =>
    domain("old.example.com", "admin", 9000, { redirectToDomainId: "asd_www.example.com", ...patch });

  it("plans and hashes addresses without options exactly as before the options existed", () => {
    const { entries } = routes([
      www({ certStatus: "active", certExpiresAt: future }),
      domain("admin.example.com", "admin", 9000),
      domain("app.example.com", "web", 8080, { certStatus: "requested", certChallenge: "dns-01" }),
    ]);
    // The request the executor signs and compares: its text, key order included.
    expect(JSON.stringify(entries)).toBe(
      '[{"componentKey":"admin","internalPort":9000,"hosts":[{"hostname":"admin.example.com","tls":false,"httpsRedirect":false,"redirectTo":null}]},' +
        '{"componentKey":"web","internalPort":8080,"hosts":[{"hostname":"www.example.com","tls":true,"httpsRedirect":true,"redirectTo":null},' +
        '{"hostname":"app.example.com","tls":true,"httpsRedirect":false,"redirectTo":null,"challenge":"dns-01"}]}]',
    );
    // The hash release 0.9 stored for these addresses: an update must not rewrite a route that did not change.
    expect(appStackRoutesHash(entries)).toBe("e2e872821e85f74f148f8c15ce36e5225600d16bc5f8773309170d5f7132a312");
  });

  it("writes an option only when it is set, after the host, in the order of the route request", () => {
    const { entries } = routes([
      www({
        certStatus: "requested",
        certChallenge: "dns-01",
        compression: true,
        accessUsername: "team",
        accessPasswordHash: VERIFIER,
        pathRoutes: [{ pathPrefix: "/static", componentKey: "web", port: 8080, stripPrefix: false }, ADMIN_PATH],
      }),
      domain("admin.example.com", "admin", 9000, { compression: true }),
    ]);
    expect(entries).toEqual([
      { componentKey: "admin", internalPort: 9000, hosts: [{ hostname: "admin.example.com", tls: false, httpsRedirect: false, redirectTo: null, compress: true }] },
      {
        componentKey: "web",
        internalPort: 8080,
        hosts: [
          {
            hostname: "www.example.com",
            tls: true,
            httpsRedirect: false,
            redirectTo: null,
            challenge: "dns-01",
            compress: true,
            protection: { username: "team", passwordHash: VERIFIER },
            paths: [
              { pathPrefix: "/admin", componentKey: "admin", internalPort: 9000, stripPrefix: true },
              { pathPrefix: "/static", componentKey: "web", internalPort: 8080, stripPrefix: false },
            ],
          },
        ],
      },
    ]);
    expect(Object.keys(entries[1]!.hosts[0]!)).toEqual(["hostname", "tls", "httpsRedirect", "redirectTo", "challenge", "compress", "protection", "paths"]);
    for (const entry of entries) expect(AppStackRouteWireSchema.parse(entry)).toEqual(entry);
  });

  it("puts an address that redirects in the entry of its destination, with the scheme the destination serves", () => {
    const secure = routes([www({ certStatus: "active", certExpiresAt: future }), old({ compression: true })]);
    expect(secure.orphaned).toBe(0);
    expect(secure.entries).toEqual([
      {
        componentKey: "web",
        internalPort: 8080,
        hosts: [
          { hostname: "www.example.com", tls: true, httpsRedirect: true, redirectTo: null },
          // Its own certificate state; nothing to compress, protect or split by path.
          { hostname: "old.example.com", tls: false, httpsRedirect: false, redirectTo: "https://www.example.com" },
        ],
      },
    ]);
    for (const entry of secure.entries) expect(AppStackRouteWireSchema.parse(entry)).toEqual(entry);
    const plain = routes([www(), old({ certStatus: "active", certExpiresAt: future })]);
    expect(plain.entries[0]?.hosts[1]).toEqual({ hostname: "old.example.com", tls: true, httpsRedirect: true, redirectTo: "http://www.example.com" });
  });

  it("publishes a redirect with its destination, whatever the part the redirecting address was put on", () => {
    const rows = [www(), old()];
    expect(routes(rows, new Set(["web"])).entries.flatMap((e) => e.hosts.map((h) => h.hostname))).toEqual(["www.example.com", "old.example.com"]);
    expect(routes(rows, new Set(["admin"])).entries).toEqual([]);
    // A destination outside the plan, a missing one and one that redirects itself take the redirect out.
    expect(routes([domain("www.example.com", "web", 9999), old()])).toEqual({ entries: [], orphaned: 1 });
    expect(routes([old()])).toEqual({ entries: [], orphaned: 0 });
    const chain = routes([www({ redirectToDomainId: "asd_admin.example.com" }), old(), domain("admin.example.com", "admin", 9000)]);
    expect(chain.entries.flatMap((e) => e.hosts.map((h) => h.hostname))).toEqual(["www.example.com", "admin.example.com"]);
    // An address whose own part left the plan is not published, redirect or not.
    expect(routes([www(), domain("old.example.com", "admin", 9999, { redirectToDomainId: "asd_www.example.com" })])).toMatchObject({ orphaned: 1 });
    expect(routes([www(), domain("old.example.com", "admin", 9999, { redirectToDomainId: "asd_www.example.com" })]).entries[0]?.hosts).toHaveLength(1);
  });

  it("publishes a path only while the part it points at is ready and still in the plan", () => {
    const rows = [www({ pathRoutes: [ADMIN_PATH, { pathPrefix: "/gone", componentKey: "web", port: 9999, stripPrefix: false }] })];
    expect(routes(rows).entries[0]?.hosts[0]?.paths).toEqual([{ pathPrefix: "/admin", componentKey: "admin", internalPort: 9000, stripPrefix: true }]);
    expect(routes(rows, new Set(["web"])).entries[0]?.hosts[0]).toEqual({ hostname: "www.example.com", tls: false, httpsRedirect: false, redirectTo: null });
    expect(routes(rows, new Set(["admin"])).entries).toEqual([]);
  });

  it("appStackRoutesHash: every option counts, the order of rows and paths does not", () => {
    const base = { compression: true, accessUsername: "team", accessPasswordHash: VERIFIER, pathRoutes: [ADMIN_PATH] };
    const reference = hash([www(base), old()]);
    const variants: AppStackDomainRow[][] = [
      [www(), old()],
      [www({ ...base, compression: false }), old()],
      [www({ ...base, accessUsername: "staff" }), old()],
      [www({ ...base, accessPasswordHash: OTHER_VERIFIER }), old()],
      [www({ ...base, accessUsername: null, accessPasswordHash: null }), old()],
      [www({ ...base, pathRoutes: [] }), old()],
      [www({ ...base, pathRoutes: [{ ...ADMIN_PATH, stripPrefix: false }] }), old()],
      [www({ ...base, pathRoutes: [{ ...ADMIN_PATH, pathPrefix: "/staff" }] }), old()],
      [www(base), old({ redirectToDomainId: null })],
      [www(base)],
    ];
    const hashes = [reference, ...variants.map((rows) => hash(rows))];
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const value of hashes) expect(value).toMatch(/^[0-9a-f]{64}$/);

    const two = [ADMIN_PATH, { pathPrefix: "/static", componentKey: "web", port: 8080, stripPrefix: false }];
    expect(hash([old(), www({ ...base, pathRoutes: [...two].reverse() })])).toBe(hash([www({ ...base, pathRoutes: two }), old()]));
    // The verifier is hashed, never carried.
    expect(reference).not.toContain("apr1");
  });

  it("appStackRoutesHealthOnly: a path or a redirect that left with its part is health, a changed option is not", () => {
    const rows = [www({ compression: true, pathRoutes: [ADMIN_PATH] }), old(), domain("admin.example.com", "admin", 9000)];
    const healthOnly = (domains: AppStackDomainRow[], appliedRoutesHash: string | null) =>
      appStackRoutesHealthOnly({ plan: p, domains, now: NOW, acmeEnabled: true, appliedRoutesHash });
    expect(healthOnly(rows, hash(rows))).toBe(true);
    expect(healthOnly(rows, hash(rows, new Set(["web"])))).toBe(true);
    expect(healthOnly(rows, hash(rows, new Set(["admin"])))).toBe(true);
    expect(healthOnly(rows, null)).toBe(true);
    expect(healthOnly(rows, hash([www({ pathRoutes: [ADMIN_PATH] }), rows[1]!, rows[2]!]))).toBe(false);
    expect(healthOnly(rows, hash([www({ compression: true }), rows[1]!, rows[2]!]))).toBe(false);
    expect(healthOnly(rows, hash([rows[0]!, old({ redirectToDomainId: null }), rows[2]!]))).toBe(false);
  });
});

describe("appStackRoutesRefresh", () => {
  it("is a system stack.deploy under the routes key prefix only", () => {
    const refresh = { kind: "stack.deploy", requestedByUserId: null, idempotencyKey: `${APP_STACK_ROUTES_KEY_PREFIX}abc` };
    expect(appStackRoutesRefresh(refresh)).toBe(true);
    expect(appStackRoutesRefresh({ ...refresh, requestedByUserId: "usr_1" })).toBe(false);
    expect(appStackRoutesRefresh({ ...refresh, idempotencyKey: "abc" })).toBe(false);
    expect(appStackRoutesRefresh({ ...refresh, idempotencyKey: null })).toBe(false);
    expect(appStackRoutesRefresh({ ...refresh, kind: "stack.restart" })).toBe(false);
  });
});

describe("appStackDisplayStatus", () => {
  // `cache` is an accessory: no ingress target depends on it (what a target depends on is essential, #356).
  const p = plan([component("cache"), component("web")], [{ componentKey: "web", port: 8080 }]);
  const fresh = new Date(NOW.getTime() - 60_000);
  const stale = new Date(NOW.getTime() - 6 * 60_000);
  const view = (status: AppStackStatus, cacheAt: Date | null, cacheHealth: "healthy" | "unhealthy" = "healthy") =>
    appStackDisplayStatus({
      stack: { status, appliedRoutesHash: "a".repeat(64) },
      plan: p,
      components: [
        { componentKey: "web", health: "healthy", healthObservedAt: fresh },
        { componentKey: "cache", health: cacheHealth, healthObservedAt: cacheAt },
      ],
      domainCount: 1,
      now: NOW,
    });

  it("reads a stale or never observed component as unknown", () => {
    expect(view("running", stale)).toBe("unknown");
    expect(view("degraded", null)).toBe("unknown");
  });

  it("aggregates fresh observations", () => {
    expect(view("running", fresh)).toBe("running");
    expect(view("running", fresh, "unhealthy")).toBe("degraded");
  });

  it("keeps any other stored status, and the stored one without a plan", () => {
    expect(view("stopped", stale)).toBe("stopped");
    expect(appStackDisplayStatus({ stack: { status: "running", appliedRoutesHash: null }, plan: null, components: [], domainCount: 0, now: NOW })).toBe("running");
  });

  it("shows a stored unknown as stored, unless it is asked to be judged by its parts (the alert of an application with no operation, #413)", () => {
    const judged = (status: AppStackStatus, cacheAt: Date | null, cacheHealth: "healthy" | "unhealthy" = "healthy") =>
      appStackDisplayStatus({
        stack: { status, appliedRoutesHash: "a".repeat(64) },
        plan: p,
        components: [
          { componentKey: "web", health: "healthy", healthObservedAt: fresh },
          { componentKey: "cache", health: cacheHealth, healthObservedAt: cacheAt },
        ],
        domainCount: 1,
        now: NOW,
        fromHealth: true,
      });
    expect(view("unknown", fresh, "unhealthy")).toBe("unknown");
    expect(judged("unknown", fresh)).toBe("running");
    expect(judged("unknown", fresh, "unhealthy")).toBe("degraded");
    // The five-minute rule holds, and so does the stored status when no plan can be read.
    expect(judged("unknown", stale)).toBe("unknown");
    expect(appStackDisplayStatus({ stack: { status: "unknown", appliedRoutesHash: null }, plan: null, components: [], domainCount: 0, now: NOW, fromHealth: true })).toBe("unknown");
  });
});

describe("appStackRecoveryVerdict", () => {
  // `cache` is an accessory: no ingress target depends on it (what a target depends on is essential, #356).
  const p = plan([component("cache"), component("web")], [{ componentKey: "web", port: 8080 }]);
  const hash = (key: string) => computeAppStackComponentHash(p, key);
  const matching = (cacheHealth: AppStackComponentObservation["health"] = "healthy") => [
    seen("cache", "running", cacheHealth, hash("cache")),
    seen("web", "running", "healthy", hash("web")),
  ];
  const empty = observed([], { networks: { internal: false, edge: false }, routes: { published: false, hostnames: [] } });
  // A component with no container has no settings to be older (#172); one that was read, from an executor that says nothing, has no key.
  const finalRows = (cache: AppStackComponentHealth, web: AppStackComponentHealth) => [
    { componentKey: "cache", health: cache, ...(cache === "missing" ? { bodyCurrent: null } : {}) },
    { componentKey: "web", health: web, ...(web === "missing" ? { bodyCurrent: null } : {}) },
  ];

  it.each([
    ["delete: everything gone", "stack.delete", p, empty, false, { outcome: "succeeded", stackStatus: "deleted", applied: false, health: [], problem: null }],
    ["delete: a container left", "stack.delete", p, observed(matching()), false, { outcome: "failed", stackStatus: "delete_failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" }],
    ["delete: routes left", "stack.delete", p, observed([], { networks: { internal: false, edge: false } }), false, { outcome: "failed", stackStatus: "delete_failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" }],
    ["stop: never planned", "stack.stop", null, empty, false, { outcome: "succeeded", stackStatus: "stopped", applied: false, health: [], problem: null }],
    ["stop: all stopped", "stack.stop", p, observed([seen("cache", "exited", "stopped"), seen("web", "exited", "stopped")]), false, { outcome: "succeeded", stackStatus: "stopped", applied: false, health: finalRows("stopped", "stopped"), problem: null }],
    ["stop: one still running", "stack.stop", p, observed([seen("cache", "exited", "stopped"), seen("web")]), false, { outcome: "failed", stackStatus: "degraded", applied: false, health: finalRows("stopped", "healthy"), problem: "OPERATION_INTERRUPTED" }],
    ["stop: one restarting", "stack.stop", p, observed([seen("cache", "restarting", "unhealthy"), seen("web", "exited", "stopped")]), false, { outcome: "failed", stackStatus: "degraded", applied: false, health: finalRows("unhealthy", "stopped"), problem: "OPERATION_INTERRUPTED" }],
    ["deploy: a component absent", "stack.deploy", p, observed([seen("web", "running", "healthy", hash("web"))]), false, { outcome: "failed", stackStatus: "failed", applied: false, health: finalRows("missing", "healthy"), problem: "OPERATION_INTERRUPTED" }],
    ["upgrade: all ready", "stack.upgrade", p, observed(matching()), false, { outcome: "succeeded", stackStatus: "running", applied: true, health: finalRows("healthy", "healthy"), problem: null }],
    ["rollback: accessory unhealthy", "stack.rollback", p, observed(matching("unhealthy")), false, { outcome: "succeeded", stackStatus: "degraded", applied: true, health: finalRows("unhealthy", "healthy"), problem: null }],
    ["start: essential down", "stack.start", p, observed([seen("cache", "running", "healthy", hash("cache")), seen("web", "exited", "stopped", hash("web"))]), false, { outcome: "failed", stackStatus: "failed", applied: true, health: finalRows("healthy", "stopped"), problem: "OPERATION_INTERRUPTED" }],
    ["restart: routes not published", "stack.restart", p, observed(matching(), { routes: { published: false, hostnames: [] } }), false, { outcome: "succeeded", stackStatus: "degraded", applied: true, health: finalRows("healthy", "healthy"), problem: null }],
    ["deploy: no readable plan", "stack.deploy", null, observed(matching()), false, { outcome: "failed", stackStatus: "failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" }],
    ["start: no readable plan", "stack.start", null, observed(matching()), false, { outcome: "failed", stackStatus: "failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" }],
  ] as const)("%s", (_name, kind, stackPlan, observation, destroyVolumes, verdict) => {
    expect(appStackRecoveryVerdict({ kind, plan: stackPlan, observed: observation, domainCount: 1, destroyVolumes })).toEqual(verdict);
  });

  it.each([
    ["deploy: a check on its first run", "stack.deploy", p, [seen("cache", "running", "healthy", hash("cache")), { ...notRun("web"), componentHash: hash("web") }], true],
    ["start: the accessory's check on its first run", "stack.start", p, [{ ...notRun("cache"), componentHash: hash("cache") }, seen("web", "running", "healthy", hash("web"))], true],
    ["restart: a check on its first run", "stack.restart", p, [seen("cache", "running", "healthy", hash("cache")), { ...notRun("web"), componentHash: hash("web") }], true],
    ["deploy: a check that failed", "stack.deploy", p, [seen("cache", "running", "healthy", hash("cache")), seen("web", "running", "unhealthy", hash("web"))], false],
    ["deploy: all ready", "stack.deploy", p, matching(), false],
    ["deploy: a container that is not running has no check run", "stack.deploy", p, [seen("cache", "running", "healthy", hash("cache")), seen("web", "exited", "stopped", hash("web"))], false],
    ["deploy: a restarting container", "stack.deploy", p, [seen("cache", "running", "healthy", hash("cache")), seen("web", "restarting", "unhealthy", hash("web"))], false],
    ["deploy: no readable plan", "stack.deploy", null, [{ ...notRun("web"), componentHash: hash("web") }], false],
    ["stop: its verdict reads no health", "stack.stop", p, [seen("cache", "exited", "stopped"), notRun("web")], false],
    ["delete: its verdict reads no health", "stack.delete", p, [notRun("web")], false],
  ] as const)("a read waits for a command check only when it could change the verdict: %s (#365)", (_name, kind, stackPlan, components, awaits) => {
    expect(appStackRecoveryAwaitsCheck({ kind, plan: stackPlan, observed: observed([...components]) })).toBe(awaits);
  });

  it("a hash mismatch on one component of three fails", () => {
    const three = plan([component("db"), component("cache", ["db"]), component("web", ["cache"])]);
    const result = appStackRecoveryVerdict({
      kind: "stack.deploy",
      plan: three,
      observed: observed([
        seen("db", "running", "healthy", computeAppStackComponentHash(three, "db")),
        seen("cache", "running", "healthy", "f".repeat(64)),
        seen("web", "running", "healthy", computeAppStackComponentHash(three, "web")),
      ]),
      domainCount: 0,
      destroyVolumes: false,
    });
    expect(result).toMatchObject({ outcome: "failed", stackStatus: "failed", applied: false, problem: "OPERATION_INTERRUPTED" });
  });

  it("a new revision that never ran while the applied one still serves settles like a pre-flight failure", () => {
    const v2 = { environment: [{ name: "MODE", value: "v2" }] };
    const next = plan([component("cache", [], v2), component("web", [], v2)], p.ingress);
    const input = { kind: "stack.upgrade", plan: next, previous: p, domainCount: 1, destroyVolumes: false } as const;
    expect(appStackRecoveryVerdict({ ...input, observed: observed(matching()) })).toEqual({
      outcome: "failed",
      stackStatus: "running",
      applied: false,
      health: finalRows("healthy", "healthy"),
      problem: "OPERATION_INTERRUPTED",
    });
    expect(appStackRecoveryVerdict({ ...input, observed: observed(matching("unhealthy")) })).toMatchObject({ outcome: "failed", stackStatus: "degraded", applied: false });
    // One component already replaced: neither revision is whole.
    const mixed = observed([seen("cache", "running", "healthy", hash("cache")), seen("web", "running", "healthy", computeAppStackComponentHash(next, "web"))]);
    expect(appStackRecoveryVerdict({ ...input, observed: mixed })).toMatchObject({ outcome: "failed", stackStatus: "failed", applied: false });
  });

  it("a retained volume finishes a delete unless the data is destroyed", () => {
    const left = observed([], { networks: { internal: false, edge: false }, volumes: ["data"], routes: { published: false, hostnames: [] } });
    const input = { kind: "stack.delete", plan: p, observed: left, domainCount: 0 } as const;
    expect(appStackRecoveryVerdict({ ...input, destroyVolumes: false }).stackStatus).toBe("deleted");
    expect(appStackRecoveryVerdict({ ...input, destroyVolumes: true })).toMatchObject({ outcome: "failed", stackStatus: "delete_failed" });
  });
});

describe("appStackSettleTarget", () => {
  it.each([
    ["queued", "failed", "failed"],
    ["queued", "running", "failed"],
    ["deploying", "running", "running"],
    ["stopping", "failed", "failed"],
    ["stopped", "failed", null],
    ["unknown", "degraded", "degraded"],
    ["running", "running", "running"],
  ] as const)("%s → %s = %s", (current, wanted, target) => {
    expect(appStackSettleTarget(current, wanted)).toBe(target);
  });
});
