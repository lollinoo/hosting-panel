import { APP_TEMPLATE_LIMITS } from "@hosting-panel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_STACK_HEALTH_EXEC_DEADLINE_MS,
  APP_STACK_HEALTH_EXEC_MARK_PREFIX,
  APP_STACK_STATUS_TIMEOUT_MS,
  APP_STACK_TASK_KILL_OWN_MARK_EXIT,
  APP_STACK_TASK_KILL_SCRIPT,
  APP_STACK_TASK_KILL_TIMEOUT_MS,
  APP_STACK_TASK_MARK,
  AppStackHealthExecRunner,
  appStackContainerName,
  type AppStackHealthExecRequest,
} from "../src/index.js";
import { DockerSocketHttpClient } from "../src/docker-engine-adapter.js";
import { EXEC_HTTP_TIMEOUT_MS, EXEC_INSPECT_WAIT_MS } from "../src/docker-exec.js";
import { type MockDockerDaemon, type MockExecPlan, startMockDockerDaemon } from "./mock-docker-daemon.js";

/** A running container of the application, known to the mock engine by this id. */
function register(daemon: MockDockerDaemon, id: string): void {
  daemon.containers.set(id, {
    id,
    name: WEB,
    image: "registry.test/acme/web@sha256:" + "c".repeat(64),
    env: [],
    labels: {},
    running: true,
    status: "running",
    restartCount: 0,
    startedAt: STARTED,
    hostConfig: {},
    networks: {},
  });
}

// ADR-0036 §2.12 (issue #45): a component that checks its health by a command. The executor runs the command the API
// sent in the existing container, reads only how it ended, and throws the output away.

const STACK = "stk_0123456789abcdef";
const WEB = appStackContainerName(STACK, "web");
const WEB_ID = `${WEB}_id`;
const STARTED = "2026-11-23T01:00:00.000000001Z";
const CANARY = "CANARY-secret-5b2e91";
/** What the engine writes when it cannot start /bin/sh in an image that has none (exit 127). */
const NO_SHELL = 'OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory: unknown\r\n';
const COMMAND = ["healthcheck.sh", "--connect", "--innodb_initialized"];

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) await task();
});

interface ExecCall {
  readonly execId: string;
  readonly container: string;
  readonly Cmd: string[];
  readonly Env: string[];
}
const isKill = (call: { readonly Cmd: string[] }) => call.Cmd[2] === APP_STACK_TASK_KILL_SCRIPT;
/** What the clean-up script is told: "hchk_" before the first command of a container, the run's own mark after one. */
const killOf = (call: { readonly Cmd: string[] }) => call.Cmd[4];
const MARK = `${APP_STACK_TASK_MARK}=`;

interface Script {
  command?: (call: ExecCall, daemon: MockDockerDaemon) => MockExecPlan | undefined;
  kill?: (call: ExecCall, daemon: MockDockerDaemon) => MockExecPlan | undefined;
  /** An answer of the engine held back (or never given): the request goes on once the returned promise settles. */
  hold?: (method: string, path: string, body: unknown) => Promise<void> | undefined;
}

async function setup(
  script: Script = {},
  limits?: { readonly remembered?: number; readonly deadlineMs?: number; readonly killTimeoutMs?: number; readonly statusWaitMs?: number },
) {
  const holder: { daemon?: MockDockerDaemon } = {};
  const daemon = await startMockDockerDaemon({
    execUpgrade: true,
    execScript: (call) => (isKill(call) ? script.kill?.(call, holder.daemon!) : (script.command?.(call, holder.daemon!) ?? {})),
  });
  holder.daemon = daemon;
  cleanup.push(() => daemon.close());
  for (const id of [WEB_ID, `${WEB}_other_id`, ...[0, 1, 2, 3, 4].map((n) => `${WEB}_${String(n)}`)]) register(daemon, id);
  const client = new DockerSocketHttpClient({ socketPath: daemon.socketPath, apiPrefix: "" });
  const clock = { ms: 1_000_000 };
  const runner = new AppStackHealthExecRunner({
    target: {
      request: async (m, p, b, o) => {
        await script.hold?.(m, p, b);
        return client.request(m, p, b, o);
      },
      socketPath: client.socketPath,
      get apiPrefix() {
        return client.effectiveApiPrefix;
      },
    },
    // One "second" of a time limit and of an interval lasts 20 ms here.
    limits: { secondMs: 20, killTimeoutMs: 1_000, ...(limits ?? {}) },
    nowMs: () => clock.ms,
  });
  return { daemon, runner, clock };
}

