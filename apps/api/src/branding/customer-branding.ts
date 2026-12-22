import { createHash } from "node:crypto";
import {
  AdminBrandingDtoSchema, applyBrandingOverrides, BRANDING_ASSET_SLOTS, BRANDING_SLOT_PROPERTY,
  decodeBrandingAssetBase64, findBrandingPlaceholderIssues, PLATFORM_OPS_ORG_ID, toPublicBrandingDto,
  validateBrandingAssetBytes, type AdminBrandingDto, type BrandingAssetMeta, type BrandingAssetSlot,
  type CustomerBrandingEditorDto, type CustomerBrandingPatch, type OwnerBrandingEditorDto,
} from "@hosting-panel/contracts";
import {
  and, appendAuditEvent, customerBranding, eq, isNull, membershipRoles, memberships, organizations,
  type BrandingOverrides, type HostingPanelDatabase,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";

export function checkedAsset(slot: BrandingAssetSlot, dataBase64: string) {
  const bytes = decodeBrandingAssetBase64(dataBase64);
  const checked = bytes && validateBrandingAssetBytes(slot, bytes);
  if (!bytes || !checked?.ok) {
    const reason = checked && !checked.ok ? checked.problem : "invalid_base64";
    throw new ControlPlaneError("VALIDATION_ERROR", "Invalid branding asset", {
      details: [{ field: "dataBase64", reason, message: reason }],
    });
  }
  return {
    slot, mimeType: checked.mimeType, width: checked.width, height: checked.height, byteSize: checked.byteSize,
    sha256: createHash("sha256").update(bytes).digest("hex"), dataBase64: Buffer.from(bytes).toString("base64"),
  };
}

export function validateTemplates(branding: AdminBrandingDto) {
  const issues = findBrandingPlaceholderIssues(branding);
  if (issues.length) {
    throw new ControlPlaneError("VALIDATION_ERROR", "Email template contains unknown or unconfigured placeholders", {
      details: issues.map((issue) => ({
        field: issue.path.join("."), reason: issue.reason, message: `${issue.reason}:${issue.placeholder}`,
      })),
    });
  }
}

const denied = () => new ControlPlaneError("PERMISSION_DENIED", "This branding section is not delegated.");
const missing = () => new ControlPlaneError("NOT_FOUND", "Customer not found.");

type State = Omit<typeof customerBranding.$inferSelect, "images">;

export async function readCustomerBranding(db: HostingPanelDatabase, orgId: string): Promise<State> {
  const b = customerBranding;
  const [row] = await db.select({
    organizationId: organizations.id, revision: b.revision, published: b.published, approved: b.approved,
    identityDelegated: b.identityDelegated, accessDelegated: b.accessDelegated, ownerFields: b.ownerFields,
  }).from(organizations).leftJoin(b, eq(b.organizationId, organizations.id))
    .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)));
  if (!row || orgId === PLATFORM_OPS_ORG_ID) throw missing();
  return {
    organizationId: row.organizationId, revision: row.revision ?? 0, published: row.published ?? {},
    approved: row.approved ?? {}, ownerFields: row.ownerFields ?? [],
    identityDelegated: row.identityDelegated ?? false, accessDelegated: row.accessDelegated ?? false,
  };
}

export function editorDto(global: AdminBrandingDto, state: State): CustomerBrandingEditorDto {
  return {
    global, revision: state.revision, overrides: Object.keys(state.published), ownerFields: state.ownerFields,
    delegation: { identity: state.identityDelegated, access: state.accessDelegated },
    branding: applyBrandingOverrides(global, state.published),
    approved: applyBrandingOverrides(global, state.approved),
  };
}

export function ownerDto(editor: CustomerBrandingEditorDto): OwnerBrandingEditorDto {
  if (!editor.delegation.identity && !editor.delegation.access) throw denied();
  return {
    revision: editor.revision, delegation: editor.delegation, ownerFields: editor.ownerFields,
    overrides: editor.overrides.filter((path) => !path.startsWith("email.")),
    branding: toPublicBrandingDto(editor.branding), global: toPublicBrandingDto(editor.global),
  };
}

function delegated(state: State, path: string): boolean {
  if (path.startsWith("email.")) return false;
  return ["name", "accent", "hideNameWithLogo"].includes(path) || path.startsWith("assets.")
    ? state.identityDelegated : state.accessDelegated;
}

function assetPath(slot: BrandingAssetSlot) {
  return `assets.${BRANDING_SLOT_PROPERTY[slot]}`;
}

