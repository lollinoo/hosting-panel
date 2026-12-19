import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NOTIFICATION_CHANNEL_KINDS } from "@hosting-panel/contracts";

const root = resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const citedPaths = (text: string) =>
  new Set([...text.matchAll(/`((?:apps|packages|infra|docs|\.github)\/[^`\s]+)`/g)].map((m) => m[1]!.replace(/:[\d,-]+$/, "")));

describe("notifications docs and HARNESS guards", () => {
  it("user and operations docs cover every notification channel kind and signature header", () => {
    const adminGuide = read("docs/user-guide/admin-guide.md");
    const customerGuide = read("docs/user-guide/customer-guide.md");
    const troubleshooting = read("docs/operations/troubleshooting.md");

    for (const kind of NOTIFICATION_CHANNEL_KINDS) {
      expect(adminGuide.toLowerCase(), `admin-guide: ${kind}`).toContain(kind);
      expect(customerGuide.toLowerCase(), `customer-guide: ${kind}`).toContain(kind);
    }

    expect(adminGuide).toContain("/admin/notifications");
    expect(adminGuide).toContain("X-Hosting-Panel-Signature");
    expect(customerGuide).toContain("/account/notifications");
    expect(troubleshooting).toContain("X-Hosting-Panel-Signature");
  });

  it("every guard HARNESS names for ADR-0040 is a test of this tree", () => {
    const harness = read("HARNESS.md");
    for (const s of ["ADR-0040", "0029_notifications.sql", "outbound-http.ts", "/admin/notifications"]) {
      expect(harness, s).toContain(s);
    }
    const lines = harness.split("\n").filter((l) => l.includes("(`ADR-0040`; guarded by "));
    expect(lines).toHaveLength(1);
    const guards = [...citedPaths(lines[0]!.slice(lines[0]!.indexOf("guarded by ")))];
    expect(guards.length).toBeGreaterThanOrEqual(5);
    for (const p of guards) {
      expect(p, p).toMatch(/\.test\.ts$/);
      expect(existsSync(join(root, p)), p).toBe(true);
    }
  });
});