const request = (extra: Partial<AppStackHealthExecRequest> = {}): AppStackHealthExecRequest => ({
  containerId: WEB_ID,
  startedAt: STARTED,
  timeoutSeconds: 3,
  command: COMMAND,
  intervalSeconds: 10,
  ...extra,
});

const cmds = (d: MockDockerDaemon) => d.execBodies.map((body) => body.Cmd as string[]);
const commandRuns = (d: MockDockerDaemon) => cmds(d).filter((cmd) => cmd[2] !== APP_STACK_TASK_KILL_SCRIPT);
const killRuns = (d: MockDockerDaemon) => cmds(d).filter((cmd) => cmd[2] === APP_STACK_TASK_KILL_SCRIPT).map((cmd) => cmd[4]);

describe("a check by a command", () => {
  it("passes on exit 0, with the command as the program, no user, no folder, and a mark of its own", async () => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request())).toBe("passed");
    expect(commandRuns(daemon)).toEqual([COMMAND]);
    const body = daemon.execBodies.find((exec) => (exec.Cmd as string[])[0] === "healthcheck.sh");
    expect(body).toMatchObject({ Cmd: COMMAND, AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false });
    expect(body).not.toHaveProperty("User");
    expect(body).not.toHaveProperty("WorkingDir");
    const env = body?.Env as string[];
    expect(env).toHaveLength(1);
    expect(env[0]).toMatch(new RegExp(`^${MARK}${APP_STACK_HEALTH_EXEC_MARK_PREFIX}[0-9a-f]{24}$`));
    // The container is reached by the id the engine gave, never by a name.
    expect(daemon.execCalls.every((call) => call.container === WEB_ID)).toBe(true);
  });

  it.each([1, 2, 126, 127, 255])("fails on exit %i", async (exitCode) => {
    const { runner } = await setup({ command: () => ({ exitCode }) });
    expect(await runner.check(request())).toBe("failed");
  });

  it("fails on exit 0 when the engine says no process ever ran", async () => {
    const { runner } = await setup({ command: () => ({ exitCode: 0, pid: 0 }) });
    expect(await runner.check(request())).toBe("failed");
  });

  it("fails when the exec cannot be created: the container is gone or the engine refuses", async () => {
    const gone = await setup();
    gone.daemon.containers.clear();
    expect(await gone.runner.check(request({ containerId: "no_such_id" }))).toBe("failed");

    const refused = await setup({ command: () => ({ failCreate: true }) });
    expect(await refused.runner.check(request())).toBe("failed");
    // The engine made no exec, so nothing of the run needs a kill: only the probe before the command ran.
    expect(killRuns(refused.daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
  });

  it("reads the output and never returns, logs or keeps it", async () => {
    const written: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(" ")));
    }
    const { runner } = await setup({
      command: () => ({ exitCode: 1, frames: [[1, `out ${CANARY}\n`], [2, `err ${CANARY}\n`]] }),
    });
    const outcome = await runner.check(request());
    expect(outcome).toBe("failed");
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
    expect(written.join("\n")).not.toContain(CANARY);
    // Whatever the runner holds in memory is a flag and a time, never a byte of the output.
    expect(JSON.stringify(Object.values(runner as unknown as Record<string, unknown>), (_key, value: unknown) => (value instanceof Map ? [...value] : value))).not.toContain(CANARY);
  });

  it("a command that prints more than any cap still ends with its code", async () => {
    const big = "x".repeat(256 * 1024);
    const { runner } = await setup({ command: () => ({ exitCode: 0, frames: [[1, big], [2, big]] }) });
    expect(await runner.check(request())).toBe("passed");
  });
});

