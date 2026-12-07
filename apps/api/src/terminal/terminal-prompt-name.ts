import { domainToASCII } from "node:url";
import { TERMINAL_PROMPT_NAME_PATTERN } from "@hosting-panel/contracts";

// ADR-0046: the name the terminal's prompt gives the place. The shell expands its prompt, so only letters, digits, dots and
// hyphens ever leave here, and the executor checks the same form again before it starts a shell.

const SLUG_MAX = 63;

/** A name as one word of lowercase ASCII: accents dropped, every other run of characters a hyphen, at most 63 long. */
export function promptSlug(text: string): string {
  const plain = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const trim = (s: string): string => s.replace(/^[-.]+|[-.]+$/g, "");
  return trim(trim(plain.replace(/[^a-z0-9.-]+/g, "-")).slice(0, SLUG_MAX));
}

/** A site's primary address in ASCII form; else its name as a slug; else `site`. */
export function sitePromptName(primaryHostname: string | null, siteName: string): string {
  const address = primaryHostname ? domainToASCII(primaryHostname).toLowerCase() : "";
  if (address !== "" && TERMINAL_PROMPT_NAME_PATTERN.test(address)) return address;
  return promptSlug(siteName) || "site";
}

/** `<component key>.<application name as a slug>`, or the key alone when the name has nothing to give. */
export function componentPromptName(componentKey: string, stackName: string): string {
  const slug = promptSlug(stackName);
  return slug === "" ? componentKey : `${componentKey}.${slug}`;
}
