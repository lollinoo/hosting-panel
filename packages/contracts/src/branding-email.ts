import type { AccountNoticeMailRequest } from "./ipc-schemas.js";
import type { NotificationAudience, NotificationEvent } from "./notifications.js";
import { notificationLine, renderNotification, type NotificationLocale } from "./notification-texts.js";
import {
  BRANDING_TEMPLATE_KEYS,
  resolveLocalizedText,
  type BrandingAccent,
  type BrandingEmailConfig,
  type BrandingEmailHeaderStyle,
  type BrandingEmailKind,
  type BrandingLinks,
  type BrandingLocale,
  type LocalizedBrandingText,
} from "./branding.js";

/**
 * Light-theme accent colours matching `apps/web/src/theme/tokens.ts` (pinned by `apps/web/test/theme-tokens.test.ts`).
 * Used inside standalone HTML emails, which cannot load the panel's CSS stylesheet.
 */
export const BRANDING_EMAIL_ACCENTS: Readonly<
  Record<BrandingAccent, { readonly accent: string; readonly onAccent: string; readonly accentSoft: string }>
> = {
  blue: { accent: "#1F4FD8", onAccent: "#FFFFFF", accentSoft: "#E9EEFB" },
  teal: { accent: "#0F6E66", onAccent: "#FFFFFF", accentSoft: "#E7F1F0" },
  violet: { accent: "#5B3CC4", onAccent: "#FFFFFF", accentSoft: "#EFECF9" },
  rose: { accent: "#A3245A", onAccent: "#FFFFFF", accentSoft: "#F6E9EF" },
};

export const BRANDING_EMAIL_CID = "brand-logo@panel";
export const PASSWORD_RESET_EXPIRY_MINUTES = 30;
export const EMAIL_CHANGE_EXPIRY_MINUTES = 30;

interface AccountEmailCopy {
  readonly subject: string;
  readonly intro: string;
  readonly ctaLabel: string;
  readonly outro: string;
}

interface DefaultEmailCopy {
  readonly passwordReset: AccountEmailCopy;
  readonly emailConfirmation: AccountEmailCopy;
  readonly emailApproval: AccountEmailCopy;
  readonly emailChanged: AccountEmailCopy;
  readonly review: AccountEmailCopy;
  readonly account: AccountEmailCopy;
  readonly organization: AccountEmailCopy;
  readonly fallbackLinkPrefix: string;
  readonly notification: {
    readonly intro: string;
    readonly ctaLabel: string;
    readonly outro: string;
    readonly openedHeading: string;
    readonly closedHeading: string;
    readonly omittedLine: string;
    readonly testBody: string;
  };
  readonly test: AccountEmailCopy;
  readonly links: {
    readonly website: string;
    readonly support: string;
    readonly supportEmail: string;
    readonly privacy: string;
    readonly terms: string;
  };
}

