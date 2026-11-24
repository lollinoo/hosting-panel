/**
 * The password of an address (ADR-0036 §8.4): one scanner for every place a text may carry one (template, customer
 * parameter, compiled value, task argument, plan, site template). Pure and total, linear in the text, and it never
 * echoes it.
 *
 * Reading. For each "://", S is the text after it up to the first "/" or blank. Without an "@" in S there is no
 * password. Otherwise U is S up to its LAST "@" (what comes before the host), and U holds credentials when it holds a
 * ":" with at least one character after it. No host is asked for after the "@": a literal piece of a value that
 * names a secret may end there.
 *
 * Exception. An address whose query or fragment holds the "@" is no credential: U is a host, an optional port, then
 * "?" or "#", then text with no ":". The host is letters, digits, "." and "-" (or a name in brackets for an IPv6
 * address); host and port may be variables. The same holds behind a user: U is a user (at least one character, none of
 * ":" "@" "?" "#"), an "@", then that form, so that "postgres://app@db:5432?x=a@b" stays what it always was: an address
 * with a user and no password. The old rule refused a ":" before the first "@", which a user never holds, so this form
 * accepts nothing that rule refused.
 *
 * Limits, stated in the ADR: a ":" in the query before the "@" stays refused (a "/" before the "?" ends S and settles
 * it); a password of one to five digits (or a variable) right before a "?" or "#" has the shape of a port, so
 * "redis://u:123?x@host" is not seen; and "smtp://me@host:12345?z@y" reads as a user alone, as it did.
 */

/** "credentials": a password in U and the old shape of it (the first ":" of S before its first "@"); else behind an "@". */
export type AppStackUrlCredentials = "credentials" | "credentials_behind_at";

const BLANK = /\s/;
const HOST_CHARACTER = /[A-Za-z0-9.-]/;
const IPV6_CHARACTER = /[A-Za-z0-9:.%_~-]/;
const DIGIT = /[0-9]/;
const NAME_START = /[A-Za-z_]/;
const NAME_CHARACTER = /[A-Za-z0-9_]/;
/** What a "${...}" cannot hold: it ends at the first of these, and then it is no variable. */
const BRACED_FORBIDDEN = /[\s${}@/]/;
/** What a user, in front of the "@" that comes before the host, cannot hold ("@" is the one that ends it). */
const USER_FORBIDDEN = /[:@?#]/;
const MAX_PORT_DIGITS = 5;

const holds = (pattern: RegExp, character: string | undefined): boolean => character !== undefined && pattern.test(character);

/**
 * Where the variable that starts at `from` ends (exclusive), or -1: "$NAME", "${...}" (not empty, none of the
 * characters above) or the stand-in the importer leaves for a variable it has read (U+0000).
 */
function variableEnd(text: string, from: number): number {
  const first = text[from];
  if (first === "\u0000") return from + 1;
  if (first !== "$") return -1;
  let end = from + 1;
  if (text[end] === "{") {
    end += 1;
    while (end < text.length && !holds(BRACED_FORBIDDEN, text[end])) end += 1;
    return text[end] === "}" && end > from + 2 ? end + 1 : -1;
  }
  if (!holds(NAME_START, text[end])) return -1;
  while (holds(NAME_CHARACTER, text[end])) end += 1;
  return end;
}

/** True when `form` is a host, an optional port, "?" or "#", then text with no ":". */
function isQueryAfterHost(form: string): boolean {
  let end = 0;
  if (form[0] === "[") {
    end = 1;
    while (holds(IPV6_CHARACTER, form[end])) end += 1;
    if (form[end] !== "]" || end === 1) return false;
    end += 1;
  } else {
    for (;;) {
      if (holds(HOST_CHARACTER, form[end])) {
        end += 1;
        continue;
      }
      const variable = variableEnd(form, end);
      if (variable === -1) break;
      end = variable;
    }
    if (end === 0) return false;
  }
  if (form[end] === ":") {
    let port = variableEnd(form, end + 1);
    if (port === -1) {
      port = end + 1;
      while (port < end + 1 + MAX_PORT_DIGITS && holds(DIGIT, form[port])) port += 1;
      if (port === end + 1) return false;
    }
    end = port;
  }
  if (form[end] !== "?" && form[end] !== "#") return false;
  return form.indexOf(":", end + 1) === -1;
}

/** True when `userinfo` is that form, or a user (not empty, none of ":" "@" "?" "#") and an "@" before it. */
function isQueryAfterHostOrUser(userinfo: string): boolean {
  if (isQueryAfterHost(userinfo)) return true;
  const at = userinfo.indexOf("@");
  if (at < 1 || USER_FORBIDDEN.test(userinfo.slice(0, at))) return false;
  return isQueryAfterHost(userinfo.slice(at + 1));
}

/** The worst thing found in any address of the text, or null. The regions of two addresses never overlap: linear. */
export function appStackUrlCredentials(text: string): AppStackUrlCredentials | null {
  let worst: AppStackUrlCredentials | null = null;
  for (let scheme = text.indexOf("://"); scheme !== -1; scheme = text.indexOf("://", scheme + 1)) {
    const start = scheme + 3;
    let end = start;
    let firstAt = -1;
    let lastAt = -1;
    let firstColon = -1;
    for (; end < text.length && text[end] !== "/" && !BLANK.test(text.charAt(end)); end += 1) {
      if (text[end] === "@") {
        if (firstAt === -1) firstAt = end;
        lastAt = end;
      } else if (text[end] === ":" && firstColon === -1) firstColon = end;
    }
    if (lastAt === -1) continue;
    const userinfo = text.slice(start, lastAt);
    const colon = userinfo.indexOf(":");
    if (colon === -1 || colon === userinfo.length - 1) continue;
    if (isQueryAfterHostOrUser(userinfo)) continue;
    // The shape the first rule of the platform knew: the first ":" of S stands before its first "@", with a character between.
    if (firstColon !== -1 && firstColon < firstAt - 1) return "credentials";
    worst = "credentials_behind_at";
  }
  return worst;
}
