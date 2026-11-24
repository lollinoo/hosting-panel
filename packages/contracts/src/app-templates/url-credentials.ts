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
 * address); host and port may be variables. Two limits, stated in the ADR: a ":" in the query before the "@" stays
 * refused (a "/" before the "?" ends S and settles it), and a password of one to five digits right before a "?" or "#"
 * has the shape of a port and is not seen.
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

/** True when `userinfo` is a host, an optional port, "?" or "#", then text with no ":". */
function isQueryAfterHost(userinfo: string): boolean {
  let end = 0;
  if (userinfo[0] === "[") {
    end = 1;
    while (holds(IPV6_CHARACTER, userinfo[end])) end += 1;
    if (userinfo[end] !== "]" || end === 1) return false;
    end += 1;
  } else {
    for (;;) {
      if (holds(HOST_CHARACTER, userinfo[end])) {
        end += 1;
        continue;
      }
      const variable = variableEnd(userinfo, end);
      if (variable === -1) break;
      end = variable;
    }
    if (end === 0) return false;
  }
  if (userinfo[end] === ":") {
    let port = variableEnd(userinfo, end + 1);
    if (port === -1) {
      port = end + 1;
      while (port < end + 1 + MAX_PORT_DIGITS && holds(DIGIT, userinfo[port])) port += 1;
      if (port === end + 1) return false;
    }
    end = port;
  }
  if (userinfo[end] !== "?" && userinfo[end] !== "#") return false;
  return userinfo.indexOf(":", end + 1) === -1;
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
    if (isQueryAfterHost(userinfo)) continue;
    // The shape the first rule of the platform knew: the first ":" of S stands before its first "@", with a character between.
    if (firstColon !== -1 && firstColon < firstAt - 1) return "credentials";
    worst = "credentials_behind_at";
  }
  return worst;
}
