import { describe, expect, it } from "vitest";
import { APP_TEMPLATE_LIMITS } from "../src/app-templates/limits.js";
import {
  APP_STACK_PROCESS_MARKS,
  APP_STACK_PROCESS_MARK_PATTERN,
  APP_STACK_SHELL_INTERPRETERS,
  AppStackHealthcheckSchema,
  appStackArgvExecutableProblem,
  appStackArgvItemProblem,
  appStackContainerPathProblem,
  appStackEnvValueNameProblem,
  appStackHealthPathProblem,
  appStackSecretEnvNameProblem,
  appStackSecretFilePath,
  appStackTextProblem,
} from "../src/app-templates/text.js";

describe("appStackTextProblem", () => {
  it.each([
    ["plain text with $$ and ; | & > shell metacharacters", null],
    ["a\u0000b", "control_character"],
    ["a\nb", "control_character"],
    ["a\tb", "control_character"],
    ["a\u007fb", "control_character"],
    ["a\u0085b", "control_character"],
    ["a\u2028b", "control_character"],
    ["a\u2029b", "control_character"],
    ["/var/run/docker.sock", "docker_socket"],
    ["unix:///run/DOCKER.SOCK", "docker_socket"],
    ["Docker.Sock", "docker_socket"],
    ["http://169.254.169.254/latest/meta-data", "metadata_endpoint"],
    ["[fd00:ec2::254]", "metadata_endpoint"],
    ["FD00:EC2::254", "metadata_endpoint"],
    ["http://metadata.google.internal/computeMetadata/v1", "metadata_endpoint"],
    ["http://u:p@h", "url_credentials"],
    ["postgres://app:pw@db:5432/app", "url_credentials"],
    ["redis://:s3cret@cache:6379", "url_credentials"],
    // Issue #110: a user that holds an '@' is a password in the clear too, and a query or fragment may hold the '@'.
    ["smtp://me@example.org:password@mail:587", "url_credentials"],
    ["http://a@b:80@c", "url_credentials"],
    ["smtp://u:pw@", "url_credentials"],
    ["redis://u:pa?ss@host", "url_credentials"],
    ["mysql://root:p#ss@db", "url_credentials"],
    ["http://host?t=12:30&m=a@b", "url_credentials"],
    ["ssh://git@host:repo?ref=a@b", "url_credentials"],
    ["smtp://me@example.org:pa?ss@mail", "url_credentials"],
    ["redis://cache:6379?client=me@host", null],
    // A user alone, then a host, a port and a query or fragment that holds the '@', is no password: it was never refused.
    ["postgres://app@db:5432?x=a@b", null],
    ["https://user@host:8443?to=ops@example.com", null],
    ["postgres://app@db:${DB_PORT}?x=a@b", null],
    ["http://host:80#x@y", null],
    ["http://[::1]:8080?x@y", null],
    ["mysql://user@host:3306", null],
    ["http://host:8080/path", null],
    ["http://host:8080/path@x", null],
    ["https://host:8443/?to=a@b", null],
    ["http://[::1]:8080/", null],
    ["http://[fd12::1]:8080/a@b", null],
    ["tcp://:8080", null],
    ["user@example.com", null],
    ["\ndocker.sock", "control_character"],
    ["a\ud800b", "control_character"],
    ["a\udc00b", "control_character"],
    ["\ud800", "control_character"],
    ["\udc00", "control_character"],
    ["emoji \ud83d\ude00 ok", null],
    // ADR-0041: a clean-up looks for the mark of a platform process as text anywhere in an environment read without
    // separators, with no left boundary; the rule names those marks and nothing else.
    ["x HP_TERMINAL_SESSION=term_", "process_mark"],
    ["HP_TASK_RUN=srun_", "process_mark"],
    ["xHP_TASK_RUN=srun_1", "process_mark"],
    ["SHP_TERMINAL_SESSION=term_", "process_mark"],
    // Accepted, and kept as tests so the rule is not widened again: other HP_ text, PHP text, a name with no "=".
    ["Corso PHP_8", null],
    ["-d PHP_INI_SCAN_DIR=/x", null],
    ["PHP_CLI_SERVER_WORKERS=4", null],
    ["SHP_X=1", null],
    ["HP_HOME=/x", null],
    ["a HP_HOME=/x b", null],
    ["value ends with HP_TERMINAL_", null],
    ["HP_TERMINAL_SESSION", null],
    ["HP_TERMINAL_SESSION =term_", null],
    ["hp_terminal_session=term_", null],
    ["HP_TASK_RUNS=1", null],
    ["HP_=", null],
  ] as const)("%j -> %s", (text, problem) => {
    expect(appStackTextProblem(text)).toBe(problem);
  });

  it("the marks are a closed list, the pattern is built from it and holds for what is not plan text (a secret's content)", () => {
    expect(APP_STACK_PROCESS_MARKS).toEqual(["HP_TERMINAL_SESSION", "HP_TASK_RUN"]);
    for (const mark of APP_STACK_PROCESS_MARKS) {
      expect(APP_STACK_PROCESS_MARK_PATTERN.test(`APP_KEY=x\n${mark}=1\n`), mark).toBe(true);
      expect(APP_STACK_PROCESS_MARK_PATTERN.test(`APP_KEY=x\n${mark}\n=1`), mark).toBe(false);
    }
    expect(APP_STACK_PROCESS_MARK_PATTERN.test("APP_ENV=production\nPHP_CLI_SERVER_WORKERS=4\nHP_HOME=/x\n")).toBe(false);
    expect(APP_STACK_PROCESS_MARK_PATTERN.flags).toBe(""); // no state between two tests
  });

  it("runs in linear time on 64 KiB adversarial inputs", () => {
    const size = APP_TEMPLATE_LIMITS.sourceBytes;
    const marks = ["HP_".repeat(size / 3), "HP_TERMINAL_SESSION".repeat(size / 19), `${"HP_TASK_RUN".repeat(size / 11)}=`];
    for (const text of ["a".repeat(size), "://a".repeat(size / 4), `://a:${":".repeat(size)}`, `://${"a:".repeat(size / 2)}`, "169.254".repeat(size / 7), ...marks]) {
      const started = performance.now();
      appStackTextProblem(text);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});

describe("appStackArgvExecutableProblem", () => {
  it.each(APP_STACK_SHELL_INTERPRETERS.flatMap((name) => [name, `/bin/${name}`, `/usr/bin/${name}`]))("%s is a shell", (argv0) => {
    expect(appStackArgvExecutableProblem(argv0)).toBe("shell");
  });

  it.each(["/bin/sh", "/usr/bin/env", "busybox", "/bin/busybox"])("%s is a shell", (argv0) => {
    expect(appStackArgvExecutableProblem(argv0)).toBe("shell");
  });

  it.each(["rbash", "lksh", "yash", "posh", "pdksh", "oksh", "loksh", "hush", "toybox"])("%s is listed", (name) => {
    expect(APP_STACK_SHELL_INTERPRETERS).toContain(name);
  });

  it.each(["sh ", " sh", "bash ", "/bin/sh ", "\u00a0sh"])("%j is a shell after trimming", (argv0) => {
    expect(appStackArgvExecutableProblem(argv0)).toBe("shell");
  });

  it.each(["sh2", "shell", "bashful", "/usr/local/bin/app", "nginx", "envoy"])("%s passes", (argv0) => {
    expect(appStackArgvExecutableProblem(argv0)).toBeNull();
  });

  it.each(["", "/", "/usr/bin/"])("%j is empty", (argv0) => {
    expect(appStackArgvExecutableProblem(argv0)).toBe("empty");
  });
});

describe("appStackArgvItemProblem", () => {
  it.each([
    ["/bin/sh", "shell"],
    ["sh", "shell"],
    ["sh ", "shell"],
    ["/usr/bin/env", "shell"],
    ["toybox", "shell"],
    ["shell", null],
    ["-c", null],
    ["serve", null],
    ["", null],
  ] as const)("%j -> %s", (item, problem) => {
    expect(appStackArgvItemProblem(item)).toBe(problem);
  });
});

describe("the name rule of the program of a source written now (issue #457)", () => {
  const SHELLS_OF_NEW_SOURCES = ["rc", "es", "elvish", "nu", "xonsh", "pwsh", "osh", "ysh"];
  const VERSIONED = [
    "bash5",
    "bash-static",
    "busybox.static",
    "sh.exe",
    "sh2",
    "ksh93",
    "dash_5",
    "zsh-5.9",
    "env-static",
    "toybox.0.8",
    "/usr/bin/bash5",
    "/bin/busybox.static",
    " bash5 ",
    "--shell=/bin/zsh5",
    ...SHELLS_OF_NEW_SOURCES.flatMap((name) => [name, `/usr/bin/${name}`, `${name}7`, `${name}-static`, `${name}.exe`, `${name}_x`]),
  ];
  // A name must be followed by a separator: a program whose name only begins like a shell is not one.
  const NEIGHBOURS = [
    "shasum",
    "bashful-tool",
    "envoy",
    "ashby",
    "nuxt",
    "rclone",
    "escape",
    "esbuild",
    "rcs",
    "dashboard",
    "fishnet",
    "hushd",
    "yshell",
    "python",
    "python3",
    "node",
    "perl",
    "ruby",
    "php",
    "serve",
    "-c",
  ];

  it.each(VERSIONED)("%j is refused as the program", (item) => {
    expect(appStackArgvExecutableProblem(item, "new")).toBe("shell");
  });

  it.each(NEIGHBOURS)("%j is not refused as the program", (item) => {
    expect(appStackArgvExecutableProblem(item, "new")).toBeNull();
  });

  it("keeps the names of the stored rule refused as the program, with or without a path", () => {
    for (const name of APP_STACK_SHELL_INTERPRETERS) {
      expect(appStackArgvExecutableProblem(name, "new"), name).toBe("shell");
      expect(appStackArgvExecutableProblem(`/usr/bin/${name}`, "new"), name).toBe("shell");
    }
  });

  it("still refuses an empty program under both rules", () => {
    for (const item of ["", "/usr/bin/"]) {
      expect(appStackArgvExecutableProblem(item, "new"), item).toBe("empty");
      expect(appStackArgvExecutableProblem(item), item).toBe("empty");
    }
  });

  // Every later item keeps the exact names, in any source: a file, an option value or a language code that begins like a
  // shell (`env.js`, `--lang es`, `/etc/rc.local`) is not a program.
  it.each(["env.js", "es", "es2020", "es_ES", "rc.local", "/etc/rc.local", "nu.json", "--require=./env.js", "/var/lib/es-data", "bash5", "busybox.static"])(
    "%j is not refused as an item after the program",
    (item) => {
      expect(appStackArgvItemProblem(item)).toBeNull();
    },
  );

  // What was stored under the old rule stays readable: the same names pass the stored rule, which is the default.
  it.each(VERSIONED)("%j still passes the stored rule", (item) => {
    expect(appStackArgvExecutableProblem(item)).toBeNull();
    expect(appStackArgvExecutableProblem(item, "stored")).toBeNull();
    expect(appStackArgvItemProblem(item)).toBeNull();
  });

  it("does not add a name to the list of the stored rule", () => {
    expect(APP_STACK_SHELL_INTERPRETERS).toHaveLength(21);
    for (const name of SHELLS_OF_NEW_SOURCES) expect(APP_STACK_SHELL_INTERPRETERS).not.toContain(name);
  });
});

describe("appStackContainerPathProblem", () => {
  it.each([
    ["/app/data", null],
    ["/var/lib/app", null],
    ["/srv/a.b_c-d", null],
    ["/", "invalid"],
    ["", "invalid"],
    ["app", "invalid"],
    ["/etc", "invalid"],
    ["/etc/x", "invalid"],
    ["/proc", "invalid"],
    ["/sys/x", "invalid"],
    ["/dev", "invalid"],
    ["/var/run", "invalid"],
    ["/run/secrets/x", "invalid"],
    ["/run/hosting-panel", "invalid"],
    ["/app/../etc", "invalid"],
    ["/app/./x", "invalid"],
    ["/..", "invalid"],
    ["//x", "invalid"],
    ["/x/", "invalid"],
    ["/x:y", "invalid"],
    ["/x y", "invalid"],
    [`/${"a".repeat(254)}`, null],
    [`/${"a".repeat(255)}`, "invalid"],
    ["/run", "reserved"],
    ["/run/app", "reserved"],
    ["/tmp", "reserved"],
    ["/tmp/x", "reserved"],
    ["/tmpx", null],
    ["/runner", null],
  ] as const)("%j -> %s", (path, problem) => {
    expect(appStackContainerPathProblem(path)).toBe(problem);
  });
});

describe("env name rules", () => {
  it.each([
    ["PORT", null],
    ["APP_MODE", null],
    ["_X", null],
    ["lower", "invalid"],
    ["1X", "invalid"],
    ["A-B", "invalid"],
    ["", "invalid"],
    [`A${"B".repeat(64)}`, "invalid"],
    ["X_FILE", "reserved"],
    ["HP_X", "reserved"],
    ["LD_PRELOAD", "reserved"],
    ["DOCKER_HOST", "reserved"],
    ["PATH", "reserved"],
  ] as const)("value entry %j -> %s", (name, problem) => {
    expect(appStackEnvValueNameProblem(name)).toBe(problem);
  });

  it.each([
    ["APP_SECRET_FILE", null],
    ["X_FILE", null],
    ["_FILE", "invalid"],
    ["APP_SECRET", "invalid"],
    ["app_secret_file", "invalid"],
    ["HP_X_FILE", "invalid"],
    ["LD_X_FILE", "invalid"],
    ["DOCKER_X_FILE", "invalid"],
    ["PATH_FILE", "invalid"],
  ] as const)("secret entry %j -> %s", (name, problem) => {
    expect(appStackSecretEnvNameProblem(name)).toBe(problem);
  });

  it("puts secret files under /run/secrets", () => {
    expect(appStackSecretFilePath("app_secret")).toBe("/run/secrets/app_secret");
  });
});

describe("health checks", () => {
  it.each([
    ["/", null],
    ["/healthz", null],
    ["/api/v1/health.json", null],
    ["/a~b_c-d/", null],
    [`/${"a".repeat(255)}`, null],
    [`/${"a".repeat(256)}`, "invalid"],
    ["", "invalid"],
    ["healthz", "invalid"],
    ["//x", "invalid"],
    ["/a//b", "invalid"],
    ["/a/../b", "invalid"],
    ["/.", "invalid"],
    ["/a?b=1", "invalid"],
    ["/a b", "invalid"],
    ["http://x/", "invalid"],
  ] as const)("path %j -> %s", (path, problem) => {
    expect(appStackHealthPathProblem(path)).toBe(problem);
  });

  it("accepts tcp and http checks within the timing bounds", () => {
    expect(AppStackHealthcheckSchema.safeParse({ kind: "tcp", port: 8080, intervalSeconds: 15, timeoutSeconds: 3 }).success).toBe(true);
    expect(AppStackHealthcheckSchema.safeParse({ kind: "http", port: 80, path: "/healthz", intervalSeconds: 5, timeoutSeconds: 5 }).success).toBe(true);
  });

  it.each([
    { kind: "tcp", port: 8080, path: "/x", intervalSeconds: 10, timeoutSeconds: 3 },
    { kind: "http", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
    { kind: "http", port: 8080, path: "/a/../b", intervalSeconds: 10, timeoutSeconds: 3 },
    { kind: "exec", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
    { kind: "tcp", port: 0, intervalSeconds: 10, timeoutSeconds: 3 },
    { kind: "tcp", port: 8080, intervalSeconds: 4, timeoutSeconds: 3 },
    { kind: "tcp", port: 8080, intervalSeconds: 301, timeoutSeconds: 3 },
    { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 0 },
    { kind: "tcp", port: 8080, intervalSeconds: 60, timeoutSeconds: 31 },
    { kind: "tcp", port: 8080, intervalSeconds: 5, timeoutSeconds: 6 },
    { kind: "tcp", port: 8080, intervalSeconds: 10.5, timeoutSeconds: 3 },
    { kind: "tcp", port: 8080, intervalSeconds: 10 },
    { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3, host: "x" },
  ])("refuses %j", (check) => {
    expect(AppStackHealthcheckSchema.safeParse(check).success).toBe(false);
  });
});
