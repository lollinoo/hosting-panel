import { headers } from "next/headers";

/** An IPv6 literal in brackets, as a `Host` header writes it. */
const IPV6_LITERAL = /^\[[0-9A-Fa-f:.]+\]$/;
/** A host name or an IPv4 address: dot-separated labels of letters, digits and hyphens. */
const DOTTED_NAME = /^[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*$/;
const MAX_NAME = 253;

/**
 * The address the browser used to reach the panel, for the administrator's switcher: the host the request names, without its
 * port. A proxy's `x-forwarded-host` comes first (its first value, when it names several), then `host`. Both are text the
 * sender chose, so only a host name or an IP literal comes back: anything else is `null`, and never reaches the page.
 */
export function serverAddress(forwardedHost: string | null, host: string | null): string | null {
  const forwarded = forwardedHost?.split(",")[0]?.trim() ?? "";
  const name = (forwarded !== "" ? forwarded : (host ?? "").trim()).replace(/:\d+$/, "");
  if (name.length > MAX_NAME) return null;
  return IPV6_LITERAL.test(name) || DOTTED_NAME.test(name) ? name : null;
}

/** The address of this request (see `serverAddress`). Reads the request's headers, so it is for a server component. */
export async function getServerAddress(): Promise<string | null> {
  const h = await headers();
  return serverAddress(h.get("x-forwarded-host"), h.get("host"));
}

/** Ingress preserves Host. Never relay browser-provided forwarding headers to the API. */
export function panelHostHeaders(requestHeaders: Headers) {
  return { "x-hp-panel-host": serverAddress(null, requestHeaders.get("host"))?.toLowerCase() ?? "!" };
}
