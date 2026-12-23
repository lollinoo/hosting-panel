import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRecoveryForm } from "@/components/app-stacks/app-recovery-form";
import { en } from "@/i18n/en";
import { formatSize } from "@/lib/file-browser";
import { it as italian } from "@/i18n/it";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/customer/visit-path", () => ({ useVisitPath: () => "/visit/demo" }));

const source = { id: "sbak_b", stackName: "Deleted notes", templateVersionId: "atv_b", startedAt: "2026-11-22T10:00:00.000Z", volumeKeys: ["notes"], sizeBytes: 2048 };
const props = {
  orgId: "org_1",
  csrfToken: "csrf-1",
  copies: [{ ...source, id: "sbak_a", templateVersionId: "atv_a" }, source],
};

function recovery() {
  const view = mountWithHooks(AppRecoveryForm, props, en);
  const control = (id: string) => els(view.tree).find((el) => el.props.id === id)!.props;
  const change = (id: string, value: string) => (control(id).onChange as (e: unknown) => void)({ target: { value } });
  const button = () => els(view.tree).find((el) => el.props.type === "submit")!.props;
  const submit = async () => {
    const form = els(view.tree).find((el) => el.type === "form")!;
    await (form.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
    view.render();
  };
  return { view, control, change, button, submit };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("recovering a deleted application", () => {
  it.each([en, italian])("labels copies by name and size in the active language", (m) => {
    const view = mountWithHooks(AppRecoveryForm, props, m);
    expect(textOf(view.tree)).toContain(m.apps.recovery.choose);
    expect(textOf(view.tree)).toContain(source.stackName);
    expect(textOf(view.tree)).not.toContain(source.templateVersionId);
    expect(textOf(view.tree)).toContain(formatSize(source.sizeBytes, m.common.dateLocale));
    view.unmount();
  });

  it("sends the chosen version, then goes to the private installation without starting a restore", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: { stackId: "stk_1" } }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const { view, change, button, submit } = recovery();
    expect(button().disabled).toBe(true);
    change("app-recovery-name", "  New notes ");
    view.render();
    expect(button().disabled).toBe(true);
    change("app-recovery-copy", source.id);
    view.render();
    expect(button().disabled).toBe(false);
    await submit();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "/visit/demo/api/bff/orgs/org_1/app-stacks/deleted-backups/sbak_b/install",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-1", "Idempotency-Key": expect.any(String) }),
        body: JSON.stringify({ name: "New notes", templateVersionId: "atv_b" }),
      }),
    );
    expect(push).toHaveBeenCalledWith("/visit/demo/apps/stk_1/data");
    expect(button().disabled).toBe(true);
    view.unmount();
  });

  it("keeps the original source, name and key until an uncertain install can be replayed", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: { stackId: "../other" } }, { status: 202 }))
      .mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce(Response.json({ data: { stackId: "stk_1", idempotentReplay: true } }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const { view, change, control, submit } = recovery();
    change("app-recovery-copy", source.id);
    change("app-recovery-name", "Notes");
    view.render();
    await submit();
    expect(push).not.toHaveBeenCalled();
    expect(textOf(view.tree)).toContain(en.apps.wizard.createUnknown);
    expect(control("app-recovery-name").readOnly).toBe(true);
    expect(control("app-recovery-copy").disabled).toBe(true);
    await submit();
    await submit();
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[1]);
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[2]);
    expect(push).toHaveBeenCalledWith("/visit/demo/apps/stk_1/data");
    view.unmount();
  });

  it.each([
    [404, "NOT_FOUND", undefined, en.apps.recovery.unavailable],
    [409, "CONFLICT", undefined, en.apps.recovery.unavailable],
    [422, "VALIDATION_ERROR", "version_mismatch", en.apps.recovery.unavailable],
    [422, "VALIDATION_ERROR", "STACK_TEMPLATE_UNPUBLISHED", en.apps.recovery.unavailable],
    [409, "ALREADY_EXISTS", "name_taken", en.apps.reasons.name_taken],
    [403, "PERMISSION_DENIED", undefined, en.errors.PERMISSION_DENIED],
  ] as const)("reports a refusal without leaking upstream detail (%i %s)", async (status, code, reason, message) => {
    const error = { code, message: "private details", details: [{ reason }] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error }, { status })));
    const { view, change, control, submit } = recovery();
    change("app-recovery-copy", source.id);
    change("app-recovery-name", "Notes");
    view.render();
    await submit();
    expect(textOf(view.tree)).toContain(message);
    expect(textOf(view.tree)).not.toContain("private details");
    expect(control("app-recovery-copy").disabled).toBe(false);
    expect(push).not.toHaveBeenCalled();
    view.unmount();
  });
});
