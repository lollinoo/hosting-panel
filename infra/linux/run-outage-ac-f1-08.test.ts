import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// A text pin on the outage acceptance script (issue #207). The script starts containers, so no test runs it:
// this one reads it. Creating a site or a service through the generic routes is the server administrator's (the
// routes ask platform.users.manage on top of the organisation permission), so those five POSTs must carry the
// administrator's token, and the administrator must be an owner of the organisation in the script's own database.
const SCRIPT = readFileSync(resolve(__dirname, "run-outage-ac-f1-08.mjs"), "utf8");

interface Call {
  readonly text: string;
  readonly index: number;
}

/** Every `apiJson(...)` call, cut by matching parentheses outside strings and template literals. */
function apiJsonCalls(source: string): Call[] {
  const calls: Call[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf("apiJson(", from);
    if (start === -1) return calls;
    let depth = 0;
    let quote: string | null = null;
    let end = start + "apiJson".length;
    for (let i = end; i < source.length; i++) {
      const c = source[i]!;
      if (quote !== null) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    calls.push({ text: source.slice(start, end), index: start });
    from = end;
  }
}

/** The path of a call: its second argument, a string or template literal. */
function pathOf(call: Call): string {
  return /^apiJson\(\s*[^,]+,\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(call.text)?.[2] ?? "";
}

const isCreation = (path: string): boolean => /\/sites$/.test(path) || /\/sites\/\$\{[^}]+\}\/services$/.test(path);

describe("outage acceptance script (issue #207)", () => {
  const creations = apiJsonCalls(SCRIPT).filter((call) => /method:\s*"POST"/.test(call.text) && isCreation(pathOf(call)));

  it("creates the two sites and the three services with the administrator's token, never the customer's", () => {
    expect(creations.map((call) => pathOf(call).replace(/\$\{[^}]+\}/g, "$"))).toEqual([
      "/v1/organizations/org_acme/sites",
      "/v1/organizations/org_acme/sites",
      "/v1/organizations/org_acme/sites/$/services",
      "/v1/organizations/org_acme/sites/$/services",
      "/v1/organizations/org_acme/sites/$/services",
    ]);
    for (const call of creations) {
      expect(call.text, pathOf(call)).toMatch(/token:\s*infraToken\b/);
      expect(call.text, pathOf(call)).not.toMatch(/elenaToken/);
    }
  });

  it("makes the administrator an owner of the organisation, in the script's own database, before the first site", () => {
    const insert = SCRIPT.indexOf("INSERT INTO memberships");
    expect(insert).toBeGreaterThan(0);
    const statement = SCRIPT.slice(insert, SCRIPT.indexOf(");", SCRIPT.indexOf("INSERT INTO membership_roles")) + 2);
    expect(statement).toContain("'org_acme'");
    expect(statement).toContain("'usr_infra'");
    expect(statement).toContain("'role_customer_owner'");
    // the same docker exec psql call the script already uses, on the throwaway database
    expect(SCRIPT.slice(SCRIPT.lastIndexOf("execFile(", insert), insert)).toMatch(/pgContainerName[\s\S]*"-U"[\s\S]*"hcp"[\s\S]*"-d"[\s\S]*"hosting_panel"[\s\S]*"-tAc"/);
    expect(insert).toBeLessThan(SCRIPT.indexOf(creations[0]!.text));
    expect(SCRIPT.indexOf("const infraToken")).toBeLessThan(insert);
  });

  it("keeps the secrets, the lifecycle calls and the reads with the customer's token", () => {
    const customer = apiJsonCalls(SCRIPT).filter((call) => /token:\s*elenaToken\b/.test(call.text));
    expect(customer.length).toBeGreaterThanOrEqual(5);
    expect(customer.some((call) => /\/secrets"/.test(call.text) && /method:\s*"POST"/.test(call.text))).toBe(true);
    expect(customer.some((call) => /\/lifecycle`/.test(call.text))).toBe(true);
  });
});
