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
 * A run has one deadline (`APP_STACK_HEALTH_EXEC_DEADLINE_MS`) for all it does before the kill, so that it, and the kill
 * after it, end within the time of a status read whatever the engine does. A kill that was not confirmed is tried again
 * at the next due check.
 *
 * Nothing the command prints is kept, logged or returned: it is read to be thrown away. The only result is `passed`
 * (exit code 0) or `failed` (anything else: a code, a limit of time, a command that could not start, a request that
 * does not hold the rules below). The caller never sees why.
 */
export const APP_STACK_HEALTH_EXEC_MARK_PREFIX = "hchk_";
/** Containers whose last result and clean-up are remembered at once. One more evicts the oldest quiet one. */
export const APP_STACK_HEALTH_EXEC_REMEMBERED = 2_048;
/**
 * One deadline for everything a run does before its kill: the clean-up, the create of the exec, the upgrade of its
 * connection, the wait for the command and the read of how it ended. Each of them has a limit of its own and, one by one
 * at their longest, they add up to more than a status read lasts (`APP_STACK_STATUS_TIMEOUT_MS`, 60 s). The deadline
 * is what keeps the sum inside: it and the one try of the kill after it (`APP_STACK_TASK_KILL_TIMEOUT_MS`, 10 s) leave
 * a margin of 10 s. At the deadline the check reads as not answered (`failed`) and is cleaned up as one that ran out of
 * its time.
 */
export const APP_STACK_HEALTH_EXEC_DEADLINE_MS = 40_000;

/**
 * The longest a status read waits for the command check of a container: a command that does not answer must not hold
 * the whole read (and with it the other components) for its deadline. The read then answers with the last result the
 * container finished, or `not_run` when none has finished yet: a check that has not answered is not a check that failed
 * (the engine says so with the probe `not_run` of a running component, which the API records as `unknown`, so a first
 * run that is slow starts no trouble). The run goes on to its own deadline, where a command that never answered becomes
 * `failed`, and its result serves the next read.
 */
export const APP_STACK_HEALTH_EXEC_STATUS_WAIT_MS = 5_000;

/** What a finished run says. */
export type AppStackHealthExecOutcome = "passed" | "failed";

/** What a status read is told: a finished result, or `not_run` for a check whose first run has not finished. */
export type AppStackHealthExecAnswer = AppStackHealthExecOutcome | "not_run";

export interface AppStackHealthExecLimits {
  /** Milliseconds in one second of a time limit and of an interval (tests shorten it). */
  readonly secondMs?: number;
  readonly killTimeoutMs?: number;
  /** The deadline of a run, in real milliseconds (tests shorten it; default `APP_STACK_HEALTH_EXEC_DEADLINE_MS`). */
  readonly deadlineMs?: number;
  /** Containers remembered at once (tests lower it; default `APP_STACK_HEALTH_EXEC_REMEMBERED`). */
  readonly remembered?: number;
  /** The longest a read waits for a running command, in real milliseconds (default `APP_STACK_HEALTH_EXEC_STATUS_WAIT_MS`). */
  readonly statusWaitMs?: number;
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

export type AppStackHealthExecCheck = (req: AppStackHealthExecRequest) => Promise<AppStackHealthExecAnswer>;

/** What is remembered of one container start. Flags, a time and a word: never a byte of what a command printed. */
interface ContainerMemory {
  /** The clean-up before the first command went through: nothing marked `hchk_` is left, and a kill can run. */
  probed: boolean;
  /** No /bin/sh, or pid 1 carries the mark itself: a command could never be stopped there, so none ever starts. */
  refused: boolean;
  /**
   * A kill at the time limit was not confirmed (or an exec that came after the deadline may be running): no command
   * starts in this container until the clean-up of the next due check answers, or the container starts again.
   */
  killUnconfirmed: boolean;
  lastStartMs: number | null;
  last: AppStackHealthExecOutcome | null;
  running: Promise<AppStackHealthExecOutcome> | null;
}

const inRange = (value: number | undefined, min: number, max: number): value is number =>
  value !== undefined && Number.isInteger(value) && value >= min && value <= max;

const EXPIRED = Symbol("deadline");
type Expired = typeof EXPIRED;

/** The deadline of one run, in real time: it starts with the run and ends with it. */
interface RunDeadline {
  readonly expired: Promise<Expired>;
  remainingMs(): number;
  clear(): void;
}

/** The engine told that the exec was not created (the container is gone, or the create was refused): nothing to stop. */
const notCreated = (err: unknown): boolean =>
  err instanceof DockerExecCreateRefusedError || (err instanceof ExecutorCodedError && err.code === "NOT_FOUND");

const ignore = (): undefined => undefined;

export class AppStackHealthExecRunner {
  private readonly memory = new Map<string, ContainerMemory>();
  private readonly secondMs: number;
  private readonly killTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly rememberedMax: number;
  private readonly statusWaitMs: number;
  private readonly nowMs: () => number;

