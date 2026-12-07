import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DockerExecTarget, DockerEngineSocketAdapter, MANAGED_DOCKER_LABELS, TERMINAL_END_SETTLE_MS, TERMINAL_KILL_SCRIPT, reapTerminalShells, startDockerTerminal,
  WORDPRESS_EXECUTOR_SITE_TYPE,
} from "../src/index.js";
import { terminalPrompt } from "../src/terminal-prompt.js";
import { TERMINAL_ENDED_KEPT_MS } from "../src/terminal-sessions.js";
import { type MockDockerContainerRecord, type MockDockerDaemon, startMockDockerDaemon } from "./mock-docker-daemon.js";

const SID = `term_${"a1".repeat(16)}`;
const STARTED = "2026-11-17T01:00:00.000000001Z";
const NAME = "shop.example.com";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});

function site(name: string, siteId: string, extra?: Partial<MockDockerContainerRecord>): MockDockerContainerRecord {
  return {
    id: `${name}_id`, name, image: "wordpress:test", env: [], running: true, status: "running", restartCount: 0,
    startedAt: STARTED, hostConfig: {}, networks: {},
    labels: { [MANAGED_DOCKER_LABELS.siteId]: siteId, [MANAGED_DOCKER_LABELS.serviceInstanceId]: `svc_${siteId}` },
    ...extra,
  };
}

function add(d: MockDockerDaemon, r: MockDockerContainerRecord): void {
  d.containers.set(r.id, r);
}

async function setup(execExitCode?: number) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-m5c-term-"));
  cleanup.push(() => rm(tmp, { recursive: true, force: true }));
  const mockDaemon = await startMockDockerDaemon({ execUpgrade: true, execExitCode });
  cleanup.push(() => mockDaemon.close());
  const adapter = new DockerEngineSocketAdapter({
    dockerSocketPath: mockDaemon.socketPath,
    secretsRootDir: path.join(tmp, "secrets"),
    ingressRootDir: path.join(tmp, "ingress"),
    terminalLimits: { readWaitMs: 2_000 },
  });
  cleanup.push(() => adapter.listTerminals().then((all) => Promise.all(all.map((s) => adapter.closeTerminal(s)))));
  add(mockDaemon, site("hp_site_a", "site_a"));
  return { adapter, mockDaemon };
}

const open = (adapter: DockerEngineSocketAdapter, siteId = "site_a", serviceInstanceId = "svc_site_a") =>
  adapter.openTerminal({ sessionId: SID, siteId, serviceInstanceId, promptName: NAME });

const killCalls = (d: MockDockerDaemon) => d.execBodies.filter((b) => (b.Cmd as string[])[2] === TERMINAL_KILL_SCRIPT);
/** Every exec the executor asked the engine to create in the site's container, whether or not the engine accepted it. */
const execAttempts = (d: MockDockerDaemon) => d.requestedPaths.filter((p) => p.replace(/^\/v1\.\d+/, "") === "/containers/hp_site_a_id/exec").length;

/** The times the engine was asked how an exec ended. */
const execInspects = (d: MockDockerDaemon) => d.requestedPaths.filter((p) => /\/exec\/[^/]+\/json$/.test(p)).length;

/** Waits for real I/O while setTimeout is faked (vi.waitFor would move the fake clock). It never throws: the next expect says what is missing. */
async function untilIo(done: () => boolean | Promise<boolean>, ms = 2_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !(await done()); ) await new Promise((resolve) => setImmediate(resolve));
}

