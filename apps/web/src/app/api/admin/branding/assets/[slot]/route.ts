import { BrandingAssetSlotSchema, UploadBrandingAssetInputSchema } from "@hosting-panel/contracts";
import { emptyBody } from "@/lib/bff-body";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { bffErrorResponse } from "@/lib/bff-response";

async function resolveSlot(context: { params: Promise<{ slot: string }> }) {
  const { slot } = await context.params;
  return BrandingAssetSlotSchema.safeParse(slot);
}

export async function PUT(req: Request, context: { params: Promise<{ slot: string }> }) {
  const slot = await resolveSlot(context);
  if (!slot.success) return bffErrorResponse("VALIDATION_ERROR", "Slot asset marchio non valido", 400);
  return forwardToUpstream(req, `v1/admin/branding/assets/${slot.data}`, "PUT", undefined, {
    body: (b) => UploadBrandingAssetInputSchema.safeParse(b),
  });
}

export async function DELETE(req: Request, context: { params: Promise<{ slot: string }> }) {
  const slot = await resolveSlot(context);
  if (!slot.success) return bffErrorResponse("VALIDATION_ERROR", "Slot asset marchio non valido", 400);
  return forwardToUpstream(req, `v1/admin/branding/assets/${slot.data}`, "DELETE", undefined, {
    body: emptyBody,
  });
}
