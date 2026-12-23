import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NotificationPage from "@/app/notifications/[organizationId]/page";
import { LoginForm } from "@/components/auth/login-form";
import { OrganizationPicker } from "@/components/auth/organization-picker";
import { en } from "@/i18n/en";
import { els, mountWithHooks } from "./hook-runtime";

const readAccount = vi.hoisted(() => vi.fn());
const fetchServerMe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server-api", () => ({ fetchServerMe, readAccount }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));

const beta = { organizationId: "org_b", organizationName: "Beta", organizationStatus: "active" };
const alpha = { ...beta, organizationId: "org_a", organizationName: "Alpha" };
const page = () => NotificationPage({ params: Promise.resolve({ organizationId: beta.organizationId }) });
const signedIn = (activeOrgId: string | null) => ({
  session: { user: {}, activeOrgId, csrfToken: "csrf" }, response: { status: 200 },
});

beforeEach(() => {
  readAccount.mockResolvedValue(signedIn(alpha.organizationId));
  fetchServerMe.mockResolvedValue({ memberships: [alpha, beta] });
});
afterEach(() => vi.unstubAllGlobals());

describe("central notification links", () => {
  it.each([null, alpha.organizationId])("asks for the alerting company when the selection is %s", async (activeId) => {
    readAccount.mockResolvedValue(signedIn(activeId));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const picker = els(await page()).find((e) => e.type === OrganizationPicker)!;
    expect(picker.props).toMatchObject({ choices: [beta], csrfToken: "csrf" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("opens the list only for the matching current membership", async () => {
    readAccount.mockResolvedValue(signedIn(beta.organizationId));
    await expect(page()).rejects.toThrow("REDIRECT /apps");
    fetchServerMe.mockResolvedValue({ memberships: [alpha, { ...beta, organizationStatus: "archived" }] });
    await expect(page()).rejects.toThrow("NOT_FOUND");
    fetchServerMe.mockResolvedValue({ memberships: [alpha] });
    await expect(page()).rejects.toThrow("NOT_FOUND");
    fetchServerMe.mockResolvedValue(null);
    expect(els(await page()).find((e) => e.type === OrganizationPicker)?.props.choices).toBeNull();
  });

  it.each([null, { response: { status: 401 } }])("reopens the same notification after login (%j)", async (account) => {
    readAccount.mockResolvedValue(account);
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "ok" })));
    const login = els(await page()).find((e) => e.type === LoginForm)!;
    expect(login.props.resume).toBe(true);
    const form = mountWithHooks(LoginForm, { resume: true }, en);
    const submit = els(form.tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>;
    await submit({ preventDefault: vi.fn() });
    expect(reload).toHaveBeenCalledOnce();
    form.unmount();
  });
});
