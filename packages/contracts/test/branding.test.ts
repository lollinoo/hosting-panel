import { describe, expect, it } from "vitest";
import {
  BRANDING_ACCENT_KEYS,
  BRANDING_EMAIL_CID,
  BRANDING_FAVICON_MAX_BYTES,
  BRANDING_LOGO_MAX_BYTES,
  BRANDING_NAME_MAX,
  AdminBrandingDtoSchema,
  BrandingAccentSchema,
  CustomerBrandingPatchSchema,
  brandingAssetUrl,
  applyBrandingOverrides,
  BrandingHttpsUrlSchema,
  BrandingInputSchema,
  BrandingNameSchema,
  BrandingTestEmailInputSchema,
  DEFAULT_ADMIN_BRANDING,
  DEFAULT_BRANDING,
  DEFAULT_BRANDING_EMAIL_CONFIG,
  EMPTY_BRANDING_LINKS,
  PanelMailBrandingSchema,
  cloneDefaultAdminBranding,
  decodeBrandingAssetBase64,
  findBrandingPlaceholderIssues,
  mergeBrandingInput,
  notificationEventFromAlert,
  renderBrandedEmail,
  renderNotification,
  resolveEmailLogoSlot,
  resolveLocalizedText,
  toPublicBrandingDto,
  validateBrandingAssetBytes,
  type AdminAlertDto,
} from "../src/index.js";

function makePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8); // IHDR length = 13
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeJpeg(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(17);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  bytes.set([0xff, 0xd9], 15);
  return bytes;
}

function makeWebpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

function makeIco(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(26);
  bytes.set([0x00, 0x00, 0x01, 0x00, 0x01, 0x00], 0); // ICONDIR: type=1, count=1
  bytes[6] = width === 256 ? 0 : width;
  bytes[7] = height === 256 ? 0 : height;
  const view = new DataView(bytes.buffer);
  view.setUint32(14, 4, true); // image size
  view.setUint32(18, 22, true); // image offset
  return bytes;
}

