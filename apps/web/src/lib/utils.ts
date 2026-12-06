import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The names of the type scale in `app/globals.css` (`text-title`, `text-body`...). Without them tailwind-merge reads
 * `text-<name>` as a text colour, so `text-section text-muted` would lose the size and `text-sm text-body` would keep both.
 */
const TYPE_SCALE = ["title", "subtitle", "section", "body", "table", "caption", "label"];

const twMerge = extendTailwindMerge({ extend: { theme: { text: TYPE_SCALE } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
