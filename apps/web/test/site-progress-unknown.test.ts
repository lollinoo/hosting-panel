// Issue #449: a site setup or a WordPress update the worker left `unknown` (the executor's answer was lost, the result is
// being checked) shows its step in doubt as running and says so, as the import card does, instead of drawing a step that
// has not started with no sentence. The cards that end the operation keep their own texts.
import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OperationDto } from "@hosting-panel/contracts";

vi.mock("next/navigation", () => ({
  usePathname: () => "/sites/s1",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { en } from "@/i18n/en";
import { it as itCatalog } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { SiteProgress } from "@/components/customer/site-progress";
import { WordpressProgress, stepWord } from "@/components/customer/site-wordpress";

const LOCALES = [
  ["en", en],
  ["it", itCatalog],
] as const;

function render(element: ReactElement, locale: "en" | "it"): string {
  const messages = locale === "it" ? itCatalog : en;
  return renderToStaticMarkup(createElement(I18nProvider, { locale, messages, children: element }));
}

const decode = (html: string) => html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** The `<li>` of one step, by the text of its label. */
function itemOf(html: string, label: string): string {
  const item = [...html.matchAll(/<li[\s\S]*?<\/li>/g)].map((m) => decode(m[0])).find((li) => li.includes(label));
  if (!item) throw new Error(`no step reads "${label}"`);
  return item;
}

const SETUP_STEPS = ["create_database", "deploy_site", "install_wordpress", "publish_site", "finish"] as const;

const setupStep = (key: string, status: OperationDto["steps"][number]["status"]): OperationDto["steps"][number] => ({
  id: `st_${key}`,
  key,
  label: key,
  status,
  message: null,
  startedAt: null,
  completedAt: null,
});

const setup = (status: OperationDto["status"], steps: OperationDto["steps"], locale: "en" | "it", errorCode?: OperationDto["errorCode"]) =>
  render(
    createElement(SiteProgress, {
      orgId: "o1",
      siteId: "s1",
      csrfToken: "c",
      initial: { id: "op_1", status, steps, ...(errorCode === undefined ? {} : { errorCode }) },
      steps: SETUP_STEPS,
    }),
    locale,
  );

describe("SiteProgress: a setup left unknown (issue #449)", () => {
  it.each(LOCALES)("%s: the step in doubt is drawn running, the others as they are, and one sentence says it is being checked", (name, m) => {
    const html = setup(
      "unknown",
      [setupStep("create_database", "succeeded"), setupStep("deploy_site", "unknown"), setupStep("install_wordpress", "pending")],
      name,
    );
    const doubt = itemOf(html, m.site.progress.deploy_site);
    expect(doubt).toContain('aria-current="step"');
    expect(doubt).toContain("animate-spin");
    // The step not reached keeps the plain circle, and the one done keeps its tick.
    const waiting = itemOf(html, m.site.progress.install_wordpress);
    expect(waiting).not.toContain("aria-current");
    expect(waiting).not.toContain("animate-spin");
    expect(itemOf(html, m.site.progress.create_database)).not.toContain("animate-spin");
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(decode(html)).toContain(m.site.progress.checking);
    // Neither stopped nor failed: no retry button and none of the failure texts.
    expect(decode(html)).not.toContain(m.site.progress.retry);
    expect(decode(html)).not.toContain(m.site.progress.failed);
    expect(decode(html)).not.toContain(m.site.progress.unconfirmed);
  });

  it.each(LOCALES)("%s: the sentence is one a person reads, in the language of the page", (name, m) => {
    expect(m.site.progress.checking.length).toBeGreaterThan(20);
    expect(m.site.progress.checking).not.toBe((name === "en" ? itCatalog : en).site.progress.checking);
  });

  it("an operation that runs with no step in doubt says nothing about checking", () => {
    const html = setup("processing", [setupStep("create_database", "running")], "en");
    expect(decode(html)).not.toContain(en.site.progress.checking);
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  });

  it("an operation closed as failed keeps its texts and its retry button, whatever its steps say", () => {
    const html = setup("failed", [setupStep("deploy_site", "unknown")], "en", "OPERATION_AMBIGUOUS");
    expect(decode(html)).toContain(en.site.progress.unconfirmed);
    expect(decode(html)).toContain(en.site.progress.retry);
    expect(decode(html)).not.toContain(en.site.progress.checking);
    expect(html).not.toContain("aria-current");
    expect(html).not.toContain("animate-spin");
  });
});

type RunningOperation = Parameters<typeof WordpressProgress>[0]["operation"];

const update = (status: RunningOperation["status"], steps: RunningOperation["steps"]): RunningOperation => ({
  id: "op_2",
  kind: "site.wordpress.update",
  status,
  steps,
});

describe("WordpressProgress: an update left unknown (issue #449)", () => {
  it.each(LOCALES)("%s: the step in doubt is drawn running and read as running, and one sentence says it is being checked", (name, m) => {
    const t = m.site.wordpress;
    const html = render(
      createElement(WordpressProgress, {
        operation: update("unknown", [
          { key: "backup", status: "succeeded" },
          { key: "update", status: "unknown" },
        ]),
      }),
      name,
    );
    const doubt = itemOf(html, t.progress.update);
    expect(doubt).toContain('aria-current="step"');
    expect(doubt).toContain("animate-spin");
    expect(doubt).toContain(t.step.running);
    expect(doubt).not.toContain(t.step.waiting);
    // The step not reached is still waiting.
    const waiting = itemOf(html, t.progress.settle);
    expect(waiting).toContain(t.step.waiting);
    expect(waiting).not.toContain("animate-spin");
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(decode(html)).toContain(t.progress.checking);
  });

  it.each(LOCALES)("%s: the sentence is one a person reads, in the language of the page", (name, m) => {
    expect(m.site.wordpress.progress.checking.length).toBeGreaterThan(20);
    expect(m.site.wordpress.progress.checking).not.toBe((name === "en" ? itCatalog : en).site.wordpress.progress.checking);
  });

  it("the check of the site's updates is drawn the same way", () => {
    const html = render(
      createElement(WordpressProgress, {
        operation: { id: "op_3", kind: "site.wordpress.inspect", status: "unknown", steps: [{ key: "inspect", status: "unknown" }] },
      }),
      "en",
    );
    expect(itemOf(html, en.site.wordpress.progress.inspect)).toContain("animate-spin");
    expect(decode(html)).toContain(en.site.wordpress.progress.checking);
  });

  it("an update that runs with no step in doubt says nothing about checking", () => {
    const html = render(createElement(WordpressProgress, { operation: update("processing", [{ key: "update", status: "running" }]) }), "en");
    expect(decode(html)).not.toContain(en.site.wordpress.progress.checking);
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  });

  it("stepWord answers what it did for its other callers", () => {
    expect(stepWord("unknown")).toBe("waiting");
    expect(stepWord("pending")).toBe("waiting");
    expect(stepWord("running")).toBe("running");
    expect(stepWord("failed")).toBe("failed");
    expect(stepWord("cancelled")).toBe("failed");
  });
});
