import { describe, expect, it } from "vitest";
import {
  APP_TEMPLATE_ISSUE_CODES,
  APP_TEMPLATE_LIMITS,
  SITE_TEMPLATE_ISSUE_CODES,
  TEMPLATE_SOURCE_MAX_BYTES,
  YAML_MAX_DEPTH,
  YAML_MAX_KEY_LENGTH,
  YAML_MAX_NODES,
} from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import {
  APP_ISSUE_NUMBERS,
  SITE_ISSUE_NUMBERS,
  appIssueSentence,
  siteIssueSentence,
} from "@/lib/template-issues";

const placeholders = (sentence: string): string[] => [...sentence.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
/** What is left of a sentence once its placeholders are named: a brace here is a typo, not a placeholder. */
const strayBrace = (sentence: string): boolean => /[{}]/.test(sentence.replace(/\{(\w+)\}/g, ""));

const catalogues = [
  { what: "application", codes: APP_TEMPLATE_ISSUE_CODES, numbers: APP_ISSUE_NUMBERS, of: (m: typeof en) => m.admin.appTemplates.issues as Record<string, string> },
  { what: "site", codes: SITE_TEMPLATE_ISSUE_CODES, numbers: SITE_ISSUE_NUMBERS, of: (m: typeof en) => m.admin.templates.issues as Record<string, string> },
] as const;

describe.each(catalogues)("the $what template check's sentences", ({ codes, numbers, of }) => {
  it("name only placeholders that have a number, and the same ones in both languages", () => {
    for (const code of codes) {
      const italian = of(itMsgs)[code] ?? "";
      const english = of(en)[code] ?? "";
      expect(italian, `${code} in Italian`).not.toBe("");
      expect(placeholders(italian), `${code}: Italian against English`).toEqual(placeholders(english));
      for (const name of placeholders(italian)) expect(Object.hasOwn(numbers, name), `${code} names {${name}}`).toBe(true);
    }
  });

  it("have no brace that is not a placeholder", () => {
    const stray = codes.flatMap((code) => [of(itMsgs)[code], of(en)[code]].filter((s): s is string => typeof s === "string" && strayBrace(s)));
    expect(stray).toEqual([]);
  });

  it("use every number they are given, so a number nobody uses is not kept", () => {
    const used = new Set(codes.flatMap((code) => [...placeholders(of(itMsgs)[code] ?? ""), ...placeholders(of(en)[code] ?? "")]));
    expect(Object.keys(numbers).filter((name) => !used.has(name))).toEqual([]);
  });
});

describe("the numbers a sentence names", () => {
  it("are the contracts' limits, not copies", () => {
    expect(APP_ISSUE_NUMBERS).toMatchObject({
      sourceKiB: APP_TEMPLATE_LIMITS.sourceBytes / 1024,
      depth: YAML_MAX_DEPTH,
      nodes: YAML_MAX_NODES,
      keyLength: YAML_MAX_KEY_LENGTH,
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
