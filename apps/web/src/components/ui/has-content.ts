import type { ReactNode } from "react";

/**
 * Whether a node draws anything. A truthiness check also drops the number 0, which is a value to show (0 stopped sites);
 * so a part tests with this: null, undefined, a boolean and an empty string draw nothing, everything else does.
 */
export function hasContent(node: ReactNode): boolean {
  return node != null && typeof node !== "boolean" && node !== "";
}
