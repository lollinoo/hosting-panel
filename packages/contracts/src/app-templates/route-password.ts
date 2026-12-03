// The rule on the password of a protected application address (#347, ADR-0037 R3). One function, used by the API
// schemas and by the forms alike, so what the form lets through is what the API accepts. It is local and small on
// purpose: a few patterns and a short list of words written for this panel, no list from outside, no dependency.

export const APP_ROUTE_PASSWORD_MIN = 12;
export const APP_ROUTE_PASSWORD_MAX = 128;
/** Printable ASCII only: browsers disagree on how they encode anything else in HTTP Basic. */
export const APP_ROUTE_PASSWORD_PATTERN = /^[\x20-\x7e]{12,128}$/;

/** The refusal of a password too easy to guess: it names the reason and never the list. */
export const APP_ROUTE_PASSWORD_WEAK_MESSAGE = "Too easy to guess: avoid repeated letters, simple sequences and common words.";

/**
 * Words a person would try first on this panel, in lower case. Each starts and ends with a letter, because the
 * check removes the digits and symbols around a password before it looks the word up. Common passwords; the
 * names of this panel and of what it hosts; names of months and seasons in English and Italian.
 */
export const APP_ROUTE_PASSWORD_WORDS: readonly string[] = [
  // Common passwords and the first words of every guess.
  "password", "passw0rd", "p@ssw0rd", "p@ssword", "passphrase", "passcode", "secret", "letmein", "welcome", "changeme",
  "changeit", "default", "master", "login", "access", "opensesame", "qwerty", "qwertyuiop", "qwertz", "azerty",
  "asdfghjkl", "zxcvbnm", "iloveyou", "trustno", "trustnoone", "dragon", "monkey", "shadow", "sunshine", "princess",
  "football", "baseball", "basketball", "soccer", "batman", "superman", "starwars", "pokemon", "matrix", "michael",
  "jessica", "jennifer", "daniel", "andrew", "thomas", "charlie", "hunter", "tigger", "buster", "killer",
  "cheese", "pepper", "cookie", "freedom", "whatever", "internet", "computer", "google", "facebook", "amazon",
  "superuser", "testing", "tester", "sample", "example", "temporary", "temp", "guest", "user", "username",
  // The names of this panel and of what it hosts.
  "admin", "administrator", "adminadmin", "root", "toor", "webmaster", "hosting", "hostingpanel", "panel", "cpanel",
  "plesk", "wordpress", "joomla", "drupal", "prestashop", "magento", "nextcloud", "phpmyadmin", "mysql", "database",
  "docker", "server", "website", "protected", "private", "internal", "company", "customer", "client", "staging",
  "production", "backup", "test", "demo",
  // Italian: what a person would try first.
  "ciao", "ciaociao", "parola", "parolachiave", "segreto", "chiave", "amore", "tiamo", "italia", "juventus",
  "milan", "inter", "napoli", "lazio", "fiorentina", "pippo", "pluto", "topolino", "azienda", "cliente",
  "benvenuto", "benvenuti", "sito", "utente", "amministratore", "prova",
  // Months in English and in Italian.
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto",
  "settembre", "ottobre", "novembre", "dicembre",
  // Seasons in English and in Italian.
  "spring", "summer", "autumn", "fall", "winter", "primavera", "estate", "autunno", "inverno",
];

const WORDS: ReadonlySet<string> = new Set(APP_ROUTE_PASSWORD_WORDS);

// A run is read in both directions. Digits wrap around (1234567890123), a keyboard is read row after row.
const RUNS: readonly string[] = [
  "abcdefghijklmnopqrstuvwxyz",
  "01234567890123456789",
  "qwertyuiopasdfghjklzxcvbnm",
].flatMap((run) => [run, [...run].reverse().join("")]);
const RUN_MIN = 5;
const REPEAT_MIN = 4;
const ALTERNATING_MIN = 6;

const isLetter = (char: string | undefined): boolean => char !== undefined && char >= "a" && char <= "z";

/** The text without the digits and symbols at its end. */
function withoutTail(text: string): string {
  let end = text.length;
  while (end > 0 && !isLetter(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

/** The text without the digits and symbols at either end. */
function withoutEnds(text: string): string {
  const tail = withoutTail(text);
  let start = 0;
  while (start < tail.length && !isLetter(tail[start])) start += 1;
  return tail.slice(start);
}

/** The text is one character repeated, or two alternating. */
function isRepeated(text: string): boolean {
  if (text.length >= REPEAT_MIN && [...text].every((char) => char === text[0])) return true;
  if (text.length < ALTERNATING_MIN) return false;
  return [...text].every((char, index) => char === text[index % 2]);
}

/** The text is a plain run up or down of letters or digits, or a stretch of a keyboard row. */
const isRun = (text: string): boolean => text.length >= RUN_MIN && RUNS.some((run) => run.includes(text));

/**
 * Why a NEW password of a protected address is refused: "length" is the old rule (12 to 128 printable ASCII
 * characters), "weak" is a password too easy to guess. A password is looked at as typed and with the digits and
 * symbols at its end removed, in lower case: one character repeated or two alternating, a plain run or a keyboard row,
 * a word of the short list (digits and symbols at either end removed), or the user name. A password stored long ago
 * is never looked at again: only a new or a changed one goes through here.
 */
export function appRoutePasswordProblem(password: string, username?: string): "length" | "weak" | null {
  if (!APP_ROUTE_PASSWORD_PATTERN.test(password)) return "length";
  const whole = password.toLowerCase();
  const tail = withoutTail(whole);
  const forms = tail === whole ? [whole] : [whole, tail];
  const user = username?.toLowerCase();
  if (forms.some((form) => isRepeated(form) || isRun(form) || (user !== undefined && user !== "" && form === user))) return "weak";
  return WORDS.has(withoutEnds(whole)) ? "weak" : null;
}

/** Letters and digits, without the ones that look alike: no 0, O, 1, l or I. */
export const APP_ROUTE_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export const APP_ROUTE_PASSWORD_GENERATED_LENGTH = 20;
const GENERATE_ATTEMPTS = 32;

/**
 * A password the forms offer: 20 characters drawn from the secure random source, without modulo bias, that passes
 * the rule above. Nothing else draws it and nothing keeps it: it goes to the save request and nowhere else.
 */
export function generateAppRoutePassword(): string {
  const size = APP_ROUTE_PASSWORD_ALPHABET.length;
  const limit = 256 - (256 % size);
  for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt += 1) {
    let password = "";
    while (password.length < APP_ROUTE_PASSWORD_GENERATED_LENGTH) {
      for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(APP_ROUTE_PASSWORD_GENERATED_LENGTH * 2))) {
        if (byte < limit && password.length < APP_ROUTE_PASSWORD_GENERATED_LENGTH) password += APP_ROUTE_PASSWORD_ALPHABET.charAt(byte % size);
      }
    }
    if (appRoutePasswordProblem(password) === null) return password;
  }
  throw new Error("The random source gave only passwords that are easy to guess.");
}
