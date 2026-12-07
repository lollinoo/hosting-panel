import { notFound } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { LoadError } from "@/components/shared/load-error";
import { getCustomerContext, getSite } from "../data";

export default async function SiteLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ siteId: string }>;
}) {
  const { siteId } = await params;
  const { orgId, loadError } = await getCustomerContext();
  if (loadError) return null; // the sites layout already shows the load error
  const result = await getSite(orgId, siteId);
  const m = getMessages(await getRequestLocale());
  if (!result.ok) {
    // Only a real 404 is "page not found"; any other failure says "try again".
    if (result.outcome === "notFound") notFound();
    return <LoadError m={m} />;
  }
  // The page's own header is drawn by each page (the overview names the site), so a section's title is its own h1.
  return <div className="space-y-6">{children}</div>;
}