export const DEFAULT_EMAIL_COPY: Readonly<Record<BrandingLocale, DefaultEmailCopy>> = {
  it: {
    passwordReset: {
      subject: "Reimposta la password — {{panel_name}}",
      intro:
        "Ciao,\n\nqualcuno ha chiesto di reimpostare la password del tuo account su {{panel_name}}. Per scegliere una nuova password usa il pulsante qui sotto entro {{expiry_minutes}} minuti.",
      ctaLabel: "Reimposta password",
      outro:
        "Il link si può usare una sola volta.\nSe non hai chiesto tu di reimpostare la password, ignora questa email: la tua password non cambia.",
    },
    emailConfirmation: {
      subject: "Conferma il cambio di indirizzo email — {{panel_name}}",
      intro: "Hai chiesto di cambiare l'indirizzo email di accesso a {{panel_name}}? Conferma la richiesta da questa casella entro {{expiry_minutes}} minuti.",
      ctaLabel: "Conferma la richiesta",
      outro: "Il link si può usare una sola volta. Se non riconosci la richiesta, ignora questa email e contatta l'assistenza.",
    },
    emailApproval: {
      subject: "Approva il cambio di indirizzo email — {{panel_name}}",
      intro: "Un altro amministratore ha chiesto di cambiare il tuo indirizzo email di accesso a {{panel_name}}. Hai {{expiry_minutes}} minuti per controllare la richiesta dal tuo account e approvarla con il codice di autenticazione.",
      ctaLabel: "Controlla la richiesta",
      outro: "Se non riconosci la richiesta, annullala dal tuo account e contatta l'assistenza.",
    },
    emailChanged: {
      subject: "Indirizzo email di accesso modificato — {{panel_name}}",
      intro: "L'indirizzo email di accesso al tuo account su {{panel_name}} è cambiato. Per accedere, usa il nuovo indirizzo.",
      ctaLabel: "Accedi al pannello",
      outro: "Se non riconosci questa modifica, contatta subito l'assistenza.",
    },
    review: {
      subject: "Nuova richiesta di modifica — {{panel_name}}",
      intro: "Un cliente ha richiesto una modifica dei dati. Accedi al pannello per esaminare la richiesta.",
      ctaLabel: "Esamina le richieste",
      outro: "",
    },
    account: {
      subject: "Aggiornamento del tuo account — {{panel_name}}",
      intro: "C'è un aggiornamento sui dati del tuo account o sulle tue richieste. Accedi al pannello per vedere i dettagli.",
      ctaLabel: "Apri il mio account",
      outro: "Se non riconosci questa attività, contatta subito l'assistenza.",
    },
    organization: {
      subject: "Nome dell'organizzazione modificato — {{panel_name}}",
      intro: "Il nome di un'organizzazione di cui sei titolare è cambiato. Accedi al pannello per controllarlo.",
      ctaLabel: "Apri il mio account",
      outro: "Se non riconosci questa modifica, contatta subito l'assistenza.",
    },
    fallbackLinkPrefix: "Se il pulsante non funziona, copia e incolla questo link nel browser:",
    notification: {
      intro: "",
      ctaLabel: "Apri il pannello",
      outro: "",
      openedHeading: "Nuovi avvisi",
      closedHeading: "Non più aperti",
      omittedLine: "… e altri {n}: sono tutti nel pannello.",
      testBody: "Questo è un messaggio di prova inviato da {{panel_name}}. Se lo leggi, le notifiche su questo canale funzionano.",
    },
    test: {
      subject: "Email di prova — {{panel_name}}",
      intro:
        "Questa è un'email di prova inviata da {{panel_name}} per verificare il recapito della posta in uscita e la configurazione del marchio.",
      ctaLabel: "Apri il pannello",
      outro: "Se ricevi correttamente questo messaggio, il relay SMTP e il template email funzionano come previsto.",
    },
    links: {
      website: "Sito web",
      support: "Supporto",
      supportEmail: "Scrivici",
      privacy: "Privacy",
      terms: "Termini",
    },
  },
  en: {
    passwordReset: {
      subject: "Reset your password — {{panel_name}}",
      intro:
        "Hello,\n\nsomeone asked to reset the password of your account on {{panel_name}}. Use the button below within {{expiry_minutes}} minutes to choose a new password.",
      ctaLabel: "Reset password",
      outro:
        "The link works only once.\nIf you did not ask for this, ignore this email: your password stays the same.",
    },
    emailConfirmation: {
      subject: "Confirm your sign-in email change — {{panel_name}}",
      intro: "Did you request a change to your sign-in email on {{panel_name}}? Confirm the request from this inbox within {{expiry_minutes}} minutes.",
      ctaLabel: "Confirm request",
      outro: "This link works only once. If you don’t recognize the request, ignore this email and contact support.",
    },
    emailApproval: {
      subject: "Approve your sign-in email change — {{panel_name}}",
      intro: "Another administrator requested a change to your sign-in email on {{panel_name}}. You have {{expiry_minutes}} minutes to review the request in your account and approve it with your authenticator code.",
      ctaLabel: "Review request",
      outro: "If you don’t recognize the request, cancel it in your account and contact support.",
    },
    emailChanged: {
      subject: "Your sign-in email has changed — {{panel_name}}",
      intro: "The sign-in email for your {{panel_name}} account has changed. Use the new address to sign in.",
      ctaLabel: "Sign in",
      outro: "If you don’t recognize this change, contact support immediately.",
    },
    review: {
      subject: "New change request — {{panel_name}}",
      intro: "A customer has requested a change to their details. Sign in to review the request.",
      ctaLabel: "Review requests",
      outro: "",
    },
    account: {
      subject: "Account update — {{panel_name}}",
      intro: "There’s an update to your account details or one of your requests. Sign in to see the details.",
      ctaLabel: "Open my account",
      outro: "If you don’t recognize this activity, contact support immediately.",
    },
    organization: {
      subject: "Organization name changed — {{panel_name}}",
      intro: "An organization you own has a new name. Sign in to check it.",
      ctaLabel: "Open my account",
      outro: "If you don’t recognize this change, contact support immediately.",
    },
    fallbackLinkPrefix: "If the button does not work, copy and paste this link into your browser:",
    notification: {
      intro: "",
      ctaLabel: "Open the panel",
      outro: "",
      openedHeading: "New alerts",
      closedHeading: "No longer open",
      omittedLine: "… and {n} more: they are all in the panel.",
      testBody: "This is a test message from {{panel_name}}. If you can read it, notifications on this channel work.",
    },
    test: {
      subject: "Test email — {{panel_name}}",
      intro:
        "This is a test email sent from {{panel_name}} to verify outgoing mail delivery and your branding template.",
      ctaLabel: "Open the panel",
      outro: "If you can read this message, the SMTP relay and email template are working as expected.",
    },
    links: {
      website: "Website",
      support: "Support",
      supportEmail: "Contact support",
      privacy: "Privacy",
      terms: "Terms",
    },
  },
};

