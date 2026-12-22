import { forwardToUpstream } from "@/lib/bff-proxy";
import { setSessionCookie } from "@/lib/server-session";

export async function POST(req: Request) {
  // Only a forced change needs a new cookie. Company switching is blocked until it succeeds.
  return await forwardToUpstream(req, "v1/me/password", "POST", async (session, _body, response) => {
    if (!session.user.mustChangePassword) return;
    await setSessionCookie(response, {
      ...session,
      user: { ...session.user, mustChangePassword: false },
    });
  });
}
