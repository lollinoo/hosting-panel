import { describe, expect, it } from "vitest";
import {
  APP_TEMPLATE_ISSUE_CODES,
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SPEC_VERSION,
  APP_TEMPLATE_SPEC_VERSION_2,
  MAX_SERVICE_CPU_MILLI,
  MAX_SERVICE_MEMORY_BYTES,
  PHP_SETTING_KEYS,
  SITE_TEMPLATE_ISSUE_CODES,
  SITE_TEMPLATE_LIMITS,
  SITE_TEMPLATE_MODULES,
  TEMPLATE_SOURCE_MAX_BYTES,
  YAML_MAX_DEPTH,
  YAML_MAX_KEY_LENGTH,
  YAML_MAX_NODES,
} from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import {
  APP_ISSUE_NUMBERS,
  SITE_ISSUE_FACT_NAMES,
  SITE_ISSUE_NUMBERS,
  appIssueSentence,
  siteIssueSentence,
} from "@/lib/template-issues";

const placeholders = (sentence: string): string[] => [...sentence.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
/** What is left of a sentence once its placeholders are named: a brace here is a typo, not a placeholder. */
const strayBrace = (sentence: string): boolean => /[{}]/.test(sentence.replace(/\{(\w+)\}/g, ""));

/** `facts`: the names a sentence may fill from the chosen module's contracts, besides the numbers of its limits. */
const catalogues = [
  { what: "application", codes: APP_TEMPLATE_ISSUE_CODES, numbers: APP_ISSUE_NUMBERS, facts: [] as readonly string[], of: (m: typeof en) => m.admin.appTemplates.issues as Record<string, string> },
  { what: "site", codes: SITE_TEMPLATE_ISSUE_CODES, numbers: SITE_ISSUE_NUMBERS, facts: SITE_ISSUE_FACT_NAMES as readonly string[], of: (m: typeof en) => m.admin.templates.issues as Record<string, string> },
] as const;

describe.each(catalogues)("the $what template check's sentences", ({ codes, numbers, facts, of }) => {
  it("name only placeholders that have a number, and the same ones in both languages", () => {
    for (const code of codes) {
      const italian = of(itMsgs)[code] ?? "";
      const english = of(en)[code] ?? "";
      expect(italian, `${code} in Italian`).not.toBe("");
      expect(placeholders(italian), `${code}: Italian against English`).toEqual(placeholders(english));
      for (const name of placeholders(italian)) {
        expect(Object.hasOwn(numbers, name) || facts.includes(name), `${code} names {${name}}`).toBe(true);
      }
    }
  });

  it("have no brace that is not a placeholder", () => {
    const stray = codes.flatMap((code) => [of(itMsgs)[code], of(en)[code]].filter((s): s is string => typeof s === "string" && strayBrace(s)));
    expect(stray).toEqual([]);
  });

  it("use every number and fact they are given, so a value nobody uses is not kept", () => {
    const used = new Set(codes.flatMap((code) => [...placeholders(of(itMsgs)[code] ?? ""), ...placeholders(of(en)[code] ?? "")]));
    expect([...Object.keys(numbers), ...facts].filter((name) => !used.has(name))).toEqual([]);
  });
});

describe("the numbers a sentence names", () => {
  it("are the contracts' limits, not copies", () => {
    expect(APP_ISSUE_NUMBERS).toMatchObject({
      sourceKiB: APP_TEMPLATE_LIMITS.sourceBytes / 1024,
      depth: YAML_MAX_DEPTH,
      nodes: YAML_MAX_NODES,
      keyLength: YAML_MAX_KEY_LENGTH,
      specVersion: APP_TEMPLATE_SPEC_VERSION,
      specVersion2: APP_TEMPLATE_SPEC_VERSION_2,
      stackName: APP_TEMPLATE_LIMITS.stackName,
      stackDescription: APP_TEMPLATE_LIMITS.stackDescription,
      parameters: APP_TEMPLATE_LIMITS.parameters,
      services: APP_TEMPLATE_LIMITS.services,
      environment: APP_TEMPLATE_LIMITS.environment,
      envValueLength: APP_TEMPLATE_LIMITS.envValueLength,
      volumes: APP_TEMPLATE_LIMITS.volumes,
      expose: APP_TEMPLATE_LIMITS.expose,
      tasks: APP_TEMPLATE_LIMITS.tasks,
      taskTimeoutMin: APP_TEMPLATE_LIMITS.taskTimeoutMin,
      taskTimeoutMax: APP_TEMPLATE_LIMITS.taskTimeoutMax,
    });
    expect(SITE_ISSUE_NUMBERS).toEqual({
      sourceKiB: TEMPLATE_SOURCE_MAX_BYTES / 1024,
      depth: YAML_MAX_DEPTH,
      nodes: YAML_MAX_NODES,
      keyLength: YAML_MAX_KEY_LENGTH,
      parameters: SITE_TEMPLATE_LIMITS.declaredParameters,
      labelLength: SITE_TEMPLATE_LIMITS.parameterLabel,
      environment: SITE_TEMPLATE_LIMITS.environment,
    });
  });
});

describe("appIssueSentence and siteIssueSentence", () => {
  it("fill the sentence of a known code and answer null for any other name", () => {
    expect(appIssueSentence(itMsgs.admin.appTemplates, "HEADER_NAME_INVALID")).toContain(String(APP_TEMPLATE_LIMITS.stackName));
    expect(siteIssueSentence(en.admin.templates, "TOO_DEEP")).toContain(String(YAML_MAX_DEPTH));
    for (const name of ["", "NOT_A_CODE", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(appIssueSentence(itMsgs.admin.appTemplates, name)).toBeNull();
      expect(siteIssueSentence(itMsgs.admin.templates, name)).toBeNull();
    }
  });
});

describe("a sentence that names what the administrator must write (#458)", () => {
  const wordpress = SITE_TEMPLATE_MODULES.wordpress;
  const mount = [wordpress.requiredMount.name, wordpress.requiredMount.target];
  const wanted = [
    ["VOLUME_REQUIRED_MISSING", mount],
    ["VOLUME_EXTRA_NOT_ALLOWED", mount],
    ["PHP_VERSION_UNSUPPORTED", [...wordpress.phpVersions]],
    ["PHP_KEY_UNKNOWN", [...PHP_SETTING_KEYS]],
  ] as const;

  it("names its values as placeholders in both languages, so they come from the contracts", () => {
    const names = { VOLUME_REQUIRED_MISSING: ["target", "volume"], VOLUME_EXTRA_NOT_ALLOWED: ["target", "volume"], PHP_VERSION_UNSUPPORTED: ["versions"], PHP_KEY_UNKNOWN: ["phpKeys"] } as const;
    for (const [code, expected] of Object.entries(names)) {
      expect(placeholders((itMsgs.admin.templates.issues as Record<string, string>)[code] ?? ""), `${code} in Italian`).toEqual(expected);
      expect(placeholders((en.admin.templates.issues as Record<string, string>)[code] ?? ""), `${code} in English`).toEqual(expected);
    }
  });

  it.each(wanted)("%s carries its values from the chosen module, in both languages", (code, values) => {
    for (const m of [itMsgs, en]) {
      const text = siteIssueSentence(m.admin.templates, code, "wordpress");
      for (const value of values) expect(text, `${code}: ${value}`).toContain(value);
      expect(text).not.toMatch(/[{}]/);
    }
  });

  it("answers null, so the API's message shows, when no module is chosen or the module has no such fact", () => {
    for (const code of ["VOLUME_REQUIRED_MISSING", "VOLUME_EXTRA_NOT_ALLOWED", "PHP_VERSION_UNSUPPORTED"]) {
      for (const module of [undefined, null, "", "not-a-module", "constructor", "__proto__"]) {
        expect(siteIssueSentence(itMsgs.admin.templates, code, module), `${code} with ${String(module)}`).toBeNull();
        expect(siteIssueSentence(en.admin.templates, code, module), `${code} with ${String(module)}`).toBeNull();
      }
    }
  });

  it("keeps every other sentence the same whatever the module", () => {
    expect(siteIssueSentence(en.admin.templates, "TOO_DEEP")).toBe(siteIssueSentence(en.admin.templates, "TOO_DEEP", "wordpress"));
    expect(siteIssueSentence(en.admin.templates, "TOO_DEEP", "not-a-module")).toContain(String(YAML_MAX_DEPTH));
  });
});

describe("the application sentences that name a version or a setting (#458)", () => {
  it("fills the schema versions from the contracts, in both languages", () => {
    for (const m of [itMsgs, en]) {
      const text = appIssueSentence(m.admin.appTemplates, "HEADER_VERSION_UNSUPPORTED") ?? "";
      expect(text).toContain(`schemaVersion: ${APP_TEMPLATE_SPEC_VERSION}`);
      expect(text).toContain(`schemaVersion: ${APP_TEMPLATE_SPEC_VERSION_2}`);
      expect(placeholders((m.admin.appTemplates.issues as Record<string, string>).HEADER_VERSION_UNSUPPORTED ?? "")).toEqual(["specVersion", "specVersion2"]);
    }
  });

  it("says a key may also be refused for its settings: a command needs a check of kind exec", () => {
    for (const m of [itMsgs, en]) expect(appIssueSentence(m.admin.appTemplates, "KEY_UNSUPPORTED")).toContain("exec");
  });
});

describe("the site target sentence says what the check refuses (#458)", () => {
  it("also refuses a system folder, in both languages", () => {
    expect(siteIssueSentence(itMsgs.admin.templates, "VOLUME_TARGET_INVALID")).toContain("cartelle di sistema");
    expect(siteIssueSentence(en.admin.templates, "VOLUME_TARGET_INVALID")).toContain("system folders");
  });
});

describe("the size sentences of the template editors and the Compose importer (#487)", () => {
  /** Every sentence of the template editors' and the importer's copy, by its path in the catalogue. */
  const sentences = (m: typeof en): [string, string][] => {
    const walk = (node: unknown, path: string): [string, string][] =>
      typeof node === "string"
        ? [[path, node]]
        : typeof node === "object" && node !== null
          ? Object.entries(node).flatMap(([key, child]) => walk(child, `${path}.${key}`))
          : [];
    return [...walk(m.admin.templates, "templates"), ...walk(m.admin.appTemplates, "appTemplates")];
  };
  /** The five sentences that name the source's limit outside the check's own, each with the place it is shown. */
  const named = (m: typeof en): [string, string][] => [
    ["the site editor's too-large sentence", m.admin.templates.editor.tooLarge],
    ["the application editor's too-large sentence", m.admin.appTemplates.editor.tooLarge],
    ["the application source hint", m.admin.appTemplates.editor.sourceHint],
    ["the importer's file hint", m.admin.appTemplates.importer.composeHint],
    ["the importer's too-large sentence", m.admin.appTemplates.importer.tooLarge],
  ];

  it.each([["en", en], ["it", itMsgs]] as const)("%s: say KiB, the unit of the limit, and never KB", (_locale, m) => {
    expect(sentences(m).filter(([, text]) => /\bKB\b/.test(text))).toEqual([]);
  });

  it.each([["en", en], ["it", itMsgs]] as const)("%s: never type the number of a size in the copy, it is filled from the limit", (_locale, m) => {
    expect(sentences(m).filter(([, text]) => /\d[\d.,]*\s*KiB/.test(text))).toEqual([]);
  });

  it.each([["en", en], ["it", itMsgs]] as const)("%s: each of the five sentences names {sourceKiB} and nothing else", (_locale, m) => {
    for (const [what, text] of named(m)) {
      expect(placeholders(text), what).toEqual(["sourceKiB"]);
      expect(text, what).toContain("{sourceKiB} KiB");
    }
  });
});

describe("the site sentences that name a limit the check holds (#488)", () => {
  const wordpress = SITE_TEMPLATE_MODULES.wordpress;
  const sentences = (m: typeof en) => m.admin.templates.issues as Record<string, string>;
  const GROUPS = {
    PARAM_TOO_MANY: ["parameters"],
    ENV_TOO_MANY: ["environment"],
    PARAM_LABEL_INVALID: ["labelLength"],
    PHP_PARAM_MISSING: ["variantKey"],
    PHP_PARAM_INVALID: ["variantKey"],
    LIMIT_CPU_RANGE: ["cpuMax", "cpuMin"],
    LIMIT_MEMORY_RANGE: ["memoryMax", "memoryMin"],
    INTERP_UNKNOWN_VARIABLE: ["variable"],
  } as const;

  it("name their values as placeholders in both languages, so nothing is typed again", () => {
    for (const [code, expected] of Object.entries(GROUPS)) {
      expect(placeholders(sentences(itMsgs)[code] ?? ""), `${code} in Italian`).toEqual(expected);
      expect(placeholders(sentences(en)[code] ?? ""), `${code} in English`).toEqual(expected);
    }
  });

  it("say the three caps of the contracts without a module, in both languages", () => {
    const wanted = [
      ["PARAM_TOO_MANY", SITE_TEMPLATE_LIMITS.declaredParameters],
      ["ENV_TOO_MANY", SITE_TEMPLATE_LIMITS.environment],
      ["PARAM_LABEL_INVALID", SITE_TEMPLATE_LIMITS.parameterLabel],
    ] as const;
    expect(wanted.map(([, value]) => value)).toEqual([16, 64, 80]);
    for (const m of [itMsgs, en]) {
      for (const [code, value] of wanted) {
        for (const module of [undefined, null, "not-a-module"]) {
          const text = siteIssueSentence(m.admin.templates, code, module);
          expect(text, `${code} with ${String(module)}`).toContain(String(value));
          expect(text).not.toMatch(/[{}]/);
        }
      }
    }
  });

  it("name the runtime key of the chosen module, from the module facts", () => {
    expect(wordpress.variantParameterKey).toBe("php_version");
    for (const m of [itMsgs, en]) {
      for (const code of ["PHP_PARAM_MISSING", "PHP_PARAM_INVALID"]) {
        const text = siteIssueSentence(m.admin.templates, code, "wordpress");
        expect(text, code).toContain(wordpress.variantParameterKey ?? "");
        expect(text).not.toMatch(/[{}]/);
      }
    }
  });

  it("name the CPU range in vCPU written with a dot, as the template takes it, in both languages", () => {
    expect(wordpress.minLimits.cpuMilli).toBe(100);
    expect(MAX_SERVICE_CPU_MILLI).toBe(64_000);
    const italian = siteIssueSentence(itMsgs.admin.templates, "LIMIT_CPU_RANGE", "wordpress") ?? "";
    const english = siteIssueSentence(en.admin.templates, "LIMIT_CPU_RANGE", "wordpress") ?? "";
    for (const text of [italian, english]) {
      expect(text).toContain("0.1");
      expect(text).toContain("64");
      expect(text).toContain("vCPU");
      expect(text).not.toContain("0,1");
      expect(text).not.toMatch(/\bcores?\b/i);
      expect(text).not.toMatch(/[{}]/);
    }
  });

  it("write the Italian CPU range with the dot the template takes, never a decimal comma", () => {
    const italian = siteIssueSentence(itMsgs.admin.templates, "LIMIT_CPU_RANGE", "wordpress") ?? "";
    expect(italian).toContain("0.1");
    expect(italian).toContain("vCPU");
    expect(italian).not.toContain("0,1");
    expect(italian).not.toContain("core");
  });

  it("name the memory range as the administrator writes it, from the module and the ceiling", () => {
    expect(BigInt(wordpress.minLimits.memoryBytes)).toBe(128n * 1024n ** 2n);
    expect(MAX_SERVICE_MEMORY_BYTES).toBe(64n * 1024n ** 3n);
    for (const m of [itMsgs, en]) {
      const text = siteIssueSentence(m.admin.templates, "LIMIT_MEMORY_RANGE", "wordpress") ?? "";
      expect(text).toContain("128M");
      expect(text).toContain("64G");
      expect(text).not.toMatch(/[{}]/);
    }
  });

  it("answer null with no module, or one the contracts do not have, for a sentence only a module can fill", () => {
    for (const code of ["PHP_PARAM_MISSING", "PHP_PARAM_INVALID", "LIMIT_CPU_RANGE", "LIMIT_MEMORY_RANGE"]) {
      for (const module of [undefined, null, "", "not-a-module", "constructor", "__proto__"]) {
        expect(siteIssueSentence(itMsgs.admin.templates, code, module), `${code} with ${String(module)}`).toBeNull();
        expect(siteIssueSentence(en.admin.templates, code, module), `${code} with ${String(module)}`).toBeNull();
      }
    }
  });

  it("name the unknown variable from the field the API sends, in both languages", () => {
    for (const m of [itMsgs, en]) {
      const text = siteIssueSentence(m.admin.templates, "INTERP_UNKNOWN_VARIABLE", null, "DB_HOST");
      expect(text).toContain("DB_HOST");
      expect(text).not.toMatch(/[{}]/);
      expect(siteIssueSentence(m.admin.templates, "INTERP_UNKNOWN_VARIABLE", "wordpress", "DB_HOST")).toBe(text);
    }
  });

  it("answer null when the API sent no variable, so the API's message shows and is never parsed", () => {
    for (const m of [itMsgs, en]) {
      for (const variable of [undefined, null, ""]) {
        expect(siteIssueSentence(m.admin.templates, "INTERP_UNKNOWN_VARIABLE", "wordpress", variable), String(variable)).toBeNull();
      }
    }
  });

  it("put the variable in as text, and only into its own sentence", () => {
    const text = siteIssueSentence(en.admin.templates, "INTERP_UNKNOWN_VARIABLE", "wordpress", "{volume}") ?? "";
    expect(text).toContain("{volume}");
    expect(text).not.toContain(wordpress.requiredMount.name);
    for (const code of ["TOO_DEEP", "PARAM_TOO_MANY", "LIMIT_CPU_RANGE"]) {
      expect(siteIssueSentence(en.admin.templates, code, "wordpress", "DB_HOST"), code).toBe(siteIssueSentence(en.admin.templates, code, "wordpress"));
    }
  });
});
