import "reflect-metadata";
import { createControlPlaneApp, parseStrictAcmeHttp01PortEnv } from "./create-app.js";

async function bootstrap(): Promise<void> {
  const port = process.env["PORT"]
    ? Number.parseInt(process.env["PORT"], 10)
    : process.env["API_PORT"]
      ? Number.parseInt(process.env["API_PORT"], 10)
      : 4000;
  const host = process.env["API_HOST"] ?? "127.0.0.1";
  const internalNodeBindHost = process.env["HP_API_INTERNAL_BIND_ADDRESS"]?.trim() || null;
  const wireguardAcmeBindHost = process.env["HP_API_WIREGUARD_BIND_ADDRESS"]?.trim() || null;
  const acmeHttp01Port = parseStrictAcmeHttp01PortEnv(process.env["HP_ACME_HTTP01_PORT"]);

  const handle = await createControlPlaneApp({
    host,
    port,
    listen: true,
    internalNodeBindHost,
    wireguardAcmeBindHost,
    ...(acmeHttp01Port !== undefined ? { acmeHttp01Port } : {}),
    corsOrigin: process.env["WEB_ORIGIN"] ?? "http://127.0.0.1:3000",
  });

  console.log(
    `[hosting-panel-api] Control Plane API listening on ${handle.baseUrl ?? `${host}:${String(port)}`}` +
      (handle.internalNodeBaseUrl ? ` (node bridge: ${handle.internalNodeBaseUrl})` : "") +
      (handle.acmeChallengeBaseUrl ? ` (acme wg: ${handle.acmeChallengeBaseUrl})` : ""),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[hosting-panel-api] Received ${signal}; shutting down cleanly...`);
    try {
      await handle.close();
      process.exit(0);
    } catch (error) {
      console.error("[hosting-panel-api] Error during shutdown:", error);
      process.exit(1);
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

void bootstrap().catch((error: unknown) => {
  console.error("[hosting-panel-api] Fatal startup error:", error);
  process.exit(1);
});
