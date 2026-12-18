import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { createElement, type ReactElement } from "react";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import type { Messages } from "@/i18n";

const fetchUpstream = vi.fn();
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: async () => ({ accessToken: "tok", csrfToken: "csrf" }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/" }));

import { DELETE as deleteSite } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/route";
import { PATCH as changeRuntime } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/runtime/route";
import { GET as getLogs } from "@/app/api/bff/orgs/[orgId]/managed-sites/[siteId]/logs/route";
import { SITE_TABS } from "@/components/customer/site-pages";
import { SiteLogs } from "@/components/customer/site-logs";
import { DeleteSiteForm } from "@/components/customer/delete-site-dialog";
import { Dialog } from "@/components/ui/dialog";
import { deleteErrorMessage, siteChangeErrorMessage } from "@/lib/site-delete";
import { renewKeyAfter, showSetupProgress } from "@/lib/site-setup";
import { I18nProvider } from "@/i18n/provider";

const params = { params: Promise.resolve({ orgId: "org-1", siteId: "s1" }) };
const req = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
  new Request(`http://localhost:3000${url}`, {
    method,
    headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "X-CSRF-Token": "csrf", "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("site management BFF", () => {
  beforeEach(() => fetchUpstream.mockReset());

  it("delete BFF forwards confirmName and requires CSRF", async () => {
    const noCsrf = req("DELETE", "/x", { "X-CSRF-Token": "bad", "Idempotency-Key": "k" }, { confirmName: "Hotel" });
    expect((await deleteSite(noCsrf, params)).status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: {} });
    await deleteSite(req("DELETE", "/x", { "Idempotency-Key": "k" }, { confirmName: "Hotel" }), params);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/organizations/org-1/managed-sites/s1",
      expect.objectContaining({ method: "DELETE", idempotencyKey: "k", body: { confirmName: "Hotel" } }),
    );
  });

  it("runtime BFF rejects a PHP version outside the list before calling upstream", async () => {
    const bad = await changeRuntime(req("PATCH", "/x", { "Idempotency-Key": "k" }, { phpVersion: "5.6" }), params);
    expect(bad.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValue({ ok: true, status: 202, data: {} });
    await changeRuntime(req("PATCH", "/x", { "Idempotency-Key": "k" }, { phpVersion: "8.5" }), params);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/organizations/org-1/managed-sites/s1/runtime",
      expect.objectContaining({ method: "PATCH", body: { phpVersion: "8.5" } }),
    );
  });

  it("logs BFF clamps tail and forwards", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: [] } });
    const call = async (q: string) => {
      await getLogs(req("GET", `/x${q}`), params);
      return fetchUpstream.mock.calls.at(-1)![0];
    };
    expect(await call("")).toBe("v1/organizations/org-1/managed-sites/s1/logs?tail=200");
    expect(await call("?tail=9999")).toBe("v1/organizations/org-1/managed-sites/s1/logs?tail=500");
    expect(await call("?tail=0")).toBe("v1/organizations/org-1/managed-sites/s1/logs?tail=1");
    expect(await call("?tail=abc")).toBe("v1/organizations/org-1/managed-sites/s1/logs?tail=200");
  });
});