describe("openTerminal on the Docker Engine", () => {
  it("creates /bin/sh as 33:33 with a TTY, the fixed size, the prompt and the session mark", async () => {
    const { adapter, mockDaemon } = await setup();
    const opened = await open(adapter);
    expect(opened.containerName).toBe("hp_site_a");
    expect(mockDaemon.execCalls[0]?.container).toBe("hp_site_a_id");
    expect(mockDaemon.execBodies[0]).toEqual({
      Cmd: ["/bin/sh"],
      User: "33:33",
      WorkingDir: "/var/www/html",
      Env: ["TERM=xterm", `PS1=${terminalPrompt("www-data", NAME)}`, `HP_TERMINAL_SESSION=${SID}`],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      ConsoleSize: [24, 80],
    });
    const stream = mockDaemon.execStreams[0]!.socket;
    const typed = new Promise<string>((resolve) => stream.on("data", (b: Buffer) => b.includes("id\n") && resolve("id\n")));
    await adapter.writeTerminal({ sessionId: SID, input: "id\n" });
    await expect(typed).resolves.toBe("id\n");
    stream.write("uid=33(www-data)\r\n");
    await expect(adapter.readTerminal({ sessionId: SID, cursor: 0 })).resolves.toMatchObject({ output: "uid=33(www-data)\r\n", ended: null });
  });

  it("starts the shell with the prompt of ADR-0046: user@name in green, the folder in blue, and TERM=xterm", async () => {
    const { adapter, mockDaemon } = await setup();
    await open(adapter);
    const env = mockDaemon.execBodies[0]!.Env as string[];
    expect(env[0]).toBe("TERM=xterm");
    expect(env[1]).toBe(
      "PS1=${BB_ASH_VERSION:+\\[}\x1b[32m${BB_ASH_VERSION:+\\]}www-data@shop.example.com${BB_ASH_VERSION:+\\[}\x1b[0m${BB_ASH_VERSION:+\\]}" +
        ":${BB_ASH_VERSION:+\\[}\x1b[34m${BB_ASH_VERSION:+\\]}$PWD${BB_ASH_VERSION:+\\[}\x1b[0m${BB_ASH_VERSION:+\\]}$ ",
    );
    expect(env.some((e) => e.includes("dumb"))).toBe(false);
  });

  it("refuses a prompt name the shell would expand with VALIDATION_ERROR, before the engine is asked and with no slot held", async () => {
    const { adapter, mockDaemon } = await setup();
    for (const promptName of ["$(id)", "a b", "`id`", "a;b", "a\nb", "", "a".repeat(254)]) {
      await expect(adapter.openTerminal({ sessionId: SID, siteId: "site_a", serviceInstanceId: "svc_site_a", promptName }), promptName).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    expect(mockDaemon.execCalls).toEqual([]);
    expect(mockDaemon.requestedPaths.filter((p) => p.includes("/containers/hp_site_a_id"))).toEqual([]);
    await expect(adapter.listTerminals()).resolves.toEqual([]);
    await expect(open(adapter)).resolves.toMatchObject({ containerName: "hp_site_a" });
  });

  it("refuses with NOT_FOUND a container that is missing, stopped or another site's, before any exec", async () => {
    const { adapter, mockDaemon } = await setup();
    add(mockDaemon, site("hp_site_b", "site_b", { running: false, status: "exited" }));
    await expect(open(adapter, "site_x", "svc_site_x")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(open(adapter, "site_b", "svc_site_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(open(adapter, "site_b", "svc_site_b")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockDaemon.execCalls).toEqual([]);
    await expect(adapter.listTerminals()).resolves.toEqual([]);
  });

  it("close runs the kill script as 33:33 with the session id and ends as closed", async () => {
    const { adapter, mockDaemon } = await setup();
    await open(adapter);
    await expect(adapter.closeTerminal({ sessionId: SID })).resolves.toMatchObject({ reason: "closed" });
    expect(killCalls(mockDaemon)).toEqual([
      expect.objectContaining({ Cmd: ["/bin/sh", "-c", TERMINAL_KILL_SCRIPT, "sh", SID], User: "33:33", Tty: false }),
    ]);
    await vi.waitFor(() => expect(mockDaemon.execStreams[0]!.socket.destroyed).toBe(true));
  });
});

describe("the kill says whether it worked", () => {
  const shellOf = async (execExitCode?: number) => {
    const { adapter, mockDaemon } = await setup(execExitCode);
    const target = (adapter as unknown as { execTarget: DockerExecTarget }).execTarget;
    const { shell } = await startDockerTerminal(target, "hp_site_a_id", SID, { data: () => undefined, exit: () => undefined }, WORDPRESS_EXECUTOR_SITE_TYPE, NAME);
    return { shell, mockDaemon };
  };
  it("true when the kill exec exits 0", async () => {
    const { shell, mockDaemon } = await shellOf();
    await expect(shell.kill()).resolves.toBe(true);
    expect(killCalls(mockDaemon)).toHaveLength(1);
  });
  it("false when the kill exec exits 1", async () => {
    const { shell, mockDaemon } = await shellOf(1);
    await expect(shell.kill()).resolves.toBe(false);
    expect(killCalls(mockDaemon)).toHaveLength(1);
  });
  it("false when the kill exec's start is refused, and true on the next try", async () => {
    const { shell, mockDaemon } = await shellOf();
    mockDaemon.failExecStarts.remaining = 1;
    await expect(shell.kill()).resolves.toBe(false);
    await expect(shell.kill()).resolves.toBe(true);
    expect(killCalls(mockDaemon)).toHaveLength(2);
  });
  it("true when the container is gone: nothing is left to kill", async () => {
    const { shell, mockDaemon } = await shellOf();
    mockDaemon.containers.delete("hp_site_a_id");
    await expect(shell.kill()).resolves.toBe(true);
  });
});

describe("why a stream ended", () => {
  // The last number is the clean-up execs the engine accepted: the shell's own end starts one at once, before it is known
  // which end it is. The engine refuses an exec in a container that is not there, so that attempt leaves no body; null
  // when the container goes away while the exec is being created.
  const cases: Array<[string, (d: MockDockerDaemon) => void, "shell_exited" | "container_gone", number | null]> = [
    ["the same container still runs", () => undefined, "shell_exited", 1],
    ["the container is gone", (d) => d.containers.delete("hp_site_a_id"), "container_gone", 0],
    ["the container stopped", (d) => Object.assign(d.containers.get("hp_site_a_id")!, { running: false, status: "exited" }), "container_gone", 1],
    ["the container started again", (d) => Object.assign(d.containers.get("hp_site_a_id")!, { startedAt: "2026-11-17T01:05:00Z" }), "container_gone", 1],
    ["the inspect fails", (d) => (d.failInspects.remaining = 1), "shell_exited", 1],
    // On the real Engine the stream ends as the container dies, before the Engine reports it stopped.
    ["the container stops just after the stream ends", (d) => void setTimeout(() => d.containers.delete("hp_site_a_id"), 100), "container_gone", null],
  ];
  it.each(cases)("%s", async (_name, change, reason, kills) => {
    const { adapter, mockDaemon } = await setup();
    await open(adapter);
    change(mockDaemon);
    mockDaemon.execStreams[0]!.socket.end();
    await expect(adapter.readTerminal({ sessionId: SID, cursor: 0 })).resolves.toMatchObject({ ended: { reason } });
    // The clean-up starts with the end, before the reason is known, and runs once whatever the reason is.
    if (kills !== null) await vi.waitFor(() => expect(killCalls(mockDaemon)).toHaveLength(kills));
    await new Promise((r) => setTimeout(r, 50));
    expect(execAttempts(mockDaemon)).toBe(2); // the shell and one clean-up, never a second one
    if (kills !== null) expect(killCalls(mockDaemon)).toHaveLength(kills);
  });

  describe("a shell that ends by itself", () => {
    // The clean-up's answer is real I/O and the manager asks again only once it is in: wait for it (before its inspect
    // count) so that no test acts on the session while the first clean-up is still running.
    const answered = async (d: MockDockerDaemon, before: number, expectInspect: boolean) => {
      if (expectInspect) await untilIo(() => execInspects(d) > before);
      await untilIo(() => false, 30);
    };
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const endedOf = async (adapter: DockerEngineSocketAdapter) => (await adapter.listTerminals())[0]?.ended ?? null;

    it("has its clean-up created before the settle second is over, and the end takes that clean-up's answer", async () => {
      const { adapter, mockDaemon } = await setup();
      await open(adapter);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      mockDaemon.execStreams[0]!.socket.end();
      await untilIo(() => killCalls(mockDaemon).length > 0);
      expect(killCalls(mockDaemon)).toEqual([
        expect.objectContaining({ Cmd: ["/bin/sh", "-c", TERMINAL_KILL_SCRIPT, "sh", SID], User: "33:33", Tty: false }),
      ]);
      expect(await endedOf(adapter)).toBeNull(); // the reason is not decided yet
      await vi.advanceTimersByTimeAsync(TERMINAL_END_SETTLE_MS);
      await untilIo(async () => (await endedOf(adapter)) !== null);
      expect(await endedOf(adapter)).toMatchObject({ reason: "shell_exited" });
      expect(killCalls(mockDaemon)).toHaveLength(1); // the end asked for no second one
      vi.useRealTimers();
      await expect(adapter.closeTerminal({ sessionId: SID })).resolves.toMatchObject({ reason: "shell_exited" });
      expect(killCalls(mockDaemon)).toHaveLength(1);
      await expect(adapter.listTerminals()).resolves.toEqual([]);
    });

    it("is tried again by the manager when the first one did not work, and only then", async () => {
      const { adapter, mockDaemon } = await setup();
      await open(adapter);
      mockDaemon.execReplies.push({ frames: [], exitCode: 1 });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const before = execInspects(mockDaemon);
      mockDaemon.execStreams[0]!.socket.end();
      await untilIo(() => killCalls(mockDaemon).length > 0);
      await answered(mockDaemon, before, true);
      await vi.advanceTimersByTimeAsync(TERMINAL_END_SETTLE_MS);
      await untilIo(async () => (await endedOf(adapter)) !== null);
      expect(await endedOf(adapter)).toMatchObject({ reason: "shell_exited" });
      expect(killCalls(mockDaemon)).toHaveLength(1); // its failure was taken as it stands: the record stays
      vi.useRealTimers();
      await expect(adapter.closeTerminal({ sessionId: SID })).resolves.toMatchObject({ reason: "shell_exited" });
      expect(killCalls(mockDaemon)).toHaveLength(2); // the retry
      await expect(adapter.listTerminals()).resolves.toEqual([]);
    });

    it.each(cases.slice(0, 4))("when the stream ends and %s, a clean-up that fails is logged for shell_exited only", async (_name, change, reason, kills) => {
      const { adapter, mockDaemon } = await setup();
      await open(adapter);
      const lines: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
      mockDaemon.execReplies.push({ frames: [], exitCode: 1 });
      change(mockDaemon);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const before = execInspects(mockDaemon);
      mockDaemon.execStreams[0]!.socket.end();
      await untilIo(() => execAttempts(mockDaemon) === 2);
      expect(execAttempts(mockDaemon)).toBe(2); // the clean-up was asked for before the reason was known, and it failed
      await answered(mockDaemon, before, (kills ?? 0) > 0);
      await vi.advanceTimersByTimeAsync(TERMINAL_END_SETTLE_MS);
      await untilIo(async () => (await endedOf(adapter)) !== null);
      expect(await endedOf(adapter)).toMatchObject({ reason });
      // A record is dropped after TERMINAL_ENDED_KEPT_MS, and a clean-up the manager still wants is logged then.
      await vi.advanceTimersByTimeAsync(TERMINAL_ENDED_KEPT_MS);
      await expect(adapter.listTerminals()).resolves.toEqual([]);
      expect(lines.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual(reason === "shell_exited" ? ["terminal_kill_failed"] : []);
    });
  });
});

describe("reapTerminalShells", () => {
  it("inspects running site containers and runs the kill script only where an exec is left", async () => {
    const { adapter, mockDaemon } = await setup();
    add(mockDaemon, site("hp_site_a", "site_a", { execIds: ["e1"] }));
    add(mockDaemon, site("hp_site_b", "site_b", { execIds: [] }));
    add(mockDaemon, { ...site("hp_other", "x", { execIds: ["e2"] }), labels: { other: "1" } });
    const mark = mockDaemon.requestedPaths.length;
    await adapter.reapTerminalShells();
    const paths = mockDaemon.requestedPaths.slice(mark).map((p) => decodeURIComponent(p.replace(/^\/v1\.\d+/, "")));
    // The sites first, then the components of applications (ADR-0041): none here, so nothing more is inspected.
    expect(paths.filter((p) => p.startsWith("/containers/json"))).toEqual([
      `/containers/json?filters={"label":["${MANAGED_DOCKER_LABELS.siteId}"]}`,
      '/containers/json?filters={"label":["io.hostingpanel.app_component"]}',
    ]);
    expect(paths.filter((p) => /^\/containers\/[^/]+\/json$/.test(p))).toEqual([
      "/containers/hp_site_a_id/json",
      "/containers/hp_site_b_id/json",
    ]);
    expect(mockDaemon.execCalls.map((e) => e.container)).toEqual(["hp_site_a_id"]);
    expect(killCalls(mockDaemon)).toEqual([
      expect.objectContaining({ Cmd: ["/bin/sh", "-c", TERMINAL_KILL_SCRIPT, "sh", ""], User: "33:33" }),
    ]);
  });

  it("a failure on one container does not stop the pass and throws one coded fixed sentence", async () => {
    const mockDaemon = await startMockDockerDaemon({ execUpgrade: true });
    cleanup.push(() => mockDaemon.close());
    add(mockDaemon, site("hp_site_b", "site_b", { execIds: ["e0"] }));
    add(mockDaemon, site("hp_site_a", "site_a", { execIds: ["e1"] }));
    mockDaemon.failInspects.remaining = 1; // the first container's inspect answers 500 "boom"
    const adapter = new DockerEngineSocketAdapter({ dockerSocketPath: mockDaemon.socketPath });
    const err = (await adapter.reapTerminalShells().catch((e: unknown) => e)) as Error;
    expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(err.message).not.toContain("boom");
    expect(mockDaemon.execCalls.map((e) => e.container)).toEqual(["hp_site_a_id"]);
    await expect(reapTerminalShells({ request: () => Promise.resolve({ statusCode: 500, body: Buffer.from("x") }), socketPath: "", apiPrefix: "" }, WORDPRESS_EXECUTOR_SITE_TYPE))
      .rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
  });
});
