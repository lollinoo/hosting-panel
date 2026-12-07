import { describe, expect, it } from "vitest";
import { BUILT_IN_WORDPRESS_SPEC } from "../src/site-templates/built-in.js";
import { MAX_SERVICE_CPU_MILLI, MAX_SERVICE_MEMORY_BYTES, SITE_TEMPLATE_LIMITS } from "../src/site-templates/limits.js";
import { SiteTemplateParameterSchema, SiteTemplateSpecSchema } from "../src/site-templates/spec.js";

describe("SITE_TEMPLATE_LIMITS (#488)", () => {
  it("holds the caps the spec keeps and the ones only the check keeps", () => {
    expect(SITE_TEMPLATE_LIMITS).toEqual({
      parameters: 32,
      options: 32,
      environment: 64,
      volumes: 8,
      expose: 8,
      php: 6,
      declaredParameters: 16,
      parameterLabel: 80,
    });
  });

  it("keeps the check's cap on declared parameters within the spec's", () => {
    expect(SITE_TEMPLATE_LIMITS.declaredParameters).toBeLessThanOrEqual(SITE_TEMPLATE_LIMITS.parameters);
  });

  it("is the label bound of the spec's parameters", () => {
    const parameter = { key: "flag", type: "boolean", default: true, customer: false };
    const parse = (length: number) => SiteTemplateParameterSchema.safeParse({ ...parameter, label: "L".repeat(length) }).success;
    expect(parse(SITE_TEMPLATE_LIMITS.parameterLabel)).toBe(true);
    expect(parse(SITE_TEMPLATE_LIMITS.parameterLabel + 1)).toBe(false);
  });
});

describe("the service ceilings (#488)", () => {
  it("are 64 CPU and 64 GiB", () => {
    expect(MAX_SERVICE_CPU_MILLI).toBe(64_000);
    expect(MAX_SERVICE_MEMORY_BYTES).toBe(64n * 1024n ** 3n);
  });

  it("are the CPU bound of the spec's service limits", () => {
    const withCpu = (cpuMilli: number) => ({
      ...BUILT_IN_WORDPRESS_SPEC,
      service: { ...BUILT_IN_WORDPRESS_SPEC.service, limits: { cpuMilli, memoryBytes: "536870912" } },
    });
    expect(SiteTemplateSpecSchema.safeParse(withCpu(MAX_SERVICE_CPU_MILLI)).success).toBe(true);
    expect(SiteTemplateSpecSchema.safeParse(withCpu(MAX_SERVICE_CPU_MILLI + 1)).success).toBe(false);
  });
});
