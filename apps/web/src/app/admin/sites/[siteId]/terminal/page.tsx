import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError } from "@/components/shared/load-error";
import { TerminalConsole } from "@/components/admin/terminal-console";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { fetchServerAdminSites } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export default async function AdminSiteTerminalPage({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const session = await getServerSession();
  if (!session) redirect("/login");
  const m = getMessages(await getRequestLocale());
  const list = await fetchServerAdminSites();
  if (!list) return <LoadError m={m} />;
  const site = list.sites.find((s) => s.id === siteId);
  if (!site) notFound();
  // What the prompt names: the primary address, else the name of the site (ADR-0046). The page names no user: the shell's user
  // is the site type's to say (ADR-0029 D10), so the title bar shows the place and the prompt on the screen shows the user.
  const place = site.primaryDomain ?? site.name;
  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/sites" className="text-sm text-muted-foreground hover:underline">
          {m.admin.terminal.back}
        </Link>
        <h1 className="text-2xl font-bold tracking-tight">{format(m.admin.terminal.title, { site: place })}</h1>
      </div>
      <p className="max-w-3xl text-sm text-muted-foreground">{m.admin.terminal.intro}</p>
      <TerminalConsole siteId={siteId} csrfToken={session.csrfToken} subject={{ user: null, place }} />
    </div>
  );
}
