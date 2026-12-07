import { eq } from "drizzle-orm";
import type { DatabaseExecutor } from "./client.js";
import { panelBranding } from "./schema.js";

const ROW_ID = 1;

export interface PanelBrandingRecord {
  name: string;
  accent: string;
  updatedAt: Date;
  updatedByUserId: string | null;
}

/** `null` when nobody has saved a choice yet: the caller shows the defaults. */
export async function getBranding(db: DatabaseExecutor): Promise<PanelBrandingRecord | null> {
  const [row] = await db.select().from(panelBranding).where(eq(panelBranding.id, ROW_ID));
  return row ? { name: row.name, accent: row.accent, updatedAt: row.updatedAt, updatedByUserId: row.updatedByUserId } : null;
}

export async function saveBranding(
  tx: DatabaseExecutor,
  input: { name: string; accent: string; actorId: string | null },
): Promise<void> {
  const fields = { name: input.name, accent: input.accent, updatedByUserId: input.actorId, updatedAt: new Date() };
  await tx
    .insert(panelBranding)
    .values({ id: ROW_ID, ...fields })
    .onConflictDoUpdate({ target: panelBranding.id, set: fields });
}
