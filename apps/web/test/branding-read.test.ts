// What the panel's frame reads of its own public branding: the public route, with no session, and the defaults when
// anything goes wrong. Only the API hop is replaced.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BRANDING } from "@hosting-panel/contracts";

const fetchUpstream = vi.hoisted(() => vi.fn());
const getServerSession = vi.hoisted(() => vi.fn());
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: () => getServerSession() }));

import { getBranding } from "@/lib/branding";
import { brandMark } from "@/lib/initials";

const answers = (data: unknown, status = 200) => fetchUpstream.mockResolvedValue({ ok: status === 200, status, data });

beforeEach(() => {
  fetchUpstream.mockReset();
  getServerSession.mockReset().mockResolvedValue(null);
});

describe("getBranding", () => {
  it("returns the branding the API sends, filling missing optional fields with defaults", async () => {
    answers({ data: { name: "Studio Rossi", accent: "teal", hideNameWithLogo: true } });
    expect(await getBranding()).toEqual({
      ...DEFAULT_BRANDING,
      name: "Studio Rossi",
      accent: "teal",
      hideNameWithLogo: true,
    });
  });

  it("asks the public route with a 1.5 second budget, and sends no session", async () => {
    answers({ data: DEFAULT_BRANDING });
    await getBranding();
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(fetchUpstream).toHaveBeenCalledWith("v1/branding", { timeoutMs: 1500, headers: { "x-hp-panel-host": "panel.test" } });
  });

  it.each([true, false])("reads the selected organization during impersonation = %s", async (visit) => {
    getServerSession.mockResolvedValue({ activeOrgId: "org_b", user: {}, accessToken: "customer", impersonation: visit ? { id: "visit" } : undefined });
    answers({ data: { name: "Beta" } });
    expect((await getBranding()).name).toBe("Beta");
    expect(fetchUpstream).toHaveBeenCalledWith("v1/organizations/org_b/branding", {
      accessToken: "customer", timeoutMs: 1500, headers: { "x-hp-panel-host": "panel.test" },
    });
  });

  it("uses only the host for an administrator and refuses unknown panel addresses", async () => {
    getServerSession.mockResolvedValue({ activeOrgId: "org_b", user: { isServerAdmin: true }, accessToken: "admin" });
    answers({}, 404);
    await expect(getBranding()).rejects.toThrow();
    expect(fetchUpstream).toHaveBeenCalledWith("v1/branding", { timeoutMs: 1500, headers: { "x-hp-panel-host": "panel.test" } });
  });

  it("strips unknown or admin-only fields so nothing extra reaches the markup", async () => {
    answers({
      data: {
        name: "Rossi",
        accent: "rose",
        updatedAt: "2026-12-07",
        secret: "x",
        email: { replyTo: "private@rossi.test" },
      },
    });
    const out = await getBranding();
    expect(out).toEqual({ ...DEFAULT_BRANDING, name: "Rossi", accent: "rose" });
    expect("email" in out).toBe(false);
    expect("secret" in out).toBe(false);
  });

  it.each([
    ["a refusal", { ok: false, status: 403, error: {} }],
    ["a server error", { ok: false, status: 500, error: {} }],
    ["a timeout", { ok: false, status: 504, error: {} }],
    ["no body", { ok: true, status: 200, data: undefined }],
    ["no data", { ok: true, status: 200, data: {} }],
    ["null data", { ok: true, status: 200, data: { data: null } }],
    ["data that is text", { ok: true, status: 200, data: { data: "Rossi" } }],
    ["data that is a list", { ok: true, status: 200, data: { data: ["Rossi", "teal"] } }],
    ["neither field", { ok: true, status: 200, data: { data: { other: 1 } } }],
  ])("falls back to the defaults on %s", async (_label, reply) => {
    fetchUpstream.mockResolvedValue(reply);
    expect(await getBranding()).toEqual(DEFAULT_BRANDING);
  });

  // Fields are validated independently: one bad field falls back without dropping valid ones.
  it.each([
    ["an accent that is not one of the four", { name: "Rossi", accent: "pink" }],
    ["an accent that would break out of the attribute", { name: "Rossi", accent: '"><b>x</b>' }],
    ["an accent that is not text", { name: "Rossi", accent: 7 }],
    ["a missing accent", { name: "Rossi" }],
  ])("keeps the name and falls back to blue on %s", async (_label, data) => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data } });
    expect(await getBranding()).toEqual({ ...DEFAULT_BRANDING, name: "Rossi", accent: "blue" });
  });

  it.each([
    ["an empty name", { name: "", accent: "teal" }],
    ["a name of only spaces", { name: "   ", accent: "teal" }],
    ["a name of 41 characters", { name: "a".repeat(41), accent: "teal" }],
    ["a name with a direction override", { name: "a\u202Eb", accent: "teal" }],
    ["a name that is not text", { name: 7, accent: "teal" }],
    ["a missing name", { accent: "teal" }],
  ])("keeps the accent and falls back to the default name on %s", async (_label, data) => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data } });
    expect(await getBranding()).toEqual({ ...DEFAULT_BRANDING, name: "Hosting Panel", accent: "teal" });
  });

  it("drops malformed links independently while keeping valid branding", async () => {
    fetchUpstream.mockResolvedValue({
      ok: true,
      status: 200,
      data: { data: { name: "Rossi", accent: "teal", links: { websiteUrl: "javascript:alert(1)" } } },
    });
    expect(await getBranding()).toEqual({ ...DEFAULT_BRANDING, name: "Rossi", accent: "teal" });
  });

  it("falls back on both when neither can be shown", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name: "", accent: "pink" } } });
    expect(await getBranding()).toEqual(DEFAULT_BRANDING);
  });

  it("falls back to the defaults when the read throws", async () => {
    fetchUpstream.mockRejectedValue(new Error("connection refused"));
    expect(await getBranding()).toEqual(DEFAULT_BRANDING);
  });

  it("hands out a copy of the defaults, so one request cannot change them for the next", async () => {
    fetchUpstream.mockRejectedValue(new Error("down"));
    const first = await getBranding();
    first.name = "Changed";
    expect(DEFAULT_BRANDING.name).toBe("Hosting Panel");
    expect((await getBranding()).name).toBe("Hosting Panel");
  });
});

describe("brandMark", () => {
  it.each([
    ["Hosting Panel", "HP"],
    ["Rossi", "R"],
    ["Studio Rossi Web", "SR"],
    ["  Studio   Rossi  ", "SR"],
    ["studio rossi", "SR"],
    ["èlite caffè", "ÈC"],
    ["\u{1F680} Rocket", "\u{1F680}R"],
    ["\u{1F680}", "\u{1F680}"],
    ["", "?"],
    ["   ", "?"],
  ])("%j is %j", (name, mark) => {
    expect(brandMark(name)).toBe(mark);
  });

  it("never cuts a code point in half", () => {
    expect(brandMark("\u{1D54F} y")).toBe("\u{1D54F}Y");
  });
});
