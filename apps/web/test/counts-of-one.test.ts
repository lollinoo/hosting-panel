import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SiteWordpressStateDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { fileOpDoneText, selectedCountText } from "@/lib/file-browser";
import { UpdateConfirmView } from "@/components/customer/wordpress-dialogs";

// A count of one reads as one in both languages (#340): the console shows "1 selected" and "Unzipped 1 item", not
// "1 selezionati" and "Estratti 1 elementi". Each sentence has a second key for the singular, chosen with `=== 1`.

const WP_TAIL_EN = "WordPress itself first, then plugins, then themes.";
const WP_TAIL_IT = "prima WordPress, poi i plugin, poi i temi.";

function pending(n: 1 | 2): SiteWordpressStateDto {
  return {
    checkedAt: "2026-11-15T10:00:00.000Z",
    problem: null,
    coreVersion: "6.6.1",
    coreUpdate: "6.7.0",
    updatesKnown: true,
    plugins: n === 2 ? [{ name: "akismet", title: "Akismet", status: "active", version: "5.3", updateVersion: "5.4" }] : [],
    themes: [],
    administrators: [],
  };
}

function updateAllBody(n: 1 | 2, locale: "en" | "it"): string {
  const messages = locale === "it" ? itMsgs : en;
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      messages,
      children: createElement(UpdateConfirmView, { target: { scope: "all" }, state: pending(n), backupsConfigured: true }),
    }),
  );
}

describe("a count of one reads as one", () => {
  it("the selected count of the files toolbar", () => {
    expect(selectedCountText(en, 1)).toBe("1 selected");
    expect(selectedCountText(en, 2)).toBe("2 selected");
    expect(selectedCountText(itMsgs, 1)).toBe("1 selezionato");
    expect(selectedCountText(itMsgs, 2)).toBe("2 selezionati");
  });

  it("the zip result", () => {
    expect(fileOpDoneText(en, "archive", "photos", 1)).toBe("photos is ready, with 1 item.");
    expect(fileOpDoneText(en, "archive", "photos", 2)).toBe("photos is ready, with 2 items.");
    expect(fileOpDoneText(itMsgs, "archive", "photos", 1)).toBe("photos è pronto, con 1 elemento.");
    expect(fileOpDoneText(itMsgs, "archive", "photos", 2)).toBe("photos è pronto, con 2 elementi.");
  });

  it("the unzip result", () => {
    expect(fileOpDoneText(en, "extract", "photos.zip", 1)).toBe("Unzipped 1 item.");
    expect(fileOpDoneText(en, "extract", "photos.zip", 2)).toBe("Unzipped 2 items.");
    expect(fileOpDoneText(itMsgs, "extract", "photos.zip", 1)).toBe("Estratto 1 elemento.");
    expect(fileOpDoneText(itMsgs, "extract", "photos.zip", 2)).toBe("Estratti 2 elementi.");
  });

  it("a zero count keeps the plural, as before", () => {
    expect(fileOpDoneText(en, "extract", "empty.zip", 0)).toBe("Unzipped 0 items.");
    expect(fileOpDoneText(itMsgs, "extract", "empty.zip", 0)).toBe("Estratti 0 elementi.");
  });

  it("the WordPress update everything confirmation", () => {
    expect(updateAllBody(1, "en")).toContain(`1 update will be installed: ${WP_TAIL_EN}`);
    expect(updateAllBody(2, "en")).toContain(`2 updates will be installed: ${WP_TAIL_EN}`);
    expect(updateAllBody(1, "it")).toContain(`Verrà installato 1 aggiornamento: ${WP_TAIL_IT}`);
    expect(updateAllBody(2, "it")).toContain(`Verranno installati 2 aggiornamenti: ${WP_TAIL_IT}`);
  });
});
