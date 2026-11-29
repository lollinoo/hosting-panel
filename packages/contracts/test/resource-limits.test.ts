import { describe, expect, it } from "vitest";
import {
  MAX_CPU_MILLI_CEILING,
  MAX_MEMORY_BYTES_CEILING,
  OrganizationResourceLimitsDtoSchema,
  UpdateOrganizationResourceLimitsInputSchema,
} from "../src/index.js";

// The administrator sets the two maxima of a customer's quota row (issue #171).
describe("resource limits contracts", () => {
  it("pins the two ceilings", () => {
    expect(MAX_CPU_MILLI_CEILING).toBe(1_024_000); // 1 024 cores
    expect(MAX_MEMORY_BYTES_CEILING).toBe(4 * 1024 ** 4); // 4 TiB
  });

  describe("UpdateOrganizationResourceLimitsInputSchema", () => {
    it.each([
      [{ maxCpuMilli: 1, maxMemoryBytes: 1 }],
      [{ maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592 }],
      [{ maxCpuMilli: MAX_CPU_MILLI_CEILING, maxMemoryBytes: MAX_MEMORY_BYTES_CEILING }],
    ])("accepts %j", (body) => {
      expect(UpdateOrganizationResourceLimitsInputSchema.parse(body)).toEqual(body);
    });

    const ok = { maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592 };
    it.each([
      ["no body fields", {}],
      ["no processor", { maxMemoryBytes: 1 }],
      ["no memory", { maxCpuMilli: 1 }],
      ["zero processor", { ...ok, maxCpuMilli: 0 }],
      ["zero memory", { ...ok, maxMemoryBytes: 0 }],
      ["negative processor", { ...ok, maxCpuMilli: -1 }],
      ["negative memory", { ...ok, maxMemoryBytes: -1 }],
      ["a fractional processor", { ...ok, maxCpuMilli: 1.5 }],
      ["a fractional memory", { ...ok, maxMemoryBytes: 1.5 }],
      ["a processor over the ceiling", { ...ok, maxCpuMilli: MAX_CPU_MILLI_CEILING + 1 }],
      ["a memory over the ceiling", { ...ok, maxMemoryBytes: MAX_MEMORY_BYTES_CEILING + 1 }],
      ["a processor as text", { ...ok, maxCpuMilli: "4000" }],
      ["a memory as text", { ...ok, maxMemoryBytes: "8589934592" }],
      ["a null processor", { ...ok, maxCpuMilli: null }],
      ["a null memory", { ...ok, maxMemoryBytes: null }],
      ["an extra key", { ...ok, maxServices: 5 }],
    ])("refuses %s", (_what, body) => {
      expect(UpdateOrganizationResourceLimitsInputSchema.safeParse(body).success).toBe(false);
    });
  });

  describe("OrganizationResourceLimitsDtoSchema", () => {
    const dto = { organizationId: "org_1", maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592, usedCpuMilli: 500, usedMemoryBytes: 0 };

    it("reads the answer of the route", () => {
      expect(OrganizationResourceLimitsDtoSchema.parse(dto)).toEqual(dto);
    });

    it("refuses an answer with a missing or negative number", () => {
      for (const key of ["maxCpuMilli", "maxMemoryBytes", "usedCpuMilli", "usedMemoryBytes"] as const) {
        const { [key]: _gone, ...without } = dto;
        expect(OrganizationResourceLimitsDtoSchema.safeParse(without).success, key).toBe(false);
        expect(OrganizationResourceLimitsDtoSchema.safeParse({ ...dto, [key]: -1 }).success, key).toBe(false);
      }
    });
  });
});
