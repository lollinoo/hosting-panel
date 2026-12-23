import { APP_STACK_ID_PATTERN } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { randomUuid } from "@/lib/random-uuid";
import { renewKeyAfter } from "@/lib/site-setup";
import { appStackRefusalText } from "./app-stack-view";

type Envelope = { data?: { stackId?: unknown }; error?: { code?: string; message?: string; details?: { field?: string; reason?: string; limit?: string; message?: string }[] } } | null;

/** Preserve refusal details and the retry key until the request has a clear outcome. */
export async function postAppRequest(
  keys: Record<string, string>,
  csrfToken: string,
  name: string,
  url: string,
  body: unknown,
  settles: (status: number, data: Envelope) => boolean = renewKeyAfter,
): Promise<{ ok: boolean; known: boolean; status: number; data: Envelope }> {
  const key = (keys[name] ??= randomUuid());
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as Envelope;
    // A success whose body is lost names nothing the page can go on with: the key stays so a retry replays it.
    const id = data?.data?.stackId;
    const usable = name === "create" ? typeof id === "string" && APP_STACK_ID_PATTERN.test(id) : data !== null;
    const known = (res.ok && usable) || settles(res.status, data);
    if (known) delete keys[name];
    // The guard's refusal of a token left over from an earlier sign-in reads as its own code, as in keyedSend.
    if (refusalCode(data?.error?.code, data?.error?.details?.[0]?.reason) === CSRF_STALE_CODE) data!.error!.code = CSRF_STALE_CODE;
    return { ok: res.ok && (name !== "create" || usable), known, status: res.status, data };
  } catch {
    return { ok: false, known: false, status: 0, data: null };
  }
}

/** A retried create is settled only by a refusal of its content; a session, access or rate answer says nothing of the attempt before it. */
const refusesCreate = (status: number, data: Envelope) =>
  // Only an application that holds the key answers a create this way: the first attempt may well have made it.
  (status === 400 || status === 409 || status === 422) && data?.error?.code !== "IDEMPOTENCY_CONFLICT";
/** Codes whose own sentence would say more than anyone knows here: «not found» reads as «no application», «key already used» as «reload and try again». */
const UNKNOWN_CODES = new Set(["NOT_FOUND", "IDEMPOTENCY_CONFLICT"]);

/** Keep a single key when retrying the same installation after a lost response. */
export function postAppCreation(keys: Record<string, string>, csrfToken: string, url: string, body: unknown, retry: boolean) {
  return postAppRequest(keys, csrfToken, "create", url, body, (status, data) =>
    (retry ? refusesCreate(status, data) : renewKeyAfter(status)) || data?.error?.code === "NODE_TUNNEL_OFFLINE",
  );
}

/** Explain uncertain creation without encouraging a duplicate installation. */
export function unknownCreationText(m: Messages, r: Awaited<ReturnType<typeof postAppCreation>>): string {
  const t = m.apps.wizard;
  const code = r.data?.error?.code;
  // A 4xx here is about the session, the access or the pace, not the create: its own sentence when the panel has one.
  const own = code && !UNKNOWN_CODES.has(code) && renewKeyAfter(r.status) ? appStackRefusalText(m, code, r.data?.error?.details?.[0]?.reason) : null;
  // A stale token says to reload, which drops the kept key: «trying again from this page is safe» no longer holds, the list is where to look.
  const shown = code === CSRF_STALE_CODE && own ? t.createStaleUnknown : own;
  // Signed out, every Retry here is refused: the list, after signing in again, is where to look.
  return r.status === 401 ? t.createSignedOut : shown && shown !== m.errors.generic ? shown : t.createUnknown;
}
