import { describe, expect, it, vi } from "vitest";
import { getMessages, errorMessage } from "@/i18n";
import { EDITOR_MAX_BYTES, formatSize } from "@/lib/file-browser";
import { importErrorText, MAX_PEM_FILE_BYTES } from "@/components/customer/tls-import-dialog";

vi.mock("@hosting-panel/contracts", async (orig) => ({
  ...await orig<typeof import("@hosting-panel/contracts")>(),
  TLS_PEM_MAX_BYTES: 96 * 1024,
  SITE_FILE_CHUNK_BYTES: 48 * 1024,
}));

describe.each(["en", "it"] as const)("customer size limits in %s", (locale) => {
  const m = getMessages(locale);
  it("uses the certificate limit for picked files, pasted text and API errors", () => {
    expect(MAX_PEM_FILE_BYTES).toBe(96 * 1024);
    for (const text of [
      m.site.domains.tls.wizard.fileTooLarge,
      m.site.domains.tls.pemReason.too_large,
      importErrorText(m, "CERTIFICATE_INVALID", "too_large"),
      errorMessage(m, "CERTIFICATE_UPLOAD_TOO_LARGE"),
    ]) expect(text).toContain(formatSize(MAX_PEM_FILE_BYTES, locale));
  });

  it("uses the editor limit when opening and saving files", () => {
    expect(EDITOR_MAX_BYTES).toBe(48 * 1024);
    for (const text of [m.site.files.editor.tooBig, m.site.files.editor.tooBigNow]) {
      expect(text).toContain(formatSize(EDITOR_MAX_BYTES, locale));
    }
  });
});
