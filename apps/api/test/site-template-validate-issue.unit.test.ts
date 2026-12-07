import { SiteTemplateValidationDtoSchema } from "@hosting-panel/contracts";
import type { DatabaseClient } from "@hosting-panel/database";
import { describe, expect, it } from "vitest";
import { SiteTemplatesService } from "../src/site-templates/site-templates.service.js";
import { customSource } from "./fixtures/site-templates.js";

// validate() is pure: it never reads the database, so the service needs no client and no server to answer.
const service = new SiteTemplatesService(null as unknown as DatabaseClient);
const validate = (source: string) => service.validate({ module: "wordpress", source });

describe("the validate answer names the unknown variable (#488)", () => {
  const withEnvironment = (value: string): string => customSource({ debug: value });

  it("carries the variable on an INTERP_UNKNOWN_VARIABLE problem, exactly as the check clipped it", () => {
    const answer = validate(withEnvironment("${nope}"));
    expect(answer.valid).toBe(false);
    const issue = answer.errors.find((error) => error.code === "INTERP_UNKNOWN_VARIABLE");
    expect(issue).toMatchObject({ code: "INTERP_UNKNOWN_VARIABLE", variable: "nope", path: "services.app.environment.WORDPRESS_DEBUG" });
    expect(issue?.message).toContain("'nope'");
    expect(SiteTemplateValidationDtoSchema.parse(answer)).toEqual(answer);
  });

  it("clips a long name like the message does", () => {
    const answer = validate(withEnvironment(`\${v${"x".repeat(90)}}`));
    const issue = answer.errors.find((error) => error.code === "INTERP_UNKNOWN_VARIABLE");
    expect(issue?.variable).toBe(`v${"x".repeat(60)}...`);
    expect(issue?.variable).toHaveLength(64);
  });

  it("leaves the variable off every other problem", () => {
    const answer = validate(customSource().replace("  app:\n", "\tapp:\n"));
    expect(answer.errors.length).toBeGreaterThan(0);
    for (const error of answer.errors) expect(error, error.code).not.toHaveProperty("variable");
  });

  it("answers a valid source without any problem", () => {
    expect(validate(customSource())).toMatchObject({ valid: true, errors: [] });
  });
});
