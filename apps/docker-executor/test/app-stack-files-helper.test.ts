import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PHP_VERSION, resolveWordpressImage } from "@hosting-panel/contracts";
import {
  APP_STACK_FILES_OF_LABEL,
  APP_STACK_FILES_ROLE,
  AppStackFilesHelpers,
  appStackFilesHelperName,
  buildAppStackFilesHelperPayload,
  parseAppStackFilesRequest,
} from "../src/app-stack-files-helper.js";
import { AppStackFileOps } from "../src/app-stack-file-ops.js";
import type { DockerExecResult, DockerExecSpec, DockerExecTarget } from "../src/docker-exec.js";
import { ExecutorCodedError } from "../src/traefik-config.js";

// ADR-0045: the helper of an application's files mounts one volume of that application, nothing of the host.

const STACK = "stk_0123456789abcdef01234567";
const OTHER_STACK = "stk_aaaaaaaaaaaaaaaaaaaaaaaa";
const ORG = "org_1";
const IMAGE = resolveWordpressImage(DEFAULT_PHP_VERSION);
const VOLUME = `hp_appvol_${STACK}_data`;
const ref = { stackId: STACK, organizationId: ORG, volumeKey: "data" } as const;
const LIST = { ...ref, op: "list", path: "" } as const;
const okList = JSON.stringify({ ok: true, result: { entries: [], truncated: false } });

interface FakeContainer {
  id: string;
  name: string;
  running: boolean;
  labels: Record<string, string>;
  payload: Record<string, unknown> | null;
}
interface Exec { container: string; spec: DockerExecSpec; stdin: string }

function frame(stdout: string): DockerExecResult {
  return { exitCode: 0, exitUnknown: false, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), truncated: false };
}

// What the Engine says of the WordPress image (the helper's image): it declares one folder as a VOLUME.
const IMAGE_VOLUMES = { "/var/www/html": {} };

