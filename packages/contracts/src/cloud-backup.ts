import { SiteFileChunkBase64Schema } from "./site-files.js";
import { z } from "zod";

// Only the control plane builds these objects. No rclone command lines, INI or paths from callers.
const Id = z.string().regex(/^[A-Za-z0-9!_-]{1,256}$/);
const Token = z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/);
const Credentials = {
  user: z.string().regex(/^[A-Za-z0-9@._+-]{1,255}$/),
  password: z.string().min(1).max(4096).regex(/^[^\0\r\n]+$/),
  approvedPrivate: z.boolean().optional(),
};
const Host = z.string().max(253).regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{1,63}$/);
const WebDavUrl = z.string().max(2048).regex(/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~@%+-]*)*$/).refine((value) => {
  try {
    const url = new URL(value);
    return Host.safeParse(url.hostname).success && url.port !== "0" &&
      !/\.{2}|%(?:0[ad]|00|2e|2f|5c)/i.test(value);
  } catch {
    return false;
  }
});

export const CloudRemoteSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("drive"), accessToken: Token, rootFolderId: Id, sharedDriveId: Id.optional() }).strict(),
  z.object({ provider: z.literal("onedrive"), accessToken: Token, driveId: Id, driveType: z.enum(["personal", "business", "documentLibrary"]) }).strict(),
  z.object({ provider: z.literal("dropbox"), accessToken: Token }).strict(),
  z.object({ provider: z.literal("webdav"), url: WebDavUrl, ...Credentials }).strict(),
  z.object({
    provider: z.literal("sftp"), host: Host, port: z.number().int().min(1).max(65535), ...Credentials,
    hostKey: z.string().max(4096).regex(/^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/),
  }).strict(),
]);
export type CloudRemote = z.infer<typeof CloudRemoteSchema>;

export const CloudBackupTargetSchema = z.object({
  kind: z.literal("cloud"),
  targetId: z.string().regex(/^bkt_[0-9a-f]{32}$/),
  folder: z.string().max(255).regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,7})?$/),
  remote: CloudRemoteSchema,
}).strict();
export type CloudBackupTarget = z.infer<typeof CloudBackupTargetSchema>;

export const AgeRecipientSchema = z.string().regex(/^(?:age1[ac-hj-np-z02-9]{58}|age1pq1[ac-hj-np-z02-9]{1952})$/);
export const OwnerArchiveSchema = z.object({
  recipient: AgeRecipientSchema,
  version: z.number().int().positive(),
  objectId: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const owner = { organizationId: Id, targetId: CloudBackupTargetSchema.shape.targetId };
const FileHash = z.string().regex(/^[0-9a-f]{64}$/);
export const ArchiveImportSchema = z.object({ uploadId: FileHash, digest: FileHash }).strict();
export type ArchiveImport = z.infer<typeof ArchiveImportSchema>;
const file = {
  ...owner, resourceId: Id, filename: z.string().regex(/^v[1-9][0-9]{0,9}-[a-f0-9]{64}\.(?:tar|zip)$/),
};
export const ArchiveChunk = {
  offset: z.number().int().min(0).max(2147483647), dataBase64: SiteFileChunkBase64Schema, last: z.boolean(),
};
export const ArchiveSettingsSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("upload"), ...file, ...ArchiveChunk }).strict(),
  z.object({ action: z.literal("import"), ...file, confirmed: z.literal(true) }).strict(),
  z.object({ action: z.literal("challenge"), ...owner, recipient: AgeRecipientSchema }).strict(),
  z.object({ action: z.literal("verify"), ...owner, answer: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal("template"), templateId: Id, enabled: z.boolean() }).strict(),
]);
export type ArchiveSettings = z.infer<typeof ArchiveSettingsSchema>;
