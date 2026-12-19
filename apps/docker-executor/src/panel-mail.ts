import {
  BRANDING_EMAIL_CID,
  renderBrandedEmail,
  renderNotification,
  type MailTestRequest,
  type PanelMailBranding,
  type PanelMailRequest,
  type PanelMailResult,
} from "@hosting-panel/contracts";
import { submitLocalMail, type InlineMailAttachment } from "./smtp-submit.js";

/** Fixed texts of the panel's own mails when no branding snapshot is supplied. */
export const PANEL_MAIL_TEXTS = {
  password_reset: {
    it: {
      subject: "Reimposta la password del pannello",
      body: (link: string) =>
        `Ciao,\n\nqualcuno ha chiesto di reimpostare la password del tuo account sul pannello di hosting.\nPer scegliere una nuova password apri questo link entro 30 minuti:\n\n${link}\n\nIl link si può usare una sola volta.\nSe non hai chiesto tu di reimpostare la password, ignora questa email: la tua password non cambia.\n`,
    },
    en: {
      subject: "Reset your panel password",
      body: (link: string) =>
        `Hello,\n\nsomeone asked to reset the password of your account on the hosting panel.\nTo choose a new password, open this link within 30 minutes:\n\n${link}\n\nThe link works only once.\nIf you did not ask for this, ignore this email: your password stays the same.\n`,
    },
  },
} as const;

export interface ComposedPanelMail {
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly fromName?: string;
  readonly replyTo?: string | null;
  readonly inlineAttachment?: InlineMailAttachment | null;
}

const MIME_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/jpeg": "jpg",
};

function buildInlineLogoAttachment(branding: PanelMailBranding): InlineMailAttachment | null {
  if (!branding.email.showLogo || !branding.inlineLogo) return null;
  const ext = MIME_EXT[branding.inlineLogo.mimeType] ?? "png";
  return {
    contentId: BRANDING_EMAIL_CID,
    mimeType: branding.inlineLogo.mimeType,
    dataBase64: branding.inlineLogo.dataBase64,
    filename: `logo.${ext}`,
  };
}

/**
 * Composes the subject, plain-text body, and (when branding is provided) HTML body + CID logo for a panel mail.
 * Preserves the legacy plain-text output when `req.branding` is absent.
 */
export function composePanelMail(req: PanelMailRequest): ComposedPanelMail {
  if (req.branding) {
    const inlineAttachment = buildInlineLogoAttachment(req.branding);
    const context = {
      name: req.branding.name,
      accent: req.branding.accent,
      footerText: req.branding.footerText,
      links: req.branding.links,
      email: req.branding.email,
      logoSrc: inlineAttachment ? `cid:${BRANDING_EMAIL_CID}` : null,
    };
    const rendered =
      req.kind === "notification"
        ? renderBrandedEmail(context, {
            kind: "notification",
            locale: req.locale,
            audience: req.audience,
            events: req.events,
            omitted: req.omitted,
            test: req.test,
            link: req.link,
          })
        : renderBrandedEmail(context, {
            kind: "password_reset",
            locale: req.locale,
            link: req.link,
          });
    return {
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      fromName: rendered.fromName,
      replyTo: rendered.replyTo,
      inlineAttachment,
    };
  }

  if (req.kind === "notification") {
    const { subject, text } = renderNotification(req);
    return { subject, text: `${text}\n` };
  }
  const texts = PANEL_MAIL_TEXTS[req.kind][req.locale];
  return { subject: texts.subject, text: texts.body(req.link) };
}

/** Composes a relay or branding test email (HTML + text when branding is provided, bilingual plain text otherwise). */
export function composeTestMail(req: MailTestRequest): ComposedPanelMail {
  if (!req.branding) {
    return {
      subject: "Email di prova dal pannello / Test email from the hosting panel",
      text:
        "Questa è un'email di prova inviata dal pannello di hosting.\n" +
        "This is a test email sent by the hosting panel.\n",
    };
  }
  const locale = req.locale ?? "it";
  const kind = req.kind ?? "test";
  const inlineAttachment = buildInlineLogoAttachment(req.branding);
  const context = {
    name: req.branding.name,
    accent: req.branding.accent,
    footerText: req.branding.footerText,
    links: req.branding.links,
    email: req.branding.email,
    logoSrc: inlineAttachment ? `cid:${BRANDING_EMAIL_CID}` : null,
  };
  const baseUrl = req.panelUrl ? req.panelUrl.replace(/\/+$/, "") : null;
  const rendered =
    kind === "password_reset"
      ? renderBrandedEmail(context, {
          kind: "password_reset",
          locale,
          link: `${baseUrl ?? "https://panel.example.test"}/reset-password#test-preview`,
        })
      : kind === "notification"
        ? renderBrandedEmail(context, {
            kind: "notification",
            locale,
            audience: "server",
            events: [],
            omitted: 0,
            test: true,
            link: baseUrl ? `${baseUrl}/admin/health` : null,
          })
        : renderBrandedEmail(context, {
            kind: "test",
            locale,
            link: baseUrl,
          });

  return {
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    fromName: rendered.fromName,
    replyTo: rendered.replyTo,
    inlineAttachment,
  };
}

/** Submits one panel mail to the relay; never throws. */
export async function deliverPanelMail(
  host: string | null,
  port: number,
  heloName: string,
  req: PanelMailRequest,
): Promise<PanelMailResult> {
  if (host === null) return { outcome: "failed" };
  try {
    const composed = composePanelMail(req);
    await submitLocalMail({
      host,
      port,
      heloName,
      from: req.from,
      fromName: composed.fromName,
      replyTo: composed.replyTo,
      to: req.to,
      subject: composed.subject,
      text: composed.text,
      html: composed.html,
      inlineAttachment: composed.inlineAttachment,
      timeoutMs: 5_000,
    });
    return { outcome: "queued" };
  } catch (err) {
    // The error message can quote the relay's reply; only the code is logged, never the address or the link.
    const code = (err as { code?: unknown } | null)?.code ?? "INTERNAL_ERROR";
    console.warn(JSON.stringify({ component: "hp-docker-executor", event: "panel_mail_failed", kind: req.kind, code }));
    return { outcome: "failed" };
  }
}