export interface EmailBrandingRenderContext {
  readonly name: string;
  readonly accent: BrandingAccent;
  readonly footerText: LocalizedBrandingText;
  readonly links: BrandingLinks;
  readonly email: BrandingEmailConfig;
  /** `cid:brand-logo@panel` when sending via SMTP, a preview URL in the web UI, or `null` when hidden/absent. */
  readonly logoSrc?: string | null;
}

type AccountEmailKind = Exclude<BrandingEmailKind, "notification" | "test">;

/** Preview links never contain a usable confirmation token. */
export function accountEmailPreviewLink(kind: AccountEmailKind, baseUrl = "https://panel.example.test"): string {
  const paths = {
    password_reset: "/reset-password#test-preview",
    email_confirmation: "/confirm-email#test-preview",
    email_approval: "/account",
    email_changed: "/login",
  };
  return baseUrl + paths[kind];
}

export type BrandedEmailPayload =
  | { readonly kind: AccountEmailKind; readonly locale: BrandingLocale; readonly link: string }
  | Pick<AccountNoticeMailRequest, "kind" | "notice" | "locale" | "link">
  | {
      readonly kind: "notification";
      readonly locale: NotificationLocale;
      readonly audience: NotificationAudience;
      readonly events: readonly NotificationEvent[];
      readonly omitted: number;
      readonly test: boolean;
      readonly link: string | null;
    }
  | { readonly kind: "test"; readonly locale: BrandingLocale; readonly link?: string | null };

export interface RenderedBrandedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly fromName: string;
  readonly replyTo: string | null;
}

/** Which stored logo variant fits best on the chosen email header background. */
export function resolveEmailLogoSlot(headerStyle: BrandingEmailHeaderStyle): "logo_dark" | "logo_light" {
  return headerStyle === "accent" ? "logo_dark" : "logo_light";
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Replaces known `{{placeholder}}` tokens with plain values from the branding configuration. */
export function renderBrandingPlaceholders(
  template: string,
  values: Readonly<Record<string, string | null | undefined>>,
): string {
  return template.replace(/\{\{([^{}]*)\}\}/g, (whole, rawKey: string) => {
    const key = rawKey.trim();
    if (!Object.hasOwn(values, key)) return whole;
    return values[key] ?? "";
  });
}

function paragraphHtml(text: string, color = "#15181D"): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paragraphs
    .map(
      (p) =>
        `<p style="margin:0 0 14px 0;font-size:14px;line-height:1.55;color:${color};">${escapeHtml(p).replace(/\n/g, "<br />")}</p>`,
    )
    .join("");
}

function ctaButtonHtml(label: string, href: string, palette: { accent: string; onAccent: string }): string {
  return [
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0;">`,
    `<tr><td style="border-radius:6px;background-color:${palette.accent};">`,
    `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:600;line-height:1.2;color:${palette.onAccent};text-decoration:none;border-radius:6px;">${escapeHtml(label)}</a>`,
    `</td></tr></table>`,
  ].join("");
}