describe("site management UI", () => {
  it("SITE_TABS ends with logs", () => {
    expect(SITE_TABS.at(-1)!.key).toBe("logs");
    expect(SITE_TABS.at(-1)!.href("s1")).toBe("/sites/s1/logs");
  });

  it("setup progress shows only for a running setup or a failed one on a degraded site", () => {
    expect(showSetupProgress("deploying", "processing")).toBe(true);
    expect(showSetupProgress("deploying", "accepted")).toBe(true);
    expect(showSetupProgress("deploying", "succeeded")).toBe(false); // a restart or PHP change
    expect(showSetupProgress("deploying", undefined)).toBe(false);
    expect(showSetupProgress("degraded", "failed")).toBe(true);
    expect(showSetupProgress("degraded", "succeeded")).toBe(false);
    expect(showSetupProgress("ready", "failed")).toBe(false);
  });

  it("an idempotency key is renewed only after a 4xx", () => {
    expect([200, 202, 500, 502, 503].map(renewKeyAfter)).toEqual([false, false, false, false, false]);
    expect([400, 409, 422].map(renewKeyAfter)).toEqual([true, true, true]);
  });

  it("delete form names the site and keeps the button disabled until the name is typed", () => {
    for (const m of [en, itMsgs]) {
      const html = renderToStaticMarkup(
        createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: createElement(Dialog, { open: true }, createElement(DeleteSiteForm, { siteName: "Hotel", onConfirm: async () => null, onCancel: () => {} })) }),
      );
      expect(html).toContain("<strong>Hotel</strong>");
      expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*(Delete application|Elimina l(&#x27;|')applicazione)/);
    }
  });

  it("a delete that something still holds says what it waits for, in both languages (#221)", () => {
    expect(deleteErrorMessage(en, "RESOURCE_LOCKED", "restore_settling")).toBe(
      "A restore of this site is still finishing. Try again in a few minutes.",
    );
    expect(deleteErrorMessage(en, "RESOURCE_LOCKED", "backup_running")).toBe(
      "A backup task of this site is running. Try again when it has finished.",
    );
    expect(deleteErrorMessage(itMsgs, "RESOURCE_LOCKED", "restore_settling")).toBe(itMsgs.site.delete.restoreSettling);
    expect(deleteErrorMessage(itMsgs, "RESOURCE_LOCKED", "backup_running")).toBe(itMsgs.site.delete.backupRunning);
    expect(itMsgs.site.delete.restoreSettling).not.toBe(en.site.delete.restoreSettling);
    expect(itMsgs.site.delete.backupRunning).not.toBe(en.site.delete.backupRunning);
  });

  it("a change of a site whose delete was asked says the site is being deleted, in both languages (#322)", () => {
    expect(en.site.manage.deleteRequested).toBe("This site is being deleted, so it cannot be changed. Delete it again to finish.");
    expect(itMsgs.site.manage.deleteRequested).not.toBe(en.site.manage.deleteRequested);
    for (const m of [en, itMsgs]) {
      expect(siteChangeErrorMessage(m, "RESOURCE_LOCKED", "delete_requested")).toBe(m.site.manage.deleteRequested);
      // Every other refusal keeps the text of its code.
      expect(siteChangeErrorMessage(m, "RESOURCE_LOCKED")).toBe(m.errors.RESOURCE_LOCKED);
      expect(siteChangeErrorMessage(m, "RESOURCE_LOCKED", "not_ready")).toBe(m.errors.RESOURCE_LOCKED);
      expect(siteChangeErrorMessage(m, "VALIDATION_ERROR", "delete_requested")).toBe(m.errors.VALIDATION_ERROR);
    }
  });

  it("a delete the panel could not check says nothing was deleted, not the generic error (#221)", () => {
    expect(deleteErrorMessage(en, "DOCKER_ENGINE_UNAVAILABLE")).toBe(en.site.delete.unavailable);
    expect(deleteErrorMessage(itMsgs, "DOCKER_ENGINE_UNAVAILABLE")).toBe(itMsgs.site.delete.unavailable);
    expect(en.site.delete.unavailable).toBe(
      "The panel cannot check right now whether a backup task of this site is running, so the site was not deleted. Try again in a few minutes.",
    );
    expect(itMsgs.site.delete.unavailable).not.toBe(en.site.delete.unavailable);
    for (const m of [en, itMsgs]) expect(deleteErrorMessage(m, "DOCKER_ENGINE_UNAVAILABLE")).not.toBe(m.errors.generic);
  });

  it("a delete refusal without one of those reasons keeps the text of its code", () => {
    for (const m of [en, itMsgs]) {
      expect(deleteErrorMessage(m, "RESOURCE_LOCKED")).toBe(m.errors.RESOURCE_LOCKED);
      expect(deleteErrorMessage(m, "RESOURCE_LOCKED", "something_else")).toBe(m.errors.RESOURCE_LOCKED);
      // The reasons belong to a 409 only: any other code keeps its own text.
      expect(deleteErrorMessage(m, "VALIDATION_ERROR", "restore_settling")).toBe(m.errors.VALIDATION_ERROR);
      expect(deleteErrorMessage(m, "NOT_A_CODE")).toBe(m.errors.generic);
    }
  });

  it("new copy has no infrastructure vocabulary", () => {
    const banned = /\b(container|image|docker|volume|network|revision|service|template|mariadb|job|organization|organizzazione|servizio)\b/i;
    for (const m of [en, itMsgs]) {
      expect(JSON.stringify([m.site.manage, m.site.logs, m.site.tabs, m.site.delete])).not.toMatch(banned);
    }
  });
});

