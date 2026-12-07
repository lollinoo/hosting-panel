import { TERMINAL_PROMPT_NAME_PATTERN } from "@hosting-panel/contracts";
import { ExecutorCodedError } from "./traefik-config.js";

const USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const ESC = "\x1b";
// BusyBox ash counts the bytes of a colour as visible unless \[ and \] bracket them, and wraps a long line in the wrong
// place; dash would print the brackets. So the shell expands them to nothing unless it is BusyBox's (ADR-0046).
const OPEN = "${BB_ASH_VERSION:+\\[}";
const CLOSE = "${BB_ASH_VERSION:+\\]}";

const coloured = (code: number, text: string): string => `${OPEN}${ESC}[${String(code)}m${CLOSE}${text}${OPEN}${ESC}[0m${CLOSE}`;

/**
 * The PS1 of a session: `user@name:folder$ `, the first part green and the folder blue. The shell expands PS1, so a name or
 * a user outside the allowed forms is code that would run at every prompt: it is refused here as well as by the schema.
 * $PWD stays text for the shell, which expands it once and never again.
 */
export function terminalPrompt(user: string | null, name: string): string {
  // RegExp.test turns anything into text ("undefined" passes), and a caller in plain JS can send anything.
  if (typeof name !== "string" || !TERMINAL_PROMPT_NAME_PATTERN.test(name)) throw new ExecutorCodedError("Invalid terminal prompt name", "VALIDATION_ERROR");
  if (user !== null && (typeof user !== "string" || !USER_PATTERN.test(user))) throw new ExecutorCodedError("Invalid terminal prompt user", "VALIDATION_ERROR");
  return `${coloured(32, `${user === null ? "" : `${user}@`}${name}`)}:${coloured(34, "$PWD")}$ `;
}

/** What a shell without BusyBox's brackets prints for that prompt in a folder: the simulator's shell and the tests read it. */
export function renderTerminalPrompt(user: string | null, name: string, folder: string): string {
  return terminalPrompt(user, name).replaceAll(OPEN, "").replaceAll(CLOSE, "").replace("$PWD", () => folder);
}
