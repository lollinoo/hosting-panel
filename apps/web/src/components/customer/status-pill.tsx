import type { DriftSummary, SiteStatus } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { StatusPill as Pill, type Tone } from "@/components/ui/status-pill";

type LabelKey = keyof Messages["site"]["status"];

const VIEWS: Record<SiteStatus, { tone: Tone; labelKey: LabelKey }> = {
  ready: { tone: "ok", labelKey: "online" },
  deploying: { tone: "busy", labelKey: "settingUp" },
  degraded: { tone: "down", labelKey: "problem" },
  stopped: { tone: "idle", labelKey: "stopped" },
  maintenance: { tone: "warn", labelKey: "maintenance" },
};

export function toSiteStatusView(
  status: SiteStatus,
  driftSummary?: DriftSummary,
): { tone: Tone; labelKey: LabelKey } {
  // A "ready" site whose running setup no longer matches what was asked for is not really fine, but it is not broken:
  // it has a word of its own, so "problem" stays with a degraded site and two tones never share a word.
  if (status === "ready" && driftSummary?.overallDriftStatus === "drifted") {
    return { tone: "warn", labelKey: "needsChecking" };
  }
  return VIEWS[status];
}

export function StatusPill({
  status,
  driftSummary,
  labels,
}: {
  status: SiteStatus;
  driftSummary?: DriftSummary;
  labels: Messages["site"]["status"];
}) {
  const { tone, labelKey } = toSiteStatusView(status, driftSummary);
  return <Pill tone={tone}>{labels[labelKey]}</Pill>;
}
