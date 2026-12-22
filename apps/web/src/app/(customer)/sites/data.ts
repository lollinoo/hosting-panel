import { cache } from "react";
import { redirect } from "next/navigation";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe, fetchServerOrgSite, fetchServerOrgSites, type ServerResult } from "@/lib/server-api";
import type { MeDto, SiteDetailDto } from "@hosting-panel/contracts";

/** The organisation the view loads: the visit's for an administrator, memberships[0] for a customer. */
export function viewOrgId(me: MeDto, isAdmin: boolean): string | null {
  return isAdmin ? (me.supportAccess?.organizationId ?? null) : (me.memberships[0]?.organizationId ?? null);
}

/** The name of that organisation, to show: the visit's for an administrator, memberships[0] for a customer. */
export function viewOrgName(me: MeDto, isAdmin: boolean): string | null {
  return isAdmin ? (me.supportAccess?.organizationName ?? null) : (me.memberships[0]?.organizationName ?? null);
}

/**
 * Guard plus the organization of the view; cached per request. A customer gets memberships[0];
 * a server administrator gets the support visit's organization from /v1/me, or goes back to /admin/sites.
 * A dead API session redirects to login inside fetchServerMe; `loadError` means /v1/me failed otherwise.
 */
export const getCustomerContext = cache(async () => {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  // The cookie only picks the branch; the API decides every call.
  const isAdmin = session.user.isServerAdmin || session.activeConsole === "admin";
  const me = await fetchServerMe();
  if (isAdmin && me && !me.supportAccess) redirect("/admin/sites?support=ended");
  return {
    session,
    userName: me?.user?.name ?? session.user.name,
    orgId: me ? viewOrgId(me, isAdmin) : null,
    orgName: me ? viewOrgName(me, isAdmin) : null,
    loadError: me === null,
    capabilities: me?.platformCapabilities ?? null,
    support: isAdmin ? (me?.supportAccess ?? null) : null,
  };
});

/** null = the list could not be loaded. */
export const getSites = cache(async (orgId: string | null) => (orgId ? fetchServerOrgSites(orgId) : []));

/**
 * With no organization there is no request to make. Whether that is "not found" depends on why: a person who has no
 * organization has no site, but when /v1/me itself failed (`loadError`) the read failed, and a tab must say so, not
 * show the not-found page. The context is cached per request, so asking it again costs nothing.
 */
export const getSite = cache(async (orgId: string | null, siteId: string): Promise<ServerResult<SiteDetailDto>> => {
  if (orgId) return fetchServerOrgSite(orgId, siteId);
  const { loadError } = await getCustomerContext();
  return { ok: false, outcome: loadError ? "error" : "notFound" };
});
