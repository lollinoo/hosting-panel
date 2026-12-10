import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CatalogList, CatalogRow, CatalogSection, SummaryCard } from "@/components/ui/catalog";
import { ChipToggle, ToggleSwitch } from "@/components/ui/switch";
import { en } from "@/i18n/en";
import { I18nProvider } from "@/i18n/provider";

const render = (node: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: node }));

describe("Catalog, SummaryCard, ToggleSwitch, and ChipToggle primitives", () => {
  it("renders CatalogSection with h2 title, description, badge, and actions", () => {
    const html = render(
      createElement(CatalogSection, {
        title: "Delivery channels",
        description: "Configure channels",
        badge: createElement("span", null, "2 active"),
        actions: createElement("button", { type: "button" }, "Add"),
        children: createElement(CatalogList, {
          children: createElement(CatalogRow, {
            icon: createElement("span", null, "I"),
            highlighted: true,
            title: "Email",
            meta: createElement("span", null, "Active"),
            summary: "Alerts summary",
            actions: createElement("button", { type: "button" }, "Edit"),
          }),
        }),
      }),
    );
    expect(html).toContain("<h2");
    expect(html).toContain("Delivery channels");
    expect(html).toContain("Configure channels");
    expect(html).toContain("2 active");
    expect(html).toContain("<h3");
    expect(html).toContain("Email");
    expect(html).toContain("bg-accent-soft text-accent");
    expect(html).toContain("Alerts summary");
  });

  it("renders SummaryCard with label, content, and optional action", () => {
    const html = render(
      createElement(SummaryCard, {
        label: "Active destinations",
        action: createElement("button", { type: "button" }, "Manage"),
        children: createElement("p", null, "2 configured"),
      }),
    );
    expect(html).toContain("Active destinations");
    expect(html).toContain("2 configured");
    expect(html).toContain("Manage");
  });

  it("renders ToggleSwitch with role=switch and aria-checked states", () => {
    const on = render(createElement(ToggleSwitch, { id: "sw-on", checked: true, onChange: vi.fn(), label: "Enabled" }));
    expect(on).toContain('role="switch"');
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain("bg-accent");
    expect(on).toContain('for="sw-on"');

    const off = render(createElement(ToggleSwitch, { checked: false, onChange: vi.fn(), ariaLabel: "Toggle email" }));
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
    expect(off).toContain('aria-label="Toggle email"');
    expect(off).toContain("bg-surface-2");
  });

  it("renders ChipToggle with aria-pressed states", () => {
    const selected = render(createElement(ChipToggle, { selected: true, onToggle: vi.fn(), children: "Availability" }));
    expect(selected).toContain('aria-pressed="true"');
    expect(selected).toContain("bg-accent-soft");
    expect(selected).toContain("Availability");

    const unselected = render(createElement(ChipToggle, { selected: false, onToggle: vi.fn(), children: "Backups" }));
    expect(unselected).toContain('aria-pressed="false"');
    expect(unselected).toContain("Backups");
  });
});
