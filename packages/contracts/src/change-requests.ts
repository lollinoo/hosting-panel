import { z } from "zod";
import { LoginInputSchema, RenameOrganizationInputSchema } from "./resources.js";

const { password, totpCode, email } = LoginInputSchema.shape;
const reason = z.string().trim().min(1).max(500).regex(/^(?:[^\p{Cc}\p{Cf}\p{Cs}]|[\r\n])+$/u);
const proof = { reason, password: password.optional(), code: totpCode };
const name = RenameOrganizationInputSchema.shape.name;
export const COMPANY_NAME_FIELD = "organization";
export const ChangeRequestInputSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("name"), value: name, ...proof }).strict(),
  z.object({ field: z.literal("email"), value: email, ...proof }).strict(),
  z.object({ field: z.literal(COMPANY_NAME_FIELD), value: name, organizationId: z.string().min(1).max(128), ...proof }).strict(),
]).refine((input) => (input.password === undefined) !== (input.code === undefined));
export type ChangeRequestInput = z.infer<typeof ChangeRequestInputSchema>;

export const ChangeDecisionInputSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve"), code: totpCode }).strict(),
  z.object({ decision: z.literal("reject"), reason }).strict(),
]);
export type ChangeDecisionInput = z.infer<typeof ChangeDecisionInputSchema>;

export const ChangeRequestDtoSchema = z.object({
  id: z.string().uuid(),
  field: z.enum(["name", "email", COMPANY_NAME_FIELD]),
  status: z.enum(["verifying", "pending", "approved", "rejected", "cancelled", "expired", "superseded", "direct"]),
  userId: z.string(),
  userName: z.string().nullable(),
  organizationId: z.string().nullable(),
  organizationName: z.string().nullable(),
  previousValue: z.string().nullable(),
  value: z.string().nullable(),
  reason: z.string().nullable(),
  rejectionReason: z.string().nullable(),
  createdAt: z.string().datetime(),
  verifiedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  closedAt: z.string().datetime().nullable(),
  reviewerId: z.string().nullable(),
  reviewerName: z.string().nullable(),
});
export type ChangeRequestDto = z.infer<typeof ChangeRequestDtoSchema>;
