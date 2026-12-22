import { z } from "zod";
import {
  BRANDING_ASSET_MAX_BASE64_CHARS,
  BRANDING_ASSET_MIME_TYPES,
  BRANDING_ASSET_SLOTS,
  type BrandingAssetSlot,
} from "./branding-assets.js";

// The accent keys are the ones the web theme builds a colour pair for. A web test keeps both lists equal.
export const BRANDING_ACCENT_KEYS = ["blue", "teal", "violet", "rose"] as const;
export const BrandingAccentSchema = z.enum(BRANDING_ACCENT_KEYS);
export type BrandingAccent = z.infer<typeof BrandingAccentSchema>;

export const BRANDING_LOCALES = ["it", "en"] as const;
export type BrandingLocale = (typeof BRANDING_LOCALES)[number];

export const BRANDING_EMAIL_HEADER_STYLES = ["accent", "surface", "minimal"] as const;
export const BrandingEmailHeaderStyleSchema = z.enum(BRANDING_EMAIL_HEADER_STYLES);
export type BrandingEmailHeaderStyle = z.infer<typeof BrandingEmailHeaderStyleSchema>;

export const EMAIL_CHANGE_MAIL_KINDS = ["email_confirmation", "email_approval", "email_changed"] as const;
export const BRANDING_EMAIL_KINDS = ["password_reset", "notification", ...EMAIL_CHANGE_MAIL_KINDS, "test"] as const;
export const BrandingEmailKindSchema = z.enum(BRANDING_EMAIL_KINDS);
export type BrandingEmailKind = z.infer<typeof BrandingEmailKindSchema>;
export const BRANDING_TEMPLATE_KEYS = {
  password_reset: "passwordReset",
  notification: "notification",
  email_confirmation: "emailConfirmation",
  email_approval: "emailApproval",
  email_changed: "emailChanged",
} as const;

// Counted in UTF-16 units, the unit of the input's maxLength, so the field and the API refuse the same text.
export const BRANDING_NAME_MAX = 40;
export const BRANDING_TAGLINE_MAX = 160;
export const BRANDING_META_DESCRIPTION_MAX = 160;
export const BRANDING_FOOTER_TEXT_MAX = 160;
export const BRANDING_URL_MAX = 300;
export const BRANDING_EMAIL_ADDRESS_MAX = 254;
export const BRANDING_FROM_NAME_MAX = 60;
export const BRANDING_SUBJECT_PREFIX_MAX = 40;
export const BRANDING_EMAIL_HEADER_TITLE_MAX = 80;
export const BRANDING_EMAIL_HEADER_SUBTITLE_MAX = 140;
export const BRANDING_EMAIL_FOOTER_TEXT_MAX = 300;
export const BRANDING_EMAIL_SUBJECT_MAX = 120;
export const BRANDING_EMAIL_INTRO_MAX = 600;
export const BRANDING_EMAIL_CTA_MAX = 60;
export const BRANDING_EMAIL_OUTRO_MAX = 400;

export const BRANDING_COMMON_PLACEHOLDERS = ["panel_name", "support_email", "support_url", "website_url"] as const;
export const BRANDING_PASSWORD_RESET_PLACEHOLDERS = [...BRANDING_COMMON_PLACEHOLDERS, "expiry_minutes"] as const;
export const BRANDING_NOTIFICATION_PLACEHOLDERS = [...BRANDING_COMMON_PLACEHOLDERS] as const;

export type BrandingCommonPlaceholder = (typeof BRANDING_COMMON_PLACEHOLDERS)[number];
export type BrandingPasswordResetPlaceholder = (typeof BRANDING_PASSWORD_RESET_PLACEHOLDERS)[number];
export type BrandingPlaceholder = BrandingPasswordResetPlaceholder;

// Control characters and the bidirectional overrides and isolates, so text cannot reorder surrounding content
// in the tab title, sidebar, or email headers. Not \p{Cf}: that would also refuse the joiner inside an emoji.
const NOT_SHOWN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;
const hasNotShownMultiLine = (text: string): boolean => NOT_SHOWN.test(text.replace(/\n/g, ""));

export const BrandingNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(BRANDING_NAME_MAX)
  .refine((name) => !NOT_SHOWN.test(name), "The name holds a character that is not shown");