function renderHeaderHtml(opts: {
  style: BrandingEmailHeaderStyle;
  palette: { accent: string; onAccent: string; accentSoft: string };
  logoSrc: string | null;
  logoAlt: string;
  title: string;
  subtitle: string | null;
}): string {
  const logoImg = opts.logoSrc
    ? `<img src="${escapeHtml(opts.logoSrc)}" alt="${escapeHtml(opts.logoAlt)}" style="display:block;max-height:36px;max-width:180px;width:auto;height:auto;border:0;margin:0 0 ${opts.title || opts.subtitle ? "10px" : "0"} 0;" />`
    : "";

  if (opts.style === "accent") {
    return [
      `<tr><td style="background-color:${opts.palette.accent};padding:24px 28px;border-radius:8px 8px 0 0;">`,
      logoImg,
      `<div style="font-size:18px;font-weight:600;line-height:1.3;color:${opts.palette.onAccent};">${escapeHtml(opts.title)}</div>`,
      opts.subtitle
        ? `<div style="margin-top:4px;font-size:13px;line-height:1.4;color:${opts.palette.onAccent};opacity:0.9;">${escapeHtml(opts.subtitle)}</div>`
        : "",
      `</td></tr>`,
    ].join("");
  }

  if (opts.style === "surface") {
    return [
      `<tr><td style="background-color:#FFFFFF;padding:24px 28px 18px 28px;border-bottom:1px solid #E2E5EA;border-radius:8px 8px 0 0;">`,
      logoImg,
      `<div style="font-size:18px;font-weight:600;line-height:1.3;color:#15181D;">${escapeHtml(opts.title)}</div>`,
      opts.subtitle
        ? `<div style="margin-top:4px;font-size:13px;line-height:1.4;color:#4F5866;">${escapeHtml(opts.subtitle)}</div>`
        : "",
      `</td></tr>`,
    ].join("");
  }

  // minimal
  return [
    `<tr><td style="background-color:#FFFFFF;padding:22px 28px 8px 28px;border-radius:8px 8px 0 0;">`,
    logoImg,
    `<div style="font-size:15px;font-weight:600;line-height:1.3;color:#15181D;">${escapeHtml(opts.title)}</div>`,
    opts.subtitle
      ? `<div style="margin-top:2px;font-size:12px;line-height:1.4;color:#4F5866;">${escapeHtml(opts.subtitle)}</div>`
      : "",
    `</td></tr>`,
  ].join("");
}

function buildFooterLinks(
  links: BrandingLinks,
  locale: BrandingLocale,
): Array<{ label: string; href: string; textDisplay: string }> {
  const labels = DEFAULT_EMAIL_COPY[locale].links;
  const out: Array<{ label: string; href: string; textDisplay: string }> = [];
  if (links.websiteUrl) out.push({ label: labels.website, href: links.websiteUrl, textDisplay: `${labels.website}: ${links.websiteUrl}` });
  if (links.supportUrl) out.push({ label: labels.support, href: links.supportUrl, textDisplay: `${labels.support}: ${links.supportUrl}` });
  if (links.supportEmail) {
    out.push({
      label: labels.supportEmail,
      href: `mailto:${links.supportEmail}`,
      textDisplay: `${labels.supportEmail}: ${links.supportEmail}`,
    });
  }
  if (links.privacyUrl) out.push({ label: labels.privacy, href: links.privacyUrl, textDisplay: `${labels.privacy}: ${links.privacyUrl}` });
  if (links.termsUrl) out.push({ label: labels.terms, href: links.termsUrl, textDisplay: `${labels.terms}: ${links.termsUrl}` });
  return out;
}

function applySubjectPrefix(subject: string, prefix: string | null): string {
  if (!prefix) return subject;
  return `${prefix} ${subject}`;
}

/**
 * Renders any panel email into matched HTML + plain-text
 * bodies plus envelope metadata (`subject`, `fromName`, `replyTo`). Shared between the executor SMTP
 * pipeline and the admin Branding live preview so previews match sent messages 1:1.
 */