describe("what is checked before anything starts", () => {
  it("fails with no command, and starts nothing, not even the clean-up", async () => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ command: undefined, intervalSeconds: undefined }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
  });

  it.each([
    ["an empty list", []],
    ["a shell", ["sh", "-c", "true"]],
    ["a shell by its path", ["/bin/bash", "-c", "true"]],
    ["the Docker socket", ["healthcheck.sh", "/var/run/docker.sock"]],
    ["the mark of the platform", ["healthcheck.sh", "HP_TASK_RUN=srun_x"]],
    ["an empty program", [""]],
    ["more than the limit of items", Array.from({ length: APP_TEMPLATE_LIMITS.argvItems + 1 }, () => "a")],
  ])("fails with %s as the command, and starts nothing", async (_name, command) => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ command }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
  });

  it.each([0, 4, 301, 5.5, Number.NaN])("fails with %s seconds as the interval, and starts nothing", async (intervalSeconds) => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ intervalSeconds }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
  });

  it.each([0, 31, 2.5, Number.NaN])("fails with %s seconds as the time limit, and starts nothing", async (timeoutSeconds) => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ timeoutSeconds }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
  });

  it("fails with a time limit above the interval, and starts nothing", async () => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ timeoutSeconds: 11, intervalSeconds: 10 }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
    expect(await runner.check(request({ timeoutSeconds: 10, intervalSeconds: 10 }))).toBe("passed");
  });

  it("fails with no container id, and starts nothing", async () => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request({ containerId: "" }))).toBe("failed");
    expect(daemon.execBodies).toEqual([]);
  });
});

describe("the clean-up before the first command of a container", () => {
  it("runs first, for any check of the platform and no run of a task, once for each container start", async () => {
    const { daemon, runner, clock } = await setup();
    expect(await runner.check(request())).toBe("passed");
    expect(cmds(daemon)[0]?.[2]).toBe(APP_STACK_TASK_KILL_SCRIPT);
    // Not the empty id: that one is the sweep of the tasks (`srun_`).
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
    expect(commandRuns(daemon)).toHaveLength(1);

    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(2);
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);

    // The same container id with a later start is another container for it: the clean-up runs again.
    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request({ startedAt: "2026-11-23T02:00:00.000000001Z" }))).toBe("passed");
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX, APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
  });

  it("never starts the command in an image that has no /bin/sh, reports failed, and does not try again for that start", async () => {
    const { daemon, runner, clock } = await setup({ kill: () => ({ exitCode: 127, frames: [[1, NO_SHELL]] }) });
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);

    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("failed");
    clock.ms += 600 * 20;
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
    // The probe is not repeated either: the image does not change while the container runs.
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
  });

  it("never starts the command where pid 1 carries the mark itself", async () => {
    const { daemon, runner } = await setup({ kill: () => ({ exitCode: APP_STACK_TASK_KILL_OWN_MARK_EXIT }) });
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
  });

  it("starts nothing when the clean-up does not finish, and tries it again at the next interval", async () => {
    const plans: Array<MockExecPlan | undefined> = [{ exitCode: 1 }, { failStart: true }, undefined];
    const { daemon, runner, clock } = await setup({ kill: () => plans.shift() });
    expect(await runner.check(request())).toBe("failed");
    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(1);
  });

  it("starts nothing when the exec of the clean-up cannot even be created", async () => {
    const { daemon, runner } = await setup({ kill: () => ({ failCreate: true }) });
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
  });
});

