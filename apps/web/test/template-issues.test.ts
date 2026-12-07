import { describe, expect, it } from "vitest";
import {
  APP_TEMPLATE_ISSUE_CODES,
  APP_TEMPLATE_LIMITS,
  APP_TEMPLATE_SPEC_VERSION,
  APP_TEMPLATE_SPEC_VERSION_2,
  PHP_SETTING_KEYS,
  SITE_TEMPLATE_ISSUE_CODES,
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
