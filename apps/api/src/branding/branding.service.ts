import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  AdminBrandingDtoSchema,
  BRANDING_SLOT_PROPERTY,
  cloneDefaultAdminBranding,
  decodeBrandingAssetBase64,
  findBrandingPlaceholderIssues,
  mergeBrandingInput,
  resolveEmailLogoSlot,
  toPublicBrandingDto,
  validateBrandingAssetBytes,
  type AdminBrandingDto,
  type BrandingAccent,
  type BrandingAssetMeta,
  type BrandingAssetSlot,
  type BrandingAssetsMap,
  type BrandingDto,
  type BrandingInput,
  type PanelMailBranding,
} from "@hosting-panel/contracts";
import {
  appendAuditEvent,
  deleteBrandingAsset,
  getBranding,
  getBrandingAsset,
  listBrandingAssetMeta,
  saveBranding,
  saveBrandingAsset,
  sql,
  type DatabaseClient,
  type HostingPanelDatabase,
  type PanelBrandingAssetMetaRecord,
  type PanelBrandingAssetRecord,
  type PanelBrandingRecord,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

// The key of the advisory lock that orders saves, hashed in SQL as the hostname lock of migration 0025 is. There is no row to
// lock on the first save, so a row lock would not cover it. The lock is held until the transaction ends.
const SAVE_LOCK_KEY = "hp.panel_branding";

function toAssetMetaDto(row: PanelBrandingAssetMetaRecord): BrandingAssetMeta {
  return {
    slot: row.slot,
    mimeType: row.mimeType,
    sha256: row.sha256,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function buildAssetsMap(rows: readonly PanelBrandingAssetMetaRecord[]): BrandingAssetsMap {
  const assets: { logoLight: BrandingAssetMeta | null; logoDark: BrandingAssetMeta | null; favicon: BrandingAssetMeta | null } = {
    logoLight: null,
    logoDark: null,
    favicon: null,
  };
  for (const row of rows) {
    assets[BRANDING_SLOT_PROPERTY[row.slot]] = toAssetMetaDto(row);
  }
  return assets;
}

/** The panel's global branding configuration and validated raster assets (ADR-0047, FEAT-80). */
@Injectable()
export class BrandingService {
  public constructor(@Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient) {}

  /** Public UI-only branding payload (never includes email templates or reply-to settings). */
  public async get(): Promise<BrandingDto> {
    return toPublicBrandingDto(await this.getAdmin());
  }

  /** Complete branding payload for the Platform Operator (`/admin/branding`). */
  public async getAdmin(): Promise<AdminBrandingDto> {
    return this.#readAdmin(this.dbClient.db);
  }

  /** Raw uploaded asset record for serving cached binary bytes. */
  public async getAsset(slot: BrandingAssetSlot): Promise<PanelBrandingAssetRecord | null> {
    return getBrandingAsset(this.dbClient.db, slot);
  }

  /**
   * Builds the validated branding snapshot sent to `hp-docker-executor` for outbound panel emails,
   * including the inline CID logo matching the chosen email header style when enabled.
   */
  public async getMailBranding(): Promise<PanelMailBranding> {
    const admin = await this.getAdmin();
    let inlineLogo: PanelMailBranding["inlineLogo"] = null;
    if (admin.email.showLogo) {
      const preferred = resolveEmailLogoSlot(admin.email.headerStyle);
      const asset =
        (await getBrandingAsset(this.dbClient.db, preferred)) ??
        (preferred === "logo_dark" ? await getBrandingAsset(this.dbClient.db, "logo_light") : null);
      if (asset && (asset.mimeType === "image/png" || asset.mimeType === "image/webp" || asset.mimeType === "image/jpeg")) {
        inlineLogo = { mimeType: asset.mimeType, dataBase64: asset.dataBase64 };
      }
    }
    return {
      name: admin.name,
      accent: admin.accent,
      footerText: admin.footerText,
      links: admin.links,
      email: admin.email,
      inlineLogo,
    };
  }

  public async save(input: BrandingInput, actorId: string): Promise<AdminBrandingDto> {
    let result!: AdminBrandingDto;
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      // Taken before the old value is read: two saves that overlap would otherwise record the same "previous" value.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const before = await this.#readAdmin(t);
      const next = mergeBrandingInput(before, input);

      const placeholderIssues = findBrandingPlaceholderIssues({ links: next.links, email: next.email });
      if (placeholderIssues.length > 0) {
        throw new ControlPlaneError("VALIDATION_ERROR", "Email template contains unknown or unconfigured placeholders", {
          details: placeholderIssues.map((issue) => ({
            field: issue.path.join("."),
            reason: issue.reason,
            message: `${issue.reason}:${issue.placeholder}`,
          })),
        });
      }

      const settings = {
        loginTagline: next.loginTagline,
        metaDescription: next.metaDescription,
        footerText: next.footerText,
        links: next.links,
        email: next.email,
      };
      await saveBranding(t, {
        name: next.name,
        accent: next.accent,
        hideNameWithLogo: next.hideNameWithLogo,
        settings,
        actorId,
      });

      await appendAuditEvent(t, {
        actorId,
        actorType: "user",
        action: "admin.branding.update",
        targetType: "panel_branding",
        targetId: null,
        details: {
          name: next.name,
          accent: next.accent,
          previousName: before.name,
          previousAccent: before.accent,
          hideNameWithLogo: next.hideNameWithLogo,
          emailHeaderStyle: next.email.headerStyle,
        },
      });
      result = next;
    });
    return result;
  }

  public async uploadAsset(slot: BrandingAssetSlot, dataBase64: string, actorId: string): Promise<AdminBrandingDto> {
    const bytes = decodeBrandingAssetBase64(dataBase64);
    if (bytes === null) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Invalid base64 image payload", {
        details: [{ field: "dataBase64", reason: "invalid_base64", message: "invalid_base64" }],
      });
    }
    const checked = validateBrandingAssetBytes(slot, bytes);
    if (!checked.ok) {
      throw new ControlPlaneError("VALIDATION_ERROR", `Invalid branding asset: ${checked.problem}`, {
        details: [{ field: "dataBase64", reason: checked.problem, message: checked.problem }],
      });
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const canonicalBase64 = Buffer.from(bytes).toString("base64");

    let result!: AdminBrandingDto;
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      await saveBrandingAsset(t, {
        slot,
        mimeType: checked.mimeType,
        sha256,
        byteSize: checked.byteSize,
        width: checked.width,
        height: checked.height,
        dataBase64: canonicalBase64,
        actorId,
      });
      await appendAuditEvent(t, {
        actorId,
        actorType: "user",
        action: "admin.branding.asset.update",
        targetType: "panel_branding",
        targetId: slot,
        details: {
          slot,
          mimeType: checked.mimeType,
          byteSize: checked.byteSize,
          width: checked.width,
          height: checked.height,
          sha256,
        },
      });
      result = await this.#readAdmin(t);
    });
    return result;
  }

  public async deleteAsset(slot: BrandingAssetSlot, actorId: string): Promise<AdminBrandingDto> {
    let result!: AdminBrandingDto;
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const removed = await deleteBrandingAsset(t, slot);
      if (removed) {
        await appendAuditEvent(t, {
          actorId,
          actorType: "user",
          action: "admin.branding.asset.delete",
          targetType: "panel_branding",
          targetId: slot,
          details: { slot },
        });
      }
      result = await this.#readAdmin(t);
    });
    return result;
  }

  async #readAdmin(db: HostingPanelDatabase): Promise<AdminBrandingDto> {
    const [row, assetRows] = await Promise.all([getBranding(db), listBrandingAssetMeta(db)]);
    return this.#hydrate(row, assetRows);
  }

  #hydrate(row: PanelBrandingRecord | null, assetRows: readonly PanelBrandingAssetMetaRecord[]): AdminBrandingDto {
    const defaults = cloneDefaultAdminBranding();
    const assets = buildAssetsMap(assetRows);
    if (row === null) {
      return { ...defaults, assets };
    }
    const rawSettings = row.settings ?? {};
    const candidate = {
      name: row.name,
      accent: row.accent as BrandingAccent,
      hideNameWithLogo: row.hideNameWithLogo,
      assets,
      loginTagline: rawSettings.loginTagline ?? defaults.loginTagline,
      metaDescription: rawSettings.metaDescription ?? defaults.metaDescription,
      footerText: rawSettings.footerText ?? defaults.footerText,
      links: rawSettings.links ?? defaults.links,
      email: rawSettings.email ?? defaults.email,
    };
    const parsed = AdminBrandingDtoSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    // Defensive fallback if a future or partial JSONB blob cannot be parsed as a whole.
    return {
      ...defaults,
      name: row.name,
      accent: row.accent as BrandingAccent,
      hideNameWithLogo: row.hideNameWithLogo,
      assets,
    };
  }
}