describe("the time limit", () => {
  it("kills what the command started by its own mark, and reports failed", async () => {
    let commandExec = "";
    let mark = "";
    const { daemon, runner } = await setup({
      command: (call) => {
        commandExec = call.execId;
        mark = (call.Env[0] ?? "").slice(MARK.length);
        return { stayOpen: true, frames: [[1, `going ${CANARY}\n`]] };
      },
      kill: (call, d) => {
        if (killOf(call) !== APP_STACK_HEALTH_EXEC_MARK_PREFIX) d.endExec(commandExec, 137);
        return undefined;
      },
    });
    const startedAt = Date.now();
    expect(await runner.check(request({ timeoutSeconds: 5 }))).toBe("failed");
    const took = Date.now() - startedAt;
    expect(took).toBeGreaterThanOrEqual(95);
    expect(took).toBeLessThan(5_000);
    expect(mark).toMatch(/^hchk_[0-9a-f]{24}$/);
    // The probe, then the kill of this run, by the very mark the command carried; one try only.
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX, mark]);
  });

  it("answers at the limit also when the output never ends", async () => {
    const { daemon, runner } = await setup({ command: () => ({ stayOpen: true, frames: [[2, "stuck\n"]] }) });
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
  });

  it("starts no other command while a kill that was not confirmed is still not cleaned up, until the container starts again", async () => {
    // The clean-up of the container: the probe answers, the next three tries (one for each due check) fail, then the
    // clean-up of a container that started again answers.
    const cleanups: Array<MockExecPlan | undefined> = [undefined, { exitCode: 1 }, { exitCode: 1 }, { exitCode: 1 }, undefined];
    const { daemon, runner, clock } = await setup({
      command: () => ({ stayOpen: true }),
      kill: (call) => (killOf(call) === APP_STACK_HEALTH_EXEC_MARK_PREFIX ? cleanups.shift() : { exitCode: 1 }),
    });
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toHaveLength(1);
    // One try of the kill, not six: the answer must fit the time of a status read.
    expect(killRuns(daemon)).toHaveLength(2);

    // Between two starts the last answer, and no try of the clean-up.
    clock.ms += 10 * 20 - 1;
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);

    // At each due check one try of the clean-up, and while it fails no command starts.
    for (let n = 0; n < 3; n += 1) {
      clock.ms += 10 * 20;
      expect(await runner.check(request())).toBe("failed");
      expect(killRuns(daemon)).toHaveLength(3 + n);
      expect(killRuns(daemon).at(-1)).toBe(APP_STACK_HEALTH_EXEC_MARK_PREFIX);
    }
    expect(commandRuns(daemon)).toHaveLength(1);

    // A container that started again has no process of the old one: it is checked again.
    clock.ms += 10 * 20 + 1;
    const again = await runner.check(request({ startedAt: "2026-11-23T03:00:00.000000001Z" }));
    expect(again).toBe("failed");
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("retries the clean-up at the next due check, before any command: a kill that answers clears the flag and the check runs", async () => {
    let runs = 0;
    const { daemon, runner, clock } = await setup({
      // The first command does not stop and its kill fails; the second one ends at once.
      command: () => (runs++ === 0 ? { stayOpen: true } : { exitCode: 0 }),
      kill: (call) => (killOf(call) === APP_STACK_HEALTH_EXEC_MARK_PREFIX ? undefined : { exitCode: 1 }),
    });
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);

    clock.ms += 10 * 20 - 1;
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);

    clock.ms += 1;
    expect(await runner.check(request())).toBe("passed");
    expect(killRuns(daemon)[2]).toBe(APP_STACK_HEALTH_EXEC_MARK_PREFIX);
    // The clean-up came first, then the command; and the flag is gone for good.
    expect(cmds(daemon).map((cmd) => (cmd[2] === APP_STACK_TASK_KILL_SCRIPT ? "kill" : "command"))).toEqual([
      "kill",
      "command",
      "kill",
      "kill",
      "command",
    ]);
    clock.ms += 10 * 20;
    expect(await runner.check(request())).toBe("passed");
    expect(killRuns(daemon)).toHaveLength(3);
    expect(commandRuns(daemon)).toHaveLength(3);
  });

  it("clears the flag also when the clean-up finds the container gone, and the check goes on as usual", async () => {
    let runs = 0;
    const { daemon, runner, clock } = await setup({
      command: () => (runs++ === 0 ? { stayOpen: true } : { exitCode: 0 }),
      kill: (call) => (killOf(call) === APP_STACK_HEALTH_EXEC_MARK_PREFIX ? undefined : { exitCode: 1 }),
    });
    expect(await runner.check(request())).toBe("failed");
    // The container is gone: the clean-up answers `gone`, and so does the creation of the exec of the command.
    const record = daemon.containers.get(WEB_ID)!;
    daemon.containers.delete(WEB_ID);
    clock.ms += 10 * 20;
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toHaveLength(1);
    // Back again (the same container id and start): no flag is left, so the command runs.
    daemon.containers.set(WEB_ID, record);
    clock.ms += 10 * 20;
    expect(await runner.check(request())).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("does not trust a command whose stream broke: the kill decides", async () => {
    const { daemon, runner } = await setup({ command: () => ({ cut: true }) });
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
  });

  it("kills what an exec whose start failed may have left, and fails", async () => {
    const { daemon, runner } = await setup({ command: () => ({ failStart: true }) });
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
  });
});

