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

// What the application's page hands the panel: the real panel, with its props kept.
const panelProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/components/customer/files-panel", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/customer/files-panel")>();
  return {
    ...real,
    FilesPanel: (props: Parameters<typeof real.FilesPanel>[0]) => {
      panelProps.push(props as unknown as Record<string, unknown>);
      return real.FilesPanel(props);
    },
  };
});

import {
  AdminAppStackFiles,
  adminAppFilesBase,
  appFilesErrorText,
  forgetFolder,
} from "@/components/admin/app-stack-files";
import { createFolderLoader } from "@/components/customer/file-dialogs";
import { saveEditorFile } from "@/components/customer/file-editor";
import { fileToolbarFlags, FilesPanel } from "@/components/customer/files-panel";
import { fileErrorText, mutationErrorFromResponse, precheckDownload } from "@/lib/file-browser";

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

describe("the words of the application's files page are the administrator's (BUG-244)", () => {
  const refusal = (code: string, reason?: string) => ({ error: { code, ...(reason ? { details: [{ reason }] } : {}) } });
  // What would be wrong on a page for the administrator: a site, a hosting provider, someone else to contact.
  const wrongReader = /\b(site|sito|siti|hosting provider|fornitore di hosting|your administrator|tuo amministratore)\b/i;

  it.each(locales)("DOCKER_ENGINE_UNAVAILABLE names the Health page; NOT_SUPPORTED and PERMISSION_DENIED have their own words (%s)", (_l, m) => {
    const t = m.admin.appStack.files.errors;
    expect(appFilesErrorText(m, { code: "DOCKER_ENGINE_UNAVAILABLE" })).toBe(t.DOCKER_ENGINE_UNAVAILABLE);
    expect(appFilesErrorText(m, { code: "NOT_SUPPORTED" })).toBe(t.NOT_SUPPORTED);
    expect(appFilesErrorText(m, { code: "PERMISSION_DENIED", reason: "protected" })).toBe(t.PERMISSION_DENIED);
    expect(t.DOCKER_ENGINE_UNAVAILABLE).toContain(m === en ? "Health" : "Stato");
    for (const text of Object.values(t)) {
      expect(text).not.toMatch(wrongReader);
      expect(text).not.toMatch(/[{}]/);
    }
  });

  it.each(locales)("every other refusal is left to the site's file browser (%s)", (_l, m) => {
    for (const code of ["NOT_FOUND", "ALREADY_EXISTS", "VALIDATION_ERROR", "RESOURCE_LOCKED", "QUOTA_EXCEEDED", "OPERATION_AMBIGUOUS", "INTERNAL_ERROR", ""]) {
      expect(appFilesErrorText(m, { code }), code).toBeNull();
    }
    expect(mutationErrorFromResponse(m, 404, refusal("NOT_FOUND"), "files", appFilesErrorText)).toBe(m.site.files.errors.NOT_FOUND);
    expect(mutationErrorFromResponse(m, 409, refusal("RESOURCE_LOCKED", "app_not_stopped"), "files", appFilesErrorText)).toBe(
      m.admin.appStack.files.notStopped,
    );
  });

  it.each(locales)("a refusal read through the panel's seam says the administrator's words, in every scope (%s)", (_l, m) => {
    const t = m.admin.appStack.files.errors;
    for (const scope of ["files", "upload"] as const) {
      expect(mutationErrorFromResponse(m, 503, refusal("DOCKER_ENGINE_UNAVAILABLE"), scope, appFilesErrorText), scope).toBe(t.DOCKER_ENGINE_UNAVAILABLE);
      expect(mutationErrorFromResponse(m, 501, refusal("NOT_SUPPORTED"), scope, appFilesErrorText), scope).toBe(t.NOT_SUPPORTED);
      expect(mutationErrorFromResponse(m, 403, refusal("PERMISSION_DENIED", "protected"), scope, appFilesErrorText), scope).toBe(t.PERMISSION_DENIED);
    }
    // A page kept open across a new sign-in still only needs a reload.
    expect(fileErrorText(m, "PERMISSION_DENIED", "files", [{ reason: "csrf_token_stale" }], appFilesErrorText)).toBe(m.errors.csrfStale);
  });

  it.each(locales)("the API's own refusal of a session that lost its rights says \"no permission\", not \"protected\" (%s)", (_l, m) => {
    // The executor's refusal always names its reason (`protected`); the API's refusal of the session names none.
    expect(appFilesErrorText(m, { code: "PERMISSION_DENIED" })).toBeNull();
    for (const scope of ["files", "upload"] as const) {
      expect(mutationErrorFromResponse(m, 403, refusal("PERMISSION_DENIED"), scope, appFilesErrorText), scope).toBe(m.errors.PERMISSION_DENIED);
      expect(mutationErrorFromResponse(m, 403, refusal("PERMISSION_DENIED"), scope, appFilesErrorText), scope).not.toBe(
        m.admin.appStack.files.errors.PERMISSION_DENIED,
      );
    }
  });

  it.each(locales)("a site's files page keeps the site's words for the same refusals (%s)", (_l, m) => {
    const site = m.site.files.errors;
    expect(mutationErrorFromResponse(m, 503, refusal("DOCKER_ENGINE_UNAVAILABLE"))).toBe(site.DOCKER_ENGINE_UNAVAILABLE);
    expect(mutationErrorFromResponse(m, 501, refusal("NOT_SUPPORTED"))).toBe(site.NOT_SUPPORTED);
    expect(mutationErrorFromResponse(m, 403, refusal("PERMISSION_DENIED", "protected"))).toBe(site.PERMISSION_DENIED);
    expect(mutationErrorFromResponse(m, 403, refusal("PERMISSION_DENIED"))).toBe(m.errors.PERMISSION_DENIED);
    // No site page passes an override: only the application's page does.
    html(m, createElement(FilesPanel, { apiBase: "/api/bff/orgs/o1/managed-sites/s1", orgId: "o1", siteId: "s1", csrfToken: "c" }));
    expect(panelProps.at(-1)).not.toHaveProperty("errorText");
  });

  it.each(locales)("the application's page hands its words to the panel (%s)", (_l, m) => {
    panelProps.length = 0;
    section(m);
    expect(panelProps).toHaveLength(1);
    expect(panelProps[0]!.errorText).toBe(appFilesErrorText);
    expect(panelProps[0]!.archives).toBe(false);
  });

  it.each(locales)("the download check, the editor's save and the folder list of the move dialog speak it too (%s)", async (_l, m) => {
    const t = m.admin.appStack.files.errors;
    const unavailable = () => new Response(JSON.stringify(refusal("DOCKER_ENGINE_UNAVAILABLE")), { status: 503 });
    const base = adminAppFilesBase(STACK, "data");

    const download = await precheckDownload({ apiBase: base, path: "a.txt", messages: m, errorText: appFilesErrorText, fetchFn: (async () => unavailable()) as typeof fetch });
    expect(download).toBe(t.DOCKER_ENGINE_UNAVAILABLE);
    const siteDownload = await precheckDownload({ apiBase: base, path: "a.txt", messages: m, fetchFn: (async () => unavailable()) as typeof fetch });
    expect(siteDownload).toBe(m.site.files.errors.DOCKER_ENGINE_UNAVAILABLE);

    const save = await saveEditorFile({
      apiBase: base,
      csrfToken: "csrf",
      path: "a.txt",
      text: "x",
      crlf: false,
      openedMeta: null,
      messages: m,
      errorText: appFilesErrorText,
      fetchFn: (async () => unavailable()) as typeof fetch,
    });
    expect(save).toEqual({ status: "error", message: t.DOCKER_ENGINE_UNAVAILABLE });

    const errors: Array<string | null> = [];
    const loader = createFolderLoader({
      apiBase: base,
      locale: m === en ? "en" : "it",
      messages: m,
      errorText: appFilesErrorText,
      fetchFn: (async () => unavailable()) as typeof fetch,
      onLoading: () => {},
      onFolders: () => {},
      onError: (e) => errors.push(e),
    });
    await loader.load("");
    expect(errors.at(-1)).toBe(t.DOCKER_ENGINE_UNAVAILABLE);
  });
});