const optionalSingleLine = (max: number) =>
  z.preprocess(
    (v) => {
      if (v === null || v === undefined) return null;
      if (typeof v !== "string") return v;
      const trimmed = v.trim();
      return trimmed.length === 0 ? null : trimmed;
    },
    z
      .string()
      .max(max)
      .refine((text) => !NOT_SHOWN.test(text), "The text holds a character that is not shown")
      .nullable(),
  );

const optionalMultiLine = (max: number) =>
  z.preprocess(
    (v) => {
      if (v === null || v === undefined) return null;
      if (typeof v !== "string") return v;
      const normalized = v.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
      return normalized.length === 0 ? null : normalized;
    },
    z
      .string()
      .max(max)
      .refine((text) => !hasNotShownMultiLine(text), "The text holds a character that is not shown")
      .nullable(),
  );

export const BrandingHttpsUrlSchema = z.preprocess(
  (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v !== "string") return v;
    const trimmed = v.trim();
    return trimmed.length === 0 ? null : trimmed;
  },
  z
    .string()
    .max(BRANDING_URL_MAX)
    .regex(/^https:\/\/[\x21-\x7e]+$/, "Must be a valid https:// URL")
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const parsed = new URL(value);
      return parsed.protocol === "https:" && parsed.hostname.length > 0 && !parsed.username && !parsed.password;
    }, "Must be a valid https:// URL")
    .nullable(),
);

export const BrandingEmailAddressSchema = z.preprocess(
  (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v !== "string") return v;
    const trimmed = v.trim();
    return trimmed.length === 0 ? null : trimmed;
  },
  z
    .string()
    .max(BRANDING_EMAIL_ADDRESS_MAX)
    .email("Must be a valid email address")
    .refine((value) => !/[\r\n<>]/.test(value) && !NOT_SHOWN.test(value), "Must be a valid email address")
    .nullable(),
);

const hiddenLocales = z.array(z.enum(BRANDING_LOCALES)).max(2).optional();

const localizedSingleLineSchema = (max: number) =>
  z
    .object({
      hidden: hiddenLocales,
      it: optionalSingleLine(max).default(null),
      en: optionalSingleLine(max).default(null),
    })
    .strict();

const localizedMultiLineSchema = (max: number) =>
  z
    .object({
      hidden: hiddenLocales,
      it: optionalMultiLine(max).default(null),
      en: optionalMultiLine(max).default(null),
    })
    .strict();

export interface LocalizedBrandingText {
  readonly hidden?: readonly BrandingLocale[] | undefined;
  readonly it: string | null;
  readonly en: string | null;
}

export const EMPTY_LOCALIZED_TEXT: LocalizedBrandingText = Object.freeze({ it: null, en: null });

export const BrandingAssetSlotSchema = z.enum(BRANDING_ASSET_SLOTS);

