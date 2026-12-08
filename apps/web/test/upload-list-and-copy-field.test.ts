// The upload list, the Copy beside a value and the path routes follow the design system (DESIGN.md, "Panel", "FieldRow", "Rows and alignment", "Detail page").
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { format } from "@/i18n";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";
import { UploadList, type UploadItem } from "@/components/customer/file-uploads";
import { TempPasswordBody } from "@/components/admin/create-customer-dialog";
import { AppStackDomainOptions } from "@/components/app-stacks/app-stack-domain-options";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
// Radix renders its content through a portal, which static markup skips: a stand-in that honours `open`.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? children : null),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

const src = (f: string) => fs.readFileSync(path.resolve(__dirname, "../src/components", f), "utf-8");
const render = (node: React.ReactElement) => renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: node }));

const item = (id: string, status: UploadItem["status"]): UploadItem => ({ id, file: new File(["x"], `${id}.txt`), path: "", overwrite: false, sent: 0, status, error: null });

describe("the upload list", () => {
  const html = render(
    createElement(UploadList, { items: [item("a", "uploading"), item("b", "failed"), item("c", "done")], onCancel() {}, onRetry() {}, onCancelAll() {}, onDismiss() {} }),
  );

  it("is a panel with a divided list, and one three-dot menu for each row that has an action", () => {
    expect(html).toContain("rounded-lg border bg-surface");
    expect(html).toContain("divide-y divide-border-soft");
    expect(html).toContain(`aria-label="Actions for the upload of a.txt"`);
    expect(html).toContain(`aria-label="Actions for the upload of b.txt"`);
    expect(html).not.toContain(`aria-label="Actions for the upload of c.txt"`);
  });

  it("draws its title as an h2 on the Files page and one level down in an import step", () => {
    const props = { items: [item("a", "uploading")], onCancel() {}, onRetry() {}, onCancelAll() {}, onDismiss() {} };
    expect(html).toMatch(/<h2[^>]*>Uploads<\/h2>/);
    expect(render(createElement(UploadList, { ...props, headingLevel: 4 }))).toMatch(/<h4[^>]*text-section[^>]*>Uploads<\/h4>/);
    expect(src("customer/wordpress-import.tsx")).toMatch(/<UploadList\s+headingLevel=\{4\}/);
  });

  it("has no small button and no raw card", () => {
    const source = src("customer/file-uploads.tsx");
    expect(source).not.toMatch(/size="sm"|<Card\b|text-(?:xs|sm|base|lg)\b/);
    expect(en.site.files.upload).not.toHaveProperty("cancelOne");
    expect(source).toMatch(/<RowActions\b/);
  });
});

describe("Copy beside a value", () => {
  it("is a read-only mono field in a FieldRow and a default-size Copy button with its icon", () => {
    const html = render(createElement(TempPasswordBody, { password: "Pa55-word", who: "Ada" }));
    expect(html).toMatch(/<input[^>]*readOnly=""[^>]*font-mono|<input[^>]*font-mono[^>]*readOnly=""/);
    expect(html).toContain("sm:grid-cols-(--field-row-columns)");
    expect(html).toMatch(/<button[^>]*>(?:<svg[^>]*>.*?<\/svg>)\s*Copy/);
    expect(html).not.toContain("<code");
    expect(html).toContain("Temporary password for Ada</label>");
  });

  it("says Copied in the status line and keeps the button as it is, as every other Copy does", () => {
    const source = src("admin/create-customer-dialog.tsx");
    expect(source).not.toMatch(/\bCheck\b/);
    expect(source).toMatch(/role="status"[^>]*>\s*\{copy === "done" \? t\.copied/);
  });

  it("is the same in the suggest-a-password row: Suggest and Copy carry their icons", () => {
    const source = src("app-stacks/route-password-suggest.tsx");
    expect(source).toContain("ACTION_ICON.password");
    expect(source).toContain("ACTION_ICON.copy");
  });
});

describe("the path routes of an application's domain", () => {
  it("names each remove button after its path and draws it as a 34 px icon button level with the fields", () => {
    const domain = {
      id: "d1",
      hostname: "shop.example.com",
      componentKey: "web",
      port: 80,
      redirectToDomainId: null,
      compression: false,
      protection: null,
      removing: false,
      certificateStatus: "active",
      pathRoutes: [{ pathPrefix: "/api", componentKey: "web", port: 80, stripPrefix: false }],
    };
    const html = render(
      createElement(AppStackDomainOptions, {
        domain: domain as never,
        rows: [domain as never],
        ingress: [{ componentKey: "web", port: 80 }] as never,
        busy: false,
        error: null,
        onSave() {},
        onClose() {},
      }),
    );
    expect(html).toContain(`aria-label="${format(en.apps.domains.options.pathRemove, { n: 1 })}"`);
    expect(html).toMatch(/<button[^>]*aria-label="Remove path 1"[^>]*><svg[^>]*lucide-trash2?/i);
    expect(html).toContain("sm:grid-cols-(--field-row-columns)");
    expect(html).toContain('id="app-domain-path-0"');
    const source = src("app-stacks/app-stack-domain-options.tsx");
    expect(source).toContain("ACTION_ICON.add");
    expect(source).not.toMatch(/size="sm"/);
    expect(source).toContain("key={path.uid}");
    expect(source).not.toMatch(/key=\{i\}/);
  });
});

describe("the operation timeline", () => {
  it("is a panel with no shadow, scale classes only, and a 34 px dismiss icon button", () => {
    const source = src("shared/operation-timeline.tsx");
    expect(source).toContain("<Panel");
    expect(source).toContain("ACTION_ICON.clear aria-hidden");
    expect(source).not.toMatch(/shadow|text-(?:xs|sm|base|lg)\b|text-\[\d+px\]|h-7 w-7|rounded-lg border"/);
  });
});

describe("leaving", () => {
  it("draws Leave, Back to Administration and Log out with the one leave icon", () => {
    for (const file of ["customer/support-banner.tsx", "customer/account-switcher.tsx", "layout/account-menu.tsx"]) {
      const source = src(file);
      expect(source, file).toContain("ACTION_ICON.leave");
      expect(source, file).not.toContain("LogOut");
    }
    expect(src("customer/support-banner.tsx")).toMatch(/size="sm"/);
  });
});
