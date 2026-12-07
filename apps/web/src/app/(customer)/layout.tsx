import { redirect } from "next/navigation";
import AdminLayout from "@/app/admin/layout";
import { CustomerLayout } from "@/app/(customer)/sites/customer-layout";
import { getCustomerContext } from "@/app/(customer)/sites/data";
import { fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

/**
 * The one layout of the customer's /apps pages, the site pages and the account pages (DESIGN.md, "The shell"). It is one layout,
 * so the frame does not mount again when the person goes from one to another: the focus and the sidebar's scroll stay where they
 * were. The pages are content only.
 *
 * Whose frame it is depends on the person, because the account page is every role's. An administrator outside a support visit
 * gets the administrator's frame (the /apps pages and the sites layout send them out through their own guard,
 * `getCustomerContext`); everyone else gets the customer's, an administrator in a visit included. Both are called, not rendered
 * as elements: the awaited layout is then plain markup, with no async component left inside. Each page answers for a failed read
 * of who the person is (`pageHandlesLoadError`); the sites layout does it for the site pages.
 */
export default async function CustomerGroupLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  // The administrator's account is the administrator's, chosen by the account alone: a stale console cookie on a customer's
  // session does not give it. Cached: the layouts below ask for the same read.
  if (session.user.isServerAdmin && !(await fetchServerMe())?.supportAccess) return AdminLayout({ children });
  await getCustomerContext(); // the login, password and support guards run before anything renders (cached: CustomerLayout reuses it)
  return CustomerLayout({ children, pageHandlesLoadError: true });
}