export const BrandingAssetMetaSchema = z
  .object({
    slot: BrandingAssetSlotSchema,
    organizationId: z.string().min(1).max(128).optional(),
    mimeType: z.enum(BRANDING_ASSET_MIME_TYPES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteSize: z.number().int().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type BrandingAssetMeta = z.infer<typeof BrandingAssetMetaSchema>;

export const BrandingAssetsMapSchema = z
  .object({
    logoLight: BrandingAssetMetaSchema.nullable(),
    logoDark: BrandingAssetMetaSchema.nullable(),
    favicon: BrandingAssetMetaSchema.nullable(),
  })
  .strict();
export type BrandingAssetsMap = z.infer<typeof BrandingAssetsMapSchema>;

export const EMPTY_BRANDING_ASSETS: BrandingAssetsMap = Object.freeze({
  logoLight: null,
  logoDark: null,
  favicon: null,
});

export const BrandingLinksSchema = z
  .object({
    supportEmail: BrandingEmailAddressSchema.default(null),
    supportUrl: BrandingHttpsUrlSchema.default(null),
    websiteUrl: BrandingHttpsUrlSchema.default(null),
    privacyUrl: BrandingHttpsUrlSchema.default(null),
    termsUrl: BrandingHttpsUrlSchema.default(null),
  })
  .strict();
export type BrandingLinks = z.infer<typeof BrandingLinksSchema>;

export const EMPTY_BRANDING_LINKS: BrandingLinks = Object.freeze({
  supportEmail: null,
  supportUrl: null,
  websiteUrl: null,
  privacyUrl: null,
  termsUrl: null,
});

export const BrandingPasswordResetTemplateSchema = z
  .object({
    subject: localizedSingleLineSchema(BRANDING_EMAIL_SUBJECT_MAX),
    intro: localizedMultiLineSchema(BRANDING_EMAIL_INTRO_MAX),
    ctaLabel: localizedSingleLineSchema(BRANDING_EMAIL_CTA_MAX),
    outro: localizedMultiLineSchema(BRANDING_EMAIL_OUTRO_MAX),
  })
  .strict();
export type BrandingPasswordResetTemplate = z.infer<typeof BrandingPasswordResetTemplateSchema>;

export const BrandingNotificationTemplateSchema = z
  .object({
    intro: localizedMultiLineSchema(BRANDING_EMAIL_INTRO_MAX),
    ctaLabel: localizedSingleLineSchema(BRANDING_EMAIL_CTA_MAX),
    outro: localizedMultiLineSchema(BRANDING_EMAIL_OUTRO_MAX),
  })
  .strict();
export type BrandingNotificationTemplate = z.infer<typeof BrandingNotificationTemplateSchema>;

function emptyAccountTemplate(): BrandingPasswordResetTemplate {
  return {
    subject: { it: null, en: null },
    intro: { it: null, en: null },
    ctaLabel: { it: null, en: null },
    outro: { it: null, en: null },
  };
}

// Older saved configurations and IPC snapshots only have passwordReset and notification.
const emailChangeTemplate = BrandingPasswordResetTemplateSchema.default(emptyAccountTemplate);
export const BrandingEmailTemplatesSchema = z
  .object({
    passwordReset: BrandingPasswordResetTemplateSchema,
    notification: BrandingNotificationTemplateSchema,
    emailConfirmation: emailChangeTemplate,
    emailApproval: emailChangeTemplate,
    emailChanged: emailChangeTemplate,
  })
  .strict();
export type BrandingEmailTemplates = z.infer<typeof BrandingEmailTemplatesSchema>;

export const BrandingEmailConfigSchema = z
  .object({
    fromName: optionalSingleLine(BRANDING_FROM_NAME_MAX).default(null),
    replyTo: BrandingEmailAddressSchema.default(null),
    subjectPrefix: optionalSingleLine(BRANDING_SUBJECT_PREFIX_MAX).default(null),
    headerStyle: BrandingEmailHeaderStyleSchema.default("accent"),
    showLogo: z.boolean().default(true),
    headerTitle: localizedSingleLineSchema(BRANDING_EMAIL_HEADER_TITLE_MAX),
    headerSubtitle: localizedSingleLineSchema(BRANDING_EMAIL_HEADER_SUBTITLE_MAX),
    footerText: localizedMultiLineSchema(BRANDING_EMAIL_FOOTER_TEXT_MAX),
    templates: BrandingEmailTemplatesSchema,
  })
  .strict();
export type BrandingEmailConfig = z.infer<typeof BrandingEmailConfigSchema>;

// Omitted templates in a PATCH from an older client must leave saved overrides intact.
const BrandingEmailInputSchema = BrandingEmailConfigSchema.extend({
  templates: BrandingEmailTemplatesSchema.extend({
    emailConfirmation: BrandingPasswordResetTemplateSchema.optional(),
    emailApproval: BrandingPasswordResetTemplateSchema.optional(),
    emailChanged: BrandingPasswordResetTemplateSchema.optional(),
  }),
});

export const DEFAULT_BRANDING_EMAIL_CONFIG: BrandingEmailConfig = {
  fromName: null,
  replyTo: null,
  subjectPrefix: null,
  headerStyle: "accent",
  showLogo: true,
  headerTitle: { it: null, en: null },
  headerSubtitle: { it: null, en: null },
  footerText: { it: null, en: null },
  templates: {
    passwordReset: emptyAccountTemplate(),
    emailConfirmation: emptyAccountTemplate(),
    emailApproval: emptyAccountTemplate(),
    emailChanged: emptyAccountTemplate(),
    notification: {
      intro: { it: null, en: null },
      ctaLabel: { it: null, en: null },
      outro: { it: null, en: null },
    },
  },
};

/** Public branding DTO returned by `GET /v1/branding` (least privilege: never exposes email internals). */
export const BrandingDtoSchema = z
  .object({
    name: BrandingNameSchema,
    accent: BrandingAccentSchema,
    hideNameWithLogo: z.boolean(),
    assets: BrandingAssetsMapSchema,
    loginTagline: localizedSingleLineSchema(BRANDING_TAGLINE_MAX),
    metaDescription: localizedSingleLineSchema(BRANDING_META_DESCRIPTION_MAX),
    footerText: localizedSingleLineSchema(BRANDING_FOOTER_TEXT_MAX),
    links: BrandingLinksSchema,
  })
  .strict();
export type BrandingDto = z.infer<typeof BrandingDtoSchema>;
export type PublicBrandingDto = BrandingDto;

/** Full branding DTO returned by `GET/PATCH /v1/admin/branding` for the Platform Operator. */
export const AdminBrandingDtoSchema = BrandingDtoSchema.extend({
  email: BrandingEmailConfigSchema,
}).strict();
export type AdminBrandingDto = z.infer<typeof AdminBrandingDtoSchema>;

/** What the panel shows when nothing is stored, and when the web cannot reach the API. */
export const DEFAULT_BRANDING: BrandingDto = {
  name: "Hosting Panel",
  accent: "blue",
  hideNameWithLogo: false,
  assets: { logoLight: null, logoDark: null, favicon: null },
  loginTagline: { it: null, en: null },
  metaDescription: { it: null, en: null },
  footerText: { it: null, en: null },
  links: { supportEmail: null, supportUrl: null, websiteUrl: null, privacyUrl: null, termsUrl: null },
};

export const DEFAULT_ADMIN_BRANDING: AdminBrandingDto = {
  ...DEFAULT_BRANDING,
  email: DEFAULT_BRANDING_EMAIL_CONFIG,
};

export function cloneDefaultBranding(): BrandingDto {
  return {
    name: DEFAULT_BRANDING.name,
    accent: DEFAULT_BRANDING.accent,
    hideNameWithLogo: DEFAULT_BRANDING.hideNameWithLogo,
    assets: { logoLight: null, logoDark: null, favicon: null },
    loginTagline: { it: null, en: null },
    metaDescription: { it: null, en: null },
    footerText: { it: null, en: null },
    links: { supportEmail: null, supportUrl: null, websiteUrl: null, privacyUrl: null, termsUrl: null },
  };
}

export function cloneDefaultAdminBranding(): AdminBrandingDto {
  return structuredClone(DEFAULT_ADMIN_BRANDING);
}

/**
 * Resolves a localized branding text value for `locale`. When `crossLocaleFallback` is true (used for
 * optional branding prose like tagline, meta description, footer, and email header/footer), a value filled
 * in only one language falls back to the other language. For template overrides (`crossLocaleFallback: false`),
 * an empty value returns `null` so the built-in translated default for `locale` is used instead.
 */
export function resolveLocalizedText(
  text: LocalizedBrandingText | null | undefined,
  locale: BrandingLocale,
  opts?: { readonly crossLocaleFallback?: boolean },
): string | null {
  if (!text) return null;
  // Empty deliberately suppresses both cross-locale fallback and built-in optional copy.
  if (text.hidden?.includes(locale)) return "";
  const primary = text[locale]?.trim() || null;
  if (primary !== null) return primary;
  if (!opts?.crossLocaleFallback) return null;
  const other: BrandingLocale = locale === "it" ? "en" : "it";
  return text[other]?.trim() || null;
}

/**
 * Safely upgrades a partial branding object (e.g. from older fixtures or partial API payloads) into a
 * complete `BrandingDto`, filling any missing optional fields from `DEFAULT_BRANDING`.
 */
export function normalizePublicBranding(raw: Partial<BrandingDto> | null | undefined): BrandingDto {
  const base = cloneDefaultBranding();
  if (!raw || typeof raw !== "object") return base;
  const name = BrandingNameSchema.safeParse(raw.name);
  const accent = BrandingAccentSchema.safeParse(raw.accent);
  const assets = BrandingAssetsMapSchema.safeParse(raw.assets);
  const loginTagline = localizedSingleLineSchema(BRANDING_TAGLINE_MAX).safeParse(raw.loginTagline);
  const metaDescription = localizedSingleLineSchema(BRANDING_META_DESCRIPTION_MAX).safeParse(raw.metaDescription);
  const footerText = localizedSingleLineSchema(BRANDING_FOOTER_TEXT_MAX).safeParse(raw.footerText);
  const links = BrandingLinksSchema.safeParse(raw.links);
  return {
    name: name.success ? name.data : base.name,
    accent: accent.success ? accent.data : base.accent,
    hideNameWithLogo: typeof raw.hideNameWithLogo === "boolean" ? raw.hideNameWithLogo : base.hideNameWithLogo,
    assets: assets.success ? assets.data : base.assets,
    loginTagline: loginTagline.success ? loginTagline.data : base.loginTagline,
    metaDescription: metaDescription.success ? metaDescription.data : base.metaDescription,
    footerText: footerText.success ? footerText.data : base.footerText,
    links: links.success ? links.data : base.links,
  };
}

/** Public BFF URL for a stored branding asset, versioned by SHA-256 for immutable caching. */
export function brandingAssetUrl(asset: BrandingAssetMeta | null | undefined): string | null {
  if (!asset) return null;
  const query = asset.organizationId
    ? `v=${asset.sha256}&org=${encodeURIComponent(asset.organizationId)}`
    : `v=${asset.sha256.slice(0, 16)}`;
  return `/api/branding/assets/${asset.slot}?${query}`;
}

/** Checks whether any custom link or footer copy is set for display in auth/sidebar footers. */
export function hasBrandingFooterContent(branding: Pick<BrandingDto, "footerText" | "links">): boolean {
  return (
    Boolean(branding.footerText.it || branding.footerText.en) ||
    Boolean(
      branding.links.supportEmail ||
        branding.links.supportUrl ||
        branding.links.websiteUrl ||
        branding.links.privacyUrl ||
        branding.links.termsUrl,
    )
  );
}

// Placeholder detection & validation
const PLACEHOLDER_TOKEN_RE = /\{\{([^{}]*)\}\}/g;

export interface BrandingPlaceholderIssue {
  readonly path: readonly string[];
  readonly placeholder: string;
  readonly reason: "unknown_placeholder" | "unconfigured_placeholder";
}

function configuredPlaceholderSet(links: BrandingLinks): Set<string> {
  const set = new Set<string>(["panel_name", "expiry_minutes"]);
  if (links.supportEmail) set.add("support_email");
  if (links.supportUrl) set.add("support_url");
  if (links.websiteUrl) set.add("website_url");
  return set;
}

function scanPlaceholdersInText(
  value: string | null,
  path: readonly string[],
  allowed: ReadonlySet<string>,
  configured: ReadonlySet<string>,
  out: BrandingPlaceholderIssue[],
): void {
  if (!value) return;
  for (const match of value.matchAll(PLACEHOLDER_TOKEN_RE)) {
    const token = match[1]!.trim();
    if (!allowed.has(token)) {
      out.push({ path, placeholder: token, reason: "unknown_placeholder" });
    } else if (!configured.has(token)) {
      out.push({ path, placeholder: token, reason: "unconfigured_placeholder" });
    }
  }
}

function scanLocalizedPlaceholders(
  field: LocalizedBrandingText,
  basePath: readonly string[],
  allowed: ReadonlySet<string>,
  configured: ReadonlySet<string>,
  out: BrandingPlaceholderIssue[],
): void {
  for (const locale of BRANDING_LOCALES) {
    scanPlaceholdersInText(field[locale], [...basePath, locale], allowed, configured, out);
  }
}

/**
 * Checks all email text fields for unknown `{{...}}` placeholders or optional placeholders
 * (`{{support_email}}`, `{{support_url}}`, `{{website_url}}`) referenced without a configured value.
 */
export function findBrandingPlaceholderIssues(config: {
  readonly links: BrandingLinks;
  readonly email: z.infer<typeof BrandingEmailInputSchema>;
}): BrandingPlaceholderIssue[] {
  const issues: BrandingPlaceholderIssue[] = [];
  const configured = configuredPlaceholderSet(config.links);
  const commonAllowed = new Set<string>(BRANDING_COMMON_PLACEHOLDERS);

  scanLocalizedPlaceholders(config.email.headerTitle, ["email", "headerTitle"], commonAllowed, configured, issues);
  scanLocalizedPlaceholders(config.email.headerSubtitle, ["email", "headerSubtitle"], commonAllowed, configured, issues);
  scanLocalizedPlaceholders(config.email.footerText, ["email", "footerText"], commonAllowed, configured, issues);

  for (const key of Object.values(BRANDING_TEMPLATE_KEYS)) {
    const template = config.email.templates[key];
    if (!template) continue;
    const allowed = new Set<string>(brandingTemplatePlaceholders(key));
    for (const [field, value] of Object.entries(template)) {
      scanLocalizedPlaceholders(value, ["email", "templates", key, field], allowed, configured, issues);
    }
  }

  return issues;
}

export function brandingTemplatePlaceholders(key: keyof BrandingEmailTemplates) {
  return key === "notification" || key === "emailChanged"
    ? BRANDING_COMMON_PLACEHOLDERS
    : BRANDING_PASSWORD_RESET_PLACEHOLDERS;
}

export const UploadBrandingAssetInputSchema = z
  .object({
    dataBase64: z.string().min(1).max(BRANDING_ASSET_MAX_BASE64_CHARS),
  })
  .strict();
export type UploadBrandingAssetInput = z.infer<typeof UploadBrandingAssetInputSchema>;

const assetEdit = UploadBrandingAssetInputSchema.nullable().optional();
const assetEdits = z.object({ logo_light: assetEdit, logo_dark: assetEdit, favicon: assetEdit }).strict();

/**
 * Input for `PATCH /v1/admin/branding`.
 * `name` and `accent` are always required; all enriched sections are optional so minimal callers
 * (`{ name, accent }`) continue to work while preserving already-saved sections.
 */
export const BrandingInputSchema = z
  .object({
    name: BrandingNameSchema,
    accent: BrandingAccentSchema,
    hideNameWithLogo: z.boolean().optional(),
    assets: assetEdits.optional(),
    loginTagline: localizedSingleLineSchema(BRANDING_TAGLINE_MAX).optional(),
    metaDescription: localizedSingleLineSchema(BRANDING_META_DESCRIPTION_MAX).optional(),
    footerText: localizedSingleLineSchema(BRANDING_FOOTER_TEXT_MAX).optional(),
    links: BrandingLinksSchema.optional(),
    email: BrandingEmailInputSchema.optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (!input.email) return;
    // When both `email` and `links` are provided (or only `email` with empty defaults), validate immediately.
    // Note: BrandingService also re-validates after merging with persisted `links`/`email`.
    const links = input.links ?? EMPTY_BRANDING_LINKS;
    for (const issue of findBrandingPlaceholderIssues({ links, email: input.email })) {
      if (issue.reason === "unknown_placeholder" || input.links !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...issue.path],
          message: `${issue.reason}:${issue.placeholder}`,
        });
      }
    }
  });
