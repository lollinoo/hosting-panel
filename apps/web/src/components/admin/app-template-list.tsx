import type { AdminAppTemplateSummaryDto } from "@hosting-panel/contracts";
import type { Tone } from "@/components/ui/status-pill";

/** The tone of each application template state: published is ok, a draft or an archived one is at rest. */
export const APP_TEMPLATE_STATE_TONE: Readonly<Record<AdminAppTemplateSummaryDto["state"], Tone>> = {
  draft: "idle",
  published: "ok",
  archived: "idle",
};