export async function customerAsset(db: HostingPanelDatabase, orgId: string, slot: BrandingAssetSlot, sha256: string) {
  const [row] = await db.select({
    published: customerBranding.published, approved: customerBranding.approved, images: customerBranding.images,
  }).from(customerBranding).where(eq(customerBranding.organizationId, orgId));
  if (!row) return null;
  for (const map of [row.published, row.approved]) {
    const meta = map[assetPath(slot)];
    if (meta && typeof meta === "object" && meta.sha256 === sha256) {
      const dataBase64 = row.images[sha256];
      return dataBase64 ? { ...meta, dataBase64 } : null;
    }
  }
  return null;
}

// Serialize with customer removal and recheck the grant and owner role at publication.
export async function publishCustomerBranding(
  db: HostingPanelDatabase, global: AdminBrandingDto, orgId: string, patch: CustomerBrandingPatch,
  actorId: string, admin: boolean,
): Promise<CustomerBrandingEditorDto> {
  const [org] = await db.select({ status: organizations.status }).from(organizations)
    .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt))).for("update");
  if (!org || orgId === PLATFORM_OPS_ORG_ID) throw missing();
  const state = await readCustomerBranding(db, orgId);
  const { published, approved } = state;
  const ownerFields = new Set(state.ownerFields);
  const updates: BrandingOverrides = { ...patch.fields };
  const assets = BRANDING_ASSET_SLOTS.filter((slot) => patch.assets?.[slot] !== undefined);
  const changed = [...Object.keys(updates), ...assets.map(assetPath), ...patch.inherit ?? [], ...patch.approve ?? []];
  if (!admin) {
    if (org.status !== "active" || patch.delegation || patch.approve || !changed.length ||
        changed.some((path) => !delegated(state, path))) throw denied();
    const [owner] = await db.select({ id: memberships.id }).from(memberships)
      .innerJoin(membershipRoles, eq(membershipRoles.membershipId, memberships.id))
      .where(and(eq(memberships.organizationId, orgId), eq(memberships.userId, actorId),
        eq(memberships.status, "active"), eq(membershipRoles.scopeType, "organization"),
        eq(membershipRoles.roleId, "role_customer_owner"))).for("share");
    if (!owner) throw denied();
  }
  if (state.revision !== patch.revision) {
    throw new ControlPlaneError("RESOURCE_LOCKED", "Branding changed. Reload the editor before publishing.");
  }
  if (changed.length !== new Set(changed).size || patch.approve?.some((path) => !ownerFields.has(path))) {
    throw new ControlPlaneError("VALIDATION_ERROR", "Conflicting branding edits.");
  }
  const [row] = await db.select({ images: customerBranding.images }).from(customerBranding)
    .where(eq(customerBranding.organizationId, orgId));
  const images = row?.images ?? {};
  for (const slot of assets) {
    const upload = patch.assets![slot];
    let meta: BrandingAssetMeta | null = null;
    if (upload) {
      const { dataBase64, ...asset } = checkedAsset(slot, upload.dataBase64);
      meta = { ...asset, updatedAt: new Date().toISOString(), organizationId: orgId };
      images[asset.sha256] = dataBase64;
    }
    updates[assetPath(slot)] = meta;
  }
  const effective = AdminBrandingDtoSchema.parse(applyBrandingOverrides(global, { ...published, ...updates }));
  for (const path of Object.keys(updates)) {
    // Store the schema-normalized value, never untrimmed user input.
    published[path] = path.split(".").reduce<unknown>((obj, key) => (obj as Record<string, unknown>)[key], effective) as BrandingOverrides[string];
  }
  for (const path of patch.inherit ?? []) delete published[path];
  for (const path of changed) {
    if (admin) {
      if (Object.hasOwn(published, path)) approved[path] = published[path]!;
      else delete approved[path];
      ownerFields.delete(path);
    } else {
      ownerFields.add(path);
    }
  }
  if (patch.delegation) {
    state.identityDelegated = patch.delegation.identity;
    state.accessDelegated = patch.delegation.access;
  }
  state.ownerFields = [...ownerFields];
  state.revision++;
  const result = editorDto(global, state);
  validateTemplates(result.approved);
  const live = new Set(Object.values(approved).concat(Object.values(published))
    .flatMap((value) => value && typeof value === "object" ? [value.sha256] : []));
  for (const hash of Object.keys(images)) if (!live.has(hash)) delete images[hash];
  const values = { ...state, images };
  await db.insert(customerBranding).values(values).onConflictDoUpdate({ target: customerBranding.organizationId, set: values });
  await appendAuditEvent(db, {
    actorId, actorType: "user", organizationId: orgId, targetType: "customer_branding", targetId: orgId,
    action: admin ? "admin.branding.customer.update" : "customer.branding.update",
    details: { revision: state.revision, changed, inherited: patch.inherit ?? [], approved: patch.approve ?? [], delegation: result.delegation },
  });
  return result;
}
