import { isStackExecutor, type DockerExecutorPort, type StackExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import type { ControlPlaneRuntimeConfig } from "../tokens.js";

/** What a caller of a digest lookup tells the administrator when the executor cannot be reached. Fixed text. */
export const REGISTRY_LOOKUP_FAILED = "The server could not look up the images of the file right now. Try again in a few minutes.";
const UNAVAILABLE = "Applications are not available on this server.";

/** The registry's own answer about one image: it does not know the reference, or the reference is not one it reads. */
const REGISTRY_REFUSALS: ReadonlySet<unknown> = new Set(["STACK_IMAGE_PULL_FAILED", "STACK_PLAN_INVALID"]);

/** The executor's reason for a failure: `reason` in process, `details[0].reason` over IPC. Its text is never read. */
function reasonOf(err: unknown): unknown {
  const e = err as { reason?: unknown; details?: unknown } | null | undefined;
  if (typeof e?.reason === "string") return e.reason;
  return Array.isArray(e?.details) ? (e.details[0] as { reason?: unknown } | null | undefined)?.reason : undefined;
}

/** Whether a failed digest lookup is the registry saying "no" (an unknown image, a refused login) and not a failure to ask. */
export function isRegistryRefusal(err: unknown): boolean {
  return REGISTRY_REFUSALS.has(reasonOf(err));
}

/** The lookup failure of any other kind says nothing about the image: the closed error, retryable, with no executor text. */
export function registryLookupFailed(message: string = REGISTRY_LOOKUP_FAILED): ControlPlaneError {
  return new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", message, { retryable: true });
}

/** The executor that can look up an image, or the refusal that applications are not available on this server. */
export function requireLookupExecutor(executor: DockerExecutorPort, config: Pick<ControlPlaneRuntimeConfig, "runtimeBackend">): StackExecutorPort {
  if (!isStackExecutor(executor) || !executor.isRuntimeAvailable || config.runtimeBackend === "disabled") {
    throw new ControlPlaneError("NOT_SUPPORTED", UNAVAILABLE, { details: [{ message: UNAVAILABLE, reason: "STACK_UNSUPPORTED_FEATURE" }] });
  }
  return executor;
}