  public constructor(private readonly deps: AppStackHealthExecRunnerDeps) {
    this.secondMs = deps.limits?.secondMs ?? 1_000;
    this.killTimeoutMs = deps.limits?.killTimeoutMs ?? APP_STACK_TASK_KILL_TIMEOUT_MS;
    this.deadlineMs = deps.limits?.deadlineMs ?? APP_STACK_HEALTH_EXEC_DEADLINE_MS;
    this.rememberedMax = deps.limits?.remembered ?? APP_STACK_HEALTH_EXEC_REMEMBERED;
    this.statusWaitMs = deps.limits?.statusWaitMs ?? APP_STACK_HEALTH_EXEC_STATUS_WAIT_MS;
    this.nowMs = deps.nowMs ?? (() => performance.now());
  }

  /** Containers remembered now. */
  public remembered(): number {
    return this.memory.size;
  }

  /**
   * The result of the check of a container. At most one command runs in a container at a time, and none starts sooner
   * than the interval after the last start: between two starts the last result is returned. A read that starts a
   * command, or that comes while one runs, waits for its result at most `APP_STACK_HEALTH_EXEC_STATUS_WAIT_MS`; then
   * it answers with the last result that finished (`failed` before the first), and the run goes on alone to its
   * deadline, starting no second one, and serves the next read. A container with a kill that was not confirmed answers
   * `failed` the same way, and at each due check it first tries its clean-up again (see `run`).
   */
  public check(req: AppStackHealthExecRequest): Promise<AppStackHealthExecAnswer> {
    const command = this.checked(req);
    if (command === null || req.intervalSeconds === undefined) return Promise.resolve("failed");
    const memory = this.memoryOf(`${req.containerId}:${req.startedAt ?? ""}`);
    if (memory.running !== null) return this.waited(memory, memory.running);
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
    return this.waited(memory, running);
  }

