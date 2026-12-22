import {
  BRANDING_EMAIL_CID,
  DEFAULT_ADMIN_BRANDING,
  accountEmailPreviewLink,
  renderBrandedEmail,
  renderNotification,
  type BrandedEmailPayload,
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

function composeBrandedMail(branding: PanelMailBranding, payload: BrandedEmailPayload): ComposedPanelMail {
  const inlineAttachment = buildInlineLogoAttachment(branding);
  const logoSrc = inlineAttachment ? `cid:${BRANDING_EMAIL_CID}` : null;
  return { ...renderBrandedEmail({ ...branding, logoSrc }, payload), inlineAttachment };
}

/** Keep the original text-only formats for legacy requests without branding. */
export function composePanelMail(req: PanelMailRequest): ComposedPanelMail {
  if (!req.branding && req.kind === "notification") {
    const { subject, text } = renderNotification(req);
    return { subject, text: `${text}\n` };
  }
  if (!req.branding && req.kind === "password_reset") {
    const texts = PANEL_MAIL_TEXTS[req.kind][req.locale];
    return { subject: texts.subject, text: texts.body(req.link) };
  }
  return composeBrandedMail(req.branding ?? DEFAULT_ADMIN_BRANDING, req);
}

/** Composes a relay test or a preview of a saved template. */
export function composeTestMail(req: MailTestRequest): ComposedPanelMail {
  const kind = req.kind ?? "test";
  if (!req.branding && (kind === "test" || kind === "notification" || kind === "password_reset")) {
    return {
      subject: "Email di prova dal pannello / Test email from the hosting panel",
      text:
        "Questa è un'email di prova inviata dal pannello di hosting.\n" +
        "This is a test email sent by the hosting panel.\n",
    };
  }
  const branding = req.branding ?? DEFAULT_ADMIN_BRANDING;
  const locale = req.locale ?? "it";
  const baseUrl = req.panelUrl?.replace(/\/+$/, "");
  if (kind === "notification") {
    return composeBrandedMail(branding, {
      kind,
      locale,
      audience: req.audience ?? "server",
      events: [],
      omitted: 0,
      test: true,
      link: baseUrl ? `${baseUrl}${req.audience === "customer" ? "/sites" : "/admin/health"}` : null,
    });
  }
  if (kind === "test") return composeBrandedMail(branding, { kind, locale, link: baseUrl });
  return composeBrandedMail(branding, { kind, locale, link: accountEmailPreviewLink(kind, baseUrl) });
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
