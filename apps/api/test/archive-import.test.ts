import { expect, it } from "vitest";
import { stackImportMetadata } from "../src/backups/archive-import.js";

const source = { revision_id: "r1", volume_keys: ["data"], had_open_address: false, incomplete_data: false };
const locked = { revisionId: "r1", volumeKeys: ["data"], incompleteData: true, hadOpenAddress: true };

it("imports completeness and address history from the verified copy even after live data loss", () => {
  expect(stackImportMetadata(source, locked)).toEqual({ hadOpenAddress: false, incompleteData: false });
});

it("refuses a change of revision or volumes between verification and enqueue", () => {
  expect(() => stackImportMetadata(source, { ...locked, revisionId: "r2" })).toThrow();
  expect(() => stackImportMetadata(source, { ...locked, volumeKeys: ["other"] })).toThrow();
});
