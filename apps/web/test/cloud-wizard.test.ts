import { afterEach, expect, it, vi } from "vitest";
import { GET as callback } from "@/app/api/cloud-backups/callback/route";
import { CloudWizard } from "@/components/cloud-wizard";
import { Button } from "@/components/ui/button";
import { en } from "@/i18n/en";
import { it as italian } from "@/i18n/it";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const upstream = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server-session", () => ({ getSessionFromRequest: async () => ({ activeConsole: "admin", accessToken: "test" }) }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: upstream }));

const origin = "https://panel.example";
const redirectUri = origin + "/api/cloud-backups/callback";
const props = { csrfToken: "csrf", onCancel: vi.fn() };
const target = { provider: "sftp" as const, id: "bkt_" + "a".repeat(32), name: "Original" };
afterEach(() => vi.unstubAllGlobals());

function wizard(options: Parameters<typeof CloudWizard>[0] = props, locale = en) {
  const assign = vi.fn();
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => Response.json({
    data: init?.method === "POST" ? { saved: true, targetId: target.id, authorizationUrl: "https://www.dropbox.com/oauth2/authorize" }
      : { providers: [], redirectUri },
  }));
  vi.stubGlobal("window", { location: { origin, assign } });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("FormData", class {
    constructor(private form: { fields: object }) {}
    [Symbol.iterator]() { return Object.entries(this.form.fields)[Symbol.iterator](); }
  });
  const app = mountWithHooks(CloudWizard, options, locale);
  const control = (name: string) => els(app.tree).find((el) => el.props.name === name);
  function click(label: string) {
    const button = els(app.tree).find((el) => el.type === Button && textOf(el).startsWith(label));
    (button!.props.onClick as () => void)();
    app.render();
  }
  async function submit(fields: object) {
    const form = els(app.tree).find((el) => el.type === "form")!;
    (form.props.onSubmit as (event: object) => void)({
      preventDefault() {}, currentTarget: { fields, reportValidity: () => true }, nativeEvent: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    app.render();
  }
  return { app, control, click, submit, fetch, assign };
}

it("guides the administrator through registration and consent without reusing the app secret", async () => {
  const { app, control, click, submit, fetch, assign } = wizard();
  for (const name of ["Google Drive", "Dropbox", "OneDrive", "WebDAV", "SFTP"]) expect(textOf(app.tree)).toContain(name);
  click("Google Drive");
  expect(control("name")).toBeUndefined();
  await vi.waitFor(() => expect(textOf(app.render())).toContain(redirectUri));
  expect(control("clientSecret")?.props.type).toBe("password");
  await submit({ clientId: "client", clientSecret: "private" });
  expect(fetch.mock.calls[1]?.[0]).toBe("/api/cloud-backups/apps");
  expect(control("clientSecret")).toBeUndefined();
  expect(control("name")?.props.defaultValue).toBe("Google Drive");
  await submit({ name: "Daily", folder: "", sharedDriveId: "team" });
  expect(textOf(app.tree)).toContain("Daily");
  expect(fetch).toHaveBeenCalledTimes(2);
  click(en.apps.wizard.back);
  expect(control("sharedDriveId")?.props.defaultValue).toBe("team");
  await submit({ name: "Daily", folder: "", sharedDriveId: "team" });
  await submit({});
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ provider: "drive", name: "Daily", sharedDriveId: "team" });
  expect(assign).not.toHaveBeenCalled();
  expect(textOf(app.tree)).toContain(en.cloud.failed);
  fetch.mockResolvedValueOnce(Response.json({ data: { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth" } }));
  await submit({});
  expect(assign).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth");
});

it("directs owners to their administrator before collecting details, including on other panel hosts", async () => {
  const { app, control, click } = wizard({ ...props, orgId: "org" }, italian);
  click("OneDrive");
  await vi.waitFor(() => expect(textOf(app.render())).toContain("Chiedi all’amministratore"));
  expect(control("clientSecret")).toBeUndefined();
  expect(control("name")).toBeUndefined();
  vi.stubGlobal("window", { location: { origin: "https://custom.example" } });
  expect(els(app.render()).some((el) => el.props.href === origin + "/account")).toBe(true);
});

it("reconnects a private SFTP target with its existing name and location and no OAuth request", async () => {
  const { app, control, submit, fetch } = wizard({ ...props, orgId: "org", target });
  expect(control("name")).toBeUndefined();
  expect(control("folder")).toBeUndefined();
  expect(control("port")?.props.defaultValue).toBe(22);
  expect(textOf(app.tree)).not.toContain(en.cloud.manage);
  await submit({ host: "backup.example", port: "22" });
  expect(fetch).not.toHaveBeenCalled();
  expect(control("password")?.props.type).toBe("password");
  const credentials = { user: "owner", password: "pass", hostKey: "ssh-ed25519 YWJj" };
  await submit(credentials);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    ...credentials, provider: "sftp", name: target.name, targetId: target.id, organizationId: "org", host: "backup.example", port: 22,
  });
  expect(textOf(app.tree)).toContain(en.cloud.nextSteps);
});

it("returns the administrator to Destinations after consent or cancellation and owners to Account", async () => {
  const request = new Request(redirectUri + "?code=code&state=" + "a".repeat(43));
  upstream.mockResolvedValueOnce({ ok: true, data: { data: { organizationId: null } } })
    .mockResolvedValueOnce({ ok: true, data: { data: { organizationId: "org" } } });
  expect((await callback(request)).headers.get("location")).toBe("/admin/backups?tab=destinations&cloud=ok");
  expect((await callback(new Request(redirectUri))).headers.get("location")).toBe("/admin/backups?tab=destinations&cloud=error");
  expect((await callback(request)).headers.get("location")).toBe("/account?cloud=ok");
});