export type BrandingInput = z.infer<typeof BrandingInputSchema>;

/** Merges a `BrandingInput` onto an existing `AdminBrandingDto` (preserving omitted optional sections). */
export function mergeBrandingInput(current: AdminBrandingDto, input: BrandingInput): AdminBrandingDto {
  return {
    name: input.name,
    accent: input.accent,
    hideNameWithLogo: input.hideNameWithLogo ?? current.hideNameWithLogo,
    assets: current.assets,
    loginTagline: input.loginTagline ?? current.loginTagline,
    metaDescription: input.metaDescription ?? current.metaDescription,
    footerText: input.footerText ?? current.footerText,
    links: input.links ?? current.links,
    email: input.email
      ? { ...input.email, templates: { ...current.email.templates, ...input.email.templates } }
      : current.email,
  };
}

/** Strips admin-only email configuration to produce the public branding payload. */
export function toPublicBrandingDto(admin: AdminBrandingDto): BrandingDto {
  return {
    name: admin.name,
    accent: admin.accent,
    hideNameWithLogo: admin.hideNameWithLogo,
    assets: admin.assets,
    loginTagline: admin.loginTagline,
    metaDescription: admin.metaDescription,
    footerText: admin.footerText,
    links: admin.links,
  };
}

export const BrandingTestEmailInputSchema = z
  .object({
    to: z
      .string()
      .trim()
      .email()
      .max(BRANDING_EMAIL_ADDRESS_MAX)
      .refine((v) => !/[\r\n<>]/.test(v)),
    kind: BrandingEmailKindSchema,
    locale: z.enum(BRANDING_LOCALES),
  })
  .strict();
