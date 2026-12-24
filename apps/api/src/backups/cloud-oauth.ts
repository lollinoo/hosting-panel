import { createHash, randomBytes } from "node:crypto";
import { CloudRemoteSchema, type CloudApp, type CloudRemote } from "@hosting-panel/contracts";
import { z } from "zod";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { readBoundedResponseText } from "../dns/providers/dns-provider-http.js";

const providers = {
  drive: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    options: { access_type: "offline", prompt: "consent", scope: "https://www.googleapis.com/auth/drive.file" },
  },
  onedrive: {
    authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    options: { scope: "offline_access Files.ReadWrite" },
  },
  dropbox: {
    authorize: "https://www.dropbox.com/oauth2/authorize",
    token: "https://api.dropboxapi.com/oauth2/token",
    options: { token_access_type: "offline", scope: "account_info.read files.metadata.read files.content.read files.content.write" },
  },
} as const;

export const cloudError = () => new ControlPlaneError("VALIDATION_ERROR", "Could not verify this cloud connection.");
export const digest = (value: string) => createHash("sha256").update(value).digest("base64url");

export function authorize(app: CloudApp, redirectUri: string) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const provider = providers[app.provider];
  const url = new URL(provider.authorize);
  url.search = new URLSearchParams({
    ...provider.options, client_id: app.clientId, response_type: "code", redirect_uri: redirectUri,
    state, code_challenge_method: "S256", code_challenge: digest(verifier),
  }).toString();
  return { authorizationUrl: url.href, state, verifier };
}

// Provider errors may echo a credential. Never propagate their text or headers.
async function request(url: string, init: RequestInit): Promise<unknown> {
  try {
    const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: "error" });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw cloudError();
    }
    return JSON.parse(await readBoundedResponseText(reply, 64 * 1024));
  } catch {
    throw cloudError();
  }
}

const field = z.string().min(1).max(16_384);
const token = z.object({
  access_token: field, refresh_token: field.optional(), expires_in: z.number().int().positive(),
  account_id: field.optional(),
});

export interface Grant {
  clientId: string;
  identity: string;
  expiresAt: number;
  refreshToken: string;
}

export interface Connection {
  remote: CloudRemote;
  folder: string;
  grant?: Grant;
}

async function exchange(app: CloudApp, params: Record<string, string>) {
  const result = token.safeParse(await request(providers[app.provider].token, {
    method: "POST",
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...params }),
  }));
  if (!result.success) throw cloudError();
  return result.data;
}

export async function redeem(
  app: CloudApp, code: string, verifier: string, redirectUri: string, folder: string, sharedDriveId?: string,
): Promise<Connection> {
  const reply = await exchange(app, {
    grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri,
  });
  const accessToken = reply.access_token;
  if (!reply.refresh_token) throw cloudError();
  const headers = { Authorization: "Bearer " + accessToken };
  const provider = app.provider;
  let remote: CloudRemote;
  let identity: string;
  if (provider === "drive") {
    const about = z.object({ user: z.object({ permissionId: field }) }).safeParse(
      await request("https://www.googleapis.com/drive/v3/about?fields=user(permissionId)", { headers }),
    );
    if (!about.success) throw cloudError();
    identity = about.data.user.permissionId;
    remote = { provider, accessToken, rootFolderId: sharedDriveId ?? "root", sharedDriveId };
  } else if (provider === "onedrive") {
    const drive = z.object({ id: field, driveType: z.enum(["personal", "business", "documentLibrary"]) }).safeParse(
      await request("https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType", { headers }),
    );
    if (!drive.success) throw cloudError();
    identity = drive.data.id;
    remote = { provider, accessToken, driveId: identity, driveType: drive.data.driveType };
  } else {
    if (!reply.account_id) throw cloudError();
    identity = reply.account_id;
    remote = { provider, accessToken };
  }
  if (!CloudRemoteSchema.safeParse(remote).success) throw cloudError();
  return {
    remote, folder,
    grant: { clientId: app.clientId, identity, expiresAt: Date.now() + reply.expires_in * 1000, refreshToken: reply.refresh_token },
  };
}

const driveFolder = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  mimeType: z.literal("application/vnd.google-apps.folder"),
  trashed: z.literal(false),
  driveId: field.optional(),
});

/** Discover the random leaf only once. Reconnect by ID even if the folder was renamed. */
export async function pinDriveFolder(remote: Extract<CloudRemote, { provider: "drive" }>, targetId: string, reconnect: boolean) {
  const { rootFolderId, sharedDriveId } = remote;
  const headers = { Authorization: "Bearer " + remote.accessToken };
  const files = "https://www.googleapis.com/drive/v3/files";
  const fields = "id,mimeType,trashed,driveId";
  let item: unknown;
  if (reconnect) {
    if (rootFolderId === "root" || rootFolderId === sharedDriveId) throw cloudError();
    item = await request(
      files + "/" + encodeURIComponent(rootFolderId) + "?supportsAllDrives=true&fields=" + fields, { headers },
    );
  } else {
    const query = new URLSearchParams({
      q: "name = '" + targetId.slice(4) + "' and trashed = false",
      fields: "nextPageToken,incompleteSearch,files(" + fields + ")",
      supportsAllDrives: "true",
      ...(sharedDriveId ? { corpora: "drive", driveId: sharedDriveId, includeItemsFromAllDrives: "true" } : {}),
    });
    const result = z.object({
      files: z.array(z.unknown()).length(1), nextPageToken: z.never().optional(), incompleteSearch: z.literal(false).optional(),
    }).safeParse(await request(files + "?" + query, { headers }));
    if (!result.success) throw cloudError();
    item = result.data.files[0];
  }
  const folder = driveFolder.safeParse(item);
  if (!folder.success || folder.data.driveId !== sharedDriveId || folder.data.id === "root" || folder.data.id === sharedDriveId ||
    (reconnect && folder.data.id !== rootFolderId)) throw cloudError();
  remote.rootFolderId = folder.data.id;
}

export async function renew(app: CloudApp, current: Connection): Promise<Connection> {
  const grant = current.grant;
  if (!grant || grant.clientId !== app.clientId || current.remote.provider !== app.provider) throw cloudError();
  const reply = await exchange(app, { grant_type: "refresh_token", refresh_token: grant.refreshToken });
  const remote = CloudRemoteSchema.safeParse({ ...current.remote, accessToken: reply.access_token });
  if (!remote.success || (reply.account_id && reply.account_id !== grant.identity)) throw cloudError();
  return {
    ...current, remote: remote.data,
    grant: { ...grant, expiresAt: Date.now() + reply.expires_in * 1000, refreshToken: reply.refresh_token ?? grant.refreshToken },
  };
}
