import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

// Radix renders its portal only in a browser, so the parts are plain elements here: this test is about the name the
// close button gets from the console's texts, not about Radix.
vi.mock("radix-ui", async () => {
  const { createElement: h, forwardRef } = await import("react");
  const part = (name: string, tag: string) => {
    const C = forwardRef<HTMLElement, { children?: unknown }>((props, ref) =>
      h(tag, { ...(props as object), ref, "data-part": name }),
    );
    C.displayName = name;
    return C;
  };
  const Root = ({ children }: { children?: unknown }) => children;
  const Portal = ({ children }: { children?: unknown }) => children;
  return {
    Dialog: {
      Root,
      Trigger: part("Trigger", "button"),
      Portal,
      Close: part("Close", "button"),
      Overlay: part("Overlay", "div"),
      Content: part("Content", "div"),
      Title: part("Title", "h2"),
      Description: part("Description", "p"),
    },
  };
});

import { Dialog, DialogContent } from "@/components/ui/dialog";

function closeButton(locale: "en" | "it"): string {
  const messages = locale === "it" ? itMsgs : en;
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      messages,
      children: createElement(Dialog, { open: true }, createElement(DialogContent, null, createElement("p", null, "body"))),
    }),
  );
  const match = html.match(/<button[^>]*data-part="Close"[^>]*>(.*?)<\/button>/);
  expect(match, html).not.toBeNull();
  return match![1]!.replace(/<svg[\s\S]*?<\/svg>/, "");
}

describe("the dialog's close button", () => {
  it("is named Close in the English console", () => {
    expect(closeButton("en")).toBe('<span class="sr-only">Close</span>');
  });

  it("is named Chiudi in the Italian console", () => {
    expect(closeButton("it")).toBe('<span class="sr-only">Chiudi</span>');
  });

  it("takes its name from the console's texts, one key in both languages", () => {
    expect(en.common.close).toBe("Close");
    expect(itMsgs.common.close).toBe("Chiudi");
  });
});
