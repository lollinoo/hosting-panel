import { IPC_NONCE_REFUSED_REASON } from "@hosting-panel/contracts";
import { ExecutorIpcClientError } from "@hosting-panel/docker-executor";
import { HostAgentIpcClientError } from "@hosting-panel/host-agent";
import { describe, expect, it } from "vitest";
import { ApiExceptionFilter } from "../src/common/api-exception.filter.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";

interface Answer {
  readonly status: number;
  readonly error: { code: string; message: string; retryable: boolean };
}

function answerFor(error: unknown): Answer {
  let status = 0;
  let body: { error: Answer["error"] } = { error: { code: "", message: "", retryable: false } };
  const reply = {
    sent: false,
    raw: { headersSent: false },
    header: () => reply,
    status: (s: number) => {
      status = s;
      return reply;
    },
    send: (b: typeof body) => {
      body = b;
    },
  };
  new ApiExceptionFilter().catch(error, {
    switchToHttp: () => ({
      getRequest: () => ({ url: "/x", raw: { url: "/x" }, headers: { "x-request-id": "req-filter" } }),
      getResponse: () => reply,
    }),
  } as never);
  return { status, error: body.error };
}

describe("ApiExceptionFilter: an UNAUTHENTICATED that is not the caller's session", () => {
  it("answers 401 for the API's own refusal of a session", () => {
    const answer = answerFor(new ControlPlaneError("UNAUTHENTICATED", "Authentication required."));
    expect(answer.status).toBe(401);
    expect(answer.error.code).toBe("UNAUTHENTICATED");
  });

  it("answers 503 DOCKER_ENGINE_UNAVAILABLE when the executor refused the API's signature", () => {
    const answer = answerFor(new ExecutorIpcClientError("signature rejected for key ipc-v1", "UNAUTHENTICATED", 401, false));
    expect(answer.status).toBe(503);
    expect(answer.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
    expect(answer.error.retryable).toBe(true);
    expect(answer.error.message).not.toMatch(/signature|ipc-v1/i);
  });

  it("answers 503 HOST_AGENT_UNAVAILABLE when the host agent refused it", () => {
    const answer = answerFor(new HostAgentIpcClientError("UNAUTHENTICATED", 401, "signature rejected for key ipc-v1"));
    expect(answer.status).toBe(503);
    expect(answer.error.code).toBe("HOST_AGENT_UNAVAILABLE");
    expect(answer.error.retryable).toBe(true);
    expect(answer.error.message).not.toMatch(/signature|ipc-v1/i);
  });

  it("treats any other error that only carries the code as the executor's", () => {
    const answer = answerFor(Object.assign(new Error("denied"), { code: "UNAUTHENTICATED" }));
    expect(answer.status).toBe(503);
    expect(answer.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
  });

  it("lets every other foreign code through as before", () => {
    const executor = answerFor(new ExecutorIpcClientError("no such file", "NOT_FOUND", 404, false));
    expect(executor.status).toBe(404);
    expect(executor.error.code).toBe("NOT_FOUND");
    const hostAgent = answerFor(new HostAgentIpcClientError("HOST_POLICY_DENIED", 403, "not allowed"));
    expect(hostAgent.status).toBe(403);
    expect(hostAgent.error.code).toBe("HOST_POLICY_DENIED");
  });
});

describe("ApiExceptionFilter: an IDEMPOTENCY_CONFLICT that is a daemon's refused nonce", () => {
  const detail = (message: string) => [{ message, reason: IPC_NONCE_REFUSED_REASON }];
  const sentence = "The server could not take this request just now. Try again in a minute.";

  it("answers 503 DOCKER_ENGINE_UNAVAILABLE, retryable, when the executor refused the nonce", () => {
    for (const reason of ["Replayed IPC nonce rejected", "IPC nonce cache is full, request rejected"]) {
      const answer = answerFor(new ExecutorIpcClientError(reason, "IDEMPOTENCY_CONFLICT", 409, false, detail(reason)));
      expect(answer.status).toBe(503);
      expect(answer.error).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: sentence, retryable: true });
    }
  });

  it("answers 503 HOST_AGENT_UNAVAILABLE, retryable, when the host agent refused the nonce", () => {
    const reason = "IPC nonce cache is full, request rejected";
    const answer = answerFor(new HostAgentIpcClientError("IDEMPOTENCY_CONFLICT", 409, reason, false, false, detail(reason)));
    expect(answer.status).toBe(503);
    expect(answer.error).toMatchObject({ code: "HOST_AGENT_UNAVAILABLE", message: sentence, retryable: true });
  });

  it("keeps a real idempotency conflict as it was", () => {
    const own = answerFor(new ControlPlaneError("IDEMPOTENCY_CONFLICT", "The idempotency key was already used for a different request."));
    expect(own.status).toBe(409);
    expect(own.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const unmarked = answerFor(new ExecutorIpcClientError("Executor IPC request failed with HTTP 409", "IDEMPOTENCY_CONFLICT", 409));
    expect(unmarked.status).toBe(409);
    expect(unmarked.error.code).toBe("IDEMPOTENCY_CONFLICT");
  });
});
