import { ExecutorIpcClientError } from "@hosting-panel/docker-executor";
import { describe, expect, it } from "vitest";
import { APP_STACK_FAILURE } from "../src/app-stacks/app-stack-runtime-policy.js";
import { networkRangeFullFailure, networkRangeFullFailureOfText } from "../src/runtime/network-range.js";

const full = (): ExecutorIpcClientError =>
  new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "network", message: "x", reason: "STACK_NETWORK_RANGE_FULL" }]);

describe("networkRangeFullFailure (#99)", () => {
  it("gives the code and the sentence of a full range, read from the executor's reason", () => {
    expect(networkRangeFullFailure(full())).toEqual({
      code: "HOST_POLICY_DENIED",
      text: APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL.text,
    });
  });

  it("reads the reason of a refusal that carries it on the error itself, as the simulator throws it", () => {
    const err = Object.assign(new Error("full"), { code: "HOST_POLICY_DENIED", reason: "STACK_NETWORK_RANGE_FULL" });
    expect(networkRangeFullFailure(err)?.code).toBe("HOST_POLICY_DENIED");
  });

  it.each([
    ["an engine that did not answer", new ExecutorIpcClientError("down", "DOCKER_ENGINE_UNAVAILABLE", 502, true)],
    ["another policy refusal", new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [])],
    ["a plain error", new Error("STACK_NETWORK_RANGE_FULL")],
    ["not an error", null],
  ])("is null for %s, and never reads the message", (_name, err) => {
    expect(networkRangeFullFailure(err)).toBeNull();
  });
});

describe("networkRangeFullFailureOfText (#99)", () => {
  it("gives the same pair for the sentence a step keeps", () => {
    expect(networkRangeFullFailureOfText(APP_STACK_FAILURE.STACK_NETWORK_RANGE_FULL.text)).toEqual(networkRangeFullFailure(full()));
  });

  it.each([["another sentence", "The files are back but the site did not start. Redeploy the site."], ["no text", null], ["an empty text", ""], ["nothing", undefined]])(
    "is null for %s",
    (_name, text) => {
      expect(networkRangeFullFailureOfText(text)).toBeNull();
    },
  );
});
