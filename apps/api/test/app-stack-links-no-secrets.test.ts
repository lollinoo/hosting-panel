import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The link page names what to copy: the database and the user (#68, ADR-0039). Both come from the plain environment of the
// installed plan, through the closed map of the contracts. The password is the one the customer set at the install and
// this service never reads, decrypts or lists a private value: not for the names, not for a flag about the password.

const dir = path.resolve(__dirname, "../src/app-stacks");
/** The code of a file: no block comment and no line that is only a comment. */
const code = (file: string): string =>
  fs
    .readFileSync(path.join(dir, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the link service reads no private value (#68)", () => {
  it("mentions no secret at all, and imports no secrets repository", () => {
    const c = code("app-stack-links.service.ts");
    expect(c).not.toMatch(/secret/i);
    for (const match of c.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g)) {
      expect(match[2], "the module").not.toMatch(/secret/i);
      expect(match[1], `the names imported from ${match[2]}`).not.toMatch(/secret/i);
    }
  });

  it("derives the names with the contracts' closed map, from the environment of the plan", () => {
    const c = code("app-stack-links.service.ts");
    expect(c).toMatch(/\bappStackLinkNames\(/);
    // It reads the plain environment of the component, never the files or the environment secrets of the plan.
    expect(c).not.toMatch(/secretFiles|secretEnvironment|appStackComponentSecret|readAppStackSecret|listAppStackSecret/);
  });
});
