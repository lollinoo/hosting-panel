import { AppStackOperation } from "@/components/app-stacks/app-stack-operation";
import { appPages } from "@/components/app-stacks/app-pages";
import { StackStatusBadge } from "@/components/app-stacks/app-stack-status";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { loadStack } from "./stack-read";

export default async function AppStackLayout({ children, params }: { children: React.ReactNode; params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return r.fail;
  const { s, m, orgId, stale } = r;
  const d = m.apps.detail;
  // An operation of the application itself is still open (the customer's own, never the platform's): the one rule for
  // the progress panel and for the text of an unconfirmed outcome. It is here, not on one page, because an action on any
  // page starts one and the page that asked must follow it and refresh when it ends.
  const openOperation = s.activeOperationId;

  const tasksHref = appPages(stackId).find((p) => p.key === "tasks")!.href;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 id="app-title" className="text-2xl font-semibold tracking-tight">
          {s.name}
        </h1>
        <StackStatusBadge status={s.status} stale={stale} m={m} />
      </div>
      {/* The state alerts explain why an action is refused, and the actions are on several pages: they are told on every page. */}
      {/* «To be verified» is an operation in doubt only when the stored status says so; otherwise a reading went stale. */}
      {s.outcomeUnknown ? (
        <Alert variant="warning" role="status">
          <AlertTitle>{m.apps.status.unknown}</AlertTitle>
          {/* While an operation is open the panel still checks; once none is, it gave up and the customer is told what to do. */}
          <AlertDescription>{openOperation !== null ? d.unknownBody : d.unconfirmedBody}</AlertDescription>
        </Alert>
      ) : (
        stale && (
          <Alert variant="warning" role="status">
            <AlertDescription>{d.staleBody}</AlertDescription>
          </Alert>
        )
      )}
      {/* Work of the platform holds the application: a refused action has this to point at. */}
      {s.platformWork !== null && (
        <Alert role="status">
          <AlertDescription>{d.platformWork[s.platformWork]}</AlertDescription>
        </Alert>
      )}
      <AppStackOperation orgId={orgId} stackId={stackId} operationId={openOperation} tasksHref={tasksHref} />
      {children}
    </div>
  );
}
