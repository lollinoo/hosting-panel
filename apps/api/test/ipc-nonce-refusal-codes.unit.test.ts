import { IPC_NONCE_REFUSED_REASON } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { extractKnownErrorCode } from "../src/backups/site-backups-applier.js";

describe("extractKnownErrorCode", () => {
  it("reads a nonce the executor refused as unavailable, not as the caller's idempotency key", () => {
    const reason = "IPC nonce cache is full, request rejected";
    const refused = Object.assign(new Error(reason), {
      code: "IDEMPOTENCY_CONFLICT",
      details: [{ message: reason, reason: IPC_NONCE_REFUSED_REASON }],
    });
    expect(extractKnownErrorCode(refused)).toBe("DOCKER_ENGINE_UNAVAILABLE");
  });

  it("keeps every other code, and an IDEMPOTENCY_CONFLICT without the mark", () => {
    expect(extractKnownErrorCode(Object.assign(new Error("x"), { code: "IDEMPOTENCY_CONFLICT" }))).toBe("IDEMPOTENCY_CONFLICT");
    expect(extractKnownErrorCode(Object.assign(new Error("x"), { code: "RESOURCE_LOCKED" }))).toBe("RESOURCE_LOCKED");
    expect(extractKnownErrorCode(new Error("x"))).toBeNull();
  });
});
