import { describe, expect, it } from "vitest";
import {
  RenameOrganizationInputSchema,
  UpdateAdminUserProfileInputSchema,
  UpdateUserProfileInputSchema,
} from "../src/index.js";

describe("profile and organization names", () => {
  it("allows an omitted locale only for self-service and rejects unrelated account changes", () => {
    const body = { name: "  José D’Angelo  " };
    expect(UpdateUserProfileInputSchema.parse(body)).toEqual({ name: "José D’Angelo" });
    expect(UpdateAdminUserProfileInputSchema.safeParse(body).success).toBe(false);
    for (const schema of [UpdateUserProfileInputSchema, UpdateAdminUserProfileInputSchema]) {
      expect(schema.safeParse({ name: "A".repeat(200), locale: "en" }).success).toBe(true);
      for (const extra of [{ email: "a@example.test" }, { status: "disabled" }, { role: "server_admin" }, { locale: "fr" }]) {
        expect(schema.safeParse({ ...body, locale: "it", ...extra }).success).toBe(false);
      }
    }
  });

  it("requires a single non-empty name and keeps the slug outside the patch", () => {
    for (const schema of [UpdateUserProfileInputSchema, RenameOrganizationInputSchema]) {
      for (const name of ["   ", "a\0b", "a\nb", "a\u202eb", "a".repeat(201)]) {
        expect(schema.safeParse({ name }).success).toBe(false);
      }
    }
    expect(RenameOrganizationInputSchema.safeParse({ name: "A".repeat(120) }).success).toBe(true);
    expect(RenameOrganizationInputSchema.safeParse({ name: "A".repeat(121) }).success).toBe(false);
    expect(RenameOrganizationInputSchema.safeParse({ name: "A", slug: "a" }).success).toBe(false);
  });
});
