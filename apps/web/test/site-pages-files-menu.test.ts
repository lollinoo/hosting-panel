// The files page's row menu: which actions a row offers, and that a row's Delete acts on that row alone (issue #514).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { SiteFileEntryDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { format } from "@/i18n";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/sites/s1/files",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));

import { FilesListBody, FilesPanel } from "@/components/customer/files-panel";
import { DeleteFilesDialog } from "@/components/customer/file-dialogs";
import { RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const entry = (over: Partial<SiteFileEntryDto>): SiteFileEntryDto => ({ name: "a.txt", kind: "file", size: 10, modifiedAt: "2026-11-01T00:00:00.000Z", writable: true, ...over }) as SiteFileEntryDto;
const ENTRIES = [
  entry({ name: "notes.txt" }),
  entry({ name: "site.zip", size: 900 }),
  entry({ name: "photo.png", size: 5000 }),
  entry({ name: "wp-config.php", writable: false }),
  entry({ name: "uploads", kind: "dir", size: 0 }),
];
const PROPS = { apiBase: "/api/bff/orgs/o1/managed-sites/s1", orgId: "o1", siteId: "s1", csrfToken: "c" };
const wait = () => new Promise((r) => setTimeout(r, 0));

async function mountFiles(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetchMock);
  // The panel listens to the browser's history and keeps a pending zip in its session storage: a stand-in for each.
  const store = new Map<string, string>();
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, location: { search: "" }, requestAnimationFrame: (f: () => void) => f() });
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => f());
  const mount = mountWithHooks(FilesPanel, PROPS, en);
  for (let i = 0; i < 4; i++) await wait();
  mount.render();
  return mount;
}
const listResponse = () => ({ ok: true, status: 200, json: async () => ({ data: { path: "", entries: ENTRIES, truncated: false } }) });

afterEach(() => vi.unstubAllGlobals());

describe("the files page's row menu", () => {
  it("offers each row only the actions that fit it, and Delete last after a separator", async () => {
    const mount = await mountFiles(vi.fn().mockResolvedValue(listResponse()));
    const table = els(mount.tree).find((e) => e.type === FilesListBody)!;
    const menu = table.props.rowMenu as (e: SiteFileEntryDto) => ReactNode;
    const a = en.site.files.actions;
    const labels = (name: string) => {
      const node = menu(ENTRIES.find((e) => e.name === name)!);
      return node === null ? null : els(node).filter((e) => e.type === RowActionsItem || e.type === RowActionsSeparator).map((e) => (e.type === RowActionsSeparator ? "|" : textOf(e)));
    };
    expect(labels("notes.txt")).toEqual([a.download, a.edit, a.rename, "|", a.delete]); // a text file: edit, not extract
    expect(labels("site.zip")).toEqual([a.download, a.rename, a.extract, "|", a.delete]); // an archive: extract
    expect(labels("photo.png")).toEqual([a.download, a.rename, "|", a.delete]); // not editable, not an archive
    expect(labels("uploads")).toEqual([a.rename, "|", a.delete]); // a folder: no download
    expect(labels("wp-config.php")).toEqual([a.download]); // a protected entry: no rename, no delete
    mount.unmount();
  });

  it("a row's Delete confirms that row and sends its path, and the selection stays as it was", async () => {
    const f = vi.fn().mockImplementation(async (url: string) => (String(url).includes("files/delete") ? { ok: true, status: 200, json: async () => ({ data: {} }) } : listResponse()));
    const mount = await mountFiles(f);
    // Select two other entries first, through the table's own handler.
    const table = () => els(mount.render()).find((e) => e.type === FilesListBody)!;
    (table().props.onToggle as (n: string) => void)("photo.png");
    (table().props.onToggle as (n: string) => void)("site.zip");
    expect([...(table().props.selected as Set<string>)].sort()).toEqual(["photo.png", "site.zip"]);

    const menu = table().props.rowMenu as (e: SiteFileEntryDto) => ReactNode;
    const remove = els(menu(ENTRIES[0]!)).find((e) => e.type === RowActionsItem && textOf(e) === en.site.files.actions.delete)!;
    (remove.props.onSelect as () => void)();
    const dialog = () => els(mount.render()).find((e) => e.type === DeleteFilesDialog)!;
    expect(dialog().props.open).toBe(true);
    expect((dialog().props.items as SiteFileEntryDto[]).map((e) => e.name)).toEqual(["notes.txt"]);

    expect(await (dialog().props.onConfirm as () => Promise<unknown>)()).toBeNull();
    const call = f.mock.calls.find((c) => String(c[0]).includes("files/delete"))!;
    expect(JSON.parse(call[1].body)).toEqual({ paths: ["notes.txt"] });
    expect([...(table().props.selected as Set<string>)].sort()).toEqual(["photo.png", "site.zip"]);
    mount.unmount();
  });

  it("the toolbar's Delete still acts on the selection and clears it", async () => {
    const f = vi.fn().mockImplementation(async (url: string) => (String(url).includes("files/delete") ? { ok: true, status: 200, json: async () => ({ data: {} }) } : listResponse()));
    const mount = await mountFiles(f);
    const table = () => els(mount.render()).find((e) => e.type === FilesListBody)!;
    (table().props.onToggle as (n: string) => void)("photo.png");
    const toolbarDelete = els(mount.render()).find((e) => (e.props as { children?: ReactNode }).children && textOf(e) === en.site.files.actions.delete && typeof e.props.onClick === "function")!;
    (toolbarDelete.props.onClick as () => void)();
    const dialog = () => els(mount.render()).find((e) => e.type === DeleteFilesDialog)!;
    expect((dialog().props.items as SiteFileEntryDto[]).map((e) => e.name)).toEqual(["photo.png"]);
    await (dialog().props.onConfirm as () => Promise<unknown>)();
    expect(JSON.parse(f.mock.calls.find((c) => String(c[0]).includes("files/delete"))![1].body)).toEqual({ paths: ["photo.png"] });
    expect([...(table().props.selected as Set<string>)]).toEqual([]);
    mount.unmount();
  });

  it("names each row's menu after the row", async () => {
    const mount = await mountFiles(vi.fn().mockResolvedValue(listResponse()));
    const table = els(mount.tree).find((e) => e.type === FilesListBody)!;
    const node = (table.props.rowMenu as (e: SiteFileEntryDto) => ReactNode)(ENTRIES[0]!) as { props: { label: string } };
    expect(node.props.label).toBe(format(en.site.files.list.actionsFor, { name: "notes.txt" }));
    mount.unmount();
  });
});
