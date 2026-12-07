import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { appTemplateStoredValueProblem, appTemplateValueProblem } from "../src/app-templates/parameters.js";
import {
  type AppTemplateSpec,
  AppTemplateParameterSchema,
  AppTemplateParameterV2Schema,
  AppTemplateSpecSchema,
  AppTemplateTaskSchema,
  StoredAppTemplateSpecSchema,
} from "../src/app-templates/spec.js";
import { appStackStoredTaskArgvProblem, appStackTaskArgvProblem } from "../src/app-templates/text.js";

// Issue #110, ADR-0036 section 8.4: a template version stored before the address rule grew is shown with the reading
// it was stored under. One schema reads it; the other, which the validator ends with, decides.

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/app-stack-notes-demo/spec.json", import.meta.url), "utf8")) as Record<string, unknown>;
/** Refused from now on: the user holds an '@', and so a password is written in the clear. Accepted by the rule before. */
const ADDRESS = "smtp://me@example.org:password@mail:587";
/** Refused before and now. */
const OLD_ADDRESS = "http://u:pw@h";

const stringParameter = (key: string, value: string) => ({ key, label: "Indirizzo", type: "string", default: value, customer: true });
const task = (command: string[]) => ({ key: "ping", label: "Controlla", description: "", service: "app", command, timeoutSeconds: 60 });

type Loose = Record<string, unknown>;
/** The fixture spec (format 1) with its parameters and tasks changed. */
function specV1(parameters: unknown[] = [], tasks?: unknown[]): Loose {
  return { ...FIXTURE, parameters: [...(FIXTURE.parameters as unknown[]), ...parameters], ...(tasks ? { tasks } : {}) };
}
/** The same in format 2: every service names its profile. */
function specV2(parameters: unknown[] = [], tasks?: unknown[]): Loose {
  const v1 = specV1(parameters, tasks);
  return {
    ...v1,
    schemaVersion: 2,
    parameters: (v1.parameters as Loose[]).map((parameter) =>
      parameter.type === "secret" ? { ...parameter, customer: true, generate: null } : parameter,
    ),
    services: (v1.services as Loose[]).map((service) => ({ ...service, profile: "strict" })),
  };
}
const FORMATS = [
  ["format 1", specV1],
  ["format 2", specV2],
] as const;

const issues = (schema: typeof AppTemplateSpecSchema, value: unknown): [string, string][] => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => [issue.path.join("."), issue.message]);
};

describe("StoredAppTemplateSpecSchema (ADR-0036 section 8.4)", () => {
  it("has the type of the schema that decides", () => {
    expectTypeOf<ReturnType<typeof StoredAppTemplateSpecSchema.parse>>().toEqualTypeOf<AppTemplateSpec>();
    expectTypeOf(StoredAppTemplateSpecSchema).toEqualTypeOf<typeof AppTemplateSpecSchema>();
    expect(StoredAppTemplateSpecSchema).not.toBe(AppTemplateSpecSchema);
  });

  describe.each(FORMATS)("%s", (_format, build) => {
    it("reads a valid spec as the schema that decides does: the same output, key for key", () => {
      for (const spec of [build(), build([stringParameter("alert", "https://alerts.example.org/hook")], [task(["valkey-cli", "PING"])])]) {
        expect(JSON.stringify(StoredAppTemplateSpecSchema.parse(spec))).toBe(JSON.stringify(AppTemplateSpecSchema.parse(spec)));
      }
    });

    it("accepts a default with a user that holds an '@' and a password, which the schema that decides refuses", () => {
      const spec = build([stringParameter("alert", ADDRESS)]);
      expect(issues(AppTemplateSpecSchema, spec)).toEqual([[`parameters.${(spec.parameters as unknown[]).length - 1}.default`, expect.any(String)]]);
      const stored = StoredAppTemplateSpecSchema.parse(spec);
      expect(stored.parameters.at(-1)).toMatchObject({ key: "alert", default: ADDRESS });
    });

    it("accepts a task command with such an address, which the schema that decides refuses", () => {
      const spec = build([], [task(["valkey-cli", "-u", ADDRESS, "PING"])]);
      expect(issues(AppTemplateSpecSchema, spec).map(([path]) => path)).toEqual(["tasks.0.command"]);
      expect(StoredAppTemplateSpecSchema.parse(spec).tasks?.[0]?.command).toEqual(["valkey-cli", "-u", ADDRESS, "PING"]);
    });

    it.each(["bash5", "/bin/busybox.static", "sh.exe", "pwsh"])(
      "reads a task command whose program is %j in both readings: the wider name rule is the validator's, for a source written now (issue #457)",
      (program) => {
        const spec = build([], [task([program, "tidy"])]);
        expect(issues(AppTemplateSpecSchema, spec)).toEqual([]);
        expect(StoredAppTemplateSpecSchema.parse(spec).tasks?.[0]?.command).toEqual([program, "tidy"]);
        expect(appStackTaskArgvProblem([program, "tidy"])).toBeNull();
        expect(appStackStoredTaskArgvProblem([program, "tidy"])).toBeNull();
      },
    );

    it("still refuses what the rule refused before: a password whose user holds no '@'", () => {
      const parameters = [stringParameter("alert", OLD_ADDRESS)];
      const tasks = [task(["valkey-cli", "-u", OLD_ADDRESS])];
      for (const spec of [build(parameters), build([], tasks)]) {
        expect(issues(StoredAppTemplateSpecSchema, spec)).not.toEqual([]);
        expect(issues(StoredAppTemplateSpecSchema, spec)).toEqual(issues(AppTemplateSpecSchema, spec));
      }
    });

    it("refuses every other thing the same way, with the same issues: a shell, a socket, a control character, a bad key", () => {
      const cases = [
        build([], [task(["sh", "-c", "x"])]),
        build([], [task(["valkey-cli", "/var/run/docker.sock"])]),
        build([], [task(["valkey-cli", "a\nb"])]),
        build([], [task([])]),
        build([stringParameter("alert", "/var/run/docker.sock")]),
        build([stringParameter("alert", "a\nb")]),
        build([stringParameter("alert", "http://169.254.169.254/")]),
        build([stringParameter("Bad Key", "x")]),
        // An earlier problem of the order comes first, whatever the address says.
        build([stringParameter("alert", `${ADDRESS} /var/run/docker.sock`)]),
        { ...build(), tasks: [task(["valkey-cli"]), task(["valkey-cli"])] },
        { ...build(), unknown: true },
      ];
      for (const spec of cases) {
        const refused = issues(AppTemplateSpecSchema, spec);
        expect(refused, JSON.stringify(spec).slice(0, 80)).not.toEqual([]);
        expect(issues(StoredAppTemplateSpecSchema, spec)).toEqual(refused);
      }
    });
  });

  it("is the same schema at every other place: the parameter, the task and the spec of the whole reading are the ones that decide", () => {
    // The exported parameter, task and spec schemas are the whole reading; a default with the new shape is refused by each.
    expect(AppTemplateParameterSchema.safeParse(stringParameter("alert", ADDRESS)).success).toBe(false);
    expect(AppTemplateParameterV2Schema.safeParse(stringParameter("alert", ADDRESS)).success).toBe(false);
    expect(AppTemplateTaskSchema.safeParse(task(["valkey-cli", ADDRESS])).success).toBe(false);
    expect(AppTemplateSpecSchema.safeParse(specV1([stringParameter("alert", ADDRESS)])).success).toBe(false);
  });
});

