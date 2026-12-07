import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

// A message is for a person, so it never names a platform flag: «flag applicationTemplatesAvailable = false» says nothing a
// person can act on and reads as a leak of the code. The sentence that says the multi-service templates are off is plain.

function strings(value: unknown, path: string, found: [string, string][] = []): [string, string][] {
  if (typeof value === "string") found.push([path, value]);
  else if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value)) strings(child, `${path}.${key}`, found);
  return found;
}

describe("the flag that turns the multi-service templates on", () => {
  for (const [locale, messages] of [["en", en], ["it", itMsgs]] as const) {
    it(`${locale}: no message names it`, () => {
      const named = strings(messages, locale).filter(([, text]) => text.includes("applicationTemplatesAvailable"));
      expect(named).toEqual([]);
    });

    it(`${locale}: the sentence for a server that has them off says so in plain words`, () => {
      const text = messages.admin.appTemplates.notAvailable;
      expect(text).not.toMatch(/flag|=|false|\(/i);
      expect(text.endsWith(".")).toBe(true);
    });
  }

  it("the two languages say the same thing", () => {
    expect(itMsgs.admin.appTemplates.notAvailable).toBe("I modelli multi-servizio non sono attivi su questo server.");
    expect(en.admin.appTemplates.notAvailable).toBe("Multi-service templates are not turned on for this server.");
  });
});