function fake(
  opts: {
    volumeLabels?: Record<string, string> | null;
    images?: string[];
    owner?: { uid: number; gid: number };
    imageVolumes?: unknown;
  } = {},
) {
  const state = {
    containers: new Map<string, FakeContainer>(),
    volumes: new Map<string, { Name: string; Labels: Record<string, string> }>(),
    images: new Set<string>(opts.images ?? [IMAGE]),
    calls: [] as string[],
    execs: [] as Exec[],
    pulled: [] as string[],
    owner: opts.owner ?? { uid: 33, gid: 33 },
    reply: (stdin: Record<string, unknown>): DockerExecResult => {
      if (stdin.op === "read") return frame(JSON.stringify({ ok: true, result: { dataBase64: "", size: 0, eof: true } }));
      if (stdin.op === "write") return frame(JSON.stringify({ ok: true, result: { received: 0 } }));
      if (stdin.op === "list") return frame(okList);
      return frame(JSON.stringify({ ok: true, result: {} }));
    },
    seq: 1,
  };
  if (opts.volumeLabels !== null) {
    state.volumes.set(VOLUME, {
      Name: VOLUME,
      Labels: opts.volumeLabels ?? {
        "io.hostingpanel.managed": "true",
        "io.hostingpanel.stack_id": STACK,
        "io.hostingpanel.organization_id": ORG,
        "io.hostingpanel.app_volume_key": "data",
      },
    });
  }
  const json = (statusCode: number, body: unknown) => ({ statusCode, body: Buffer.from(JSON.stringify(body)) });
  const target: DockerExecTarget = {
    socketPath: "/nowhere",
    apiPrefix: "/v1.45",
    request: (method, endpoint, body) => {
      state.calls.push(`${method} ${decodeURIComponent(endpoint)}`);
      const url = new URL(endpoint, "http://docker");
      const p = url.pathname;
      let m: RegExpExecArray | null;
      if (method === "GET" && (m = /^\/containers\/([^/]+)\/json$/.exec(p))) {
        const c = find(decodeURIComponent(m[1] ?? ""));
        return Promise.resolve(c === undefined ? json(404, {}) : json(200, {
          Id: c.id, Name: `/${c.name}`, State: { Running: c.running, Dead: false },
          Config: { Labels: c.labels },
          HostConfig: { Binds: (c.payload?.HostConfig as { Binds?: string[] } | undefined)?.Binds },
        }));
      }
      if (method === "GET" && p === "/containers/json") {
        const filters = JSON.parse(url.searchParams.get("filters") ?? "{}") as { label?: string[] };
        const wanted = filters.label ?? [];
        const list = [...state.containers.values()].filter((c) => wanted.every((l) => {
          const [k, v] = l.split("=");
          return c.labels[k ?? ""] === v;
        }));
        return Promise.resolve(json(200, list.map((c) => ({ Id: c.id, Names: [`/${c.name}`], Labels: c.labels, State: c.running ? "running" : "exited" }))));
      }
      if (method === "GET" && (m = /^\/volumes\/([^/]+)$/.exec(p))) {
        const v = state.volumes.get(decodeURIComponent(m[1] ?? ""));
        return Promise.resolve(v === undefined ? json(404, {}) : json(200, { ...v, Driver: "local", Options: null }));
      }
      if (method === "GET" && (m = /^\/images\/([^/]+)\/json$/.exec(p))) {
        return Promise.resolve(
          state.images.has(decodeURIComponent(m[1] ?? ""))
            ? json(200, { Config: { Volumes: "imageVolumes" in opts ? opts.imageVolumes : IMAGE_VOLUMES } })
            : json(404, {}),
        );
      }
      if (method === "POST" && p === "/containers/create") {
        const name = url.searchParams.get("name") ?? "";
        if (find(name) !== undefined) return Promise.resolve(json(409, {}));
        const payload = body as Record<string, unknown>;
        const id = `cid${String(state.seq++)}`;
        state.containers.set(id, { id, name, running: false, labels: payload.Labels as Record<string, string>, payload });
        return Promise.resolve(json(201, { Id: id }));
      }
      if (method === "POST" && (m = /^\/containers\/([^/]+)\/start$/.exec(p))) {
        const c = state.containers.get(decodeURIComponent(m[1] ?? ""));
        if (c === undefined) return Promise.resolve(json(404, {}));
        c.running = true;
        return Promise.resolve({ statusCode: 204, body: Buffer.alloc(0) });
      }
      if (method === "DELETE" && (m = /^\/containers\/([^/?]+)$/.exec(p))) {
        const c = find(decodeURIComponent(m[1] ?? ""));
        if (c === undefined) return Promise.resolve({ statusCode: 404, body: Buffer.alloc(0) });
        state.containers.delete(c.id);
        return Promise.resolve({ statusCode: 204, body: Buffer.alloc(0) });
      }
      return Promise.resolve(json(500, { message: `unexpected ${method} ${p}` }));
    },
  };
  function find(ref2: string): FakeContainer | undefined {
    return state.containers.get(ref2) ?? [...state.containers.values()].find((c) => c.name === ref2);
  }
  const exec = (_t: DockerExecTarget, spec: DockerExecSpec, o: { stdin?: Buffer }): Promise<DockerExecResult> => {
    const stdin = o.stdin?.toString("utf8") ?? "";
    state.execs.push({ container: spec.container, spec, stdin });
    const request = JSON.parse(stdin) as Record<string, unknown>;
    if (request.op === "owner") return Promise.resolve(frame(JSON.stringify({ ok: true, result: state.owner })));
    if (request.op === "sweep") return Promise.resolve(frame(JSON.stringify({ ok: true, result: { removed: 0 } })));
    return Promise.resolve(state.reply(request));
  };
  const ensureImage = vi.fn((image: string) => {
    state.pulled.push(image);
    if (image === IMAGE) state.images.add(image);
    return Promise.resolve();
  });
  return { state, target, exec, ensureImage };
}

function helpers(f: ReturnType<typeof fake>, extra: Partial<ConstructorParameters<typeof AppStackFilesHelpers>[0]> = {}): AppStackFilesHelpers {
  const h = new AppStackFilesHelpers({ target: f.target, exec: f.exec, ensureImage: f.ensureImage, ...extra });
  live.push(h);
  return h;
}
const live: AppStackFilesHelpers[] = [];
afterEach(() => {
  while (live.length > 0) live.pop()?.stop();
});

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A pull the test holds: the image is on the server once `finish` is called, and the pull fails when `fail` is. */
function heldPull(f: ReturnType<typeof fake>) {
  const held = { finish: (): void => undefined, fail: (_err: Error): void => undefined };
  f.ensureImage.mockImplementation((image: string) => {
    f.state.pulled.push(image);
    return new Promise<void>((resolve, reject) => {
      held.finish = () => {
        f.state.images.add(image);
        resolve();
      };
      held.fail = reject;
    });
  });
  return held;
}

