import { appFirstRunInBrowser } from "@hosting-panel/contracts";
import { AppStackDomains } from "@/components/app-stacks/app-stack-domains";
import { fetchServerOrgAppStackDomains } from "@/lib/server-api";
import { pageTitle } from "@/lib/page-title";
import { loadStack } from "../stack-read";

export const generateMetadata = () => pageTitle((m) => m.apps.pages.domains);

export default async function AppStackDomainsPage({ params }: { params: Promise<{ stackId: string }> }) {
  const { stackId } = await params;
  const r = await loadStack(stackId);
  if (!r.ok) return null; // the layout shows why
  const { s, ids, stale, canChange } = r;
  const domains = await fetchServerOrgAppStackDomains(r.orgId, stackId);
  return (
    <AppStackDomains
      {...ids}
      initial={domains}
      ingress={s.ingress}
      pathTargets={s.pathTargets}
      pending={s.routesPending}
      watchCertificates={s.status === "running" || s.status === "degraded" || stale}
      httpAddresses={s.httpAddresses}
      canUpdate={canChange}
      firstRunInBrowser={appFirstRunInBrowser(s.templateId)}
      readsAddress={s.readsAddress}
      status={s.status}
    />
  );
}
