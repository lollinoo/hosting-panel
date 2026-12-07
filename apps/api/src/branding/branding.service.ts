import { Inject, Injectable } from "@nestjs/common";
import { DEFAULT_BRANDING, type BrandingAccent, type BrandingDto, type BrandingInput } from "@hosting-panel/contracts";
import {
  appendAuditEvent,
  getBranding,
  saveBranding,
  sql,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

// The key of the advisory lock that orders saves, hashed in SQL as the hostname lock of migration 0025 is. There is no row to
// lock on the first save, so a row lock would not cover it. The lock is held until the transaction ends.
const SAVE_LOCK_KEY = "hp.panel_branding";

/** The panel's name and accent colour: one stored choice, or the defaults while nobody has made one. */
@Injectable()
export class BrandingService {
  public constructor(@Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient) {}

  public async get(): Promise<BrandingDto> {
    return this.#dto(await getBranding(this.dbClient.db));
  }

  public async save(input: BrandingInput, actorId: string): Promise<BrandingDto> {
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      // Taken before the old value is read: two saves that overlap would otherwise record the same "previous" value.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const before = this.#dto(await getBranding(t));
      await saveBranding(t, { ...input, actorId });
      // The name is not a secret, so the audit row can say what it was and what it became.
      await appendAuditEvent(t, {
        actorId,
        actorType: "user",
        action: "admin.branding.update",
        targetType: "panel_branding",
        targetId: null,
        details: { name: input.name, accent: input.accent, previousName: before.name, previousAccent: before.accent },
      });
    });
    return { name: input.name, accent: input.accent };
  }

  // The table's CHECK keeps the accent to the four keys, so the cast only names what the database guarantees.
  #dto(row: { name: string; accent: string } | null): BrandingDto {
    return row === null ? { ...DEFAULT_BRANDING } : { name: row.name, accent: row.accent as BrandingAccent };
  }
}
