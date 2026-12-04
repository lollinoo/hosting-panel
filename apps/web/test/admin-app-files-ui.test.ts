// ADR-0045: the "Files" section of a customer's application on the server administrator's page. It reuses the
// site's file browser; what is checked here is what is the administrator's own: the section offers nothing but a
// sentence while the application is not stopped, one volume at a time, no zip, no unzip, no SFTP link, and the
// refusals of the API in words.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SiteFileEntryDto } from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("path=uploads"),
  usePathname: () => "/admin/apps/stk_a1",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import {
  AdminAppStackFiles,
  adminAppFilesBase,
  forgetFolder,
} from "@/components/admin/app-stack-files";
import { fileToolbarFlags, FilesPanel } from "@/components/customer/files-panel";
import { fileErrorText, mutationErrorFromResponse } from "@/lib/file-browser";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }))
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"');

const STACK = "stk_a1";
const section = (m: Messages, props: Partial<Parameters<typeof AdminAppStackFiles>[0]> = {}) =>
  html(
    m,
    createElement(AdminAppStackFiles, {
      stackId: STACK,
      status: "stopped",
      volumes: [{ key: "data" }],
      csrfToken: "csrf",
      ...props,
    }),
  );

const entry = (over: Partial<SiteFileEntryDto> = {}): SiteFileEntryDto => ({
  name: "a.txt",
  kind: "file",
  size: 1,
  modifiedAt: "2026-12-01T10:00:00.000Z",
  writable: true,
  ...over,
});

describe("the Files section of an application (ADR-0045)", () => {
  it("builds the BFF base of one volume of one application", () => {
    expect(adminAppFilesBase(STACK, "data")).toBe(`/api/admin/app-stacks/${STACK}/volumes/data`);
  });

  it.each(locales)("says the application must be stopped, and offers nothing else, in every other state (%s)", (_l, m) => {
    for (const status of ["running", "degraded", "starting", "stopping", "deploying", "updating", "failed", "unknown", "draft"] as const) {
      const out = section(m, { status });
      expect(out, status).toContain(m.admin.appStack.files.notStopped);
      expect(out, status).not.toContain("<select");
      expect(out, status).not.toContain('role="toolbar"');
      expect(out, status).not.toContain('type="file"');
      expect(out, status).not.toContain(m.site.files.actions.upload);
    }
  });

  it.each(locales)("says there is no data folder to open when a stopped application has none (%s)", (_l, m) => {
    const out = section(m, { volumes: [] });
    expect(out).toContain(m.admin.appStack.files.noVolumes);
    expect(out).not.toContain('role="toolbar"');
  });

  it.each(locales)("opens the file browser of the only volume of a stopped application, with no volume choice (%s)", (_l, m) => {
    const out = section(m);
    expect(out).toContain('role="toolbar"');
    expect(out).toContain(m.site.files.actions.upload);
    expect(out).toContain(m.site.files.actions.newFolder);
    expect(out).toContain(format(m.admin.appStack.files.volumeName, { volume: "data" }));
    expect(out).not.toContain("<select");
  });

  it.each(locales)("offers a choice between several volumes, labelled, with the first one open (%s)", (_l, m) => {
    const out = section(m, { volumes: [{ key: "data" }, { key: "uploads" }] });
    expect(out).toContain("<select");
    expect(out).toContain(`>${m.admin.appStack.files.volume}</label>`);
    expect(out).toContain('<option value="data"');
    expect(out).toContain('<option value="uploads"');
    expect(out).toContain('role="toolbar"');
  });

  it.each(locales)("offers no zip, no unzip and no SFTP link (%s)", (_l, m) => {
    const out = section(m);
    expect(out).not.toContain(m.site.files.sftpLink);
    expect(out).not.toContain("/files/sftp");
    expect(out).not.toContain(m.site.files.compress.working);
  });

  it("keeps the site's panel as it was: an SFTP link for a site, none for an application", () => {
    const site = html(en, createElement(FilesPanel, { apiBase: "/api/bff/orgs/o1/managed-sites/s1", orgId: "o1", siteId: "s1", csrfToken: "c" }));
    expect(site).toContain(en.site.files.sftpLink);
    const app = html(en, createElement(FilesPanel, { apiBase: adminAppFilesBase(STACK, "data"), archives: false, csrfToken: "c" }));
    expect(app).not.toContain(en.site.files.sftpLink);
  });

  it("offers compress and unzip only where archives are on, and never with a running archive job", () => {
    const zip = entry({ name: "site.zip" });
    const one = [entry()];
    expect(fileToolbarFlags({ selected: one, archives: true, busy: false })).toMatchObject({ canCompress: true, canExtract: false });
    expect(fileToolbarFlags({ selected: [zip], archives: true, busy: false })).toMatchObject({ canCompress: true, canExtract: true });
    expect(fileToolbarFlags({ selected: [zip], archives: true, busy: true })).toMatchObject({ canCompress: false, canExtract: false });
    // An application's volume: neither, whatever is selected.
    expect(fileToolbarFlags({ selected: [zip], archives: false, busy: false })).toMatchObject({ canCompress: false, canExtract: false });
    expect(fileToolbarFlags({ selected: one, archives: false, busy: false })).toMatchObject({
      canDownload: true,
      canEdit: true,
      canRename: true,
      canMove: true,
      canDelete: true,
    });
  });

  it("forgets the folder of the address when the volume changes", () => {
    const replaceState = vi.fn();
    forgetFolder({ location: { pathname: "/admin/apps/stk_a1" }, history: { replaceState } } as unknown as Window);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/admin/apps/stk_a1");
  });

  it.each(locales)("says in words that the application is not stopped or is changing, from the API's own reasons (%s)", (_l, m) => {
    const notStopped = { error: { code: "RESOURCE_LOCKED", details: [{ reason: "app_not_stopped" }] } };
    const changing = { error: { code: "RESOURCE_LOCKED", details: [{ reason: "app_changing" }] } };
    expect(mutationErrorFromResponse(m, 409, notStopped)).toBe(m.admin.appStack.files.notStopped);
    expect(mutationErrorFromResponse(m, 409, changing)).toBe(m.admin.appStack.files.changing);
    // Any other lock keeps the site's sentence.
    expect(fileErrorText(m, "RESOURCE_LOCKED")).toBe(m.errors.RESOURCE_LOCKED);
    expect(fileErrorText(m, "RESOURCE_LOCKED", "files", [{ reason: "something_else" }])).toBe(m.errors.RESOURCE_LOCKED);
  });
});
