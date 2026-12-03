import { useMessages } from "@/i18n/provider";

export const WIZARD_STEPS = ["choose", "configure", "domains", "review", "install"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** Uses the messages context: render it inside a client component (AppWizard). `steps` leaves out the ones an application skips. */
export function WizardSteps({ current, steps = WIZARD_STEPS }: { current: WizardStep; steps?: readonly WizardStep[] }) {
  const m = useMessages();
  const at = steps.indexOf(current);
  return (
    <ol aria-label={m.apps.wizard.stepsLabel} className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
      {steps.map((step, i) => (
        <li
          key={step}
          aria-current={i === at ? "step" : undefined}
          className={i === at ? "font-semibold text-foreground" : "text-muted-foreground"}
        >
          {m.apps.wizard.step[step]}
          {i < at && (
            <>
              {" "}
              <span aria-hidden>✓</span>
              <span className="sr-only">{m.apps.wizard.done}</span>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}
