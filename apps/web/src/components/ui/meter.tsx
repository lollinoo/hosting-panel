import { cn } from "@/lib/utils";

export interface MeterProps {
  /** How full it is, as a percent. It is rounded and held between 0 and 100; NaN reads as 0. */
  value: number;
  /** What the bar measures, for a screen reader. */
  label: string;
  /** From this percent up the fill is `warn`. */
  warnAt?: number;
  /** From this percent up the fill is `down`. */
  downAt?: number;
  /** Write the percent after the bar. A caller that already shows the figure beside it passes `false`; the bar keeps it for a screen reader. */
  showValue?: boolean;
}

/** A thin bar that shows a level (disk use, memory), neutral until `warnAt`, then `warn`, then `down` from `downAt`. Work under way is a Progress. */
function Meter({ value, label, warnAt = 80, downAt = 90, showValue = true }: MeterProps) {
  const n = Number.isNaN(value) ? 0 : Math.round(Math.min(100, Math.max(0, value)));
  const fill = n >= downAt ? "bg-down" : n >= warnAt ? "bg-warn" : "bg-muted-2";
  return (
    <div className="flex items-center gap-3">
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={n}
        aria-valuetext={`${n}%`}
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-idle-bg"
      >
        <div className={cn("h-full", fill)} style={{ width: `${n}%` }} />
      </div>
      {showValue ? <span className="w-10 text-right text-caption tabular-nums text-muted">{n}%</span> : null}
    </div>
  );
}

export { Meter };
