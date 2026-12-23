import { z } from "zod";
import { SiteTemplateParameterEntriesSchema } from "./site-templates/spec.js";
import { WORDPRESS_SITE_TYPE } from "./site-types/wordpress.js";

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const EntityIdSchema = z.string().min(1).max(128);

export const SUPPORTED_PHP_VERSIONS = ["8.3", "8.4", "8.5"] as const;
export type PhpVersion = (typeof SUPPORTED_PHP_VERSIONS)[number];
export const DEFAULT_PHP_VERSION: PhpVersion = "8.4";

export const SHARED_MARIADB_IMAGE = "mariadb:12.3.3";
// 10.3_p1-r2-ls243 (OpenSSH 10.3p1, Alpine 3.24). Update: docker buildx imagetools inspect linuxserver/openssh-server:<tag>
export const SFTP_IMAGE =
  "linuxserver/openssh-server@sha256:161e0b670b31d9539ca1718bc5943e981779331b4e1c9d32e8929d7652a1f22f" as const;
export const DEFAULT_SFTP_PORT = 2222 as const;
// Update: docker buildx imagetools inspect phpmyadmin:5.2.3-apache
export const PHPMYADMIN_IMAGE =
  "phpmyadmin@sha256:e4b3eb5305cd42d21512bb55def2bab52625d56df927ad4ee1864a9354c84d40" as const;
// rclone 1.76.1, mounted read-only in backup jobs.
export const RCLONE_IMAGE =
  "rclone/rclone@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134" as const;
export const RESTIC_IMAGE =
  "restic/restic:0.19.1@sha256:136600b6ff6843d61d355f7f71f460a166429f35de6fd11b568fece3c9a4d510" as const;
export const DEFAULT_PHPMYADMIN_PORT = 8306 as const;
export const PHPMYADMIN_UPLOAD_LIMIT_MB = 32 as const;
export const resolveWordpressImage = (php: PhpVersion): string => `wordpress:7.1.4-php${php}-apache`;
export const resolveWordpressCliImage = (php: PhpVersion): string => `wordpress:cli-2.12.0-php${php}`;

export function resolveWordpressRuntime(php: PhpVersion) {
  return {
    image: resolveWordpressImage(php),
    internalPort: 80 as const,
    contentPath: WORDPRESS_SITE_TYPE.files.mountPath,
    volumeSuffix: WORDPRESS_SITE_TYPE.files.volumeSuffix,
    resourceLimits: { cpuMilli: 1000 as const, memoryBytes: "536870912" as const },
  };
}

export const SITE_DB_IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{2,31}$/;
export const PLATFORM_SECRET_KEYS = ["SITE_DB_PASSWORD", "WP_ADMIN_PASSWORD_INITIAL"] as const;
export const isPlatformSecretKey = (key: string): boolean =>
  (PLATFORM_SECRET_KEYS as readonly string[]).includes(key) || key.startsWith("HP_");

const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeSiteDomain(raw: string): string | null {
  let d = raw.trim().toLowerCase();
  if (d.endsWith(".")) d = d.slice(0, -1);
  if (d.length === 0 || d.length > 253 || !d.includes(".")) return null;
  const labels = d.split(".");
  if (!labels.every((l) => DOMAIN_LABEL.test(l))) return null;
  // numeric or 0x-hex last label is an IPv4 literal to the WHATWG parser
  if (/^(0x[0-9a-f]*|[0-9]+)$/i.test(labels[labels.length - 1]!)) return null;
  return d;
}

export const SiteDomainSchema = z.string().transform((v, ctx) => {
  // IDN: non-ASCII input without URL syntax characters becomes punycode via the URL parser
  let raw = v;
  if (/[\u0080-\uffff]/.test(v) && !/[/:?#@\\%\s]/.test(v)) {
    try {
      raw = new URL("http://" + v).hostname;
    } catch {
      raw = v;
    }
  }
  const n = normalizeSiteDomain(raw);
  if (n === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid domain", path: [] });
    return z.NEVER;
  }
  return n;
});

/** What the new site form states for its fields: the schema below and the form read these, so they cannot drift. */
export const SITE_NAME_MAX = 80;
export const SITE_TITLE_MAX = 120;
export const SITE_ADMIN_USER_MIN = 3;
export const SITE_ADMIN_USER_MAX = 60;
/** The administrator user name rule as pattern text. An HTML `pattern` is matched against the whole value, and in a browser's newest mode a `-` in a class must be escaped. */
export const SITE_ADMIN_USER_PATTERN = `[A-Za-z0-9._@\\-]{${SITE_ADMIN_USER_MIN},${SITE_ADMIN_USER_MAX}}`;

const CreateManagedSiteBaseSchema = z.object({
  name: z.string().trim().min(1).max(SITE_NAME_MAX),
  domain: SiteDomainSchema,
  includeWww: z.boolean().default(false),
  // absent: the template's php_version default decides
  phpVersion: z.enum(SUPPORTED_PHP_VERSIONS).optional(),
  // absent: the built-in template of the legacy site type
  templateId: EntityIdSchema.optional(),
  parameters: SiteTemplateParameterEntriesSchema.optional(),
  // absent: placement is resolved from the caller's default allocation or eligible hosts
  hostId: EntityIdSchema.optional(),
  nodePoolId: EntityIdSchema.optional(),
  title: z.string().min(1).max(SITE_TITLE_MAX),
  adminUser: z.string().regex(new RegExp(`^${SITE_ADMIN_USER_PATTERN}$`)),
  adminEmail: z.string().email(),
  adminPassword: z
    .string()
    .min(12)
    .max(128)
    .regex(/^[^\r\n\0]*$/, "Password contains forbidden characters"),
});

function validateSitePlacement(
  v: { readonly hostId?: string | undefined; readonly nodePoolId?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (v.hostId !== undefined && v.nodePoolId !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["hostId"],
      message: "Choose either a specific server or a node pool, not both.",
      params: { reason: "placement_conflict" },
    });
  }
}

export const CreateManagedSiteInputSchema = CreateManagedSiteBaseSchema.superRefine(validateSitePlacement);
export type CreateManagedSiteInput = z.infer<typeof CreateManagedSiteInputSchema>;

export const AdminCreateSiteInputSchema = CreateManagedSiteBaseSchema.extend({
  ownerOrganizationId: EntityIdSchema.nullable(),
}).superRefine(validateSitePlacement);
export type AdminCreateSiteInput = z.infer<typeof AdminCreateSiteInputSchema>;

export const ChangeSiteOwnerInputSchema = z.object({ ownerOrganizationId: EntityIdSchema.nullable() });
export type ChangeSiteOwnerInput = z.infer<typeof ChangeSiteOwnerInputSchema>;

export const SiteActionInputSchema = z.object({ action: z.enum(["start", "stop", "restart", "retry"]) });
export type SiteActionInput = z.infer<typeof SiteActionInputSchema>;

export const ChangeSiteRuntimeInputSchema = z.object({ phpVersion: z.enum(SUPPORTED_PHP_VERSIONS) });
export type ChangeSiteRuntimeInput = z.infer<typeof ChangeSiteRuntimeInputSchema>;

export const DeleteSiteInputSchema = z.object({ confirmName: z.string() });
export type DeleteSiteInput = z.infer<typeof DeleteSiteInputSchema>;

export const SiteLogLineDtoSchema = z.object({
  at: IsoDateTimeSchema.nullable(),
  stream: z.enum(["stdout", "stderr"]),
  text: z.string(),
});
export type SiteLogLineDto = z.infer<typeof SiteLogLineDtoSchema>;
