import { getCustomerContext } from "@/app/(customer)/sites/data";
import { PageLoadError } from "@/components/shared/page-notice";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";

export const dynamic = "force-dynamic";

/**
 * The guards of the site pages, and nothing around them: the frame is the shared layout's (`(customer)/layout.tsx`), so going
 * between the list, a site and the account keeps it mounted. The shared layout does not send an administrator outside a visit
 * away from here (it gives them the administrator's frame) and it leaves a failed read of who the person is to the page, so
 * this layout does both, as the frame did when it was built here.
 */
export default async function SitesLayout({ children }: { children: React.ReactNode }) {
  const ctx = await getCustomerContext(); // the login, password and support guards run before anything renders
  if (ctx.loadError) {
    const m = getMessages(await getRequestLocale());
    // The list's name: no site page is known, and /apps shows the same on this failure. An administrator is only here in a visit, which names it "Applications".
    return <PageLoadError title={ctx.session.user.isServerAdmin ? m.apps.nav : m.apps.list.title} m={m} />;
  }
  return children;
}
