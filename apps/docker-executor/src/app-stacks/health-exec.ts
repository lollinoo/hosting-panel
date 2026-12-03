import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { APP_TEMPLATE_LIMITS, appStackTaskArgvProblem } from "@hosting-panel/contracts";
import { DockerExecCreateRefusedError, inspectExecState, startDockerExec, type DockerExecTarget } from "../docker-exec.js";
import { ExecutorCodedError } from "../traefik-config.js";
import { APP_STACK_TASK_KILL_TIMEOUT_MS, APP_STACK_TASK_MARK, killMarkedProcesses } from "./tasks.js";

/**
 * Checks of a component's health by a command (issue #45, ADR-0036 §2.12). The command is run in the existing container
 * by the way of a task (ADR-0042): started directly, with no user, no working directory, no terminal and no input, and
 * every process it starts carries `HP_TASK_RUN=hchk_<random>`, the mark the kill script of the tasks already looks for.
 * The prefix `hchk_` is not the `srun_` of a task, so neither one's clean-up ever kills the other's process.
 *
 * A kill that was not confirmed is tried again at the next due check, before any command.
 *
 * Nothing the command prints is kept, logged or returned: it is read to be thrown away. The only result is `passed`
 * (exit code 0) or `failed` (anything else: a code, a limit of time, a command that could not start, a request that
 * does not hold the rules below). The caller never sees why.
 */
export const APP_STACK_HEALTH_EXEC_MARK_PREFIX = "hchk_";
/** Containers whose last result and clean-up are remembered at once. One more evicts the oldest quiet one. */
export const APP_STACK_HEALTH_EXEC_REMEMBERED = 2_048;

export type AppStackHealthExecOutcome = "passed" | "failed";

export interface AppStackHealthExecLimits {
  /** Milliseconds in one second of a time limit and of an interval (tests shorten it). */
  readonly secondMs?: number;
  readonly killTimeoutMs?: number;
  /** Containers remembered at once (tests lower it; default `APP_STACK_HEALTH_EXEC_REMEMBERED`). */
  readonly remembered?: number;
}

export interface AppStackHealthExecRunnerDeps {
  readonly target: DockerExecTarget;
  readonly limits?: AppStackHealthExecLimits;
  /** TEST SEAM: a clock in milliseconds that only goes up (default: `performance.now`). */
  readonly nowMs?: () => number;
}

/**
 * One check. The container is the one the engine has just inspected and found to be its own component (its derived
 * name and its labels), by id: a container put under the same name later is not this one. `timeoutSeconds` is the
 * label's; `command` and `intervalSeconds` come with the status request. Both are checked again here.
 */
export interface AppStackHealthExecRequest {
  readonly containerId: string;
  /** The container's `State.StartedAt`: a container that started again has none of the old processes. */
  readonly startedAt: string | null;
  readonly timeoutSeconds: number;
  readonly command: readonly string[] | undefined;
  readonly intervalSeconds: number | undefined;
}

export type AppStackHealthExecCheck = (req: AppStackHealthExecRequest) => Promise<AppStackHealthExecOutcome>;

/** What is remembered of one container start. Flags, a time and a word: never a byte of what a command printed. */
interface ContainerMemory {
  /** The clean-up before the first command went through: nothing marked `hchk_` is left, and a kill can run. */
  probed: boolean;
  /** No /bin/sh, or pid 1 carries the mark itself: a command could never be stopped there, so none ever starts. */
  refused: boolean;
  /**
   * A kill at the time limit was not confirmed: no command starts in this container until the clean-up of the next due
   * check answers, or the container starts again.
   */
  killUnconfirmed: boolean;
  lastStartMs: number | null;
  last: AppStackHealthExecOutcome | null;
  running: Promise<AppStackHealthExecOutcome> | null;
}

const inRange = (value: number | undefined, min: number, max: number): value is number =>
  value !== undefined && Number.isInteger(value) && value >= min && value <= max;

