import type { AppStackDeploymentDto, AppStackDetailDto } from "@hosting-panel/contracts";
import { LocalTime } from "@/components/shared/local-time";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import type { Tone } from "@/components/ui/status-pill";
import { format, type Locale, type Messages } from "@/i18n";
import { HealthBadge } from "./app-stack-status";
import { appStackProblemText, formatCpu, formatMemory } from "./app-stack-view";

/** The tone of an operation in the history: waiting and running are work in progress; one whose outcome is not known is a warning. */
const DEPLOYMENT_STATUS_TONE: Readonly<Record<AppStackDeploymentDto["status"], Tone>> = {
  queued: "busy",
  running: "busy",
  succeeded: "ok",
  failed: "down",
  unknown: "warn",
  cancelled: "idle",
};

type Components = AppStackDetailDto["components"];
const muted = "text-body text-muted";
/** The padding of a panel body that holds text rather than a table. */
const BODY = "px-5 py-4";

export function AppStackComponents({ components, m, locale }: { components: Components; m: Messages; locale: Locale }) {
  const t = m.apps.components;
  const healthy = components.filter((c) => c.health === "healthy").length;
  return (
    <Panel
      title={m.apps.detail.section.components}
      description={format(components.length === 1 ? t.summaryOne : t.summary, { healthy, total: components.length })}
    >
      <ul className="divide-y divide-border-soft">
        {components.map((c) => (
          <li key={c.key} className="space-y-1 px-5 py-3 text-body">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-medium">{c.key}</span>
              <HealthBadge health={c.health} m={m} />
            </div>
            <p className="text-muted">
              {c.healthObservedAt ? (
                <LocalTime iso={c.healthObservedAt} locale={locale} sentence={t.lastCheck} />
              ) : (
                t.neverChecked
              )}
            </p>
            <p className="text-muted">{c.dependsOn.length ? format(t.dependsOn, { list: c.dependsOn.join(", ") }) : t.noDependencies}</p>
            {c.ingress && <p className="text-muted">{t.web}</p>}
            <p className="text-muted">{format(t.resources, { cpu: formatCpu(c.cpuMilli, locale), memory: formatMemory(c.memoryBytes, locale) })}</p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function AppStackSettings({ parameters, m }: { parameters: AppStackDetailDto["parameters"]; m: Messages }) {
  return (
    <Panel title={m.apps.detail.section.settings}>
      <div className={BODY}>
        {parameters.length === 0 ? (
          <p className={muted}>{m.apps.settings.none}</p>
        ) : (
          <dl className="grid gap-x-4 gap-y-2 text-body sm:grid-cols-[max-content_1fr]">
            {parameters.map((p) => (
              <div key={p.key} className="contents">
                <dt className="text-muted">{p.label}</dt>
                <dd className="break-all">{String(p.value)}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </Panel>
  );
}

export function AppStackData({ volumes, m }: { volumes: AppStackDetailDto["volumes"]; m: Messages }) {
  const t = m.apps.data;
  return (
    <Panel title={m.apps.detail.section.data} description={t.keptNote}>
      {volumes.length === 0 ? (
        <p className={`${BODY} ${muted}`}>{t.none}</p>
      ) : (
        <ul className="divide-y divide-border-soft text-body">
          {volumes.map((d) => (
            <li key={d.key} className="flex flex-wrap items-center gap-2 px-5 py-3">
              <span className="font-mono">{d.key}</span>
              <span className="text-muted">{t.status[d.status]}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function AppStackResources({
  cpuMilli,
  memoryBytes,
  components,
  m,
  locale,
}: {
  cpuMilli: number;
  memoryBytes: string;
  components: Components;
  m: Messages;
  locale: Locale;
}) {
  return (
    <Panel
      title={m.apps.detail.section.resources}
      description={format(m.apps.resources.total, { cpu: formatCpu(cpuMilli, locale), memory: formatMemory(memoryBytes, locale) })}
    >
      <ul className="divide-y divide-border-soft text-body">
        {components.map((c) => (
          <li key={c.key} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
            <span className="font-mono">{c.key}</span>
            <span className="text-muted tabular-nums">
              {format(m.apps.components.resources, { cpu: formatCpu(c.cpuMilli, locale), memory: formatMemory(c.memoryBytes, locale) })}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function AppStackHistory({ deployments, m, locale }: { deployments: AppStackDeploymentDto[] | null; m: Messages; locale: Locale }) {
  const t = m.apps.history;
  const title = m.apps.detail.section.history;
  if (deployments === null) return <Panel title={title}><p className={`${BODY} ${muted}`}>{m.apps.detail.sectionError}</p></Panel>;
  if (deployments.length === 0) return <Panel title={title}><p className={`${BODY} ${muted}`}>{t.empty}</p></Panel>;
  const when = (iso: string) => <LocalTime iso={iso} locale={locale} />;
  return (
    <Panel title={title}>
      <ul className="divide-y divide-border-soft text-body">
        {deployments.map((d) => {
          // Only a failed entry reads as failed; an outcome to be verified keeps its own words.
          const failed = d.status === "failed";
          // Failed with OPERATION_AMBIGUOUS: the panel closed it because its outcome could not be read (issue #183), so
          // "reload the page shortly" would never come true.
          const problem = failed && d.problem === "OPERATION_AMBIGUOUS" ? t.unconfirmed : appStackProblemText(m, d.problem, d.kind);
          return (
            <li key={d.id} className="space-y-1 px-5 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium">{t.kind[d.kind.slice("stack.".length) as keyof typeof t.kind]}</span>
                <Badge variant={DEPLOYMENT_STATUS_TONE[d.status]}>{t.status[d.status]}</Badge>
                {d.revisionNumber !== null && <span className="text-muted">{format(m.apps.detail.releaseLine, { n: d.revisionNumber })}</span>}
              </div>
              <p className="flex flex-wrap gap-x-3 text-muted tabular-nums">
                {when(d.startedAt)}
                {d.endedAt && when(d.endedAt)}
              </p>
              {problem && (failed || problem !== t.problemGeneric) && <p className={failed ? "text-down" : "text-muted"}>{problem}</p>}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
