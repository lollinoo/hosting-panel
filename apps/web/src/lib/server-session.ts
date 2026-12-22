import { cookies, headers } from "next/headers";
import { panelHostHeaders } from "./server-address";
import { NextResponse } from "next/server";
import {
  SESSION_COOKIE_NAME,
  decryptSession,
  encryptSession,
  type SessionData,
} from "./session";

export function parseCookieHeader(header: string | null): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [rawKey, ...valParts] = part.trim().split("=");
    if (rawKey) {
      try {
        result[rawKey] = decodeURIComponent(valParts.join("="));
      } catch {
        // A broken % code (a foreign cookie) is skipped, so it never turns a request into a 500.
      }
    }
  }
  return result;
}

async function sessionForHost(token: string, requestHeaders: Headers): Promise<SessionData | null> {
  const session = await decryptSession(token);
  const host = panelHostHeaders(requestHeaders)["x-hp-panel-host"];
  if (session?.panelHost) return session.panelHost === host ? session : null;
  // Cookies issued before host binding are valid only on local development addresses.
  if (process.env.NODE_ENV === "production") return null;
  return host === "localhost" || host === "127.0.0.1" || !requestHeaders.has("host") ? session : null;
}

export async function getSessionFromRequest(req: Request): Promise<SessionData | null> {
  const cookieHeader = req.headers.get("cookie");
  const parsed = parseCookieHeader(cookieHeader);
  const token = parsed[SESSION_COOKIE_NAME];
  if (!token) return null;
  const session = await sessionForHost(token, req.headers);
  if (session && !session.user.isServerAdmin && session.activeOrgId !== undefined) {
    const org = /^\/api\/bff\/orgs\/([^/]+)/.exec(new URL(req.url).pathname)?.[1];
    if (org && org !== session.activeOrgId) return null;
  }
  return session;
}

export async function getServerSession(): Promise<SessionData | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) return null;
  return sessionForHost(token, await headers());
}

export async function setSessionCookie(
  response: NextResponse,
  session: SessionData
): Promise<void> {
  const encrypted = await encryptSession(session);
  const isProduction = process.env.NODE_ENV === "production";
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: encrypted,
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
    maxAge: 60 * 60 * 12, // 12 hours
  });
}

export function clearSessionCookie(response: NextResponse): void {
  const isProduction = process.env.NODE_ENV === "production";
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
    maxAge: 0,
  });
}
