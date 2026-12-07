import { describe, expect, it } from "vitest";
import { renderTerminalPrompt, terminalPrompt } from "../src/terminal-prompt.js";
import { ExecutorCodedError } from "../src/traefik-config.js";

// ADR-0046: the shell expands PS1, so the name and the user are checked here as well as in the schema.

const O = "${BB_ASH_VERSION:+\\[}";
const C = "${BB_ASH_VERSION:+\\]}";

describe("terminalPrompt", () => {
  it("is user@name in green, the folder in blue, and brackets the colour bytes only for BusyBox", () => {
    expect(terminalPrompt("www-data", "shop.example.com")).toBe(
      `${O}\x1b[32m${C}www-data@shop.example.com${O}\x1b[0m${C}:${O}\x1b[34m${C}$PWD${O}\x1b[0m${C}$ `,
    );
  });

  it("starts at the name when there is no user", () => {
    expect(terminalPrompt(null, "web.shop-app")).toBe(`${O}\x1b[32m${C}web.shop-app${O}\x1b[0m${C}:${O}\x1b[34m${C}$PWD${O}\x1b[0m${C}$ `);
  });

  it("keeps $PWD as text for the shell to expand and holds no other expansion", () => {
    const prompt = terminalPrompt("www-data", "a");
    expect(prompt.match(/\$/g)).toHaveLength(10); // eight brackets (two colours, each opened and closed twice), $PWD and the final $
    expect(prompt.replaceAll(O, "").replaceAll(C, "")).toBe("\x1b[32mwww-data@a\x1b[0m:\x1b[34m$PWD\x1b[0m$ ");
  });

  it("accepts the longest name and the shortest", () => {
    expect(() => terminalPrompt(null, "a".repeat(253))).not.toThrow();
    expect(() => terminalPrompt(null, "a")).not.toThrow();
    expect(() => terminalPrompt("_a-b9", "A-b.9")).not.toThrow();
  });

  it.each([["a b"], ["$(id)"], ["`id`"], ["a;b"], ["a\nb"], ["a\n"], ["a\\b"], ['a"b'], ["a'b"], ["${HOME}"], ["a$b"], ["\x1b[31m"], ["café"], [""], ["a".repeat(254)]])(
    "refuses the name %j",
    (name) => {
      expect(() => terminalPrompt("www-data", name)).toThrow(ExecutorCodedError);
      try {
        terminalPrompt(null, name);
      } catch (err) {
        expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
      }
    },
  );

  it.each([[""], ["Root"], ["1abc"], ["a b"], ["a$b"], ["$(id)"], ["a;b"], ["a\n"], ["a:b"], ["a@b"], ["a".repeat(33)], ["33:33"]])(
    "refuses the user %j",
    (user) => {
      expect(() => terminalPrompt(user, "shop")).toThrow(ExecutorCodedError);
      try {
        terminalPrompt(user, "shop");
      } catch (err) {
        expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
      }
    },
  );

  // A direct caller in plain JS may leave the name out: RegExp.test(undefined) tests the text "undefined", which passes.
  it.each([[undefined], [null], [42], [{}], [["a"]], [true]])("refuses a name that is not text: %j", (name) => {
    expect(() => terminalPrompt(null, name as unknown as string)).toThrow(ExecutorCodedError);
    try {
      terminalPrompt(null, name as unknown as string);
    } catch (err) {
      expect((err as ExecutorCodedError).code).toBe("VALIDATION_ERROR");
    }
  });

  it.each([[undefined], [42], [{}], [["www-data"]], [false]])("refuses a user that is neither text nor null: %j", (user) => {
    expect(() => terminalPrompt(user as unknown as string, "shop")).toThrow(ExecutorCodedError);
  });

  it("says nothing of what it refused", () => {
    try {
      terminalPrompt("www-data", "$(id)");
    } catch (err) {
      expect((err as Error).message).not.toContain("$(id)");
    }
  });
});

describe("renderTerminalPrompt", () => {
  // The bytes dash printed for a site and BusyBox for a component, in the trial of ADR-0046 (BusyBox adds ESC[6n after it).
  it("is what the trial's shells printed", () => {
    expect(renderTerminalPrompt("www-data", "shop.example.com", "/var/www/html")).toBe(
      "\x1b[32mwww-data@shop.example.com\x1b[0m:\x1b[34m/var/www/html\x1b[0m$ ",
    );
    expect(renderTerminalPrompt(null, "web.shop-app", "/tmp")).toBe("\x1b[32mweb.shop-app\x1b[0m:\x1b[34m/tmp\x1b[0m$ ");
  });

  it("takes the folder as text and refuses what the prompt refuses", () => {
    expect(renderTerminalPrompt(null, "a", "/$&x")).toBe("\x1b[32ma\x1b[0m:\x1b[34m/$&x\x1b[0m$ ");
    expect(() => renderTerminalPrompt(null, "$(id)", "/")).toThrow(ExecutorCodedError);
  });
});
