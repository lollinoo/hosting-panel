import { StackStatusBadge } from "@/components/app-stacks/app-stack-status";
import { loadStack } from "./stack-read";

export default async function AppStackLayout({ children, params }: { children: React.ReactNode; params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return r.fail;
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center gap-3">
        <h1 id="app-title" className="text-2xl font-bold tracking-tight">
          {r.s.name}
        </h1>
        <StackStatusBadge status={r.s.status} stale={r.stale} m={r.m} />
      </div>
      {children}
    </div>
  );
}
