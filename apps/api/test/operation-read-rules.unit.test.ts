import { OPERATION_RESOURCE_TYPES } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { OPERATION_READ_RULES } from "../src/auth/operation-read-rules.js";

// Issue #198: who reads an operation depends on the type of the resource it is about, and every type has a rule.
// The table is typed over OPERATION_RESOURCE_TYPES, so a type added there does not compile until it is named; this
// test is the second net, for a table that was cast or loosened.
describe("the read rule of an operation (issue #198)", () => {
  it("names every type of resource an operation can be about, and no other", () => {
    expect(Object.keys(OPERATION_READ_RULES).sort()).toEqual([...OPERATION_RESOURCE_TYPES].sort());
  });

  it("asks operation.read alone for host, allocation, quota and domain, a site for a site and its services, an application for a stack", () => {
    expect(OPERATION_READ_RULES).toEqual({
      host: "operation",
      allocation: "operation",
      site: "site",
      service: "service",
      domain: "operation",
      quota: "operation",
      stack: "app",
    });
  });
});
