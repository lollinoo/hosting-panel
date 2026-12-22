import { cache } from "react";
import { redirect } from "next/navigation";
import { activeMembership, availableOrganizations } from "@/lib/organization";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe, fetchServerOrgSite, fetchServerOrgSites, type ServerResult } from "@/lib/server-api";
import type { SiteDetailDto } from "@hosting-panel/contracts";

/** Resolve the stored choice against live memberships before loading any customer resources. */
export const getCustomerContext = cache(async () => {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  // The cookie only picks the branch; the API decides every call.
  const isAdmin = session.user.isServerAdmin || session.activeConsole === "admin";
  const me = await fetchServerMe();
  if (isAdmin && me && !me.supportAccess) redirect("/admin/sites?support=ended");
  const choices = me && !isAdmin ? availableOrganizations(me) : [];
  const selected = activeMembership(choices, session.activeOrgId);
  if (!selected && choices.length > 0) redirect("/organizations");
  const support = isAdmin ? (me?.supportAccess ?? null) : null;
  return {
    session,
    userName: me?.user?.name ?? session.user.name,
    orgId: support?.organizationId ?? selected?.organizationId ?? null,
    orgName: support?.organizationName ?? selected?.organizationName ?? null,
    canSwitch: !session.impersonation && !session.dedicated && choices.length > 1,
    owner: !session.impersonation && selected?.role === "customer_owner",
    loadError: me === null,
    capabilities: me?.platformCapabilities ?? null,
    support,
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