describe("branding contracts", () => {
  it("names the four accents in the order the theme lists them", () => {
    expect([...BRANDING_ACCENT_KEYS]).toEqual(["blue", "teal", "violet", "rose"]);
    expect(BrandingAccentSchema.safeParse("teal").success).toBe(true);
    expect(BrandingAccentSchema.safeParse("green").success).toBe(false);
    expect(BrandingAccentSchema.safeParse("").success).toBe(false);
  });

  it("starts from the name and accent the panel always had, with empty enriched fields", () => {
    expect(DEFAULT_BRANDING).toMatchObject({
      name: "Hosting Panel",
      accent: "blue",
      hideNameWithLogo: false,
      assets: { logoLight: null, logoDark: null, favicon: null },
      loginTagline: { it: null, en: null },
      metaDescription: { it: null, en: null },
      footerText: { it: null, en: null },
      links: EMPTY_BRANDING_LINKS,
    });
    expect(BrandingInputSchema.safeParse({ name: DEFAULT_BRANDING.name, accent: DEFAULT_BRANDING.accent }).success).toBe(true);
    expect(toPublicBrandingDto(DEFAULT_ADMIN_BRANDING)).toEqual(DEFAULT_BRANDING);
    expect("email" in toPublicBrandingDto(DEFAULT_ADMIN_BRANDING)).toBe(false);
  });

  it("accepts 40 characters and refuses 41", () => {
    expect(BRANDING_NAME_MAX).toBe(40);
    expect(BrandingNameSchema.safeParse("a".repeat(40)).success).toBe(true);
    expect(BrandingNameSchema.safeParse("a".repeat(41)).success).toBe(false);
  });

  it("refuses an empty name and a name made of spaces", () => {
    expect(BrandingNameSchema.safeParse("").success).toBe(false);
    expect(BrandingNameSchema.safeParse("   ").success).toBe(false);
    expect(BrandingNameSchema.safeParse(" \t ").success).toBe(false);
  });

  it("stores the name trimmed, and counts the length after the trim", () => {
    expect(BrandingNameSchema.parse("  Studio Rossi  ")).toBe("Studio Rossi");
    expect(BrandingNameSchema.safeParse(` ${"a".repeat(40)} `).success).toBe(true);
  });

  it("refuses a control character and the bidirectional overrides and isolates", () => {
    for (const bad of ["a\u0007b", "a\u202Eb", "a\u2067b", "a\u202Ab", "a\u2066b", "a\u2069b", "a\nb"]) {
      expect(BrandingNameSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("does not echo the refused name in the error", () => {
    const r = BrandingNameSchema.safeParse("a\u202Eb");
    expect(r.success).toBe(false);
    if (!r.success) expect(JSON.stringify(r.error.issues)).not.toContain("\u202E");
  });

  it("accepts an accented letter and an emoji, joiner included", () => {
    expect(BrandingNameSchema.parse("Caffè Rossi")).toBe("Caffè Rossi");
    expect(BrandingNameSchema.safeParse("Rossi \u{1F680}").success).toBe(true);
    expect(BrandingNameSchema.safeParse("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}").success).toBe(true);
  });

  it("requires name and accent, refuses unknown keys, and merges partial updates cleanly", () => {
    expect(BrandingInputSchema.parse({ name: " Rossi ", accent: "rose" })).toEqual({
      name: "Rossi",
      accent: "rose",
    });
    expect(BrandingInputSchema.safeParse({ name: "Rossi" }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ accent: "rose" }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ name: "Rossi", accent: "rose", extra: 1 }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ name: "Rossi", accent: "pink" }).success).toBe(false);

    const existing = cloneDefaultAdminBranding();
    existing.links = { ...existing.links, supportEmail: "help@rossi.test" };
    const merged = mergeBrandingInput(existing, { name: "Studio Rossi", accent: "teal" });
    expect(merged.name).toBe("Studio Rossi");
    expect(merged.accent).toBe("teal");
    expect(merged.links.supportEmail).toBe("help@rossi.test");
  });

  it("upgrades old branding and IPC snapshots and preserves newer templates on old client saves", () => {
    const { passwordReset, notification } = DEFAULT_BRANDING_EMAIL_CONFIG.templates;
    const email = { ...DEFAULT_BRANDING_EMAIL_CONFIG, replyTo: "reply@rossi.test", templates: { passwordReset, notification } };
    const old = { ...DEFAULT_ADMIN_BRANDING, email };
    const current = AdminBrandingDtoSchema.parse(old);
    expect(current.email).toEqual({ ...DEFAULT_BRANDING_EMAIL_CONFIG, replyTo: email.replyTo });
    const { name, accent, footerText, links } = old;
    expect(PanelMailBrandingSchema.parse({ name, accent, footerText, links, email }).email).toEqual(current.email);
    current.email.templates.emailChanged.subject.en = "New address";
    const patch = BrandingInputSchema.parse({ name, accent, email });
    expect(mergeBrandingInput(current, patch).email.templates.emailChanged.subject.en).toBe("New address");
    expect(DEFAULT_BRANDING_EMAIL_CONFIG.templates.emailChanged.subject.en).toBeNull();
  });

  it.each(["emailConfirmation", "emailApproval", "emailChanged"] as const)("validates %s text and placeholders", (key) => {
    const { name, accent, email, links } = cloneDefaultAdminBranding();
    const input = { name, accent, email, links };
    const template = email.templates[key];
    template.intro.it = "Entro {{expiry_minutes}} minuti";
    expect(BrandingInputSchema.safeParse(input).success).toBe(key !== "emailChanged");
    template.intro.it = null;
    for (const value of ["{{token}}", "{{support_email}}", "x\r\nBcc: other@rossi.test", "abc\u202Edef"]) {
      template.subject.en = value;
      expect(BrandingInputSchema.safeParse(input).success).toBe(false);
    }
  });

  it("enforces strict https:// URLs and normalizes empty strings to null", () => {
    expect(BrandingHttpsUrlSchema.parse("")).toBeNull();
    expect(BrandingHttpsUrlSchema.parse("   ")).toBeNull();
    expect(BrandingHttpsUrlSchema.parse("  https://studio.example.com/support  ")).toBe("https://studio.example.com/support");
    for (const bad of [
      "http://studio.example.com",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "https://user:pass@studio.example.com",
      "https://studio.example.com/a b",
      "https://studio.example.com/\nfoo",
    ]) {
      expect(BrandingHttpsUrlSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("resolves localized text with optional cross-locale fallback", () => {
    expect(resolveLocalizedText({ it: "Ciao", en: null }, "en", { crossLocaleFallback: true })).toBe("Ciao");
    expect(resolveLocalizedText({ it: "Ciao", en: null }, "en", { crossLocaleFallback: false })).toBeNull();
    expect(resolveLocalizedText({ it: "Ciao", en: "Hello" }, "en", { crossLocaleFallback: true })).toBe("Hello");
    expect(resolveLocalizedText({ it: null, en: null }, "it", { crossLocaleFallback: true })).toBeNull();
  });

  it("validates placeholders across email templates and rejects unknown or unconfigured tokens", () => {
    const valid = {
      name: "Studio Rossi",
      accent: "teal" as const,
      links: { ...EMPTY_BRANDING_LINKS, supportEmail: "help@rossi.test" },
      email: {
        ...DEFAULT_BRANDING_EMAIL_CONFIG,
        templates: {
          ...DEFAULT_BRANDING_EMAIL_CONFIG.templates,
          passwordReset: {
            ...DEFAULT_BRANDING_EMAIL_CONFIG.templates.passwordReset,
            intro: { it: "Contatta {{support_email}} entro {{expiry_minutes}} min su {{panel_name}}.", en: null },
          },
        },
      },
    };
    expect(BrandingInputSchema.safeParse(valid).success).toBe(true);
    expect(findBrandingPlaceholderIssues({ links: valid.links, email: valid.email })).toEqual([]);

    // Unconfigured optional placeholder
    const missingSupport = { ...valid, links: { ...EMPTY_BRANDING_LINKS } };
    expect(BrandingInputSchema.safeParse(missingSupport).success).toBe(false);
    expect(findBrandingPlaceholderIssues({ links: missingSupport.links, email: missingSupport.email })).toEqual([
      { path: ["email", "templates", "passwordReset", "intro", "it"], placeholder: "support_email", reason: "unconfigured_placeholder" },
    ]);

    // Unknown placeholder or expiry_minutes inside notification template
    const badNotif = {
      ...valid,
      email: {
        ...valid.email,
        templates: {
          ...valid.email.templates,
          notification: {
            ...valid.email.templates.notification,
            intro: { it: "Scade in {{expiry_minutes}} o {{unknown_var}}", en: null },
          },
        },
      },
    };
    const issues = findBrandingPlaceholderIssues({ links: badNotif.links, email: badNotif.email });
    expect(issues.map((i) => `${i.reason}:${i.placeholder}`)).toEqual([
      "unknown_placeholder:expiry_minutes",
      "unknown_placeholder:unknown_var",
    ]);
    expect(BrandingInputSchema.safeParse(badNotif).success).toBe(false);
  });

  it("validates BrandingTestEmailInputSchema", () => {
    expect(BrandingTestEmailInputSchema.parse({ to: " admin@rossi.test ", kind: "password_reset", locale: "it" })).toEqual({
      to: "admin@rossi.test",
      kind: "password_reset",
      locale: "it",
    });
    expect(BrandingTestEmailInputSchema.safeParse({ to: "not-an-email", kind: "test", locale: "it" }).success).toBe(false);
    expect(BrandingTestEmailInputSchema.safeParse({ to: "a@b.test", kind: "welcome", locale: "it" }).success).toBe(false);
  });
});

describe("branding raster asset validator", () => {
  it("accepts valid PNG, JPEG, WebP logos and PNG/ICO/WebP favicons", () => {
    expect(validateBrandingAssetBytes("logo_light", makePng(320, 80))).toEqual({
      ok: true,
      mimeType: "image/png",
      byteSize: 33,
      width: 320,
      height: 80,
    });
    expect(validateBrandingAssetBytes("logo_dark", makeJpeg(400, 120))).toEqual({
      ok: true,
      mimeType: "image/jpeg",
      byteSize: 17,
      width: 400,
      height: 120,
    });
    expect(validateBrandingAssetBytes("logo_light", makeWebpVp8x(240, 64))).toEqual({
      ok: true,
      mimeType: "image/webp",
      byteSize: 30,
      width: 240,
      height: 64,
    });
    expect(validateBrandingAssetBytes("favicon", makeIco(64, 64))).toEqual({
      ok: true,
      mimeType: "image/x-icon",
      byteSize: 26,
      width: 64,
      height: 64,
    });
    expect(validateBrandingAssetBytes("favicon", makePng(128, 128))).toMatchObject({ ok: true, mimeType: "image/png" });
  });

  it("rejects SVG, JPEG for favicon, ICO for logo, oversized files and oversized dimensions", () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateBrandingAssetBytes("logo_light", svg)).toEqual({ ok: false, problem: "unsupported_format" });
    expect(validateBrandingAssetBytes("favicon", svg)).toEqual({ ok: false, problem: "unsupported_format" });
    expect(validateBrandingAssetBytes("logo_light", makeIco(32, 32))).toEqual({ ok: false, problem: "unsupported_format" });
    expect(validateBrandingAssetBytes("favicon", makeJpeg(64, 64))).toEqual({ ok: false, problem: "unsupported_format" });
    expect(validateBrandingAssetBytes("logo_light", new Uint8Array(0))).toEqual({ ok: false, problem: "empty_file" });
    expect(validateBrandingAssetBytes("logo_light", new Uint8Array(BRANDING_LOGO_MAX_BYTES + 1))).toEqual({
      ok: false,
      problem: "file_too_large",
    });
    expect(validateBrandingAssetBytes("favicon", new Uint8Array(BRANDING_FAVICON_MAX_BYTES + 1))).toEqual({
      ok: false,
      problem: "file_too_large",
    });
    expect(validateBrandingAssetBytes("logo_light", makePng(4096, 100))).toEqual({ ok: false, problem: "dimensions_too_large" });
    expect(validateBrandingAssetBytes("favicon", makePng(513, 513))).toEqual({ ok: false, problem: "dimensions_too_large" });
  });

  it("decodes strict base64 and rejects whitespace or data URL prefixes", () => {
    const png = makePng(16, 16);
    const b64 = Buffer.from(png).toString("base64");
    expect(decodeBrandingAssetBase64(b64)).toEqual(png);
    expect(decodeBrandingAssetBase64(`data:image/png;base64,${b64}`)).toBeNull();
    expect(decodeBrandingAssetBase64("not base64!")).toBeNull();
  });
});

describe("branded email renderer", () => {
  const alert: AdminAlertDto = {
    kind: "site_container_down",
    severity: "critical",
    subject: "site_1",
    since: null,
    details: { siteId: "site_1", siteName: "Shop <Alpha>", observed: "stopped" },
  };
  const event = notificationEventFromAlert(alert, "0".repeat(24), "opened");

  it("renders password reset with custom header, placeholders, CID logo, and escaped HTML", () => {
    const branding = {
      name: 'Studio "Rossi" & <Co>',
      accent: "teal" as const,
      footerText: { it: "© Studio Rossi S.r.l.", en: null },
      links: {
        supportEmail: "help@rossi.test",
        supportUrl: "https://support.rossi.test",
        websiteUrl: "https://rossi.test",
        privacyUrl: "https://rossi.test/privacy",
        termsUrl: null,
      },
      email: {
        ...DEFAULT_BRANDING_EMAIL_CONFIG,
        fromName: "Team Rossi",
        replyTo: "reply@rossi.test",
        subjectPrefix: "[Rossi]",
        headerStyle: "accent" as const,
        showLogo: true,
        headerTitle: { it: "Area Clienti {{panel_name}}", en: null },
        headerSubtitle: { it: "Infrastruttura gestita", en: "Managed hosting" },
        footerText: { it: "Assistenza: {{support_email}}", en: null },
        templates: {
          ...DEFAULT_BRANDING_EMAIL_CONFIG.templates,
          passwordReset: {
            subject: { it: "Nuova password per {{panel_name}}", en: null },
            intro: { it: "Hai {{expiry_minutes}} minuti per completare il reset.", en: null },
            ctaLabel: { it: "Imposta ora", en: null },
            outro: { it: "Scrivici a {{support_email}}.", en: null },
          },
        },
      },
      logoSrc: `cid:${BRANDING_EMAIL_CID}`,
    };

    const itMail = renderBrandedEmail(branding, {
      kind: "password_reset",
      locale: "it",
      link: "https://panel.rossi.test/reset-password#tok1",
    });
    expect(itMail.fromName).toBe("Team Rossi");
    expect(itMail.replyTo).toBe("reply@rossi.test");
    expect(itMail.subject).toBe('[Rossi] Nuova password per Studio "Rossi" & <Co>');
    expect(itMail.html).toContain(`src="cid:${BRANDING_EMAIL_CID}"`);
    expect(itMail.html).toContain("background-color:#0F6E66");
    expect(itMail.html).toContain("Area Clienti Studio &quot;Rossi&quot; &amp; &lt;Co&gt;");
    expect(itMail.html).not.toContain("<Co>");
    expect(itMail.html).toContain("Imposta ora");
    expect(itMail.html).toContain("https://panel.rossi.test/reset-password#tok1");
    expect(itMail.html).toContain("Assistenza: help@rossi.test");
    expect(itMail.text).toContain("Hai 30 minuti per completare il reset.");
    expect(itMail.text).toContain("https://panel.rossi.test/reset-password#tok1");

    // In English, passwordReset overrides are null -> falls back to built-in EN copy (not Italian!)
    const enMail = renderBrandedEmail(branding, {
      kind: "password_reset",
      locale: "en",
      link: "https://panel.rossi.test/reset-password#tok1",
    });
    expect(enMail.subject).toBe('[Rossi] Reset your password — Studio "Rossi" & <Co>');
    expect(enMail.text).toContain("within 30 minutes");
    // Optional headerTitle (IT only) falls back cross-locale to IT, while headerSubtitle uses EN
    expect(enMail.html).toContain("Managed hosting");
    expect(resolveEmailLogoSlot("accent")).toBe("logo_dark");
    expect(resolveEmailLogoSlot("surface")).toBe("logo_light");
    expect(resolveEmailLogoSlot("minimal")).toBe("logo_light");
  });

  it.each([
    ["email_confirmation", "emailConfirmation", "Confirm your sign-in email change"],
    ["email_approval", "emailApproval", "Approve your sign-in email change"],
    ["email_changed", "emailChanged", "Your sign-in email has changed"],
  ] as const)("renders %s with escaped overrides and localized fallback", (kind, key, subject) => {
    const branding = cloneDefaultAdminBranding();
    branding.email.subjectPrefix = "[Test]";
    branding.email.templates[key] = {
      subject: { it: "Indirizzo su {{panel_name}}", en: null },
      intro: { it: "<b>Richiesta</b>", en: null },
      ctaLabel: { it: "Vai al sito", en: null },
      outro: { it: "Saluti", en: null },
    };
    const link = "https://panel.example.test/account#token";
    const custom = renderBrandedEmail(branding, { kind, locale: "it", link });
    expect(custom.subject).toBe("[Test] Indirizzo su Hosting Panel");
    expect(custom.html).toContain("&lt;b&gt;Richiesta&lt;/b&gt;");
    expect(custom.html).toContain("Vai al sito");
    expect(custom.text).toContain("Saluti");
    expect(custom.text.split("\n")).toContain(link);
    const fallback = renderBrandedEmail(branding, { kind, locale: "en", link });
    expect(fallback.subject).toBe(`[Test] ${subject} — Hosting Panel`);
    expect(fallback.text.includes("30 minutes")).toBe(kind !== "email_changed");
    expect(fallback.html).toContain(link);
    expect(fallback.text).not.toContain("Richiesta");
  });

  it("renders branded notifications and respects productName in renderNotification", () => {
    const rendered = renderBrandedEmail(
      {
        name: "Acme Cloud",
        accent: "violet",
        footerText: { it: null, en: null },
        links: EMPTY_BRANDING_LINKS,
        email: { ...DEFAULT_BRANDING_EMAIL_CONFIG, headerStyle: "surface", subjectPrefix: "[Acme]" },
        logoSrc: null,
      },
      {
        kind: "notification",
        locale: "en",
        audience: "customer",
        events: [event],
        omitted: 2,
        test: false,
        link: "https://panel.acme.test/sites",
      },
    );
    expect(rendered.subject).toBe("[Acme]: 1 new alert");
    expect(rendered.html).toContain("Shop &lt;Alpha&gt;");
    expect(rendered.html).toContain("and 2 more");
    expect(rendered.text).toContain("Shop <Alpha>");

    const chat = renderNotification({
      locale: "it",
      audience: "server",
      events: [],
      omitted: 0,
      test: true,
      link: null,
      productName: "Acme Cloud",
    });
    expect(chat.subject).toBe("Acme Cloud: messaggio di prova");
    expect(chat.text).toContain("Acme Cloud");
  });
});

describe("organization branding", () => {
  it("keeps required mail subjects and action labels even for hidden locales", () => {
    const { name, accent, footerText, links, email } = cloneDefaultAdminBranding();
    const branding = { name, accent, footerText, links, email };
    const mail = { kind: "password_reset", locale: "it", link: "https://panel.test/reset-password" } as const;
    const defaults = renderBrandedEmail(branding, mail);
    email.templates.passwordReset.subject.hidden = ["it"];
    email.templates.passwordReset.ctaLabel.hidden = ["it"];
    expect(renderBrandedEmail(branding, mail)).toEqual(defaults);
  });

  it("keeps explicitly hidden locales out of public and approved copy through serialization", () => {
    const global = cloneDefaultAdminBranding();
    global.footerText.en = "Global footer";
    global.email.footerText.en = "Email footer";
    const hidden = applyBrandingOverrides(global, { "footerText.it": null, "email.footerText.it": null });
    const parsed = AdminBrandingDtoSchema.parse(hidden);
    expect(resolveLocalizedText(parsed.footerText, "it", { crossLocaleFallback: true })).toBe("");
    expect(resolveLocalizedText(parsed.footerText, "en", { crossLocaleFallback: true })).toBe("Global footer");
    const inherited = applyBrandingOverrides(parsed, { "footerText.it": null }, ["footerText.it"]);
    expect(resolveLocalizedText(inherited.footerText, "it", { crossLocaleFallback: true })).toBe("Global footer");
    const { name, accent, footerText, links, email } = parsed;
    const message = renderBrandedEmail(PanelMailBrandingSchema.parse({ name, accent, footerText, links, email }),
      { kind: "password_reset", locale: "it", link: "https://panel.test/reset-password" });
    expect(message.text).not.toContain("footer");
    expect(message.html).not.toContain("Email footer");
  });

  it("distinguishes cleared fields from inherited values and restricts writes to known leaves", () => {
    const patch = { revision: 1, fields: { "links.websiteUrl": null, "email.templates.passwordReset.subject.it": "Ciao" }, inherit: ["assets.logoLight"] };
    expect(CustomerBrandingPatchSchema.parse(patch)).toEqual(patch);
    const resolved = applyBrandingOverrides(DEFAULT_ADMIN_BRANDING, patch.fields);
    expect(resolved.email.templates.passwordReset.subject.it).toBe("Ciao");
    expect(DEFAULT_ADMIN_BRANDING.email.templates.passwordReset.subject.it).toBeNull();
    for (const path of ["assets.logoLight", "email.templates", "constructor.prototype.bad", "__proto__.foo", "access"]) {
      expect(CustomerBrandingPatchSchema.safeParse({ revision: 1, fields: { [path]: "x" } }).success).toBe(false);
    }
    const sha256 = "a".repeat(64);
    expect(brandingAssetUrl({ organizationId: "org_1", slot: "logo_light", sha256, mimeType: "image/png", byteSize: 1, width: 1, height: 1, updatedAt: new Date().toISOString() }))
      .toBe(`/api/branding/assets/logo_light?v=${sha256}&org=org_1`);
  });
});
