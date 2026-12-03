import { vi } from "vitest";
import { APP_STACK_ANSWER_WAIT_MS } from "../../src/app-stacks/app-stack-runtime-policy.js";

/**
 * The wait of a request that answers while the observer's pass goes on (APP_STACK_ANSWER_WAIT_MS), on a clock the test
 * drives: only a timer of exactly that length is taken over (the HTTP client and the database pool keep the real ones), it
 * never fires by itself, and `elapse()` fires it.
 */
export function driveAnswerWait(waitMs: number = APP_STACK_ANSWER_WAIT_MS) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers: { run: () => void; cleared: boolean; unref: boolean; handle: object }[] = [];
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== waitMs) return realSet(fn, ms, ...args);
    const timer = {
      run: fn,
      cleared: false,
      unref: false,
      handle: {
        unref() {
          timer.unref = true;
          return this;
        },
        ref() {
          return this;
        },
        hasRef: () => !timer.unref,
      },
    };
    timers.push(timer);
    return timer.handle;
  }) as never);
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: Parameters<typeof realClear>[0]) => {
    const timer = timers.find((t) => t.handle === handle);
    if (timer) timer.cleared = true;
    else realClear(handle);
  }) as never);
  return {
    timers,
    /** The wait passes: every wait that is still running ends. */
    elapse: () => timers.filter((t) => !t.cleared).forEach((t) => t.run()),
    restore: () => {
      set.mockRestore();
      clear.mockRestore();
    },
  };
}
