/** The reason of the BFF guard's refusal when the CSRF token sent is not the session's: the page was kept open across a new sign-in. */
export const CSRF_STALE_REASON = "csrf_token_stale";

/** The key of `errors` (en.ts, it.ts) that says to reload the page. */
export const CSRF_STALE_CODE = "csrfStale";

/**
 * The code a page reads a refusal by: a stale token is told from a lack of permission, so a sender that maps only
 * the code (`errorMessage`) still says to reload. Another page of the same person may have signed in as someone else,
 * so the request is never sent again with a token read again.
 */
export function refusalCode(code: string | undefined, reason: string | undefined): string {
  return code === "PERMISSION_DENIED" && reason === CSRF_STALE_REASON ? CSRF_STALE_CODE : (code ?? "");
}
