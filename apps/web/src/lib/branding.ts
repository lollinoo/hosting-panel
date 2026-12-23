import type { Metadata } from "next";
import type { Locale } from "@/i18n";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import {
  brandingAssetUrl,
  resolveLocalizedText,
  cloneDefaultBranding,
  normalizePublicBranding,
  type BrandingDto,
} from "@hosting-panel/contracts";
import { panelHostHeaders } from "./server-address";
import { getServerSession } from "./server-session";
import { fetchUpstream } from "./upstream";

/** A colour or logo is not worth a slow page: the panel shows its defaults after this long. */
const BRANDING_TIMEOUT_MS = 1500;

/** Resolve the host before login and the authorized organization afterwards, once per request. */
export const getBranding = cache(async (scope: "host" | "session" = "session"): Promise<BrandingDto> => {
  const session = scope === "host" ? null : await getServerSession();
  const orgId = session?.activeOrgId && !session.user.isServerAdmin && !session.user.mustChangePassword
    ? session.activeOrgId : null;
  const path = orgId ? `v1/organizations/${encodeURIComponent(orgId)}/branding` : "v1/branding";
  const res = await fetchUpstream<{ data?: unknown }>(path, {
    timeoutMs: BRANDING_TIMEOUT_MS,
    headers: panelHostHeaders(await headers()),
    ...(orgId ? { accessToken: session?.accessToken } : {}),
  }).catch(() => null);
  if (!orgId && res?.status === 404) notFound();
  const body = res?.ok ? res.data?.data : null;
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? normalizePublicBranding(body as Partial<BrandingDto>)
    : cloneDefaultBranding();
});

const DEFAULT_META_DESCRIPTION = "Gestisci i tuoi siti e il tuo hosting in un unico posto.";

/** Clear inherited icons when the selected brand has no favicon. */
export function brandingMetadata(branding: BrandingDto, locale: Locale): Metadata {
  const description =
    resolveLocalizedText(branding.metaDescription, locale, { crossLocaleFallback: true }) ?? DEFAULT_META_DESCRIPTION;
  const faviconUrl = brandingAssetUrl(branding.assets.favicon);
  return {
    title: branding.name,
    description,
    icons: faviconUrl && branding.assets.favicon
      ? { icon: [{ url: faviconUrl, type: branding.assets.favicon.mimeType }] }
      : null,
  };
}
