import { redirect } from "next/navigation";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminFirewall } from "@/lib/server-api";
import { formatZonedDate } from "@/lib/admin-alerts";
import { canChangeFirewall, hasNotInForce, needsBaseRules } from "@/lib/admin-firewall";
import { RESTART_FOLLOW_MS } from "@/lib/admin-restart";
import { ConfirmAction } from "@/components/admin/confirm-action";
import { FirewallPorts } from "@/components/admin/firewall-ports";
import { FirewallBlocks } from "@/components/admin/firewall-blocks";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { pageTitle } from "@/lib/page-title";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.firewall.title);

const Apply = ACTION_ICON.apply;

/** A panel action's progress line takes no room until it has a sentence, sits under the button and wraps at 24 rem. */
const HEADER_ACTION = "space-y-0 self-start max-w-sm [&>p:not(:empty)]:mt-1";

// The shipped host security action that loads the base rules (host-detail-actions.tsx).
const APPLY_POLICY = { policyRef: "apply_dedicated_nftables_22_80_443" };

/** The administrator's Firewall page: base rules, what stays open, ports to open, blocked addresses. */
export default async function AdminFirewallPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, fw] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminFirewall()]);
  const t = m.admin.firewall;

  const apply = (name: string, label: string, panel = false) => fw?.hostId ? (
    <ConfirmAction csrfToken={session.csrfToken} name={name} url={`/api/bff/hosts/${fw.hostId}/security`} body={APPLY_POLICY}
      label={label} variant="default" errors="firewall-base"
      {...(panel ? { icon: <Apply aria-hidden />, size: "default" as const, className: HEADER_ACTION } : {})}
      dialog={{ title: t.base.applyTitle, body: t.base.applyBody, confirm: t.base.applyConfirm }}
      follow={{ ms: RESTART_FOLLOW_MS, running: t.base.applying, done: t.base.applyDone, failed: t.base.applyFailed, unknown: t.base.applyUnknown }} />
  ) : null;

  const body = () => {
    if (!fw) {
      return <Alert variant="destructive" role="alert"><AlertDescription>{t.loadFailed}</AlertDescription></Alert>;
    }
    if (fw.baseRules === "disabled") return <Panel title={t.base.title} description={t.base.disabled} />;
    const disabled = !canChangeFirewall(fw.baseRules);
    // Without a host row (written by the installer's setup step) there is nothing to apply the rules to.
    const loaded = fw.baseRules === "current" && !!fw.hostId;
    const explanation = fw.baseRules === "current" ? t.base.unregistered
      : needsBaseRules(fw.baseRules) && !fw.hostId ? t.base.unregistered : t.base[fw.baseRules];
    // "Current" only says the panel's table exists (ADR 0028 limit 27): the update message sends here to load the file again.
    const applyBase = fw.baseRules === "current" || needsBaseRules(fw.baseRules) ? apply("firewall:base", t.base.apply, true) : null;
    return (
      <>
        {loaded ? (
          <Panel title={t.base.title} description={t.base.current} actions={applyBase}>
            <p className="px-5 py-4 text-caption text-muted">{t.base.currentWhen}</p>
          </Panel>
        ) : (
          <Panel title={t.base.title} actions={applyBase}>
            <div className="px-5 py-4">
              <Alert variant="warning">
                <AlertDescription>{explanation}</AlertDescription>
              </Alert>
            </div>
          </Panel>
        )}
        {hasNotInForce(fw) && (
          <Alert variant="warning">
            <AlertDescription className="space-y-3">
              <p>{t.notInForce.banner}</p>
              {apply("firewall:again", t.notInForce.again)}
            </AlertDescription>
          </Alert>
        )}
        <Panel title={t.static.title}>
          <div className="space-y-2 px-5 py-4">
            <ul className="space-y-1 text-body">
              {fw.staticRules.map((r) => <li key={r.key}>{format(t.static[r.key], { ports: r.ports.join(", ") })}</li>)}
            </ul>
            <p className="text-caption text-muted">{t.static.why}</p>
          </div>
        </Panel>
        <Panel title={t.portsCard.title} description={t.portsCard.intro}>
          <FirewallPorts ports={fw.ports} csrfToken={session.csrfToken} disabled={disabled} />
        </Panel>
        <Panel title={t.blocks.title} description={t.blocks.intro}>
          <FirewallBlocks blocks={fw.blocks.map((b) => ({ ...b, since: formatZonedDate(b.createdAt, m.common.dateLocale) }))} csrfToken={session.csrfToken} disabled={disabled} />
        </Panel>
      </>
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {body()}
    </div>
  );
}
