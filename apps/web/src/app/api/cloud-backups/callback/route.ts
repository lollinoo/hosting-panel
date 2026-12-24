import { CloudCallbackSchema } from "@hosting-panel/contracts";
import { getSessionFromRequest } from "@/lib/server-session";
import { fetchUpstream } from "@/lib/upstream";

export async function GET(req: Request) {
  const session = await getSessionFromRequest(req);
  const params = new URL(req.url).searchParams;
  const input = CloudCallbackSchema.safeParse({ code: params.get("code"), state: params.get("state") });
  const result = session && input.success && await fetchUpstream<{ data: { organizationId: string | null } }>(
    "v1/cloud-backups/callback", { method: "POST", accessToken: session.accessToken, body: input.data, timeoutMs: 30_000 },
  );
  const data = result && result.ok && result.data?.data;
  const admin = data ? data.organizationId === null : session?.activeConsole === "admin";
  const page = admin ? "/admin/backups?tab=destinations&" : "/account?";
  return new Response(null, { status: 303, headers: {
    Location: page + (data ? "cloud=ok" : "cloud=error"),
    "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
  } });
}
