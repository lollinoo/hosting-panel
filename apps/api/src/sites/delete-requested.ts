import { latestSiteOperation, type DatabaseExecutor } from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";

/** A change refused because the site's delete was asked, even if it failed halfway: 409 with the reason (R195 1.2, #322). */
export function deleteRequested(): ControlPlaneError {
  const message = "This site was asked to be deleted. Delete it again to finish; it is not changed in the meantime.";
  return new ControlPlaneError("RESOURCE_LOCKED", message, { details: [{ field: "siteId", message, reason: "delete_requested" }] });
}

/** A site somebody asked to delete is not rebuilt, moved or restored, even when the delete failed halfway (R195 1.2, #322). */
export async function assertNoDeleteAsked(db: DatabaseExecutor, siteId: string): Promise<void> {
  if (await latestSiteOperation(db, { siteId, kind: "site.delete" })) throw deleteRequested();
}