export type BrandingTestEmailInput = z.infer<typeof BrandingTestEmailInputSchema>;

/** Wire schema for the branding snapshot sent from `hp-api` to `hp-docker-executor` when composing emails. */
export const PanelMailInlineLogoSchema = z
  .object({
    mimeType: z.enum(["image/png", "image/webp", "image/jpeg"]),
    dataBase64: z.string().min(1).max(BRANDING_ASSET_MAX_BASE64_CHARS),
  })
  .strict();
export type PanelMailInlineLogo = z.infer<typeof PanelMailInlineLogoSchema>;

export const PanelMailBrandingSchema = z
  .object({
    name: BrandingNameSchema,
    accent: BrandingAccentSchema,
    footerText: localizedSingleLineSchema(BRANDING_FOOTER_TEXT_MAX),
    links: BrandingLinksSchema,
    email: BrandingEmailConfigSchema,
    inlineLogo: PanelMailInlineLogoSchema.nullable().optional(),
  })
  .strict();
export type PanelMailBranding = z.infer<typeof PanelMailBrandingSchema>;

export const BRANDING_SLOT_PROPERTY: Readonly<Record<BrandingAssetSlot, keyof BrandingAssetsMap>> = {
  logo_light: "logoLight",
  logo_dark: "logoDark",
  favicon: "favicon",
};

