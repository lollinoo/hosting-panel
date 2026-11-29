import { isPlainObject } from "@/lib/bff-files";

/**
 * `body:` check of a call that takes no body. `forwardToUpstream` and `forwardSiteCall` hand `undefined` to the check
 * when the page sent nothing (`readBoundedJsonBody` answers `undefined` for an empty body); `forwardIdempotent` asks for
 * a JSON body and hands `{}` at the least. Both are accepted; a body with a key is not.
 */
export const emptyBody = (b: unknown): boolean => b === undefined || (isPlainObject(b) && Object.keys(b).length === 0);
