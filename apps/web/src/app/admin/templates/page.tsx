import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronDown } from "lucide-react";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminAppTemplates, fetchServerAdminSiteTemplates, fetchServerMe } from "@/lib/server-api";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PageHeader } from "@/components/ui/page-header";
import { TemplateCatalog } from "@/components/admin/template-catalog";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.templates.title);

export default async function AdminTemplatesPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, list, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminSiteTemplates(), fetchServerMe()]);
  const appsOn = me?.platformCapabilities?.applicationTemplatesAvailable === true;
  const apps = appsOn ? await fetchServerAdminAppTemplates() : null;
  const appRows = apps?.ok ? apps.data : [];
  const appsOff = apps !== null && !apps.ok && apps.code === "NOT_SUPPORTED";
  const appsFailed = me === null || (apps !== null && !apps.ok && !appsOff);
  const appsOffer = appsOn && !appsOff;
  const t = m.admin.templates;
  const a = m.admin.appTemplates;
  const Add = ACTION_ICON.add;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.title}
        subtitle={t.subtitle}
        actions={
          appsOffer ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button>
                  <Add />
                  {t.create}
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              {/* The kinds are named in words: the trigger carries the verb's icon, so four icons in a row would say nothing more. */}
              <DropdownMenuContent align="end" aria-label={a.tabs.label}>
                <DropdownMenuItem asChild>
                  <Link href="/admin/templates/new">{a.tabs.sites}</Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/admin/templates/apps/new">{a.tabs.apps}</Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/admin/templates/apps/new/image">{a.tabs.image}</Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/admin/templates/apps/import">{a.tabs.importCompose}</Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button asChild>
              <Link href="/admin/templates/new">
                <Add />
                {t.create}
              </Link>
            </Button>
          )
        }
      />
      {appsFailed && (
        <Alert variant="down" role="alert">
          <AlertDescription>{a.loadError}</AlertDescription>
        </Alert>
      )}
      {list === null && (
        <Alert variant="down" role="alert">
          <AlertDescription>{t.loadError}</AlertDescription>
        </Alert>
      )}
      {(list !== null || appRows.length > 0) && <TemplateCatalog sites={list?.templates ?? []} apps={appRows} m={m} />}
      {apps?.ok && apps.page?.hasMore && <p className="text-caption text-muted">{a.more}</p>}
    </div>
  );
}
