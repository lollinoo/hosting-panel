import type { AppStackComponentObservation } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import {
  APP_STACK_RESTART_MEMORY_MS,
  APP_STACK_RESTART_MEMORY_STACKS,
  AppStackRestartMemory,
} from "../src/app-stacks/app-stack-restart-memory.js";
import type { ObservedAppStack } from "../src/app-stacks/app-stack-runtime-policy.js";

const MINUTE = 60_000;

function seen(counts: Record<string, number>): ObservedAppStack {
  return {
    stackId: "stk_0123456789abcdef",
    observedAt: new Date(0).toISOString(),
    components: Object.entries(counts).map(
      ([componentKey, restartCount]): AppStackComponentObservation => ({
        componentKey,
        state: "running",
        health: "unhealthy",
        probe: "not_run",
        componentHash: null,
        revisionId: null,
        startedAt: null,
        restartCount,
        exitCode: null,
        oomKilled: false,
      }),
    ),
    networks: { internal: true, edge: true },
    volumes: [],
    routes: { published: true, hostnames: [] },
  };
}

describe("AppStackRestartMemory (#367)", () => {
  it("names a component only when its count has grown at this pass and at the one before", () => {
    const memory = new AppStackRestartMemory();
    const passes = [{ web: 0, db: 0 }, { web: 2, db: 0 }, { web: 5, db: 1 }, { web: 5, db: 1 }, { web: 9, db: 2 }];

    const looping = passes.map((counts, i) => [...memory.looping("stk_a", seen(counts), i * MINUTE)].sort());

    // web grew at passes 1 and 2 (looping at 2), stayed at 3 (not), grew at 4 (once: not); db grew at 2 only.
    expect(looping).toEqual([[], [], ["web"], [], []]);
  });

  it("does not take a count that went down, as a container made again has, for growth, and starts from it", () => {
    const memory = new AppStackRestartMemory();
    memory.looping("stk_a", seen({ web: 7 }), 0);
    memory.looping("stk_a", seen({ web: 9 }), MINUTE);

    expect([...memory.looping("stk_a", seen({ web: 0 }), 2 * MINUTE)]).toEqual([]);
    expect([...memory.looping("stk_a", seen({ web: 1 }), 3 * MINUTE)]).toEqual([]);
    expect([...memory.looping("stk_a", seen({ web: 2 }), 4 * MINUTE)]).toEqual(["web"]);
  });

  it("remembers each application apart, and a component the pass does not name is forgotten", () => {
    const memory = new AppStackRestartMemory();
    memory.looping("stk_a", seen({ web: 0, db: 0 }), 0);
    memory.looping("stk_b", seen({ web: 0 }), 0);
    memory.looping("stk_a", seen({ web: 1, db: 1 }), MINUTE);
    memory.looping("stk_a", seen({ web: 2 }), 2 * MINUTE);

    // db was not read at minute 2: it starts again when it is, and web of the other application grew once.
    expect([...memory.looping("stk_a", seen({ web: 3, db: 5 }), 3 * MINUTE)]).toEqual(["web"]);
    expect([...memory.looping("stk_b", seen({ web: 3 }), 3 * MINUTE)]).toEqual([]);
  });

  it("forgets a pass older than the memory, so a gap compares with nothing", () => {
    const memory = new AppStackRestartMemory();
    memory.looping("stk_a", seen({ web: 0 }), 0);
    memory.looping("stk_a", seen({ web: 1 }), MINUTE);

    expect([...memory.looping("stk_a", seen({ web: 2 }), MINUTE + APP_STACK_RESTART_MEMORY_MS)]).toEqual([]);
    expect([...memory.looping("stk_a", seen({ web: 3 }), 2 * MINUTE + APP_STACK_RESTART_MEMORY_MS)]).toEqual([]);
    expect([...memory.looping("stk_a", seen({ web: 4 }), 3 * MINUTE + APP_STACK_RESTART_MEMORY_MS)]).toEqual(["web"]);
  });

  it("keeps no more applications than its bound, dropping the one read longest ago", () => {
    const memory = new AppStackRestartMemory();
    for (let i = 0; i < APP_STACK_RESTART_MEMORY_STACKS + 50; i += 1) memory.looping(`stk_${String(i)}`, seen({ web: 0 }), i);

    expect(memory.size).toBe(APP_STACK_RESTART_MEMORY_STACKS);
    // The first ones are gone: a loop of the oldest cannot be named from the pass before, the newest can.
    const at = APP_STACK_RESTART_MEMORY_STACKS + 50;
    memory.looping("stk_0", seen({ web: 1 }), at);
    memory.looping("stk_0", seen({ web: 2 }), at + 1);
    expect([...memory.looping("stk_0", seen({ web: 3 }), at + 2)]).toEqual(["web"]);
    const last = `stk_${String(APP_STACK_RESTART_MEMORY_STACKS + 49)}`;
    memory.looping(last, seen({ web: 1 }), at + 3);
    expect([...memory.looping(last, seen({ web: 2 }), at + 4)]).toEqual(["web"]);
  });
});
