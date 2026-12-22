import {
  BRANDING_ASSET_SLOTS,
  BRANDING_SLOT_PROPERTY,
  applyBrandingOverrides,
  type AdminBrandingDto,
  type BrandingAssetMeta,
  type BrandingDto,
  type BrandingInput,
  type CustomerBrandingEditorDto,
  type CustomerBrandingPatch,
  type OwnerBrandingEditorDto,
} from "@hosting-panel/contracts";
import type { LocalAsset, PreviewAssets } from "@/components/shared/brand-mark";

export type Editor = CustomerBrandingEditorDto | OwnerBrandingEditorDto;
export const INHERIT = Symbol("inherit");
export const APPROVE = Symbol("approve");
type Field = string | boolean | null;
export type Edit = Field | LocalAsset | typeof INHERIT | typeof APPROVE;
export type Edits = Record<string, Edit>;

export function fieldAt(brand: BrandingDto, path: string): Field | BrandingAssetMeta {
  return path.split(".").reduce<unknown>((obj, key) => (obj as Record<string, unknown>)[key], brand) as Field | BrandingAssetMeta;
}

/** Collect only changed template leaves, including a reset of both locales. */
export function emailEdits(previous: object, next: object, prefix = "email."): Edits {
  const changes: Edits = {};
  for (const [key, value] of Object.entries(next)) {
    const before = (previous as Record<string, unknown>)[key];
    if (before === value) continue;
    if (value && typeof value === "object") Object.assign(changes, emailEdits(before as object, value, prefix + key + "."));
    else changes[prefix + key] = value;
  }
  return changes;
}

/** Project the same draft onto the panel and the separately approved message identity. */
export function brandingDraft(saved: AdminBrandingDto, editor: Editor | undefined, edits: Edits, delegation?: Editor["delegation"]) {
  const fields: Record<string, Field> = {};
  const uploads: NonNullable<BrandingInput["assets"]> = {};
  const previews: Partial<PreviewAssets> = {};
  const inherit: string[] = [];
  const approve: string[] = [];
  const restored: Record<string, Field | BrandingAssetMeta> = {};
  const accepted: Record<string, Field | BrandingAssetMeta> = {};
  for (const [path, value] of Object.entries(edits)) {
    if (value === INHERIT && editor) {
      inherit.push(path);
      restored[path] = fieldAt(editor.global, path);
    } else if (value === APPROVE) {
      approve.push(path);
      accepted[path] = fieldAt(saved, path);
    } else if (path.startsWith("assets.")) {
      const slot = BRANDING_ASSET_SLOTS.find((s) => path === `assets.${BRANDING_SLOT_PROPERTY[s]}`);
      if (!slot || typeof value !== "object") continue;
      uploads[slot] = value ? { dataBase64: value.dataBase64 } : null;
      previews[BRANDING_SLOT_PROPERTY[slot]] = value;
    } else if (typeof value !== "symbol" && (typeof value !== "object" || value === null)) {
      fields[path] = value;
    }
  }

  const branding = applyBrandingOverrides(saved, { ...restored, ...fields }, editor ? inherit : Object.keys(fields));
  const approved = editor && "approved" in editor
    ? applyBrandingOverrides(editor.approved, { ...restored, ...fields, ...accepted },
        [...inherit, ...approve.filter((path) => !editor.overrides.includes(path))])
    : branding;
  if (typeof fields.name === "string") fields.name = fields.name.trim();
  const assets = Object.keys(uploads).length ? { assets: uploads } : {};
  const customerPatch: CustomerBrandingPatch | undefined = editor && {
    revision: editor.revision,
    ...(Object.keys(fields).length && { fields }),
    ...assets,
    ...(inherit.length && { inherit }),
    ...(approve.length && { approve }),
    ...(delegation && { delegation }),
  };
  const globalPatch: BrandingInput = { ...branding, name: branding.name.trim(), assets: assets.assets };
  const changed = customerPatch
    ? Object.keys(customerPatch).length > 1
    : Boolean(assets.assets) || Object.entries(fields).some(([path, value]) => fieldAt(saved, path) !== value);

  return {
    changed, customerPatch, globalPatch,
    panel: { ...branding, assets: { ...branding.assets, ...previews } },
    messages: { ...approved, assets: { ...approved.assets, ...previews } },
  };
}
