import type { PlatformCapabilitiesDto } from "@hosting-panel/contracts";
import { FeatureOff } from "@/components/shared/page-notice";
import type { Messages } from "@/i18n";

/** The applications pages when the feature is off or a support visit is on: the page's header (`title`, the one its tab uses; the applications' name by default), then one plain sentence. */
export function AppsUnavailable({ m, reason, title }: { m: Messages; reason: "off" | "support"; title?: string }) {
  return <FeatureOff title={title ?? m.apps.nav}>{m.apps.unavailable[reason]}</FeatureOff>;
}

/** The gate every /apps page runs first; null = go on. */
export function appsGate(ctx: { capabilities: PlatformCapabilitiesDto | null; support: unknown }): "off" | "support" | null {
  if (ctx.support !== null) return "support";
  return ctx.capabilities?.applicationStacksAvailable === true ? null : "off";
}