  /** The outcome of a run, or at the wait of a status read the last result the container finished (`not_run` before any). */
  private waited(memory: ContainerMemory, running: Promise<AppStackHealthExecOutcome>): Promise<AppStackHealthExecAnswer> {
    return new Promise<AppStackHealthExecAnswer>((resolve) => {
      const timer = setTimeout(() => resolve(memory.last ?? "not_run"), this.statusWaitMs);
      void running.then((outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
    });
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

  private startDeadline(): RunDeadline {
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<Expired>((resolve) => {
      timer = setTimeout(() => resolve(EXPIRED), this.deadlineMs);
    });
    return {
      expired,
      remainingMs: () => Math.max(0, this.deadlineMs - (performance.now() - startedAt)),
      clear: () => clearTimeout(timer),
    };
  }

  /** A step of a run, or `EXPIRED` when the deadline comes first (the step then goes on alone, and is let go of). */
  private within<T>(deadline: RunDeadline, step: Promise<T>): Promise<T | Expired> {
    return Promise.race([step, deadline.expired]);
  }

  private async run(
    memory: ContainerMemory,
    containerId: string,
    command: readonly string[],
    timeoutSeconds: number,
  ): Promise<AppStackHealthExecOutcome> {
    const deadline = this.startDeadline();
    try {
      return await this.runWithin(deadline, memory, containerId, command, timeoutSeconds);
    } finally {
      deadline.clear();
    }
  }

  private async runWithin(
    deadline: RunDeadline,
    memory: ContainerMemory,
    containerId: string,
    command: readonly string[],
    timeoutSeconds: number,
  ): Promise<AppStackHealthExecOutcome> {
    // A kill that was not confirmed is tried again first, by the mark of every check (`hchk_`), at the next due check:
    // an engine that stalled may have recovered. The flag stays until the clean-up answers (it ran, or the container is
    // gone); while it does not, no command starts and the answer is the old one.
    if (memory.killUnconfirmed) {
      const retry = await this.within(deadline, killMarkedProcesses(this.deps.target, containerId, APP_STACK_HEALTH_EXEC_MARK_PREFIX, this.killTimeoutMs));
      if (retry !== "done" && retry !== "gone") return "failed";
      memory.killUnconfirmed = false;
    }
    // The clean-up first, once for each start of the container: it proves a kill can run there, and ends what an
    // executor that stopped meanwhile left behind. Where it cannot run, no command starts.
    if (!memory.probed) {
      const probe = await this.within(deadline, killMarkedProcesses(this.deps.target, containerId, APP_STACK_HEALTH_EXEC_MARK_PREFIX, this.killTimeoutMs));
      if (probe === EXPIRED) return "failed";
      if (probe === "no_shell" || probe === "own_mark") memory.refused = true;
      if (probe !== "done") return "failed";
      memory.probed = true;
    }

    const runId = `${APP_STACK_HEALTH_EXEC_MARK_PREFIX}${randomBytes(12).toString("hex")}`;
    const starting = startDockerExec(this.deps.target, {
      container: containerId,
      cmd: command,
      env: [`${APP_STACK_TASK_MARK}=${runId}`],
    }).then(
      (exec) => ({ exec }) as const,
      (err: unknown) => ({ err }) as const,
    );
    const started = await this.within(deadline, starting);
    if (started === EXPIRED) {
      // Neither whether the exec exists nor what it does is known: one try of the kill, as for a time limit. An exec
      // that comes after it is let go of, and since nothing killed it the clean-up of the container is owed again.
      void starting.then((late) => {
        if ("exec" in late) {
          late.exec.socket.on("error", ignore);
          late.exec.socket.destroy();
          memory.killUnconfirmed = true;
        } else if (!notCreated(late.err)) {
          memory.killUnconfirmed = true;
        }
      });
      await this.stop(memory, containerId, runId);
      return "failed";
    }
    if ("err" in started) {
      // The container is gone or stopped, or the engine refused the create: no exec exists, nothing to stop.
      if (notCreated(started.err)) return "failed";
      // The command may be running (a create or a start whose answer could not be read).
      await this.stop(memory, containerId, runId);
      return "failed";
    }
    const exec = started.exec;

    // A late error of the stream must never be an unhandled one.
    exec.socket.on("error", ignore);
    // The wait ends at the limit of the check or at what is left of the deadline, whichever comes first.
    const how = await this.follow(exec.socket, Math.min(timeoutSeconds * this.secondMs, deadline.remainingMs()));
    exec.socket.destroy();
    if (how !== "ended") {
      // At its limit, or with a stream that broke: stopped only where a kill is confirmed. One try, for the answer must
      // come within the time of a status read.
      await this.stop(memory, containerId, runId);
      return "failed";
    }
    const state = await this.within(
      deadline,
      inspectExecState(this.deps.target, exec.execId).catch(() => null),
    );
    // The deadline came while the state was read: as for a time limit, the command may still be going.
    if (state === EXPIRED) {
      await this.stop(memory, containerId, runId);
      return "failed";
    }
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
   * One try of the kill of a run, outside the deadline and with a limit of its own. The kill is an exec too (a create,
   * an upgrade, the wait for the script and the read of its end), and its own limit bounds only the wait: the limit here
   * bounds the whole try, and a kill still going at it is let go of. Not confirmed: this container gets no other command
   * until the clean-up of a later due check answers, or it starts again.
   */
  private async stop(memory: ContainerMemory, containerId: string, runId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), this.killTimeoutMs);
    });
    try {
      const outcome = await Promise.race([killMarkedProcesses(this.deps.target, containerId, runId, this.killTimeoutMs), late]);
      if (outcome !== "done" && outcome !== "gone") memory.killUnconfirmed = true;
    } finally {
      clearTimeout(timer);
    }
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
