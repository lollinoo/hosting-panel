// The rule on the password of a protected application address (#347, ADR-0037 R3): length and printable characters as
// before, then a small local check that refuses what is too easy to guess. The panel keeps no copy of any list from outside.
import { describe, expect, it, vi } from "vitest";
import {
  APP_ROUTE_PASSWORD_ALPHABET,
  APP_ROUTE_PASSWORD_GENERATED_LENGTH,
  APP_ROUTE_PASSWORD_WORDS,
  appRoutePasswordProblem,
  generateAppRoutePassword,
} from "../src/app-templates/route-password.js";
import { APP_ROUTE_PASSWORD_PATTERN } from "../src/app-templates/stack-routing.js";

describe("the weak-password rule of a protected address (#347)", () => {
  it.each([
    ["one character repeated", "aaaaaaaaaaaa"],
    ["one digit repeated", "777777777777"],
    ["one symbol repeated", "!!!!!!!!!!!!"],
    ["two characters alternating", "abababababab"],
    ["a letter and a digit alternating", "a1a1a1a1a1a1"],
    ["a run of letters going up", "abcdefghijkl"],
    ["a run of letters going down", "zyxwvutsrqpo"],
    ["a run of digits going up", "123456789012"],
    ["a run of digits going down", "987654321098"],
    ["the top row of the keyboard", "qwertyuiopas"],
    ["a row of the keyboard with digits after it", "qwertyuiop12"],
    ["the middle row of the keyboard backwards, with digits after it", "lkjhgfdsa123"],
    ["a common password with digits after it", "password1234"],
    ["a common password in capitals", "PASSWORD1234"],
    ["a common password with a year and a symbol", "Welcome2026!"],
    ["a name of the panel with digits after it", "admin1234567"],
    ["the application the panel hosts, with digits after it", "wordpress123"],
    ["a word with symbols and digits on both sides", "2026-Hosting!!!"],
    ["a month in Italian", "Settembre2026"],
    ["a month in English with a symbol", "December2026#"],
    ["a season in Italian", "primavera2026"],
    ["a season in English, with digits and a symbol after it", "SUMMER-2026!"],
    ["a word of the list alone", "administrator"],
    ["a common password that holds a symbol", "p@ssw0rd1234"],
  ])("refuses %s (%s)", (_kind, password) => {
    expect(appRoutePasswordProblem(password)).toBe("weak");
  });

  it("refuses a password equal to the user name, in any case, with or without digits after it", () => {
    expect(appRoutePasswordProblem("team-notes-admin", "team-notes-admin")).toBe("weak");
    expect(appRoutePasswordProblem("Team-Notes-Admin", "team-notes-admin")).toBe("weak");
    expect(appRoutePasswordProblem("team-notes-admin99", "team-notes-admin")).toBe("weak");
    // The same text is fine when it is not the user name, and the user name is optional.
    expect(appRoutePasswordProblem("team-notes-admin", "guest")).toBeNull();
    expect(appRoutePasswordProblem("team-notes-admin")).toBeNull();
  });

  it.each([
    "Routing-Canary-Pass-0001",
    "correct horse battery staple",
    "Tr0ub4dor&3-xylophone",
    "k7Vm2Qx9Rt4Zp8Lw",
    "blue-Falcon-82-paper-Moon",
    "p@ss w0rd:with $igns!",
    "Kx93021847!x",
    "x7!Qm2#Rt9$Lw",
    "My dog Fido likes 7 bones",
  ])("accepts a password typed by a person that is not a pattern or a common word: %s", (password) => {
    expect(appRoutePasswordProblem(password, "guest")).toBeNull();
  });

  it("keeps the old rule first: 12 to 128 printable ASCII characters", () => {
    expect(appRoutePasswordProblem("Short-Pass1")).toBe("length");
    expect(appRoutePasswordProblem("")).toBe("length");
    expect(appRoutePasswordProblem(`Valid-${"x7Qm".repeat(33)}`)).toBe("length"); // 138 characters
    expect(appRoutePasswordProblem("Pässword-Canary-0001")).toBe("length");
    expect(appRoutePasswordProblem("Routing-Canary\nPass-0001")).toBe("length");
    // A password too short to pass is "length" even when it is also easy: one reason at a time, the first one.
    expect(appRoutePasswordProblem("aaaa")).toBe("length");
    expect(appRoutePasswordProblem("k7Vm2Qx9Rt4Z")).toBeNull();
    expect(appRoutePasswordProblem(`${"x7Qm2Vr9".repeat(16)}`)).toBeNull(); // 128 characters
  });

  describe("the list of words", () => {
    it("is small, lower case, written in this repository, and names what a person would try on this panel", () => {
      expect(APP_ROUTE_PASSWORD_WORDS.length).toBeGreaterThan(80);
      expect(APP_ROUTE_PASSWORD_WORDS.length).toBeLessThanOrEqual(200);
      for (const word of APP_ROUTE_PASSWORD_WORDS) expect(word, word).toBe(word.toLowerCase());
      // The check removes digits and symbols at both ends, so a word has to start and end with a letter to be found.
      for (const word of APP_ROUTE_PASSWORD_WORDS) expect(word, word).toMatch(/^[a-z](?:.*[a-z])?$/);
      expect(new Set(APP_ROUTE_PASSWORD_WORDS).size).toBe(APP_ROUTE_PASSWORD_WORDS.length);
      for (const word of ["password", "qwerty", "letmein", "welcome", "admin", "wordpress", "hosting", "panel"]) {
        expect(APP_ROUTE_PASSWORD_WORDS, word).toContain(word);
      }
      for (const month of ["january", "december", "gennaio", "dicembre", "settembre"]) expect(APP_ROUTE_PASSWORD_WORDS, month).toContain(month);
      for (const season of ["spring", "winter", "primavera", "inverno"]) expect(APP_ROUTE_PASSWORD_WORDS, season).toContain(season);
    });

    it("never refuses a password only because a word of the list is inside it", () => {
      for (const password of ["admin-K7vm2-Qx9Rt4", "k7Vm2-wordpress-Qx9Rt4", "xx-panel-9Qm2Vr7!-yy"]) {
        expect(appRoutePasswordProblem(password), password).toBeNull();
      }
    });
  });

  describe("the generated password", () => {
    it("is 20 characters of letters and digits that do not look alike, and passes the rule 1000 times in a row", () => {
      expect(APP_ROUTE_PASSWORD_GENERATED_LENGTH).toBe(20);
      expect(APP_ROUTE_PASSWORD_ALPHABET).not.toMatch(/[0O1lI]/);
      expect(APP_ROUTE_PASSWORD_ALPHABET).toMatch(/^[A-Za-z0-9]+$/);
      expect(new Set(APP_ROUTE_PASSWORD_ALPHABET).size).toBe(APP_ROUTE_PASSWORD_ALPHABET.length);
      const seen = new Set<string>();
      for (let i = 0; i < 1000; i += 1) {
        const password = generateAppRoutePassword();
        expect(password).toHaveLength(20);
        expect(password).toMatch(/^[A-HJ-NP-Za-km-z2-9]{20}$/);
        expect(APP_ROUTE_PASSWORD_PATTERN.test(password)).toBe(true);
        expect(appRoutePasswordProblem(password, "setup"), password).toBeNull();
        seen.add(password);
      }
      expect(seen.size).toBe(1000);
    });

    it("draws from the secure random source and from nothing else", () => {
      const secure = vi.spyOn(globalThis.crypto, "getRandomValues");
      const insecure = vi.spyOn(Math, "random").mockImplementation(() => {
        throw new Error("Math.random is not a secure source");
      });
      try {
        expect(generateAppRoutePassword()).toHaveLength(20);
        expect(secure).toHaveBeenCalled();
        expect(insecure).not.toHaveBeenCalled();
      } finally {
        secure.mockRestore();
        insecure.mockRestore();
      }
    });

    it("draws again when the random bytes spell something easy", () => {
      // The first draw is all zeros: twenty times the first letter of the alphabet, which is one character repeated.
      const zeros = ((array: Uint8Array) => array.fill(0)) as unknown as typeof globalThis.crypto.getRandomValues;
      const secure = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce(zeros);
      const password = generateAppRoutePassword();
      const draws = secure.mock.calls.length;
      secure.mockRestore();
      expect(draws).toBeGreaterThan(1);
      expect(password).not.toBe(APP_ROUTE_PASSWORD_ALPHABET.charAt(0).repeat(20));
      expect(appRoutePasswordProblem(password)).toBeNull();
    });
  });
});