describe("SiteLogs 503 NODE_TUNNEL_OFFLINE handling", () => {
  const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal("fetch", (...a: unknown[]) => fetchSpy(...a));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function runSiteLogs(
    props: Parameters<typeof SiteLogs>[0],
    locale: "en" | "it",
    m: Messages,
  ): Promise<string> {
    const state: unknown[] = [];
    const renderWithHooks = () => {
      let i = 0;
      const effects: Array<() => void | (() => void)> = [];
      const prev = internals.H;
      internals.H = {
        useState: (init: unknown) => {
          const idx = i++;
          if (!(idx in state)) state[idx] = typeof init === "function" ? (init as () => unknown)() : init;
          return [
            state[idx],
            (next: unknown) => {
              state[idx] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[idx]) : next;
            },
          ];
        },
        useCallback: (fn: unknown) => fn,
        useEffect: (fn: () => void | (() => void)) => void effects.push(fn),
        useContext: () => ({ locale, messages: m }),
      };
      try {
        return { tree: SiteLogs(props) as ReactElement, effects };
      } finally {
        internals.H = prev;
      }
    };

    const first = renderWithHooks();
    for (const eff of first.effects) eff();
    for (let n = 0; n < 5; n++) await new Promise((r) => setTimeout(r, 0));
    const second = renderWithHooks();
    return renderToStaticMarkup(createElement(I18nProvider, { locale, messages: m, children: second.tree })).replaceAll("&#x27;", "'");
  }

  it("surfaces NODE_TUNNEL_OFFLINE on 503 before the generic 503 unavailable fallback in EN and IT", async () => {
    for (const [locale, m] of [["en", en], ["it", itMsgs]] as const) {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ error: { code: "NODE_TUNNEL_OFFLINE", message: "Worker offline" } }),
      });

      const customerHtml = await runSiteLogs({ url: "/api/bff/orgs/org-1/managed-sites/s1/logs?tail=200" }, locale, m);
      expect(customerHtml).toContain(m.errors.NODE_TUNNEL_OFFLINE);
      expect(customerHtml).not.toContain(m.site.logs.unavailable);

      const adminHtml = await runSiteLogs({ url: "/api/admin/sites/s1/logs?tail=200", admin: true }, locale, m);
      expect(adminHtml).toContain(m.errors.NODE_TUNNEL_OFFLINE);
      expect(adminHtml).not.toContain(m.admin.logs.viewer.unavailable);

      const journalHtml = await runSiteLogs({ url: "/api/admin/logs/hp-api?tail=200", admin: true, journal: true }, locale, m);
      expect(journalHtml).toContain(m.errors.NODE_TUNNEL_OFFLINE);
      expect(journalHtml).not.toContain(m.admin.logs.viewer.journalUnavailable);

      // Other 503 errors keep the existing unavailable / journalUnavailable fallback.
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ error: { code: "DOCKER_ENGINE_UNAVAILABLE" } }),
      });
      const fallbackCustomer = await runSiteLogs({ url: "/api/bff/orgs/org-1/managed-sites/s1/logs?tail=200" }, locale, m);
      expect(fallbackCustomer).toContain(m.site.logs.unavailable);
      expect(fallbackCustomer).not.toContain(m.errors.NODE_TUNNEL_OFFLINE);
    }
  });
});
