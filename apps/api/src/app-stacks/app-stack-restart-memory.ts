import type { ObservedAppStack } from "./app-stack-runtime-policy.js";

/** A remembered pass older than this is not compared with: a gap this long says nothing of a container that restarts between reads. */
export const APP_STACK_RESTART_MEMORY_MS = 60 * 60_000;
/** The applications remembered at most; the one read longest ago goes first. */
export const APP_STACK_RESTART_MEMORY_STACKS = 1_000;

interface Pass {
  readonly at: number;
  /** Component key → the restart count of its container then, and whether it had grown since the pass before. */
  readonly components: ReadonlyMap<string, { readonly restartCount: number; readonly grew: boolean }>;
}

/**
 * What the observer knows of the restarts of the containers of each application between its passes, in memory (issue
 * #367): a restart of the API forgets it, and the first pass after it compares with nothing. A status read waits at most a
 * few seconds for a command check (issue #365), so a container that restarts between two passes always reads as a check
 * that has not run yet, which is recorded `unknown` and raises no alert; a container that restarts again at the next pass
 * is looping, not slow. Its restart count, which the status carries for every component, tells the two apart: one that
 * has grown at this pass and at the pass before is looping. A single restart grows it once, and an executor that restarts
 * does not touch it.
 */
export class AppStackRestartMemory {
  readonly #passes = new Map<string, Pass>();

  /** The components whose container restarted between each of the last two passes (this one is remembered). */
  public looping(stackId: string, observed: ObservedAppStack, at: number): ReadonlySet<string> {
    const before = this.#passes.get(stackId);
    const known = before !== undefined && at - before.at < APP_STACK_RESTART_MEMORY_MS ? before.components : undefined;
    const components = new Map<string, { restartCount: number; grew: boolean }>();
    const looping = new Set<string>();
    for (const c of observed.components) {
      const earlier = known?.get(c.componentKey);
      const grew = earlier !== undefined && c.restartCount > earlier.restartCount;
      if (grew && earlier.grew) looping.add(c.componentKey);
      components.set(c.componentKey, { restartCount: c.restartCount, grew });
    }
    // Written last, so the application read longest ago is the first one in the map.
    this.#passes.delete(stackId);
    this.#passes.set(stackId, { at, components });
    while (this.#passes.size > APP_STACK_RESTART_MEMORY_STACKS) {
      const oldest = this.#passes.keys().next();
      if (oldest.done === true) break;
      this.#passes.delete(oldest.value);
    }
    return looping;
  }

  public get size(): number {
    return this.#passes.size;
  }
}