export function renderBrandedEmail(branding: EmailBrandingRenderContext, payload: BrandedEmailPayload): RenderedBrandedEmail {
  const locale = payload.locale;
  const copy = DEFAULT_EMAIL_COPY[locale];
  const palette = BRANDING_EMAIL_ACCENTS[branding.accent];
  const placeholders: Record<string, string | null> = {
    panel_name: branding.name,
    support_email: branding.links.supportEmail,
    support_url: branding.links.supportUrl,
    website_url: branding.links.websiteUrl,
    expiry_minutes: String(payload.kind === "password_reset" ? PASSWORD_RESET_EXPIRY_MINUTES : EMAIL_CHANGE_EXPIRY_MINUTES),
  };
  const fill = (raw: string) => renderBrandingPlaceholders(raw, placeholders);

  const fromName = branding.email.fromName ?? branding.name;
  const replyTo = branding.email.replyTo ?? null;
  const prefix = branding.email.subjectPrefix ?? null;

  const resolvedHeaderTitle =
    resolveLocalizedText(branding.email.headerTitle, locale, { crossLocaleFallback: true }) ?? branding.name;
  const headerTitle = fill(resolvedHeaderTitle);
  const rawSubtitle = resolveLocalizedText(branding.email.headerSubtitle, locale, { crossLocaleFallback: true });
  const headerSubtitle = rawSubtitle ? fill(rawSubtitle) : null;

  const rawFooter =
    resolveLocalizedText(branding.email.footerText, locale, { crossLocaleFallback: true }) ??
    resolveLocalizedText(branding.footerText, locale, { crossLocaleFallback: true });
  const footerText = rawFooter ? fill(rawFooter) : null;
  const footerLinks = buildFooterLinks(branding.links, locale);
  const logoSrc = branding.email.showLogo ? (branding.logoSrc ?? null) : null;

  let subject: string;
  let bodyHtml: string;
  const textParts: string[] = [];

  if (headerSubtitle) {
    textParts.push(`${headerTitle} — ${headerSubtitle}`);
  } else if (headerTitle !== branding.name) {
    textParts.push(headerTitle);
  }

  if (payload.kind !== "notification" && payload.kind !== "test" && payload.kind !== "account_notice") {
    const key = BRANDING_TEMPLATE_KEYS[payload.kind];
    const tpl = branding.email.templates[key];
    const rawSubject = resolveLocalizedText(tpl.subject, locale) || copy[key].subject;
    subject = applySubjectPrefix(fill(rawSubject), prefix);
    const intro = fill(resolveLocalizedText(tpl.intro, locale) ?? copy[key].intro);
    const ctaLabel = fill(resolveLocalizedText(tpl.ctaLabel, locale) || copy[key].ctaLabel);
    const outro = fill(resolveLocalizedText(tpl.outro, locale) ?? copy[key].outro);

    bodyHtml = [
      paragraphHtml(intro),
      ctaButtonHtml(ctaLabel, payload.link, palette),
      `<p style="margin:0 0 6px 0;font-size:12px;line-height:1.45;color:#4F5866;">${escapeHtml(copy.fallbackLinkPrefix)}</p>`,
      `<p style="margin:0 0 18px 0;font-size:12px;line-height:1.45;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#15181D;"><a href="${escapeHtml(payload.link)}" style="color:${palette.accent};text-decoration:underline;">${escapeHtml(payload.link)}</a></p>`,
      paragraphHtml(outro, "#4F5866"),
    ].join("");

    textParts.push(intro, payload.link, outro);
  } else if (payload.kind === "notification") {
    const tpl = branding.email.templates.notification;
    const notif = renderNotification({
      locale: payload.locale,
      audience: payload.audience,
      events: payload.events,
      omitted: payload.omitted,
      test: payload.test,
      link: payload.link,
      productName: prefix ?? branding.name,
    });
    subject = notif.subject;

    const customIntro = resolveLocalizedText(tpl.intro, locale);
    const intro = customIntro ? fill(customIntro) : "";
    const ctaLabel = fill(resolveLocalizedText(tpl.ctaLabel, locale) || copy.notification.ctaLabel);
    const customOutro = resolveLocalizedText(tpl.outro, locale);
    const outro = customOutro ? fill(customOutro) : "";

    const htmlChunks: string[] = [];
    if (intro) {
      htmlChunks.push(paragraphHtml(intro));
      textParts.push(intro);
    }

    if (payload.test) {
      const testBody = fill(copy.notification.testBody);
      htmlChunks.push(paragraphHtml(testBody));
      textParts.push(testBody);
    } else {
      const opened = payload.events.filter((e) => e.state === "opened");
      const closed = payload.events.filter((e) => e.state === "closed");
      for (const [heading, list, dotColor] of [
        [copy.notification.openedHeading, opened, "#B42326"],
        [copy.notification.closedHeading, closed, "#126B3E"],
      ] as const) {
        if (list.length === 0) continue;
        const itemsHtml = list
          .map((ev) => {
            const line = notificationLine(payload.locale, payload.audience, ev);
            return `<li style="margin:0 0 6px 0;font-size:14px;line-height:1.45;color:#15181D;">${escapeHtml(line)}</li>`;
          })
          .join("");
        htmlChunks.push(
          `<div style="margin:0 0 16px 0;padding:12px 14px;border:1px solid #E2E5EA;border-left:3px solid ${dotColor};border-radius:6px;background-color:#F8F9FB;">` +
            `<div style="margin:0 0 8px 0;font-size:13px;font-weight:600;color:#15181D;">${escapeHtml(heading)}</div>` +
            `<ul style="margin:0;padding-left:18px;">${itemsHtml}</ul>` +
            `</div>`,
        );
        textParts.push(`${heading}:\n${list.map((ev) => `- ${notificationLine(payload.locale, payload.audience, ev)}`).join("\n")}`);
      }
      if (payload.omitted > 0) {
        const omittedMsg = copy.notification.omittedLine.replace("{n}", String(payload.omitted));
        htmlChunks.push(paragraphHtml(omittedMsg, "#4F5866"));
        textParts.push(omittedMsg);
      }
    }

    if (payload.link) {
      htmlChunks.push(ctaButtonHtml(ctaLabel, payload.link, palette));
      textParts.push(`${ctaLabel}: ${payload.link}`);
    }
    if (outro) {
      htmlChunks.push(paragraphHtml(outro, "#4F5866"));
      textParts.push(outro);
    }
    bodyHtml = htmlChunks.join("");
  } else {
    const fixed = payload.kind === "account_notice" ? copy[payload.notice] : copy.test;
    subject = applySubjectPrefix(fill(fixed.subject), prefix);
    const intro = fill(fixed.intro);
    const ctaLabel = fill(fixed.ctaLabel);
    const outro = fill(fixed.outro);
    const htmlChunks = [paragraphHtml(intro)];
    textParts.push(intro);
    if (payload.link) {
      htmlChunks.push(ctaButtonHtml(ctaLabel, payload.link, palette));
      textParts.push(`${ctaLabel}: ${payload.link}`);
    }
    htmlChunks.push(paragraphHtml(outro, "#4F5866"));
    textParts.push(outro);
    bodyHtml = htmlChunks.join("");
  }

  const footerHtmlParts: string[] = [];
  if (footerText) {
    footerHtmlParts.push(
      `<p style="margin:0 0 ${footerLinks.length > 0 ? "8px" : "0"} 0;font-size:12px;line-height:1.5;color:#4F5866;">${escapeHtml(footerText).replace(/\n/g, "<br />")}</p>`,
    );
    textParts.push(`--\n${footerText}`);
  }
  if (footerLinks.length > 0) {
    const linksMarkup = footerLinks
      .map(
        (l) =>
          `<a href="${escapeHtml(l.href)}" target="_blank" rel="noopener noreferrer" style="color:${palette.accent};text-decoration:underline;">${escapeHtml(l.label)}</a>`,
      )
      .join(` &middot; `);
    footerHtmlParts.push(`<p style="margin:0;font-size:12px;line-height:1.5;color:#4F5866;">${linksMarkup}</p>`);
    textParts.push(footerLinks.map((l) => l.textDisplay).join("\n"));
  }

  const footerRow =
    footerHtmlParts.length > 0
      ? `<tr><td style="padding:16px 28px 22px 28px;border-top:1px solid #EEF0F3;background-color:#F8F9FB;border-radius:0 0 8px 8px;">${footerHtmlParts.join("")}</td></tr>`
      : "";

  const html = [
    `<!DOCTYPE html>`,
    `<html lang="${locale}">`,
    `<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(subject)}</title></head>`,
    `<body style="margin:0;padding:0;background-color:#F5F6F8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#15181D;">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F5F6F8;padding:24px 12px;">`,
    `<tr><td align="center">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#FFFFFF;border:1px solid #E2E5EA;border-radius:8px;border-collapse:separate;">`,
    renderHeaderHtml({
      style: branding.email.headerStyle,
      palette,
      logoSrc,
      logoAlt: branding.name,
      title: headerTitle,
      subtitle: headerSubtitle,
    }),
    `<tr><td style="padding:24px 28px;">${bodyHtml}</td></tr>`,
    footerRow,
    `</table>`,
    `</td></tr></table>`,
    `</body></html>`,
  ].join("");

  return {
    subject,
    text: `${textParts.filter(Boolean).join("\n\n")}\n`,
    html,
    fromName,
    replyTo,
  };
}