export class AppStackHealthExecRunner {
  private readonly memory = new Map<string, ContainerMemory>();
  private readonly secondMs: number;
  private readonly killTimeoutMs: number;
  private readonly rememberedMax: number;
  private readonly nowMs: () => number;

  public constructor(private readonly deps: AppStackHealthExecRunnerDeps) {
    this.secondMs = deps.limits?.secondMs ?? 1_000;
    this.killTimeoutMs = deps.limits?.killTimeoutMs ?? APP_STACK_TASK_KILL_TIMEOUT_MS;
    this.rememberedMax = deps.limits?.remembered ?? APP_STACK_HEALTH_EXEC_REMEMBERED;
    this.nowMs = deps.nowMs ?? (() => performance.now());
  }

  /** Containers remembered now. */
  public remembered(): number {
    return this.memory.size;
  }

  /**
   * The result of the check of a container. At most one command runs in a container at a time, and none starts sooner
   * than the interval after the last start: between two starts the last result is returned, and a read that comes
   * while a command runs waits for the same result. A container with a kill that was not confirmed answers `failed`
   * the same way, and at each due check it first tries its clean-up again (see `run`).
   */
  public check(req: AppStackHealthExecRequest): Promise<AppStackHealthExecOutcome> {
    const command = this.checked(req);
    if (command === null || req.intervalSeconds === undefined) return Promise.resolve("failed");
    const memory = this.memoryOf(`${req.containerId}:${req.startedAt ?? ""}`);
    if (memory.running !== null) return memory.running;
    if (memory.refused) return Promise.resolve("failed");
    const now = this.nowMs();
    if (memory.last !== null && memory.lastStartMs !== null && now - memory.lastStartMs < req.intervalSeconds * this.secondMs) {
      return Promise.resolve(memory.last);
    }
    memory.lastStartMs = now;
    const running = this.run(memory, req.containerId, command, req.timeoutSeconds)
      // Not expected: a check that could not be made is a check that failed.
      .catch((): AppStackHealthExecOutcome => "failed")
      .then((outcome) => {
        memory.last = outcome;
        memory.running = null;
        return outcome;
      });
    memory.running = running;
    return running;
  }

  /** The command, when the request holds every rule; null otherwise. The same rules the contract states. */
  private checked(req: AppStackHealthExecRequest): readonly string[] | null {
    if (typeof req.containerId !== "string" || req.containerId === "") return null;
    if (req.command === undefined || appStackTaskArgvProblem(req.command) !== null) return null;
    if (!inRange(req.intervalSeconds, APP_TEMPLATE_LIMITS.healthIntervalMin, APP_TEMPLATE_LIMITS.healthIntervalMax)) return null;
    if (!inRange(req.timeoutSeconds, APP_TEMPLATE_LIMITS.healthTimeoutMin, APP_TEMPLATE_LIMITS.healthTimeoutMax)) return null;
    return req.timeoutSeconds <= req.intervalSeconds ? req.command : null;
  }

  private memoryOf(key: string): ContainerMemory {
    const known = this.memory.get(key);
    if (known !== undefined) return known;
    if (this.memory.size >= this.rememberedMax) {
      // Forgets the oldest one that is not running; one that holds an unconfirmed kill goes last. A forgotten container
      // gets its clean-up again before its next command, which is a confirmed kill of its own.
      const idle = [...this.memory].filter(([, entry]) => entry.running === null);
      const [oldest] = idle.find(([, entry]) => !entry.killUnconfirmed) ?? idle[0] ?? [];
      if (oldest !== undefined) this.memory.delete(oldest);
    }
    const created: ContainerMemory = { probed: false, refused: false, killUnconfirmed: false, lastStartMs: null, last: null, running: null };
    this.memory.set(key, created);
    return created;
  }

