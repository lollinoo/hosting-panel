import type { ErrorCode } from "@hosting-panel/contracts";
import { APP_STACK_FAILURE, appStackProblemOf } from "../app-stacks/app-stack-runtime-policy.js";

/**
 * The failure of a site or application action that found no free block in the range of the networks (#99), or null.
 * The sentence is the one an application shows: the customer cannot act on it, so it says to contact the administrator
 * and never to try again. Read from the executor's reason only, never from its message.
 */
export function networkRangeFullFailure(err: unknown): { readonly code: ErrorCode; readonly text: string } | null {
  return appStackProblemOf(err) === "STACK_NETWORK_RANGE_FULL" ? APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL : null;
}

/**
 * The same failure, read back from a step's stored text (a step keeps the sentence that was shown for it), or null for
 * any other text. A replay of a step that already failed has nothing but that text to go on.
 */
export function networkRangeFullFailureOfText(text: string | null | undefined): { readonly code: ErrorCode; readonly text: string } | null {
  return text === APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL.text ? APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL : null;
}
