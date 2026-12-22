import { Inject, Injectable } from "@nestjs/common";
import {
  AdminBrandingDtoSchema,
  BRANDING_SLOT_PROPERTY,
  PLATFORM_OPS_ORG_ID,
  cloneDefaultAdminBranding,
  BRANDING_ASSET_SLOTS,
  applyBrandingOverrides,
  mergeBrandingInput,
  resolveEmailLogoSlot,
  toPublicBrandingDto,
  type CustomerBrandingPatch,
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
  and,
  appendAuditEvent,
  asc,
  customerBranding,
  deleteBrandingAsset,
  eq,
  getBranding,
  getBrandingAsset,
  isNull,
  listBrandingAssetMeta,
  not,
  organizations,
  saveBranding,
  saveBrandingAsset,
  sql,
  type DatabaseClient,
  type HostingPanelDatabase,
  type PanelBrandingAssetMetaRecord,
  type PanelBrandingRecord,
} from "@hosting-panel/database";
import { panelHostOrganization } from "../auth/panel-host.js";
import {
  checkedAsset, customerAsset, editorDto, publishCustomerBranding, readCustomerBranding, validateTemplates,
} from "./customer-branding.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

// The key of the advisory lock that orders saves, hashed in SQL as the hostname lock of migration 0025 is. There is no row to
// lock on the first save, so a row lock would not cover it. The lock is held until the transaction ends.
const SAVE_LOCK_KEY = "hp.panel_branding";
// Text, overrides and binary images must all come from the same publication.
const SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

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

/** Global defaults and organization-specific publication. */
@Injectable()
export class BrandingService {
  public constructor(@Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient) {}

  /** Public UI-only branding payload (never includes email templates or reply-to settings). */
  public async get(orgId?: string | null): Promise<BrandingDto> {
    return toPublicBrandingDto(orgId ? (await this.editor(orgId)).branding : await this.getAdmin());
  }

  public resolveHost(host: string | string[] | undefined) {
    return panelHostOrganization(this.dbClient.db, host);
  }

  /** Branding is independent of host allocation and owner membership. */
  public async customers() {
    return this.dbClient.db.select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(and(isNull(organizations.deletedAt), not(eq(organizations.id, PLATFORM_OPS_ORG_ID))))
      .orderBy(asc(organizations.name), asc(organizations.id));
  }

  public async editor(orgId: string) {
    return this.dbClient.db.transaction((tx) => this.#editor(tx, orgId), SNAPSHOT);
  }

  async #editor(db: HostingPanelDatabase, orgId: string) {
    return editorDto(await this.#readAdmin(db), await readCustomerBranding(db, orgId));
  }

  public async publish(orgId: string, patch: CustomerBrandingPatch, actorId: string, admin: boolean) {
    return this.dbClient.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const db = tx as unknown as HostingPanelDatabase;
      return publishCustomerBranding(db, await this.#readAdmin(db), orgId, patch, actorId, admin);
    });
  }

  /** Complete branding payload for the Platform Operator (`/admin/branding`). */
  public async getAdmin(): Promise<AdminBrandingDto> {
    return this.dbClient.db.transaction((tx) => this.#readAdmin(tx), SNAPSHOT);
  }

  /** Raw uploaded asset record for serving cached binary bytes. */
  public async getAsset(slot: BrandingAssetSlot, orgId?: string, version?: string) {
    if (orgId) return version ? customerAsset(this.dbClient.db, orgId, slot, version) : null;
    return getBrandingAsset(this.dbClient.db, slot);
  }

  /**
   * Builds the validated branding snapshot sent to `hp-docker-executor` for outbound panel emails,
   * including the inline CID logo matching the chosen email header style when enabled.
   */
  public async getMailBranding(orgId?: string | null): Promise<PanelMailBranding> {
    return this.dbClient.db.transaction((tx) => this.#mailSnapshot(tx, orgId), SNAPSHOT);
  }

  async #mailSnapshot(db: HostingPanelDatabase, orgId?: string | null): Promise<PanelMailBranding> {
    const admin = orgId ? (await this.#editor(db, orgId)).approved : await this.#readAdmin(db);
    let inlineLogo: PanelMailBranding["inlineLogo"] = null;
    if (admin.email.showLogo) {
      const preferred = resolveEmailLogoSlot(admin.email.headerStyle);
      const meta = admin.assets[BRANDING_SLOT_PROPERTY[preferred]] ?? (preferred === "logo_dark" ? admin.assets.logoLight : null);
      const asset = meta && (meta.organizationId
        ? await customerAsset(db, meta.organizationId, meta.slot, meta.sha256)
        : await getBrandingAsset(db, meta.slot));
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

      validateTemplates(next);
      // An inherited link or template may also be used in a customer-specific message.
      if (input.links || input.email) {
        const customers = await t.select({ approved: customerBranding.approved }).from(customerBranding);
        for (const { approved } of customers) validateTemplates(applyBrandingOverrides(next, approved));
      }
      for (const slot of BRANDING_ASSET_SLOTS) {
        const edit = input.assets?.[slot];
        if (edit !== undefined) await this.#writeAsset(t, slot, edit?.dataBase64 ?? null, actorId);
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
      result = input.assets ? await this.#readAdmin(t) : next;
    });
    return result;
  }

  public async uploadAsset(slot: BrandingAssetSlot, dataBase64: string, actorId: string) {
    return this.#saveAsset(slot, dataBase64, actorId);
  }

  public async deleteAsset(slot: BrandingAssetSlot, actorId: string) {
    return this.#saveAsset(slot, null, actorId);
  }

  async #saveAsset(slot: BrandingAssetSlot, data: string | null, actorId: string) {
    return this.dbClient.db.transaction(async (tx) => {
      const db = tx as unknown as HostingPanelDatabase;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      await this.#writeAsset(db, slot, data, actorId);
      return this.#readAdmin(db);
    });
  }

  async #writeAsset(db: HostingPanelDatabase, slot: BrandingAssetSlot, data: string | null, actorId: string) {
    const audit = { actorId, actorType: "user" as const, targetType: "panel_branding", targetId: slot };
    if (data === null) {
      if (await deleteBrandingAsset(db, slot)) {
        await appendAuditEvent(db, { ...audit, action: "admin.branding.asset.delete", details: { slot } });
      }
      return;
    }
    const asset = checkedAsset(slot, data);
    await saveBrandingAsset(db, { ...asset, actorId });
    const { mimeType, byteSize, width, height, sha256 } = asset;
    await appendAuditEvent(db, {
      ...audit, action: "admin.branding.asset.update", details: { slot, mimeType, byteSize, width, height, sha256 },
    });
  }

  async #readAdmin(db: HostingPanelDatabase): Promise<AdminBrandingDto> {
    return this.#hydrate(await getBranding(db), await listBrandingAssetMeta(db));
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