  private async run(
    memory: ContainerMemory,
    containerId: string,
    command: readonly string[],
    timeoutSeconds: number,
  ): Promise<AppStackHealthExecOutcome> {
    // A kill that was not confirmed is tried again first, by the mark of every check (`hchk_`), at the next due check:
    // an engine that stalled may have recovered. The flag stays until the clean-up answers (it ran, or the container is
    // gone); while it does not, no command starts and the answer is the old one.
    if (memory.killUnconfirmed) {
      const retry = await killMarkedProcesses(this.deps.target, containerId, APP_STACK_HEALTH_EXEC_MARK_PREFIX, this.killTimeoutMs);
      if (retry !== "done" && retry !== "gone") return "failed";
      memory.killUnconfirmed = false;
    }
    // The clean-up first, once for each start of the container: it proves a kill can run there, and ends what an
    // executor that stopped meanwhile left behind. Where it cannot run, no command starts.
    if (!memory.probed) {
      const probe = await killMarkedProcesses(this.deps.target, containerId, APP_STACK_HEALTH_EXEC_MARK_PREFIX, this.killTimeoutMs);
      if (probe === "no_shell" || probe === "own_mark") memory.refused = true;
      if (probe !== "done") return "failed";
      memory.probed = true;
    }

    const runId = `${APP_STACK_HEALTH_EXEC_MARK_PREFIX}${randomBytes(12).toString("hex")}`;
    let exec: { readonly execId: string; readonly socket: Duplex };
    try {
      exec = await startDockerExec(this.deps.target, {
        container: containerId,
        cmd: command,
        env: [`${APP_STACK_TASK_MARK}=${runId}`],
      });
    } catch (err) {
      // The container is gone or stopped, or the engine refused the create: no exec exists, nothing to stop.
      if (err instanceof DockerExecCreateRefusedError || (err instanceof ExecutorCodedError && err.code === "NOT_FOUND")) return "failed";
      // The command may be running (a create or a start whose answer could not be read).
      await this.stop(memory, containerId, runId);
      return "failed";
    }

    // A late error of the stream must never be an unhandled one.
    exec.socket.on("error", () => undefined);
    const how = await this.follow(exec.socket, timeoutSeconds * this.secondMs);
    exec.socket.destroy();
    if (how !== "ended") {
      // At its limit, or with a stream that broke: stopped only where a kill is confirmed. One try, for the answer must
      // come within the time of a status read.
      await this.stop(memory, containerId, runId);
      return "failed";
    }
    const state = await inspectExecState(this.deps.target, exec.execId).catch(() => null);
    // An end of the output with the engine still calling the exec running is not the end of the command (a connection
    // that broke ends the output the same way): it may still be going, so it is stopped like one at its limit.
    if (state?.exitCode === null && state.pid !== 0) {
      await this.stop(memory, containerId, runId);
      return "failed";
    }
    // No process (pid 0) is a command the engine never started; an exec it no longer knows, or that could not be
    // read, has no code to read: the output ended, so the command did, and the next run is the next look.
    return state !== null && state.pid !== 0 && state.exitCode === 0 ? "passed" : "failed";
  }

  /**
   * One try of the kill of a run. Not confirmed: this container gets no other command until the clean-up of a later due
   * check answers, or it starts again.
   */
  private async stop(memory: ContainerMemory, containerId: string, runId: string): Promise<void> {
    const outcome = await killMarkedProcesses(this.deps.target, containerId, runId, this.killTimeoutMs);
    if (outcome !== "done" && outcome !== "gone") memory.killUnconfirmed = true;
  }

  /** Resolves when the output ended, when the connection broke, or at the time limit. The output is read and dropped. */
  private follow(socket: Duplex, limitMs: number): Promise<"ended" | "broken" | "limit"> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (how: "ended" | "broken" | "limit"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(how);
      };
      const timer = setTimeout(() => settle("limit"), limitMs);
      // A stream nobody reads would stop the command on a full pipe; nothing of it is kept.
      socket.on("data", () => undefined);
      socket.once("end", () => settle("ended"));
      socket.once("error", () => settle("broken"));
      socket.once("close", () => settle("broken"));
      if (socket.destroyed) settle("broken");
      else socket.end();
    });
  }
}
