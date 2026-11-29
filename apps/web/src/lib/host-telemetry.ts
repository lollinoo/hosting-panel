/**
 * The note a host page shows when it has no telemetry. Only the `disabled` backend has none by design; on any other backend
 * a missing reading means the host agent did not answer (the API sends `telemetry: null` for a failed read and keeps
 * `runtimeBackend` and the heartbeats), so the text must not blame the backend setting.
 */
export type TelemetryNoteKey = "noTelemetry" | "telemetryUnavailable";

export function telemetryNoteKey(runtimeBackend: string): TelemetryNoteKey {
  return runtimeBackend === "disabled" ? "noTelemetry" : "telemetryUnavailable";
}