describe("the interval", () => {
  it("returns the last result between two starts, and starts the next one only after the interval", async () => {
    let exitCode = 0;
    const { daemon, runner, clock } = await setup({ command: () => ({ exitCode }) });
    expect(await runner.check(request())).toBe("passed");
    exitCode = 1;
    clock.ms += 10 * 20 - 1;
    expect(await runner.check(request())).toBe("passed");
    expect(await runner.check(request())).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(1);
    clock.ms += 1;
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toHaveLength(2);
    exitCode = 0;
    clock.ms += 10 * 20 - 1;
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("counts the interval of the latest request from the start of the last command", async () => {
    const { daemon, runner, clock } = await setup({ command: () => ({ exitCode: 0 }) });
    await runner.check(request());
    clock.ms += 5 * 20;
    await runner.check(request({ intervalSeconds: 5 }));
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("lets a read that arrives while the command runs wait for the same result inside its wait, with one command in all", async () => {
    let release = (): void => undefined;
    let commandExec = "";
    const { daemon, runner } = await setup({
      command: (call, d) => {
        commandExec = call.execId;
        // The exec ends when the test says so.
        release = () => d.endExec(commandExec, 0);
        return { stayOpen: true };
      },
    });
    const slow = request({ timeoutSeconds: 30, intervalSeconds: 60 });
    const first = runner.check(slow);
    await vi.waitFor(() => expect(commandRuns(daemon)).toHaveLength(1));
    const second = runner.check(slow);
    const third = runner.check(slow);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(commandRuns(daemon)).toHaveLength(1);
    release();
    expect(await Promise.all([first, second, third])).toEqual(["passed", "passed", "passed"]);
    expect(commandRuns(daemon)).toHaveLength(1);
  });

  it("keeps the containers apart", async () => {
    const { daemon, runner } = await setup();
    expect(await runner.check(request())).toBe("passed");
    expect(await runner.check(request({ containerId: `${WEB}_other_id` }))).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("does not remember more containers than its cap, and a forgotten one gets its clean-up again", async () => {
    const { daemon, runner } = await setup({}, { remembered: 3 });
    for (let n = 0; n < 5; n += 1) expect(await runner.check(request({ containerId: `${WEB}_${String(n)}` }))).toBe("passed");
    expect(runner.remembered()).toBe(3);
    const before = killRuns(daemon).length;
    // The first container was forgotten with its last result: it is cleaned up and checked again, at once.
    expect(await runner.check(request({ containerId: `${WEB}_0` }))).toBe("passed");
    expect(killRuns(daemon)).toHaveLength(before + 1);
    expect(runner.remembered()).toBe(3);
  });
});

describe("a status read does not wait for a command that does not answer (#365)", () => {
  /**
   * The wait of a read in real milliseconds. No test below bounds a time: each one says what had happened when the read
   * answered (the command of the run still open, nothing killed), which holds at any speed because the wait of a read
   * ends long before the limit of the check (600 ms) and the deadline of the run.
   */
  const WAIT = { statusWaitMs: 30 };
  const slow = request({ timeoutSeconds: 30, intervalSeconds: 60 });
  const INTERVAL_MS = 60 * 20;

  /** A command that runs until the test ends it: `end` ends the latest one. */
  const held = () => {
    const run = { end: (_exitCode: number): void => undefined, started: 0 };
    const command = (call: ExecCall, d: MockDockerDaemon): MockExecPlan => {
      run.started += 1;
      run.end = (exitCode) => d.endExec(call.execId, exitCode);
      return { stayOpen: true };
    };
    return { run, command };
  };

  it("answers at its wait that the check has not run yet, with the command still open, and the run goes on", async () => {
    const { run, command } = held();
    const { daemon, runner } = await setup({ command }, WAIT);
    expect(await runner.check(slow)).toBe("not_run");
    // The read left while the command was open (only the test ends it): nothing was killed but the clean-up before it, and
    // no other command started.
    await vi.waitFor(() => expect(run.started).toBe(1));
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
    // Its result serves the next read.
    run.end(0);
    await vi.waitFor(async () => expect(await runner.check(slow)).toBe("passed"));
    expect(commandRuns(daemon)).toHaveLength(1);
  });

  it("starts no second command for reads that come during the run, and answers each at its own wait", async () => {
    const { run, command } = held();
    const { daemon, runner } = await setup({ command }, WAIT);
    const first = runner.check(slow);
    await vi.waitFor(() => expect(commandRuns(daemon)).toHaveLength(1));
    expect(await Promise.all([runner.check(slow), runner.check(slow)])).toEqual(["not_run", "not_run"]);
    expect(await first).toBe("not_run");
    await vi.waitFor(() => expect(run.started).toBe(1));
    expect(commandRuns(daemon)).toHaveLength(1);
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
    run.end(0);
    await vi.waitFor(async () => expect(await runner.check(slow)).toBe("passed"));
    expect(commandRuns(daemon)).toHaveLength(1);
  });

  it("answers with the last finished result while the next run goes on, and the read after the run has its result", async () => {
    const { run, command } = held();
    let calls = 0;
    const { daemon, runner, clock } = await setup({ command: (call, d) => (calls++ === 0 ? { exitCode: 0 } : command(call, d)) }, WAIT);
    // The first run may take longer than a wait on a busy machine: it goes on, and its result serves the next read.
    await vi.waitFor(async () => expect(await runner.check(slow)).toBe("passed"));
    clock.ms += INTERVAL_MS;
    // The second command does not answer: the read has the last result, with that command still open.
    expect(await runner.check(slow)).toBe("passed");
    await vi.waitFor(() => expect(run.started).toBe(1));
    expect(commandRuns(daemon)).toHaveLength(2);
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
    // Another read while it runs: the same result, and no third command.
    expect(await runner.check(slow)).toBe("passed");
    expect(commandRuns(daemon)).toHaveLength(2);
    // The run ends with a failure: the next read has it.
    run.end(1);
    await vi.waitFor(async () => expect(await runner.check(slow)).toBe("failed"));
    expect(commandRuns(daemon)).toHaveLength(2);
  });

  it("still gives the fresh result of a run that ends inside the wait", async () => {
    let exitCode = 0;
    const { runner, clock } = await setup({ command: () => ({ exitCode }) }, { statusWaitMs: 5_000 });
    expect(await runner.check(slow)).toBe("passed");
    exitCode = 1;
    clock.ms += INTERVAL_MS;
    expect(await runner.check(slow)).toBe("failed");
  });

  it("still kills the run at its deadline when no read waits for it, and then a hang reads as failed, not as not run", async () => {
    let commandExec = "";
    const { daemon, runner } = await setup(
      {
        command: (call) => ((commandExec = call.execId), { stayOpen: true }),
        kill: (call, d) => {
          if (killOf(call) !== APP_STACK_HEALTH_EXEC_MARK_PREFIX) d.endExec(commandExec, 137);
          return undefined;
        },
      },
      { statusWaitMs: 30, deadlineMs: 150 },
    );
    // The first read leaves at its wait, with the run open: no result yet.
    expect(await runner.check(slow)).toBe("not_run");
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX]);
    // The run goes on alone to its deadline and is killed by its own mark.
    await vi.waitFor(() => expect(killRuns(daemon)).toHaveLength(2));
    expect(killRuns(daemon)[1]).toMatch(/^hchk_[0-9a-f]{24}$/);
    // The result of the deadline is the one the next read has: the command did not answer in its time.
    await vi.waitFor(async () => expect(await runner.check(slow)).toBe("failed"));
    expect(commandRuns(daemon)).toHaveLength(1);
  });
});

describe("the times fit the status read", () => {
  const killMs = APP_STACK_TASK_KILL_TIMEOUT_MS;
  const marginMs = 5_000;

  it("counts every step of a run: each at its own longest they do not fit a status read, so one deadline bounds them", () => {
    const steps = [
      killMs, // the clean-up before the first command of a container (or the retry of an unconfirmed kill)
      EXEC_HTTP_TIMEOUT_MS, // the create of the exec
      EXEC_HTTP_TIMEOUT_MS, // the upgrade of the connection
      APP_TEMPLATE_LIMITS.healthTimeoutMax * 1_000, // the wait for the command
      EXEC_HTTP_TIMEOUT_MS + EXEC_INSPECT_WAIT_MS, // the read of how it ended
      killMs, // the kill at the limit
    ];
    expect(steps.reduce((sum, step) => sum + step, 0)).toBeGreaterThan(APP_STACK_STATUS_TIMEOUT_MS);
  });

  it("the deadline of the run, then the one try of the kill after it, end within the time of a status read with a margin", () => {
    expect(APP_STACK_HEALTH_EXEC_DEADLINE_MS + killMs + marginMs).toBeLessThanOrEqual(APP_STACK_STATUS_TIMEOUT_MS);
  });

  it("the longest check still has room under the deadline for the clean-up, the create and the upgrade at their usual speed", () => {
    expect(APP_TEMPLATE_LIMITS.healthTimeoutMax * 1_000 + 2_000).toBeLessThan(APP_STACK_HEALTH_EXEC_DEADLINE_MS);
  });
});

describe("one deadline for a run", () => {
  const DEADLINE_MS = 150;
  const MARK_PATTERN = /^hchk_[0-9a-f]{24}$/;

  it("ends a check whose exec create never answers, at the deadline, with the kill of the run's own mark", async () => {
    let mark = "";
    const { daemon, runner } = await setup(
      {
        hold: (method, path, body) => {
          if (method !== "POST" || !path.endsWith("/exec")) return undefined;
          const exec = body as { Cmd: string[]; Env: string[] };
          if (exec.Cmd[2] === APP_STACK_TASK_KILL_SCRIPT) return undefined;
          mark = (exec.Env[0] ?? "").slice(MARK.length);
          return new Promise<void>(() => undefined);
        },
      },
      { deadlineMs: DEADLINE_MS },
    );
    const startedAt = Date.now();
    expect(await runner.check(request())).toBe("failed");
    const took = Date.now() - startedAt;
    expect(took).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
    expect(took).toBeLessThan(DEADLINE_MS + 700);
    // The clean-up as for a time limit: the probe, then one try of the kill by the mark the command was given.
    expect(mark).toMatch(MARK_PATTERN);
    expect(killRuns(daemon)).toEqual([APP_STACK_HEALTH_EXEC_MARK_PREFIX, mark]);
    expect(commandRuns(daemon)).toEqual([]);
  });

  it("cuts the wait for the command at what is left of the deadline, even when the limit of the check is longer", async () => {
    let timer: NodeJS.Timeout | undefined;
    cleanup.push(async () => clearTimeout(timer));
    const { daemon, runner } = await setup(
      {
        // Without a deadline this command would end well inside the 600 ms limit and pass.
        command: (call, d) => {
          timer = setTimeout(() => d.endExec(call.execId, 0), 400);
          return { stayOpen: true };
        },
      },
      { deadlineMs: DEADLINE_MS },
    );
    expect(await runner.check(request({ timeoutSeconds: 30, intervalSeconds: 60 }))).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
    expect(killRuns(daemon)[1]).toMatch(MARK_PATTERN);
  });

  it("ends a check whose read of the exit never answers, at the deadline, and cleans up as for a time limit", async () => {
    let commandExec = "";
    const { daemon, runner } = await setup(
      {
        command: (call) => {
          commandExec = call.execId;
          return { exitCode: 0 };
        },
        hold: (method, path) => (method === "GET" && path === `/exec/${commandExec}/json` ? new Promise<void>(() => undefined) : undefined),
      },
      { deadlineMs: DEADLINE_MS },
    );
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
    expect(killRuns(daemon)[1]).toMatch(MARK_PATTERN);
  });

  it("bounds the one try of the kill after the deadline as a whole, and owes the clean-up when it does not answer", async () => {
    const KILL_MS = 200;
    let commands = 0;
    let kills = 0;
    let letKillThrough = (): void => undefined;
    const killGate = new Promise<void>((resolve) => {
      letKillThrough = resolve;
    });
    const { daemon, runner, clock } = await setup(
      {
        hold: (method, path, body) => {
          if (method !== "POST" || !path.endsWith("/exec")) return undefined;
          // The first command's create never answers; of the kills, the clean-up answers and the kill at the deadline
          // stalls in its own create, which its own limit (the wait for the script) does not cover.
          if ((body as { Cmd: string[] }).Cmd[2] !== APP_STACK_TASK_KILL_SCRIPT) {
            commands += 1;
            return commands === 1 ? new Promise<void>(() => undefined) : undefined;
          }
          kills += 1;
          return kills === 2 ? killGate : undefined;
        },
      },
      { deadlineMs: DEADLINE_MS, killTimeoutMs: KILL_MS },
    );
    const startedAt = Date.now();
    expect(await runner.check(request())).toBe("failed");
    const took = Date.now() - startedAt;
    expect(took).toBeGreaterThanOrEqual(DEADLINE_MS + KILL_MS - 20);
    expect(took).toBeLessThan(DEADLINE_MS + KILL_MS + 700);
    // The kill answers late. At the next due check the clean-up of the container comes first, then the check runs.
    letKillThrough();
    await new Promise((resolve) => setTimeout(resolve, 100));
    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("passed");
    expect(killRuns(daemon).at(-1)).toBe(APP_STACK_HEALTH_EXEC_MARK_PREFIX);
    expect(commandRuns(daemon)).toHaveLength(1);
  });

  it("ends a clean-up that never answers at the deadline and starts no command", async () => {
    const { daemon, runner } = await setup(
      {
        hold: (method, path, body) =>
          method === "POST" && path.endsWith("/exec") && (body as { Cmd: string[] }).Cmd[2] === APP_STACK_TASK_KILL_SCRIPT
            ? new Promise<void>(() => undefined)
            : undefined,
      },
      { deadlineMs: DEADLINE_MS },
    );
    expect(await runner.check(request())).toBe("failed");
    expect(commandRuns(daemon)).toEqual([]);
  });

  it("destroys an exec that arrives after the deadline, and owes the clean-up of the container at the next due check", async () => {
    let letThrough = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      letThrough = resolve;
    });
    const { daemon, runner, clock } = await setup(
      {
        hold: (method, path, body) =>
          method === "POST" && path.endsWith("/exec") && (body as { Cmd: string[] }).Cmd[2] !== APP_STACK_TASK_KILL_SCRIPT ? gate : undefined,
      },
      { deadlineMs: DEADLINE_MS },
    );
    expect(await runner.check(request())).toBe("failed");
    expect(killRuns(daemon)).toHaveLength(2);
    // The engine answers late: the command is started after the kill that ran at the deadline.
    letThrough();
    await vi.waitFor(() => expect(commandRuns(daemon)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // At the next due check the clean-up of the container comes first, then the check runs.
    clock.ms += 10 * 20 + 1;
    expect(await runner.check(request())).toBe("passed");
    expect(killRuns(daemon)).toHaveLength(3);
    expect(killRuns(daemon)[2]).toBe(APP_STACK_HEALTH_EXEC_MARK_PREFIX);
    expect(commandRuns(daemon)).toHaveLength(2);
  });
});

