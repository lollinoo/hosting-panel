import { cn } from "@/lib/utils";
import { useMessages } from "@/i18n/provider";

export const WIZARD_STEPS = ["choose", "configure", "domains", "review", "install"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** Uses the messages context: render it inside a client component (AppWizard). `steps` leaves out the ones an application skips. */
export function WizardSteps({ current, steps = WIZARD_STEPS }: { current: WizardStep; steps?: readonly WizardStep[] }) {
  const m = useMessages();
  return <StepList label={m.apps.wizard.stepsLabel} at={steps.indexOf(current)} steps={steps.map((step) => m.apps.wizard.step[step])} />;
}

export function StepList({ label, at, steps }: { label: string; at: number; steps: string[] }) {
  const m = useMessages();
  return (
    <ol aria-label={label} className="flex flex-wrap gap-2 text-caption sm:gap-x-6 sm:text-body">
      {steps.map((step, i) => (
        <li
          key={step}
          aria-current={i === at ? "step" : undefined}
          className={cn("flex items-center gap-1 sm:gap-2", i === at ? "font-semibold text-foreground" : "text-muted")}
        >
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-full border text-caption tabular-nums",
              i === at ? "border-accent bg-accent text-on-accent" : i < at ? "border-accent text-accent" : "text-muted",
            )}
          >
            {i < at ? "✓" : i + 1}
          </span>
          <span>
            {step}
            {i < at && (
              <>
                {" "}
                <span className="sr-only">{m.apps.wizard.done}</span>
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
