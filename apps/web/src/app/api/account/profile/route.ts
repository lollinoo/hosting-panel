import { UpdateUserProfileInputSchema } from "@hosting-panel/contracts";
import { forwardToUpstream } from "@/lib/bff-proxy";
import { setSessionCookie } from "@/lib/server-session";

export async function PATCH(req: Request) {
  return forwardToUpstream(req, "v1/me/profile", "PATCH", async (session, body, response) => {
    const { name, locale } = UpdateUserProfileInputSchema.parse(body);
    await setSessionCookie(response, {
      ...session,
      user: { ...session.user, name, locale: locale ?? session.user.locale },
    });
  }, { body: (b) => UpdateUserProfileInputSchema.safeParse(b) });
}
