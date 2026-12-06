// Issue #449: a site setup or a WordPress update the worker left `unknown` (the executor's answer was lost, the result is
// being checked) shows its step in doubt as running and says so, as the import card does, instead of drawing a step that
// has not started with no sentence. The cards that end the operation keep their own texts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BACKUP_POLL_LIMIT_MS } from "@/components/customer/site-backups";
import type { OperationDto, SiteWordpressDto } from "@hosting-panel/contracts";

vi.mock("next/navigation", () => ({
  usePathname: () => "/sites/s1",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { en } from "@/i18n/en";
import { it as itCatalog } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { SiteProgress } from "@/components/customer/site-progress";
import { SiteWordpress, WordpressProgress, stepWord } from "@/components/customer/site-wordpress";
import { els, mountWithHooks, textOf } from "./hook-runtime";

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

describe("SiteProgress: the sentence goes when the card stops reading (issue #449)", () => {
  const SITE_URL = "/api/bff/orgs/o1/operations/op_1";
  const RAW = "Sessione non autenticata o scaduta";
  const fetchMock = vi.fn();
  const refusal = (status: number) =>
    new Response(JSON.stringify({ error: { code: "X", message: RAW, requestId: "r", retryable: false, details: [] } }), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const mount = () =>
    mountWithHooks(
      SiteProgress,
      {
        orgId: "o1",
        siteId: "s1",
        csrfToken: "c",
        initial: { id: "op_1", status: "unknown" as const, steps: [setupStep("deploy_site", "unknown")] },
        steps: SETUP_STEPS,
      },
      en,
    );
  // The step's own list item, read from the element tree: its marker and its spinner.
  const stepMark = (tree: unknown) => {
    const li = els(tree).find((e) => e.type === "li" && textOf(e).includes(en.site.progress.deploy_site));
    const icon = els(li).find((e) => typeof e.props.className === "string" && (e.props.className as string).includes("h-4"));
    return { current: li?.props["aria-current"], spinning: String(icon?.props.className).includes("animate-spin") };
  };

  it("keeps the sentence while the card is still reading, with the step marked", async () => {
    const p = mount();
    expect(textOf(p.tree)).toContain(en.site.progress.checking);
    expect(stepMark(p.tree)).toEqual({ current: "step", spinning: true });
  });

  it("keeps the sentence while it only keeps trying after a failed read", async () => {
    fetchMock.mockResolvedValue(refusal(500));
    const p = mount();
    await vi.advanceTimersByTimeAsync(2500);
    p.render();
    expect(fetchMock).toHaveBeenCalledWith(SITE_URL, expect.anything());
    expect(textOf(p.tree)).toContain(en.site.progress.pollError);
    expect(textOf(p.tree)).toContain(en.site.progress.checking);
    p.unmount();
  });

  it.each([
    ["the user is signed out", 401, en.errors.UNAUTHENTICATED],
    ["the read is refused", 404, en.site.progress.pollStopped],
  ] as const)("when %s the note says to reload, the step stays marked and the sentence is gone", async (_n, status, note) => {
    fetchMock.mockResolvedValue(refusal(status));
    const p = mount();
    await vi.advanceTimersByTimeAsync(2500);
    p.render();
    expect(textOf(p.tree)).toContain(note);
    expect(textOf(p.tree)).not.toContain(en.site.progress.checking);
    expect(stepMark(p.tree)).toEqual({ current: "step", spinning: true });
  });

  it("in Italian too", async () => {
    fetchMock.mockResolvedValue(refusal(403));
    const p = mountWithHooks(
      SiteProgress,
      { orgId: "o1", siteId: "s1", csrfToken: "c", initial: { id: "op_1", status: "unknown" as const, steps: [setupStep("deploy_site", "unknown")] }, steps: SETUP_STEPS },
      itCatalog,
    );
    expect(textOf(p.tree)).toContain(itCatalog.site.progress.checking);
    await vi.advanceTimersByTimeAsync(2500);
    p.render();
    expect(textOf(p.tree)).toContain(itCatalog.site.progress.pollStopped);
    expect(textOf(p.tree)).not.toContain(itCatalog.site.progress.checking);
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

  it.each(LOCALES)("%s: with the tab no longer reading, the step stays marked running and the sentence is gone", (name, m) => {
    const t = m.site.wordpress;
    const html = render(
      createElement(WordpressProgress, {
        operation: update("unknown", [{ key: "update", status: "unknown" }]),
        following: false,
      }),
      name,
    );
    const doubt = itemOf(html, t.progress.update);
    expect(doubt).toContain('aria-current="step"');
    expect(doubt).toContain("animate-spin");
    expect(doubt).toContain(t.step.running);
    expect(decode(html)).not.toContain(t.progress.checking);
  });

  it("the tab tells the list it no longer follows once the slow notice shows, after 10 minutes of reading", async () => {
    vi.useFakeTimers();
    const operation = update("unknown", [
      { key: "backup", status: "succeeded" },
      { key: "update", status: "unknown" },
    ]);
    const body: SiteWordpressDto = { backupsConfigured: true, state: null, runningOperation: operation, lastUpdate: null, stale: false };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: body }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    try {
      const p = mountWithHooks(SiteWordpress, { basePath: "/api/bff/orgs/o1/managed-sites/s1/wordpress", initial: body, csrfToken: "c" }, en);
      // The list is a component of its own, so the tab is read by what it hands to it.
      const list = () => els(p.tree).find((e) => e.type === WordpressProgress);
      expect(list()?.props.operation).toEqual(operation);
      expect(list()?.props.following).toBe(true);
      expect(textOf(p.tree)).not.toContain(en.site.wordpress.notices.slow);
      await vi.advanceTimersByTimeAsync(BACKUP_POLL_LIMIT_MS + 5_000);
      p.render();
      expect(textOf(p.tree)).toContain(en.site.wordpress.notices.slow);
      expect(list()?.props.operation).toEqual(operation);
      expect(list()?.props.following).toBe(false);
      p.unmount();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("stepWord answers what it did for its other callers", () => {
    expect(stepWord("unknown")).toBe("waiting");
    expect(stepWord("pending")).toBe("waiting");
    expect(stepWord("running")).toBe("running");
    expect(stepWord("failed")).toBe("failed");
    expect(stepWord("cancelled")).toBe("failed");
  });
});
