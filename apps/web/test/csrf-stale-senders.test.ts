// #256: a page kept open across a new sign-in is refused by the BFF guard with PERMISSION_DENIED and the reason
// `csrf_token_stale` (#180). Only the sender that maps that pair through `refusalCode` says to reload the page; any
// other reads the code alone and tells the person to ask for a permission they hold. This scan keeps a new sender
// from leaving the mapping out. Node-only: nothing is rendered.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.resolve(__dirname, "../src");

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}
const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
// Comments are prose, not code: a word in one does not count.
const code = (f: string) => fs.readFileSync(f, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** The files that are not senders of their own, each with the reason. Nothing else may be added without one. */
const EXCEPTIONS: Record<string, string> = {
  "lib/bff-guard.ts": "the guard itself: `X-CSRF-Token` is the field name of its refusal",
  "lib/keyed-send.ts": "maps the refusal for every caller that goes through it",
  "components/layout/account-menu.tsx": "only signs out, and the sign-out route checks the Origin only",
  "components/auth/change-password-form.tsx": "only signs out, and the sign-out route checks the Origin only",
  "components/admin/terminal-console.tsx": "its texts come from `terminalErrorText` in lib/terminal-session.ts",
  "components/admin/backup-settings.tsx":
    "maps the refusal through `backupApiErrorText` in backup-settings-lib.ts for every send (csrf-stale-behaviour.test.ts drives each)",
  "components/customer/site-databases.tsx":
    "sends through `requestJson` in site-databases-api.ts, which maps the refusal with `refusalCode` for every send",
  "components/customer/file-editor.tsx": "its texts come from `mutationErrorFromResponse` in lib/file-browser.ts",
  "components/customer/files-panel.tsx": "its texts come from `mutationErrorFromResponse` in lib/file-browser.ts",
  "components/customer/file-uploads.tsx":
    "a refusal of the guard shows `upload.sessionEnded`, whose Try again reads the new token and resumes the upload (a reload would lose it); its other texts come from `fileErrorText` in lib/file-browser.ts",
  "components/admin/clusters-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/edge-dns-failover-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/edge-tls-fleet-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/host-drain-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/host-management-dialogs.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/node-enrollment-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/node-pools-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
  "components/admin/site-availability-panel.tsx":
    "maps every fetch error through `resolveAdminApiError` in lib/admin-api-error.ts",
};

/** Every file that writes the CSRF header (in any case: six write it in lower case), and what it does about a stale token. */
const senders = files(src)
  .filter((f) => /x-csrf-token/i.test(code(f)))
  .map((f) => ({ file: rel(f), maps: /\b(refusalCode|CSRF_STALE_CODE)\b/.test(code(f)) }))
  .sort((a, b) => a.file.localeCompare(b.file));

describe("every sender of the CSRF header maps a stale token (#256)", () => {
  it("sees the senders (a moved directory would make the scan vacuous)", () => {
    expect(senders.length).toBeGreaterThan(30);
    for (const known of ["components/customer/site-actions.tsx", "components/shared/language-switch.tsx", "lib/terminal-session.ts"]) {
      expect(senders.map((s) => s.file), known).toContain(known);
    }
  });

  it("each names refusalCode or CSRF_STALE_CODE, except the files listed with a reason", () => {
    // Using `keyedSend` elsewhere in the file does not count: a file can also send with its own `fetch`.
    expect(senders.filter((s) => !s.maps && !(s.file in EXCEPTIONS)).map((s) => s.file)).toEqual([]);
  });

  it("every exception is still a sender, so the list does not keep a file that went away", () => {
    const names = senders.map((s) => s.file);
    for (const file of Object.keys(EXCEPTIONS)) expect(names, file).toContain(file);
  });

  it("the helpers the exceptions lean on map it themselves", () => {
    for (const file of ["lib/terminal-session.ts", "lib/file-browser.ts", "lib/admin-api-error.ts"]) {
      expect(/\b(refusalCode|CSRF_STALE_CODE)\b/.test(code(path.join(src, file))), file).toBe(true);
    }
  });
});
