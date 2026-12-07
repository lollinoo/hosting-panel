import { describe, expect, it, vi } from "vitest";
import { parseTemplateYaml } from "@hosting-panel/contracts";

// The console names these values in its sentences, so the check must read them from the contracts and keep no copy.
// The mock gives every one of them a value no real template could pass: if the check kept its own number, a test fails.
vi.mock("@hosting-panel/contracts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hosting-panel/contracts")>();
  return {
    ...original,
    SITE_TEMPLATE_LIMITS: { ...original.SITE_TEMPLATE_LIMITS, declaredParameters: 3, parameterLabel: 5, environment: 2 },
    MAX_SERVICE_CPU_MILLI: 2000,
    MAX_SERVICE_MEMORY_BYTES: 1024n ** 3n,
    SITE_TEMPLATE_MODULES: {
      ...original.SITE_TEMPLATE_MODULES,
      wordpress: {
        ...original.SITE_TEMPLATE_MODULES.wordpress,
        variantParameterKey: "runtime",
        minLimits: { cpuMilli: 500, memoryBytes: "268435456" },
      },
    },
  };
});

const { ENV_MAX_ENTRIES } = await import("../src/site-template-env.js");
const { MAX_SERVICE_CPU_MILLI, MAX_SERVICE_MEMORY_BYTES } = await import("../src/service-validation.js");
const { SITE_TEMPLATE_POLICIES } = await import("../src/site-template-policies.js");
const { validateSiteTemplate } = await import("../src/site-template-validation.js");

const SOURCE = [
  "x-hp-module: wordpress",
  "x-hp-parameters:",
  "  - key: runtime",
  "    label: PHP",
  "    type: enum",
  '    options: ["8.4"]',
  '    default: "8.4"',
  "    customer: true",
  "services:",
  "  app:",
  "    image: ${HP_MODULE_IMAGE}",
  "    volumes:",
  "      - html:/var/www/html",
  "    expose:",
  '      - "80"',
  "volumes:",
  "  html: {}",
  "",
].join("\n");

const parsed = parseTemplateYaml(SOURCE);
if (!parsed.ok) throw new Error("the fixture must parse");

type Node = Record<string | number, unknown>;
const FIXTURE = parsed.value;
const PHP_PARAMETER = ((FIXTURE as Node)["x-hp-parameters"] as unknown[])[0];

/** A copy of the fixture with each edit applied. */
function build(...edits: [readonly (string | number)[], unknown][]): unknown {
  const root = structuredClone(FIXTURE) as Node;
  for (const [path, value] of edits) {
    let node = root;
    for (const key of path.slice(0, -1)) node = node[key] as Node;
    node[path[path.length - 1]!] = value;
  }
  return root;
}

const codesOf = (doc: unknown): string[] => {
  const result = validateSiteTemplate(doc, "wordpress");
  return result.ok ? [] : result.errors.map((error) => error.code);
};
const flag = (key: string, label = "F") => ({ key, label, type: "boolean", default: true });

describe("the check reads its caps from the contracts (#488)", () => {
  it("takes the policy's variant key from the module facts", () => {
    expect(SITE_TEMPLATE_POLICIES.wordpress.variantParameter?.key).toBe("runtime");
    expect(codesOf(build())).toEqual([]);
    expect(codesOf(build([["x-hp-parameters", 0, "key"], "php_version"]))).toContain("PHP_PARAM_MISSING");
  });

  it("takes the policy's smallest limits from the module facts", () => {
    expect(SITE_TEMPLATE_POLICIES.wordpress.limits).toEqual({ minCpuMilli: 500, minMemoryBytes: 268435456n });
  });

  it("counts parameters against the contracts' cap", () => {
    const params = (count: number) => [PHP_PARAMETER, ...Array.from({ length: count }, (_, i) => flag(`f${i}`))];
    expect(codesOf(build([["x-hp-parameters"], params(1)]))).toEqual([]);
    expect(codesOf(build([["x-hp-parameters"], params(3)]))).toContain("PARAM_TOO_MANY");
  });

  it("measures a label against the contracts' cap", () => {
    expect(codesOf(build([["x-hp-parameters"], [PHP_PARAMETER, flag("b", "12345")]]))).toEqual([]);
    expect(codesOf(build([["x-hp-parameters"], [PHP_PARAMETER, flag("b", "123456")]]))).toEqual(["PARAM_LABEL_INVALID"]);
  });

  it("counts environment entries against the contracts' cap, through the alias", () => {
    expect(ENV_MAX_ENTRIES).toBe(2);
    expect(codesOf(build([["services", "app", "environment"], ["WP_A=1", "WP_B=1"]]))).toEqual([]);
    expect(codesOf(build([["services", "app", "environment"], ["WP_A=1", "WP_B=1", "WP_C=1"]]))).toEqual(["ENV_TOO_MANY"]);
  });

  it("bounds the CPU by the module minimum and the contracts' ceiling, and re-exports the ceilings", () => {
    expect(MAX_SERVICE_CPU_MILLI).toBe(2000);
    expect(MAX_SERVICE_MEMORY_BYTES).toBe(1024n ** 3n);
    const withLimits = (cpus: string, memory: string) => build([["services", "app", "deploy"], { resources: { limits: { cpus, memory } } }]);
    expect(codesOf(withLimits("0.5", "256M"))).toEqual([]);
    expect(codesOf(withLimits("2", "1G"))).toEqual([]);
    expect(codesOf(withLimits("0.4", "256M"))).toEqual(["LIMIT_CPU_RANGE"]);
    expect(codesOf(withLimits("2.5", "256M"))).toEqual(["LIMIT_CPU_RANGE"]);
    expect(codesOf(withLimits("1", "128M"))).toEqual(["LIMIT_MEMORY_RANGE"]);
    expect(codesOf(withLimits("1", "2G"))).toEqual(["LIMIT_MEMORY_RANGE"]);
  });
});
