import { z } from "zod";
import { LoginInputSchema } from "./resources.js";

const { email, password, totpCode } = LoginInputSchema.shape;
const code = totpCode.unwrap();

export const EmailChangeInputSchema = z.union([
  z.object({ email, code }).strict(),
  z.object({ email, password }).strict(),
]);
export const AdminEmailChangeInputSchema = z.object({ email, code, confirmEmail: email.optional() }).strict();
export const EmailChangeIdSchema = z.object({ id: z.string().uuid() }).strict();
export const EmailChangeApprovalSchema = EmailChangeIdSchema.extend({ code });
export const EmailChangeConfirmSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const PendingEmailChangeDtoSchema = EmailChangeIdSchema.extend({
  email,
  expiresAt: z.string().datetime(),
  needsApproval: z.boolean(),
  needsCurrent: z.boolean(),
  needsNew: z.boolean(),
});
export type PendingEmailChangeDto = z.infer<typeof PendingEmailChangeDtoSchema>;
