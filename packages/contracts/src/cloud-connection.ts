import { z } from "zod";
import { CloudBackupTargetSchema, CloudRemoteSchema } from "./cloud-backup.js";

const oauth = z.enum(["drive", "onedrive", "dropbox"]);
const common = {
  organizationId: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(128),
  folder: CloudBackupTargetSchema.shape.folder.optional(),
  targetId: CloudBackupTargetSchema.shape.targetId.optional(),
};
const [, , , webdav, sftp] = CloudRemoteSchema.options;
export const CloudConnectSchema = z.discriminatedUnion("provider", [
  z.object({ ...common, provider: z.literal("drive"), sharedDriveId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional() }).strict(),
  z.object({ ...common, provider: z.literal("onedrive") }).strict(),
  z.object({ ...common, provider: z.literal("dropbox") }).strict(),
  webdav.omit({ approvedPrivate: true }).extend(common),
  sftp.omit({ approvedPrivate: true }).extend(common),
]);
export type CloudConnect = z.infer<typeof CloudConnectSchema>;

const field = z.string().min(1).max(4096).regex(/^[^\0\r\n]+$/);
export const CloudAppSchema = z.object({
  provider: oauth, clientId: field, clientSecret: field,
}).strict();
export type CloudApp = z.infer<typeof CloudAppSchema>;

export const CloudApprovalSchema = z.object({
  provider: z.enum(["webdav", "sftp"]), host: sftp.shape.host, port: sftp.shape.port, approved: z.boolean(),
}).strict();
export const CloudCallbackSchema = z.object({
  code: field, state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();
