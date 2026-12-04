import { z } from "zod";
import { SITE_FILES_CORE_RESULTS, SiteFileOffsetSchema } from "../ipc-schemas.js";
import {
  SITE_FILE_BATCH_MAX,
  SITE_FILE_CHUNK_BYTES,
  SiteFileChunkBase64Schema,
  SiteFileItemPathSchema,
  SiteFilePathSchema,
  SiteFileUploadIdSchema,
} from "../site-files.js";
import { AppStackKeySchema } from "./limits.js";
import { AppStackRefIpcRequestSchema } from "./stack-ipc.js";

/**
 * The files of one volume of an application (ADR-0045), for a server administrator. The request names the application,
 * its customer and the volume's key, and an operation of the site file manager's core. It names no user, no mount and
 * no command: the executor derives the volume's name, runs as the owner of the volume's top folder and re-checks both.
 * No zip, no unzip: v1 reads, writes, makes a folder, moves and deletes.
 */
export const APP_STACK_FILES_OPS = ["list", "read", "write", "mkdir", "move", "delete"] as const;
export type AppStackFilesOp = (typeof APP_STACK_FILES_OPS)[number];

const volumeRef = AppStackRefIpcRequestSchema.shape;
const volumeKey = { volumeKey: AppStackKeySchema };

export const AppStackFilesIpcRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...volumeRef, ...volumeKey, op: z.literal("list"), path: SiteFilePathSchema }).strict(),
  z
    .object({
      ...volumeRef,
      ...volumeKey,
      op: z.literal("read"),
      path: SiteFileItemPathSchema,
      offset: SiteFileOffsetSchema,
      length: z.number().int().min(1).max(SITE_FILE_CHUNK_BYTES),
    })
    .strict(),
  z
    .object({
      ...volumeRef,
      ...volumeKey,
      op: z.literal("write"),
      path: SiteFileItemPathSchema,
      uploadId: SiteFileUploadIdSchema,
      offset: SiteFileOffsetSchema,
      dataBase64: SiteFileChunkBase64Schema,
      final: z.boolean(),
      overwrite: z.boolean(),
    })
    .strict(),
  z.object({ ...volumeRef, ...volumeKey, op: z.literal("mkdir"), path: SiteFileItemPathSchema }).strict(),
  z.object({ ...volumeRef, ...volumeKey, op: z.literal("move"), from: SiteFileItemPathSchema, to: SiteFileItemPathSchema }).strict(),
  z
    .object({
      ...volumeRef,
      ...volumeKey,
      op: z.literal("delete"),
      paths: z.array(SiteFileItemPathSchema).min(1).max(SITE_FILE_BATCH_MAX),
    })
    .strict(),
]);
export type AppStackFilesIpcRequest = z.infer<typeof AppStackFilesIpcRequestSchema>;

/** The answers are the site core's own. */
export const APP_STACK_FILES_RESULT_SCHEMAS = {
  list: SITE_FILES_CORE_RESULTS.list,
  read: SITE_FILES_CORE_RESULTS.read,
  write: SITE_FILES_CORE_RESULTS.write,
  mkdir: SITE_FILES_CORE_RESULTS.mkdir,
  move: SITE_FILES_CORE_RESULTS.move,
  delete: SITE_FILES_CORE_RESULTS.delete,
} as const;
export type AppStackFilesResultByOp = { [K in AppStackFilesOp]: z.infer<(typeof APP_STACK_FILES_RESULT_SCHEMAS)[K]> };
