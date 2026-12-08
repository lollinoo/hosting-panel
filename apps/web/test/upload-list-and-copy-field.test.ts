// #536: the last shared components follow the design system (DESIGN.md, "FieldRow", "Rows and alignment", "Detail page").
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";
import { UploadList, type UploadItem } from "@/components/customer/file-uploads";
import { TempPasswordBody } from "@/components/admin/create-customer-dialog";
import { AppStackDomainOptions } from "@/components/app-stacks/app-stack-domain-options";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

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
    expect(html).toContain(`aria-label="Actions for a.txt"`);
    expect(html).toContain(`aria-label="Actions for b.txt"`);
    expect(html).not.toContain(`aria-label="Actions for c.txt"`);
  });

  it("has no small button and no raw card", () => {
    const source = src("customer/file-uploads.tsx");
    expect(source).not.toMatch(/size="sm"|<Card\b|text-(?:xs|sm|base|lg)\b/);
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
    // A dialog renders in a portal, which static markup does not draw: read the source for the same promise.
    const source = src("app-stacks/app-stack-domain-options.tsx");
    expect(source).toMatch(/size="icon"[\s\S]{0,200}aria-label=\{format\(t\.pathRemove, \{ n \}\)\}/);
    expect(source).toContain("ACTION_ICON.delete");
    expect(source).toContain("ACTION_ICON.add");
    expect(source).toContain("<FieldRowActions>");
    expect(source).not.toMatch(/size="sm"/);
    expect(en.apps.domains.options.pathRemove).toContain("{n}");
    expect(html).toBeTypeOf("string");
  });
});

describe("the operation timeline", () => {
  it("is a panel with no shadow, scale classes only, and a 34 px dismiss icon button", () => {
    const source = src("shared/operation-timeline.tsx");
    expect(source).toContain("<Panel");
    expect(source).toContain("ACTION_ICON.clear");
    expect(source).not.toMatch(/shadow|text-(?:xs|sm|base|lg)\b|text-\[\d+px\]|h-7 w-7/);
  });
});
