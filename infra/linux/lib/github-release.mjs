// hp-update runs this with the installed Node.js in a fresh private download directory.
import { createWriteStream, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const [file, requested, dir] = process.argv.slice(2);
const base = "https://api.github.com/repos/lollinoo/hosting-panel/releases/";

try {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 512 || (stat.mode & 0o037)) throw Error();
  const token = readFileSync(file, "utf8").trim();
  if (!/^[A-Za-z0-9_]+$/.test(token)) throw Error();
  const authorization = `Bearer ${token}`;
  const lookup = requested === "latest" ? "latest" : `tags/v${requested}`;
  const response = await fetch(base + lookup, {
    headers: { authorization, accept: "application/vnd.github+json" },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) throw Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1_048_576) throw Error();
    chunks.push(chunk);
  }
  const release = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const version = typeof release.tag_name === "string" && /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  if (!version || (requested !== "latest" && version !== requested) || release.draft || (requested === "latest" && release.prerelease)) throw Error();
  const archive = `hosting-panel-${version}-linux-x64.tar.gz`;
  for (const name of [archive + ".sha256", archive]) {
    const id = release.assets.find((asset) => asset.name === name)?.id;
    if (!Number.isSafeInteger(id) || id <= 0) throw Error();
    const signal = AbortSignal.timeout(10 * 60_000);
    let asset = await fetch(base + "assets/" + id, {
      headers: { authorization, accept: "application/octet-stream" }, redirect: "manual", signal,
    });
    // A signed download URL needs no repository credential.
    if (asset.status === 302) {
      const url = new URL(asset.headers.get("location"));
      if (url.origin !== "https://release-assets.githubusercontent.com") throw Error();
      asset = await fetch(url, { redirect: "error", signal });
    }
    if (asset.status !== 200 || !asset.body) throw Error();
    await pipeline(asset.body, createWriteStream(join(dir, name), { flags: "wx", mode: 0o600 }));
  }
  console.log(version);
} catch {
  // Keep signed URLs and request details out of the system journal.
  process.exitCode = 1;
}
