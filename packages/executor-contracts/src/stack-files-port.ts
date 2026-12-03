import type { AppStackFilesIpcRequest, AppStackFilesResultByOp } from "@hosting-panel/contracts";

export type AppStackFilesRequest = AppStackFilesIpcRequest;
export type AppStackFilesResult<O extends AppStackFilesRequest["op"] = AppStackFilesRequest["op"]> = AppStackFilesResultByOp[O];

/**
 * The files of one volume of an application (ADR-0045), for a server administrator. Optional beside DockerExecutorPort
 * and StackExecutorPort: feature-detect with isAppStackFilesExecutor. The request names the application, its customer
 * and the volume's key and nothing else: the executor derives the volume's name, reads the owner of its top folder and
 * refuses while any container of the application is not at rest. The answers are the site files helper's own.
 */
export interface AppStackFilesPort {
  appStackFiles<R extends AppStackFilesRequest>(req: R): Promise<AppStackFilesResult<R["op"]>>;
}

export function isAppStackFilesExecutor(value: unknown): value is AppStackFilesPort {
  return typeof value === "object" && value !== null &&
    typeof (value as Record<string, unknown>).appStackFiles === "function";
}
