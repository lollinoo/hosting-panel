// #265: a host page with no telemetry blamed the runtime backend even when the backend was fine and the host agent did not
// answer (#241 made a failed read answer `telemetry: null`). Only the `disabled` backend has no telemetry by design.
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { format } from "@/i18n";
import { telemetryNoteKey } from "@/lib/host-telemetry";

describe("the host page without telemetry (#265)", () => {
  it("keeps the backend text for the disabled backend", () => {
    expect(telemetryNoteKey("disabled")).toBe("noTelemetry");
  });

  it("says the host agent did not answer on a backend that is not disabled", () => {
    expect(telemetryNoteKey("linux-systemd")).toBe("telemetryUnavailable");
    expect(telemetryNoteKey("local-simulator")).toBe("telemetryUnavailable");
  });

  for (const [lang, msgs] of [["en", en], ["it", itMsgs]] as const) {
    it(`${lang}: the text for a backend that is not disabled does not name the backend as the cause`, () => {
      const text = format(msgs.admin.host[telemetryNoteKey("linux-systemd")], { backend: "linux-systemd" });
      expect(text).not.toContain("linux-systemd");
      expect(text).not.toContain("runtimeBackend");
      expect(text.length).toBeGreaterThan(20);
    });

    it(`${lang}: the disabled text still names the backend`, () => {
      expect(format(msgs.admin.host[telemetryNoteKey("disabled")], { backend: "disabled" })).toContain("runtimeBackend=disabled");
    });
  }

  it("says the host agent did not answer, in both languages", () => {
    expect(en.admin.host.telemetryUnavailable).toContain("host agent did not answer");
    expect(itMsgs.admin.host.telemetryUnavailable).toContain("L'agente dell'host non ha risposto");
  });
});
