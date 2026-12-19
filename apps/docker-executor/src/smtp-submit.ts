import { randomBytes } from "node:crypto";
import net from "node:net";
import { ExecutorCodedError } from "./traefik-config.js";

export interface InlineMailAttachment {
  readonly contentId: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly filename: string;
}

export interface SubmitLocalMailOptions {
  readonly host: string;
  readonly port: number;
  readonly heloName: string;
  readonly from: string;
  readonly fromName?: string | null;
  readonly replyTo?: string | null;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string | null;
  readonly inlineAttachment?: InlineMailAttachment | null;
  readonly timeoutMs: number;
}

const unavailable = (why: string) => new ExecutorCodedError(why, "MAIL_RELAY_UNAVAILABLE");

/**
 * The Subject header value: as it is when printable ASCII, otherwise RFC 2047 encoded words, one per folded
 * line, never cutting a character in half.
 */
export function encodeMailSubject(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  const words: string[] = [];
  let chunk = "";
  for (const char of subject) {
    // 39 bytes are 52 base64 characters, 64 with the marks around them: after "Subject: " the line stays
    // under the 76 characters a header line holding an encoded word may have.
    if (Buffer.byteLength(chunk + char, "utf8") > 39) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk !== "") words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** Formats a display-name + address `From:` header safely with RFC 5322 quoting or RFC 2047 encoding. */
export function formatMailFromHeader(address: string, displayName?: string | null): string {
  const name = displayName?.trim() ?? "";
  if (!name) return address;
  if (/^[\x20-\x7e]+$/.test(name)) {
    const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${address}>`;
  }
  return `${encodeMailSubject(name)} <${address}>`;
}

function wrapBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function dotStuff(raw: string): string {
  return raw
    .replace(/\r?\n/g, "\r\n")
    .split("\r\n")
    .map((l) => (l.startsWith(".") ? `.${l}` : l))
    .join("\r\n");
}

function buildMimePayload(opts: Pick<SubmitLocalMailOptions, "text" | "html" | "inlineAttachment">): {
  readonly contentTypeHeader: string;
  readonly transferEncodingHeader?: string;
  readonly body: string;
} {
  if (!opts.html) {
    return {
      contentTypeHeader: "Content-Type: text/plain; charset=UTF-8",
      transferEncodingHeader: "Content-Transfer-Encoding: 8bit",
      body: dotStuff(opts.text),
    };
  }

  const altBoundary = `hp-alt-${randomBytes(12).toString("hex")}`;
  const textPart = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    opts.text.replace(/\r?\n/g, "\r\n"),
  ].join("\r\n");
  const htmlPart = [
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(opts.html, "utf8").toString("base64")),
  ].join("\r\n");

  const alternativeBody = [
    `--${altBoundary}`,
    textPart,
    `--${altBoundary}`,
    htmlPart,
    `--${altBoundary}--`,
  ].join("\r\n");

  if (!opts.inlineAttachment) {
    return {
      contentTypeHeader: `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      body: dotStuff(alternativeBody),
    };
  }

  const relBoundary = `hp-rel-${randomBytes(12).toString("hex")}`;
  const att = opts.inlineAttachment;
  if (/[\r\n"\\]/.test(att.mimeType) || /[\r\n"\\]/.test(att.filename) || /[\r\n<>]/.test(att.contentId)) {
    throw new ExecutorCodedError("Invalid inline attachment metadata", "VALIDATION_ERROR");
  }
  const relatedBody = [
    `--${relBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    alternativeBody,
    `--${relBoundary}`,
    `Content-Type: ${att.mimeType}; name="${att.filename}"`,
    "Content-Transfer-Encoding: base64",
    `Content-ID: <${att.contentId}>`,
    `Content-Disposition: inline; filename="${att.filename}"`,
    "",
    wrapBase64(att.dataBase64),
    `--${relBoundary}--`,
  ].join("\r\n");

  return {
    contentTypeHeader: `Content-Type: multipart/related; boundary="${relBoundary}"`,
    body: dotStuff(relatedBody),
  };
}

/** Minimal plain SMTP client for the relay's own bridge address: no TLS, no AUTH. */
export async function submitLocalMail(opts: SubmitLocalMailOptions): Promise<{ queueId: string }> {
  if (
    /[\r\n<>]/.test(opts.from) ||
    /[\r\n<>]/.test(opts.to) ||
    /[\r\n]/.test(opts.subject) ||
    (opts.fromName ? /[\r\n]/.test(opts.fromName) : false) ||
    (opts.replyTo ? /[\r\n<>]/.test(opts.replyTo) : false)
  ) {
    throw new ExecutorCodedError("Invalid mail address or subject", "VALIDATION_ERROR");
  }
  const subject = encodeMailSubject(opts.subject);
  const fromHeader = formatMailFromHeader(opts.from, opts.fromName);
  const mime = buildMimePayload(opts);
  const headers = [
    `From: ${fromHeader}`,
    `To: ${opts.to}`,
    ...(opts.replyTo ? [`Reply-To: ${opts.replyTo}`] : []),
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    mime.contentTypeHeader,
    ...(mime.transferEncodingHeader ? [mime.transferEncodingHeader] : []),
  ];
  const message = `${headers.join("\r\n")}\r\n\r\n${mime.body}\r\n.\r\n`;

  const socket = net.connect({ host: opts.host, port: opts.port });
  let buffer = "";
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  const fail = (err: Error) => {
    failure ??= err;
    wake?.();
  };
  socket.setEncoding("utf8");
  socket.on("data", (d: string) => {
    buffer += d;
    wake?.();
  });
  socket.on("error", (err) => fail(unavailable(`SMTP connection failed: ${err.message}`)));
  socket.on("close", () => fail(unavailable("SMTP connection closed")));
  const timer = setTimeout(() => fail(unavailable("SMTP submission timed out")), opts.timeoutMs);

  // Resolves with the complete (possibly multi-line) reply: the last line is "NNN text" or "NNN".
  const reply = async (): Promise<{ code: number; text: string }> => {
    for (;;) {
      // The last element is an unterminated fragment: only CRLF-complete lines count.
      const lines = buffer.split("\r\n").slice(0, -1);
      const doneAt = lines.findIndex((l) => /^\d{3}( |$)/.test(l));
      if (doneAt >= 0) {
        buffer = buffer.split("\r\n").slice(doneAt + 1).join("\r\n");
        const text = lines.slice(0, doneAt + 1).join("\n");
        return { code: Number(lines[doneAt]!.slice(0, 3)), text };
      }
      if (failure) {
        throw failure;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
    }
  };
  const step = async (command: string | null, expected: (code: number) => boolean) => {
    if (command !== null) {
      socket.write(`${command}\r\n`);
    }
    const r = await reply();
    if (!expected(r.code)) {
      throw unavailable(`SMTP server answered ${String(r.code)}`);
    }
    return r;
  };
  const ok = (c: number) => c >= 200 && c < 300;

  try {
    await step(null, ok);
    await step(`EHLO ${opts.heloName}`, ok);
    await step(`MAIL FROM:<${opts.from}> BODY=8BITMIME`, ok);
    await step(`RCPT TO:<${opts.to}>`, ok);
    await step("DATA", (c) => c === 354);
    socket.write(message);
    const done = await reply();
    if (!ok(done.code)) {
      throw unavailable(`SMTP server answered ${String(done.code)}`);
    }
    const queueId = /queued as ([0-9A-Za-z]+)/.exec(done.text)?.[1];
    if (!queueId) {
      throw unavailable("SMTP server gave no queue id");
    }
    socket.write("QUIT\r\n");
    return { queueId };
  } catch (err) {
    throw err instanceof ExecutorCodedError ? err : unavailable("SMTP submission failed");
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
