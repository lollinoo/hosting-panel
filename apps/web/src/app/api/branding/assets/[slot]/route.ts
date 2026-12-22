import { NextResponse } from "next/server";
import { BRANDING_ASSET_MIME_TYPES, BrandingAssetSlotSchema } from "@hosting-panel/contracts";
import { panelHostHeaders } from "@/lib/server-address";
import { getApiInternalUrl } from "@/lib/upstream";

const ALLOWED_MIME = new Set<string>(BRANDING_ASSET_MIME_TYPES);
const ASSET_TIMEOUT_MS = 5_000;

/**
 * Public unauthenticated image proxy for uploaded branding assets (`logo_light`, `logo_dark`, `favicon`).
 * Preserves ETag conditional caching and enforces strict `nosniff` + sandbox CSP headers.
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ slot: string }> },
): Promise<NextResponse> {
  const { slot: rawSlot } = await context.params;
  const parsed = BrandingAssetSlotSchema.safeParse(rawSlot);
  if (!parsed.success) {
    return new NextResponse(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const params = new URL(req.url).searchParams;
  const version = params.get("v");
  const orgId = params.get("org");
  const query = version && /^[0-9a-f]{1,64}$/i.test(version) ? `?v=${encodeURIComponent(version)}` : "";
  if (orgId !== null && (!orgId || orgId.length > 128 || !query)) return new NextResponse(null, { status: 404 });
  const scope = orgId ? `&org=${encodeURIComponent(orgId)}` : "";
  const upstreamUrl = `${getApiInternalUrl().replace(/\/+$/, "")}/v1/branding/assets/${parsed.data}${query}${scope}`;

  const reqHeaders: Record<string, string> = panelHostHeaders(req.headers);
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch) reqHeaders["If-None-Match"] = ifNoneMatch;

  try {
    const res = await fetch(upstreamUrl, {
      method: "GET",
      headers: reqHeaders,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(ASSET_TIMEOUT_MS),
    });

    if (res.status === 304) {
      const headers = new Headers({
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      const etag = res.headers.get("etag");
      const cc = res.headers.get("cache-control");
      if (etag) headers.set("ETag", etag);
      if (cc) headers.set("Cache-Control", cc);
      return new NextResponse(null, { status: 304, headers });
    }

    if (!res.ok) {
      return new NextResponse(null, { status: res.status === 404 ? 404 : 502, headers: { "Cache-Control": "no-store" } });
    }

    const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!ALLOWED_MIME.has(mime)) {
      return new NextResponse(null, { status: 502, headers: { "Cache-Control": "no-store" } });
    }

    const headers = new Headers({
      "Content-Type": mime,
      "Cache-Control": res.headers.get("cache-control") ?? "public, max-age=300, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    const contentLength = res.headers.get("content-length");
    if (contentLength) headers.set("Content-Length", contentLength);
    const etag = res.headers.get("etag");
    if (etag) headers.set("ETag", etag);
    return new NextResponse(res.body, { status: 200, headers });
  } catch {
    return new NextResponse(null, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
