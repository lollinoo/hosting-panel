import { afterEach, describe, expect, it, vi } from "vitest";
import { appTemplateRefusalText } from "@/components/admin/app-template-text";
import { appStackChangeRefusalText, appStackRefusalText } from "@/components/app-stacks/app-stack-view";
import { importErrorText } from "@/components/customer/tls-import-dialog";
import { errorMessage, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { firewallErrorText } from "@/lib/admin-firewall";
import { restartErrorText } from "@/lib/admin-restart";
import { keyedSend } from "@/lib/keyed-send";

const STALE = {
  en: "This page is out of date after a new sign-in. Reload it to continue.",
  it: "Questa pagina non è più aggiornata dopo un nuovo accesso. Ricaricala per continuare.",
};
const stale = { field: "X-CSRF-Token", message: "Token CSRF non valido o non corrispondente", reason: "csrf_token_stale" };

const fetchMock = vi.fn();
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});
function answers(...list: { status: number; body: unknown }[]) {
  vi.stubGlobal("fetch", fetchMock);
  for (const a of list) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(a.body), { status: a.status }));
}
const refusal = (code: string, details: unknown[] = []) => ({ status: 403, body: { error: { code, message: "x", details } } });
const send = (keys: Record<string, string> = {}) => keyedSend(keys, "csrf", "act", "POST", "/api/x", {});

// What the callers do with a refusal: the code (and often the reason) goes to a text helper that ends in errorMessage.
const callers: [string, (m: Messages, sent: { code: string; reason?: string }) => string][] = [
  ["errorMessage", (m, s) => errorMessage(m, s.code)],
  ["appStackRefusalText", (m, s) => appStackRefusalText(m, s.code, s.reason)],
  ["appStackChangeRefusalText", (m, s) => appStackChangeRefusalText(m, s.code, s.reason, "running")],
  ["appTemplateRefusalText", (m, s) => appTemplateRefusalText(m, s.code, s.reason)],
  ["firewallErrorText", (m, s) => firewallErrorText(m, s.code, s.reason)],
  ["restartErrorText", (m, s) => restartErrorText(m, "site", s.code, s.reason)],
  ["importErrorText", (m, s) => importErrorText(m, s.code, s.reason)],
];

describe("keyedSend after the guard's refusal of a stale CSRF token", () => {
  it("reads as a page to reload in every caller, in both languages, without the caller knowing the reason", async () => {
    for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
      answers(refusal("PERMISSION_DENIED", [stale]));
      const sent = await send();
      expect(sent.ok).toBe(false);
      if (sent.ok) throw new Error("the refusal was taken for a success");
      expect(sent.reason).toBe("csrf_token_stale");
      for (const [name, text] of callers) expect(text(m, sent), `${name} ${locale}`).toBe(STALE[locale]);
    }
  });

  it("a refusal for lack of permission still reads as one, with or without another reason", async () => {
    for (const details of [[], [{ field: "x", message: "m", reason: "protected" }]]) {
      answers(refusal("PERMISSION_DENIED", details));
      const sent = await send();
      expect(sent.ok).toBe(false);
      if (sent.ok) throw new Error("the refusal was taken for a success");
      expect(sent.code).toBe("PERMISSION_DENIED");
      for (const [name, text] of callers) expect(text(en, sent), name).not.toBe(STALE.en);
      expect(errorMessage(en, sent.code)).toBe(en.errors.PERMISSION_DENIED);
      expect(errorMessage(itMsgs, sent.code)).toBe(itMsgs.errors.PERMISSION_DENIED);
    }
  });

  it("names the stale token only in a PERMISSION_DENIED answer", async () => {
    answers(refusal("VALIDATION_ERROR", [stale]));
    const sent = await send();
    expect(sent).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });
  });

  it("both language files hold the sentence under one key", () => {
    expect(en.errors).toHaveProperty("csrfStale", STALE.en);
    expect(itMsgs.errors).toHaveProperty("csrfStale", STALE.it);
  });

  it("ends the action's key like any 4xx, so the retry goes out under a new one", async () => {
    const keys: Record<string, string> = {};
    answers(refusal("PERMISSION_DENIED", [stale]), { status: 200, body: { data: {} } });
    await send(keys);
    const first = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(keys).toEqual({});
    await send(keys);
    const second = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<string, string>;
    expect(second["Idempotency-Key"]).not.toBe(first["Idempotency-Key"]);
  });
});
