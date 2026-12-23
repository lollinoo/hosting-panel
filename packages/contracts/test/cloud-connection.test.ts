import { expect, it } from "vitest";
import { CloudConnectSchema } from "../src/cloud-connection.js";

it("keeps client connections separate from resolved executor inputs", () => {
  const dav = { name: "Office", provider: "webdav", url: "https://office.example/dav", user: "a", password: "p" };
  expect(CloudConnectSchema.parse(dav)).toEqual(dav);
  for (const extra of [{ approvedPrivate: true }, { url: "http://office.example" }, { folder: "../" }, { remote: {} }]) {
    expect(CloudConnectSchema.safeParse({ ...dav, ...extra }).success).toBe(false);
  }
  expect(CloudConnectSchema.safeParse({ ...dav, provider: "sftp", host: "office.example", port: 22 }).success).toBe(false);
  const drive = { name: "Drive", provider: "drive", sharedDriveId: "team-123" };
  expect(CloudConnectSchema.parse(drive)).toEqual(drive);
  expect(CloudConnectSchema.safeParse({ ...drive, accessToken: "from-client" }).success).toBe(false);
});