const userOps = (f: ReturnType<typeof fake>) => f.state.execs.filter((e) => !["owner", "sweep"].includes((JSON.parse(e.stdin) as { op: string }).op));

describe("the payload of an application files helper", () => {
  const input = { image: IMAGE, stackId: STACK, volumeKey: "data" };
  const payload = buildAppStackFilesHelperPayload(input) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("has exactly one bind: this application's volume at /files, with nothing of the host", () => {
    expect(payload.HostConfig.Binds).toEqual([`${VOLUME}:/files:rw,nocopy`]);
    expect(payload.HostConfig.Mounts).toBeUndefined();
    expect(payload.HostConfig.Tmpfs).toEqual({ "/tmp": "rw,noexec,nosuid,nodev,size=16m" });
    expect(JSON.stringify(payload)).not.toMatch(/docker\.sock|\/var\/lib|\/usr\/local\/lib|\/etc\/|\/home\//);
  });

  it("covers each folder its image declares as a VOLUME with a small tmpfs, so the Engine adds no anonymous volume", () => {
    // The WordPress image declares /var/www/html. A container made without a mount there gets a hidden writable volume
    // that outlives it and breaks "one mount". The Engine skips a folder that has a mount or a tmpfs.
    const covered = buildAppStackFilesHelperPayload({ ...input, imageFolders: ["/var/www/html", "/srv/more"] }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(covered.HostConfig.Tmpfs).toEqual({
      "/tmp": "rw,noexec,nosuid,nodev,size=16m",
      "/var/www/html": "rw,noexec,nosuid,nodev,size=4m",
      "/srv/more": "rw,noexec,nosuid,nodev,size=4m",
    });
    expect(covered.HostConfig.Binds).toEqual([`${VOLUME}:/files:rw,nocopy`]);
    expect(covered.Volumes).toBeUndefined();
    expect(covered.HostConfig.Mounts).toBeUndefined();
    // Nothing declared: nothing added.
    expect(payload.HostConfig.Tmpfs).toEqual({ "/tmp": "rw,noexec,nosuid,nodev,size=16m" });
  });

  it("leaves /files to its bind and /tmp to its tmpfs, and refuses a folder inside the volume or an odd name", () => {
    const same = buildAppStackFilesHelperPayload({ ...input, imageFolders: ["/files", "/tmp", "/files/", "/tmp/"] }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(same.HostConfig.Tmpfs).toEqual({ "/tmp": "rw,noexec,nosuid,nodev,size=16m" });
    // A mount made inside the bind (or over it, at the root) would create a folder in the customer's volume or hide it.
    for (const folder of ["/files/inner", "/files/a/b", "/", "//files"]) {
      expect(() => buildAppStackFilesHelperPayload({ ...input, imageFolders: [folder] }), folder).toThrow(ExecutorCodedError);
    }
    for (const folder of ["", "data", "/a/../files/x", "/a b", "/a,b", "/a:b", "/a\0b", "/a=b", `/${"x".repeat(300)}`]) {
      expect(() => buildAppStackFilesHelperPayload({ ...input, imageFolders: [folder] }), folder).toThrow(ExecutorCodedError);
    }
  });

  it("carries managed, role and the application it serves, and never the stack label of a component", () => {
    expect(payload.Labels).toEqual({
      "io.hostingpanel.managed": "true",
      "io.hostingpanel.role": APP_STACK_FILES_ROLE,
      [APP_STACK_FILES_OF_LABEL]: STACK,
    });
    expect(APP_STACK_FILES_ROLE).toBe("app_files");
    expect(APP_STACK_FILES_OF_LABEL).toBe("io.hostingpanel.app_files_of");
    expect(Object.keys(payload.Labels)).not.toContain("io.hostingpanel.stack_id");
    expect(Object.keys(payload.Labels)).not.toContain("io.hostingpanel.organization_id");
  });

  it("has no network, no capability, a read-only root, no privilege gain, no environment and a short life", () => {
    expect(payload.Entrypoint).toEqual(["sleep", "infinity"]);
    expect(payload.Cmd).toEqual([]);
    expect(payload.Env).toEqual([]);
    expect(payload.NetworkDisabled).toBe(true);
    expect(payload.HostConfig).toMatchObject({
      NetworkMode: "none", Privileged: false, ReadonlyRootfs: true, CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"], RestartPolicy: { Name: "no" },
    });
    expect(payload.HostConfig.CapAdd).toBeUndefined();
    expect(payload.HostConfig.PidsLimit).toBeGreaterThan(0);
    expect(payload.HostConfig.Memory).toBeGreaterThan(0);
    expect(payload.HostConfig.NanoCpus).toBeGreaterThan(0);
    // The user and the folder come with each exec: the owner of the volume decides, not the image.
    expect(payload.User).toBeUndefined();
    expect(payload.WorkingDir).toBe("/tmp");
    expect(payload.Image).toBe(IMAGE);
  });

  it("is named after the application and the volume", () => {
    expect(appStackFilesHelperName(STACK, "data")).toBe(`hp_appfiles_${STACK}_data`);
  });

  it("refuses an extra bind, a bad identifier and a bad image", () => {
    expect(() => buildAppStackFilesHelperPayload({ ...input, binds: ["/etc:/etc"] } as never)).toThrow(/Extra binds/);
    expect(() => buildAppStackFilesHelperPayload({ ...input, extraBinds: ["/etc:/etc"] } as never)).toThrow(/Extra binds/);
    for (const stackId of ["", "Stk_0123456789abcdef01234567", "stk-1", `${STACK}/..`, `${STACK} x`]) {
      expect(() => buildAppStackFilesHelperPayload({ ...input, stackId }), stackId).toThrow(ExecutorCodedError);
    }
    for (const volumeKey of ["", "Data", "da/ta", "..", "data_1", `d${"a".repeat(40)}`]) {
      expect(() => buildAppStackFilesHelperPayload({ ...input, volumeKey }), volumeKey).toThrow(ExecutorCodedError);
    }
    for (const image of ["", "  ", "a b", "x\0y"]) {
      expect(() => buildAppStackFilesHelperPayload({ ...input, image }), image).toThrow(ExecutorCodedError);
    }
  });
});

describe("the request of an application files helper", () => {
  it("is the contract's, with the site's limits on a chunk and on a move", () => {
    expect(parseAppStackFilesRequest(LIST)).toEqual(LIST);
    expect(() => parseAppStackFilesRequest({ ...LIST, serviceInstanceId: "svc_1" })).toThrow(ExecutorCodedError);
    expect(() => parseAppStackFilesRequest({ ...ref, op: "archive", paths: ["a"], to: "a.zip" })).toThrow(ExecutorCodedError);
    expect(() => parseAppStackFilesRequest({ ...ref, op: "move", from: "a", to: "a/b" })).toThrow(/invalid_path/);
    expect(() => parseAppStackFilesRequest({ ...ref, op: "move", from: "a", to: "a" })).toThrow(/invalid_path/);
    const big = Buffer.alloc(524_289).toString("base64");
    expect(() => parseAppStackFilesRequest({ ...ref, op: "write", path: "a", uploadId: "up_0123456789abcdef", offset: 0, dataBase64: big, final: true, overwrite: false })).toThrow();
    expect(() => parseAppStackFilesRequest({ ...ref, op: "write", path: "a", uploadId: "up_0123456789abcdef", offset: 2_147_483_647, dataBase64: "aGk=", final: true, overwrite: false })).toThrow(/too_large/);
  });

  it("names the reason of a refusal and the code the site core gives it", () => {
    try {
      parseAppStackFilesRequest({ ...LIST, path: "../x" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutorCodedError);
      expect((err as ExecutorCodedError).message).toBe("invalid_path");
      expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
    }
  });
});

describe("running an operation", () => {
  it("creates one helper, reads the owner as nobody, then runs the op as that owner with the program in the argv", async () => {
    const f = fake({ owner: { uid: 33, gid: 33 } });
    const h = helpers(f);
    await expect(h.run(LIST)).resolves.toEqual({ entries: [], truncated: false });

    const created = [...f.state.containers.values()];
    expect(created).toHaveLength(1);
    expect(created[0]?.name).toBe(`hp_appfiles_${STACK}_data`);
    expect(created[0]?.running).toBe(true);
    // The image is on the server: nothing is pulled.
    expect(f.state.pulled).toEqual([]);

    const [owner, op] = userOps(f).length === 1 ? [f.state.execs[0], userOps(f)[0]] : [undefined, undefined];
    expect(owner?.spec.user).toBe("65534:65534");
    expect(JSON.parse(owner?.stdin ?? "{}")).toEqual({ op: "owner" });
    expect(op?.spec.user).toBe("33:33");
    expect(op?.spec.workingDir).toBe("/tmp");
    expect(op?.spec.env).toEqual([]);
    expect(JSON.parse(op?.stdin ?? "{}")).toEqual({ op: "list", path: "" });
    // timeout(1), then php with its flags, -r and the program as the last argument; nothing else.
    const cmd = op?.spec.cmd ?? [];
    expect(cmd.slice(0, 3)).toEqual(["timeout", "-s", "KILL"]);
    expect(cmd[4]).toBe("php");
    expect(cmd.at(-2)).toBe("-r");
    expect(cmd.at(-1)?.startsWith("declare(strict_types=1);")).toBe(true);
    expect(cmd.join(" ")).not.toContain("/usr/local/lib/hp-files");
    // The same program for the owner op.
    expect(owner?.spec.cmd.at(-1)).toBe(cmd.at(-1));
  });

  it("never sends the application, the customer or the volume to the program", async () => {
    const f = fake();
    await helpers(f).run({ ...ref, op: "mkdir", path: "a/b" });
    for (const e of f.state.execs) {
      expect(e.stdin).not.toContain(STACK);
      expect(e.stdin).not.toContain(ORG);
      expect(e.stdin).not.toContain("volumeKey");
    }
  });

  it("reads the owner once for as long as the helper lives, and reuses the helper", async () => {
    const f = fake();
    const h = helpers(f);
    await h.run(LIST);
    await h.run({ ...ref, op: "read", path: "a", offset: 0, length: 10 });
    await h.run(LIST);
    expect(f.state.containers.size).toBe(1);
    const ops = f.state.execs.map((e) => (JSON.parse(e.stdin) as { op: string }).op).filter((op) => op !== "sweep");
    expect(ops).toEqual(["owner", "list", "read", "list"]);
    expect(f.state.calls.filter((c) => c.startsWith("POST /containers/create"))).toHaveLength(1);
  });

  it("runs as 0:0 when the top folder is root's, and the helper still has no capability", async () => {
    const f = fake({ owner: { uid: 0, gid: 0 } });
    await helpers(f).run(LIST);
    expect(userOps(f)[0]?.spec.user).toBe("0:0");
    expect((([...f.state.containers.values()][0]?.payload?.HostConfig) as { CapDrop: string[] }).CapDrop).toEqual(["ALL"]);
  });

  it("runs a sweep of stale upload parts once, as the owner, when it makes a helper", async () => {
    const f = fake();
    const h = helpers(f);
    await h.run(LIST);
    await h.run(LIST);
    await vi.waitFor(() => expect(f.state.execs.filter((e) => e.stdin.includes('"sweep"'))).toHaveLength(1));
    const sweep = f.state.execs.find((e) => e.stdin.includes('"sweep"'));
    expect(sweep?.spec.user).toBe("33:33");
    // The request names no file and no pattern: which names go is the program's rule alone (#419).
    expect(JSON.parse(sweep?.stdin ?? "null")).toEqual({ op: "sweep" });
  });

  it("does not find the volume of another application, of another customer or without its key label", async () => {
    const own = {
      "io.hostingpanel.managed": "true", "io.hostingpanel.stack_id": STACK,
      "io.hostingpanel.organization_id": ORG, "io.hostingpanel.app_volume_key": "data",
    };
    const labels: Array<Record<string, string> | null> = [
      null,
      {},
      { ...own, "io.hostingpanel.stack_id": OTHER_STACK },
      { ...own, "io.hostingpanel.organization_id": "org_2" },
      { ...own, "io.hostingpanel.app_volume_key": "other" },
      { ...own, "io.hostingpanel.managed": "false" },
    ];
    for (const volumeLabels of labels) {
      const f = fake({ volumeLabels });
      await expect(helpers(f).run(LIST), JSON.stringify(volumeLabels)).rejects.toMatchObject({ message: "not_found", code: "NOT_FOUND" });
      expect(f.state.containers.size).toBe(0);
      expect(f.state.execs).toHaveLength(0);
    }
  });

  it("gets a missing image the way a site create does, in the background, and answers not_ready meanwhile", async () => {
    const f = fake({ images: [] });
    const h = helpers(f);
    await expect(h.run(LIST)).rejects.toMatchObject({ message: "not_ready", code: "RESOURCE_LOCKED" });
    expect(f.ensureImage).toHaveBeenCalledWith(IMAGE);
    expect(f.state.containers.size).toBe(0);
    await settle();
    // The pull brought the image: the next opening makes the helper.
    await expect(h.run(LIST)).resolves.toEqual({ entries: [], truncated: false });
    expect(f.state.containers.size).toBe(1);
  });

  it("refuses a missing image at once, with no pull, when the executor pulls no images", async () => {
    const f = fake({ images: [] });
    const h = helpers(f, { pullMissingImages: false });
    // As before #363: not a not_ready that would last for ever, since nothing is going to bring the image.
    await expect(h.run(LIST)).rejects.toMatchObject({ message: "Application files helper image is unavailable", code: "DOCKER_ENGINE_UNAVAILABLE" });
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(f.ensureImage).not.toHaveBeenCalled();
    expect(f.state.containers.size).toBe(0);
  });

  // A guard of the order, not a test of the pull: the old code also read the volume first, so this passes on it too.
  // It fails if the image inspect (and so the pull) ever comes before the volume check.
  it("answers a volume that is not this application's before it looks at the image or pulls anything", async () => {
    const f = fake({ images: [], volumeLabels: null });
    await expect(helpers(f).run(LIST)).rejects.toMatchObject({ message: "not_found" });
    expect(f.ensureImage).not.toHaveBeenCalled();
    expect(f.state.calls.some((c) => c.startsWith("GET /images/"))).toBe(false);
  });

  it("covers the folders the image declares, read from the image inspect it already makes, and adds no call", async () => {
    const f = fake({ imageVolumes: { "/var/www/html": {}, "/var/lib/more": {} } });
    await helpers(f).run(LIST);
    const [only] = [...f.state.containers.values()];
    expect((only?.payload?.HostConfig as { Tmpfs: Record<string, string> }).Tmpfs).toEqual({
      "/tmp": "rw,noexec,nosuid,nodev,size=16m",
      "/var/www/html": "rw,noexec,nosuid,nodev,size=4m",
      "/var/lib/more": "rw,noexec,nosuid,nodev,size=4m",
    });
    expect(f.state.calls.filter((c) => c.startsWith("GET /images/"))).toHaveLength(1);

    // The image of the site type today declares one folder, and the helper covers it.
    const g = fake();
    await helpers(g).run(LIST);
    const [one] = [...g.state.containers.values()];
    expect(Object.keys((one?.payload?.HostConfig as { Tmpfs: Record<string, string> }).Tmpfs).sort()).toEqual(["/tmp", "/var/www/html"]);
  });

  it("makes a helper for an image that declares nothing, and refuses one whose declaration it cannot read", async () => {
    for (const imageVolumes of [undefined, null, {}]) {
      const f = fake({ imageVolumes });
      await helpers(f).run(LIST);
      const [only] = [...f.state.containers.values()];
      expect((only?.payload?.HostConfig as { Tmpfs: Record<string, string> }).Tmpfs).toEqual({ "/tmp": "rw,noexec,nosuid,nodev,size=16m" });
    }
    for (const imageVolumes of [["/var/www/html"], "/var/www/html", 7, { "/files/inner": {} }, { "relative": {} }]) {
      const f = fake({ imageVolumes });
      await expect(helpers(f).run(LIST), JSON.stringify(imageVolumes)).rejects.toBeInstanceOf(ExecutorCodedError);
      expect(f.state.containers.size).toBe(0);
    }
  });

  it("replaces a helper whose binds are not exactly the one", async () => {
    const f = fake();
    f.state.containers.set("old", {
      id: "old", name: `hp_appfiles_${STACK}_data`, running: true,
      labels: { "io.hostingpanel.role": APP_STACK_FILES_ROLE, [APP_STACK_FILES_OF_LABEL]: STACK },
      payload: { HostConfig: { Binds: [`${VOLUME}:/files:rw,nocopy`, "/etc:/host:ro"] } },
    });
    await helpers(f).run(LIST);
    expect(f.state.containers.has("old")).toBe(false);
    const [only] = [...f.state.containers.values()];
    expect((only?.payload?.HostConfig as { Binds: string[] }).Binds).toEqual([`${VOLUME}:/files:rw,nocopy`]);
  });

  it("reuses a helper that is already there with exactly the one bind", async () => {
    const f = fake();
    f.state.containers.set("old", {
      id: "old", name: `hp_appfiles_${STACK}_data`, running: true,
      labels: { "io.hostingpanel.role": APP_STACK_FILES_ROLE, [APP_STACK_FILES_OF_LABEL]: STACK },
      payload: { HostConfig: { Binds: [`${VOLUME}:/files:rw,nocopy`] } },
    });
    await helpers(f).run(LIST);
    expect([...f.state.containers.keys()]).toEqual(["old"]);
  });

  it("maps what the program refuses to the site reasons, and what it cannot say to an internal error", async () => {
    const f = fake();
    const h = helpers(f);
    f.state.reply = () => frame(JSON.stringify({ ok: false, code: "NOT_FOUND", reason: "not_found" }));
    await expect(h.run(LIST)).rejects.toMatchObject({ message: "not_found", code: "NOT_FOUND" });
    f.state.reply = () => frame(JSON.stringify({ ok: false, code: "PERMISSION_DENIED", reason: "not_found" }));
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    f.state.reply = () => frame("not json");
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    f.state.reply = () => frame(JSON.stringify({ ok: true, result: { entries: "x" } }));
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    f.state.reply = () => ({ ...frame(""), exitCode: 124 });
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "OPERATION_INTERRUPTED" });
    f.state.reply = () => ({ ...frame(""), exitCode: 1, stderr: Buffer.from("boom") });
    await expect(h.run(LIST)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("does not trust an owner answer that is not a pair of whole numbers", async () => {
    const f = fake({ owner: { uid: -1, gid: 0 } });
    await expect(helpers(f).run(LIST)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(userOps(f)).toHaveLength(0);
  });
});

describe("removing helpers", () => {
  it("removes the helpers of one application and no other, and forgets their owner", async () => {
    const f = fake({ owner: { uid: 33, gid: 33 } });
    const h = helpers(f);
    await h.run(LIST);
    f.state.containers.set("other", {
      id: "other", name: `hp_appfiles_${OTHER_STACK}_data`, running: true,
      labels: { "io.hostingpanel.role": APP_STACK_FILES_ROLE, [APP_STACK_FILES_OF_LABEL]: OTHER_STACK }, payload: null,
    });
    f.state.containers.set("comp", {
      id: "comp", name: `hp_app_${STACK}_web`, running: false,
      labels: { "io.hostingpanel.role": "app_component", "io.hostingpanel.stack_id": STACK }, payload: null,
    });
    await h.removeForStack(STACK);
    expect([...f.state.containers.keys()].sort()).toEqual(["comp", "other"]);

    // The next op makes a new helper and reads the owner again, as the folder's owner may have changed meanwhile.
    f.state.owner = { uid: 1000, gid: 1000 };
    await h.run(LIST);
    expect(userOps(f).at(-1)?.spec.user).toBe("1000:1000");
  });

  it("removes a helper with its volumes (v=true), as a second guard against a hidden volume left behind", async () => {
    const f = fake();
    const h = helpers(f);
    await h.run(LIST);
    await h.removeForStack(STACK);
    await h.run(LIST);
    await h.removeAll();
    const removals = f.state.calls.filter((c) => c.startsWith("DELETE /containers/"));
    expect(removals.length).toBeGreaterThanOrEqual(2);
    for (const call of removals) expect(call, call).toMatch(/\?force=true&v=true$/);
  });

  it("removeAll removes every files helper of every application and nothing else", async () => {
    const f = fake();
    const h = helpers(f);
    await h.run(LIST);
    f.state.containers.set("other", {
      id: "other", name: `hp_appfiles_${OTHER_STACK}_data`, running: false,
      labels: { "io.hostingpanel.role": APP_STACK_FILES_ROLE, [APP_STACK_FILES_OF_LABEL]: OTHER_STACK }, payload: null,
    });
    f.state.containers.set("site", {
      id: "site", name: "hp_files_svc_1", running: true, labels: { "io.hostingpanel.role": "site_files" }, payload: null,
    });
    await h.removeAll();
    expect([...f.state.containers.keys()]).toEqual(["site"]);
  });

  it("an idle helper is removed after its idle time", async () => {
    const f = fake();
    const h = helpers(f, { idleMs: 5 });
    await h.run(LIST);
    expect(f.state.containers.size).toBe(1);
    await vi.waitFor(() => expect(f.state.containers.size).toBe(0), { timeout: 2000, interval: 10 });
  });

  it("makes a new helper when it finds its own gone mid-way", async () => {
    const f = fake();
    const h = helpers(f);
    await h.run(LIST);
    let failed = false;
    const base = f.exec;
    const flaky = (t: DockerExecTarget, spec: DockerExecSpec, o: { stdin?: Buffer; timeoutMs: number; maxOutputBytes: number }) => {
      if (!failed && !o.stdin?.toString().includes("owner") && !o.stdin?.toString().includes("sweep")) {
        failed = true;
        f.state.containers.clear();
        return Promise.reject(new ExecutorCodedError("gone", "NOT_FOUND"));
      }
      return base(t, spec, o);
    };
    const g = helpers(f, { exec: flaky as never });
    await expect(g.run(LIST)).resolves.toEqual({ entries: [], truncated: false });
    expect(f.state.containers.size).toBe(1);
  });
});

describe("a helper image that is not on the server (#363)", () => {
  const NOT_READY = { message: "not_ready", code: "RESOURCE_LOCKED" };

  it("answers not_ready at once while the pull runs in the background, and makes no helper", async () => {
    const f = fake({ images: [] });
    const pull = heldPull(f);
    // The pull never answers: this call returns all the same.
    await expect(helpers(f).run(LIST)).rejects.toMatchObject(NOT_READY);
    expect(f.ensureImage).toHaveBeenCalledTimes(1);
    expect(f.ensureImage).toHaveBeenCalledWith(IMAGE);
    expect(f.state.containers.size).toBe(0);
    expect(f.state.execs).toHaveLength(0);
    expect(f.state.calls.some((c) => c.startsWith("POST /containers/create"))).toBe(false);
    pull.finish();
  });

  it("starts no second pull for a call that comes during the pull", async () => {
    const f = fake({ images: [] });
    const pull = heldPull(f);
    const h = helpers(f);
    await expect(h.run(LIST)).rejects.toMatchObject(NOT_READY);
    await expect(h.run(LIST)).rejects.toMatchObject(NOT_READY);
    await expect(h.run({ ...ref, op: "mkdir", path: "a" })).rejects.toMatchObject(NOT_READY);
    expect(f.ensureImage).toHaveBeenCalledTimes(1);
    pull.finish();
  });

  it("lists once the pull has ended, with the pull of that one image only", async () => {
    const f = fake({ images: [] });
    const pull = heldPull(f);
    const h = helpers(f);
    await expect(h.run(LIST)).rejects.toMatchObject(NOT_READY);
    pull.finish();
    await settle();
    await expect(h.run(LIST)).resolves.toEqual({ entries: [], truncated: false });
    expect(f.ensureImage).toHaveBeenCalledTimes(1);
    expect(f.state.containers.size).toBe(1);
    // The image is there now: the next call asks for no pull.
    await expect(h.run(LIST)).resolves.toEqual({ entries: [], truncated: false });
    expect(f.ensureImage).toHaveBeenCalledTimes(1);
  });

  it("gives the file-operation count back at once, so a start is not refused for the pull", async () => {
    const f = fake({ images: [] });
    const pull = heldPull(f);
    const ops = new AppStackFileOps();
    // What the engine does around every operation: the count is held for as long as the helper's call runs.
    const end = ops.begin(STACK);
    const call = helpers(f).run(LIST).finally(end);
    expect(ops.active(STACK)).toBe(1);
    await expect(call).rejects.toMatchObject(NOT_READY);
    // The pull is still running, and nothing counts as an operation of the application.
    expect(f.ensureImage).toHaveBeenCalledTimes(1);
    expect(ops.active(STACK)).toBe(0);
    pull.finish();
  });

  it("tries a pull that failed again on the next opening, and logs the image only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const f = fake({ images: [] });
      const pull = heldPull(f);
      const h = helpers(f);
      await expect(h.run(LIST)).rejects.toMatchObject(NOT_READY);
      pull.fail(new ExecutorCodedError("Failed to pull container image: /home/someone/.docker/config.json token=abc", "DOCKER_ENGINE_UNAVAILABLE"));
      await settle();
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(logged).toContain(IMAGE);
      expect(logged).not.toMatch(/someone|token|config\.json/);

      // The next opening starts a new pull, and still answers not_ready at once.
      await expect(h.run(LIST)).rejects.toMatchObject(NOT_READY);
      expect(f.ensureImage).toHaveBeenCalledTimes(2);
      pull.finish();
    } finally {
      warn.mockRestore();
    }
  });
});