describe("the stored readings of a default and of a task command", () => {
  const parameter = { key: "alert", label: "Indirizzo", type: "string", default: ADDRESS, customer: true } as const;

  it("a default: the new shape is read, what the rule refused before and the other problems are not", () => {
    expect(appTemplateValueProblem(parameter, ADDRESS)).toBe("PARAM_VALUE_FORBIDDEN_CONTENT");
    expect(appTemplateStoredValueProblem(parameter, ADDRESS)).toBeNull();
    for (const [value, problem] of [
      [OLD_ADDRESS, "PARAM_VALUE_FORBIDDEN_CONTENT"],
      ["/var/run/docker.sock", "PARAM_VALUE_FORBIDDEN_CONTENT"],
      ["a\nb", "PARAM_VALUE_INVALID_CHARACTERS"],
      ["plain", null],
      [5, "PARAM_VALUE_INVALID_TYPE"],
    ] as const) {
      expect(appTemplateStoredValueProblem(parameter, value)).toBe(problem);
      expect(appTemplateValueProblem(parameter, value)).toBe(problem);
    }
    // A secret takes no inline value in either reading, and a number is checked the same way.
    expect(appTemplateStoredValueProblem({ key: "s", label: "S", type: "secret", required: true, customer: true }, "x")).toBe("PARAM_VALUE_SECRET");
    expect(appTemplateStoredValueProblem({ key: "n", label: "N", type: "integer", default: 1, customer: true }, 2 ** 40)).toBe("PARAM_VALUE_OUT_OF_RANGE");
  });

  it("a task command: the new shape is read, and the same items are refused otherwise", () => {
    expect(appStackTaskArgvProblem(["valkey-cli", ADDRESS])).toBe("item");
    expect(appStackStoredTaskArgvProblem(["valkey-cli", ADDRESS])).toBeNull();
    for (const [argv, problem] of [
      [["valkey-cli", OLD_ADDRESS], "item"],
      [["valkey-cli", "/var/run/docker.sock"], "item"],
      [["sh", "-c"], "shell"],
      [["valkey-cli", ""], "item"],
      [["valkey-cli", 1], "item"],
      [[], "empty"],
      [Array.from({ length: 1000 }, () => "x"), "too_many"],
      [["valkey-cli", "PING"], null],
    ] as const) {
      expect(appStackStoredTaskArgvProblem(argv)).toBe(problem);
      expect(appStackTaskArgvProblem(argv)).toBe(problem);
    }
  });
});
