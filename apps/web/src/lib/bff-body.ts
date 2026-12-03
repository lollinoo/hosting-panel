import { NotificationChannelKindSchema, type NotificationAudience } from "@hosting-panel/contracts";
import { isPlainObject } from "@/lib/bff-files";
import type { BodyCheck } from "@/lib/bff-response";
import { notificationChannelSchema } from "@/lib/notification-form";

/**
 * `body:` check of a call that takes no body. `forwardToUpstream` and `forwardSiteCall` hand `undefined` to the check
 * when the page sent nothing (`readBoundedJsonBody` answers `undefined` for an empty body); `forwardIdempotent` asks for
 * a JSON body and hands `{}` at the least. Both are accepted; a body with a key is not.
 */
export const emptyBody = (b: unknown): boolean => b === undefined || (isPlainObject(b) && Object.keys(b).length === 0);

/**
 * `body:` check of a channel save: the schema the API applies to that kind and audience, whose failure names the wrong
 * fields. A channel of no known kind fails with no field to name.
 */
export const notificationChannelBody =
  (channel: string, audience: NotificationAudience) =>
  (b: unknown): BodyCheck => {
    const kind = NotificationChannelKindSchema.safeParse(channel);
    return kind.success && notificationChannelSchema(kind.data, audience).safeParse(b);
  };
