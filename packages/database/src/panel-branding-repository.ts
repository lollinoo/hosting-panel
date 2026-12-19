import { eq } from "drizzle-orm";
import type { BrandingAssetMimeType, BrandingAssetSlot } from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "./client.js";
import { panelBranding, panelBrandingAssets } from "./schema.js";

const ROW_ID = 1;

export interface PanelBrandingRecord {
  name: string;
  accent: string;
  hideNameWithLogo: boolean;
  settings: Record<string, unknown>;
  updatedAt: Date;
  updatedByUserId: string | null;
}

export interface PanelBrandingAssetMetaRecord {
  slot: BrandingAssetSlot;
  mimeType: BrandingAssetMimeType;
  sha256: string;
  byteSize: number;
  width: number;
  height: number;
  updatedAt: Date;
  updatedByUserId: string | null;
}

export interface PanelBrandingAssetRecord extends PanelBrandingAssetMetaRecord {
  dataBase64: string;
}

/** `null` when nobody has saved a choice yet: the caller shows the defaults. */
export async function getBranding(db: DatabaseExecutor): Promise<PanelBrandingRecord | null> {
  const [row] = await db.select().from(panelBranding).where(eq(panelBranding.id, ROW_ID));
  return row
    ? {
        name: row.name,
        accent: row.accent,
        hideNameWithLogo: row.hideNameWithLogo,
        settings: row.settings ?? {},
        updatedAt: row.updatedAt,
        updatedByUserId: row.updatedByUserId,
      }
    : null;
}

export async function saveBranding(
  tx: DatabaseExecutor,
  input: {
    name: string;
    accent: string;
    hideNameWithLogo?: boolean;
    settings?: Record<string, unknown>;
    actorId: string | null;
  },
): Promise<void> {
  const fields = {
    name: input.name,
    accent: input.accent,
    hideNameWithLogo: input.hideNameWithLogo ?? false,
    settings: input.settings ?? {},
    updatedByUserId: input.actorId,
    updatedAt: new Date(),
  };
  await tx
    .insert(panelBranding)
    .values({ id: ROW_ID, ...fields })
    .onConflictDoUpdate({ target: panelBranding.id, set: fields });
}

/** Metadata of all uploaded branding assets (without binary payload, safe for fast branding reads). */
export async function listBrandingAssetMeta(db: DatabaseExecutor): Promise<PanelBrandingAssetMetaRecord[]> {
  const rows = await db
    .select({
      slot: panelBrandingAssets.slot,
      mimeType: panelBrandingAssets.mimeType,
      sha256: panelBrandingAssets.sha256,
      byteSize: panelBrandingAssets.byteSize,
      width: panelBrandingAssets.width,
      height: panelBrandingAssets.height,
      updatedAt: panelBrandingAssets.updatedAt,
      updatedByUserId: panelBrandingAssets.updatedByUserId,
    })
    .from(panelBrandingAssets);
  return rows.map((row) => ({
    slot: row.slot as BrandingAssetSlot,
    mimeType: row.mimeType as BrandingAssetMimeType,
    sha256: row.sha256,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    updatedAt: row.updatedAt,
    updatedByUserId: row.updatedByUserId,
  }));
}

/** Full asset record including `dataBase64` for serving HTTP bytes or embedding CID email logos. */
export async function getBrandingAsset(
  db: DatabaseExecutor,
  slot: BrandingAssetSlot,
): Promise<PanelBrandingAssetRecord | null> {
  const [row] = await db.select().from(panelBrandingAssets).where(eq(panelBrandingAssets.slot, slot));
  if (!row) return null;
  return {
    slot: row.slot as BrandingAssetSlot,
    mimeType: row.mimeType as BrandingAssetMimeType,
    sha256: row.sha256,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    dataBase64: row.dataBase64,
    updatedAt: row.updatedAt,
    updatedByUserId: row.updatedByUserId,
  };
}

export async function saveBrandingAsset(
  tx: DatabaseExecutor,
  input: {
    slot: BrandingAssetSlot;
    mimeType: BrandingAssetMimeType;
    sha256: string;
    byteSize: number;
    width: number;
    height: number;
    dataBase64: string;
    actorId: string | null;
  },
): Promise<PanelBrandingAssetMetaRecord> {
  const updatedAt = new Date();
  const fields = {
    mimeType: input.mimeType,
    sha256: input.sha256,
    byteSize: input.byteSize,
    width: input.width,
    height: input.height,
    dataBase64: input.dataBase64,
    updatedAt,
    updatedByUserId: input.actorId,
  };
  await tx
    .insert(panelBrandingAssets)
    .values({ slot: input.slot, ...fields })
    .onConflictDoUpdate({ target: panelBrandingAssets.slot, set: fields });
  return {
    slot: input.slot,
    mimeType: input.mimeType,
    sha256: input.sha256,
    byteSize: input.byteSize,
    width: input.width,
    height: input.height,
    updatedAt,
    updatedByUserId: input.actorId,
  };
}

export async function deleteBrandingAsset(tx: DatabaseExecutor, slot: BrandingAssetSlot): Promise<boolean> {
  const deleted = await tx
    .delete(panelBrandingAssets)
    .where(eq(panelBrandingAssets.slot, slot))
    .returning({ slot: panelBrandingAssets.slot });
  return deleted.length > 0;
}