const delegation = z.object({ identity: z.boolean(), access: z.boolean() }).strict();
const editorState = {
  revision: z.number().int().nonnegative(),
  delegation,
  overrides: z.array(z.string()),
  ownerFields: z.array(z.string()),
};

export const CustomerBrandingEditorDtoSchema = z.object({
  ...editorState,
  branding: AdminBrandingDtoSchema,
  global: AdminBrandingDtoSchema,
  approved: AdminBrandingDtoSchema,
}).strict();
export type CustomerBrandingEditorDto = z.infer<typeof CustomerBrandingEditorDtoSchema>;

export const OwnerBrandingEditorDtoSchema = z.object({
  ...editorState,
  branding: BrandingDtoSchema,
  global: BrandingDtoSchema,
}).strict();
export type OwnerBrandingEditorDto = z.infer<typeof OwnerBrandingEditorDtoSchema>;

// Only leaves of the complete DTO may be addressed. Asset metadata is always server generated.
function brandingPaths(value: object, prefix = ""): string[] {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix + key;
    return child && typeof child === "object" ? brandingPaths(child, path + ".") : [path];
  });
}
const paths = new Set(brandingPaths(DEFAULT_ADMIN_BRANDING));
const fieldPath = z.string().refine((path) => paths.has(path));
const fieldList = z.array(fieldPath).max(paths.size);

