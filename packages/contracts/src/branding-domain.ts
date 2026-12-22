import { z } from "zod";
import { SiteDomainSchema, normalizeSiteDomain } from "./site-runtime.js";

export const BRANDING_TXT_PREFIX = "_hp-verify.";
export const BrandingDomainInputSchema = z.object({
  hostname: SiteDomainSchema.refine((host) => host.length + BRANDING_TXT_PREFIX.length <= 253),
}).strict();

export const BrandingDomainSchema = BrandingDomainInputSchema.extend({
  txtName: z.string(),
  txtValue: z.string(),
  target: z.string(),
  status: z.enum(["pending", "active", "suspended"]),
  problem: z.enum(["ownership", "destination", "certificate", "unavailable"]).nullable(),
  checkedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
});
export type BrandingDomainDto = z.infer<typeof BrandingDomainSchema>;

// The executor accepts a complete set of canonical, verified names. The upstream is fixed.
export const BrandingRoutesIpcRequestSchema = z.object({
  target: z.ipv4(),
  hostnames: z.array(z.string().refine((host) => normalizeSiteDomain(host) === host)),
}).strict();
export type BrandingRoutesIpcRequest = z.infer<typeof BrandingRoutesIpcRequestSchema>;

export const BrandingCertificatesSchema = z.array(z.object({
  hostname: z.string(),
  expiresAt: z.string().datetime(),
}).strict());
export type BrandingCertificates = z.infer<typeof BrandingCertificatesSchema>;