export const CustomerBrandingPatchSchema = z.object({
  revision: editorState.revision,
  fields: z.record(fieldPath.refine((path) => !path.startsWith("assets.")), z.union([z.string().max(1200), z.boolean(), z.null()])).optional(),
  assets: assetEdits.optional(),
  inherit: fieldList.optional(),
  approve: fieldList.optional(),
  delegation: delegation.optional(),
}).strict();
export type CustomerBrandingPatch = z.infer<typeof CustomerBrandingPatchSchema>;

/** Apply only known leaf paths to a copy, preserving explicit nulls. */
export function applyBrandingOverrides<T extends BrandingDto>(
  base: T,
  fields: Readonly<Record<string, string | boolean | null | BrandingAssetMeta>>,
  inherited: readonly string[] = [],
): T {
  const result = structuredClone(base);
  for (const [path, value] of Object.entries(fields)) {
    if (!paths.has(path)) continue;
    const parts = path.split(".");
    const leaf = parts.pop()!;
    let target: Record<string, unknown> = result;
    for (const part of parts) target = target?.[part] as Record<string, unknown>;
    if (!target) continue;
    target[leaf] = value;
    if ((leaf === "en" || leaf === "it") && !/\.(subject|ctaLabel)\./.test(path)) {
      const hidden = new Set((target as unknown as LocalizedBrandingText).hidden);
      if (value === null && !inherited.includes(path)) hidden.add(leaf);
      else hidden.delete(leaf);
      if (hidden.size) target["hidden"] = [...hidden];
      else delete target["hidden"];
    }
  }
  return result;
}
